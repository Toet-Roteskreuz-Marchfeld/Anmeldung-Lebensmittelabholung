// Wird samstags per pg_cron aufgerufen (siehe README, Abschnitt
// "Automatisierung"). pg_cron läuft in UTC; der erste Aufruf um 07:30 UTC
// kommt bewusst ohne Sommer-/Winterzeit-Ausgleich an: um 9:30 Uhr im Sommer
// und um 8:30 Uhr im Winter. Ein zweiter Aufruf um 08:30 UTC fängt einen
// ausgefallenen oder unvollständigen ersten ab (pro Empfänger ein Marker in
// "mail_runs": nur wer noch nichts bekommen hat, wird beliefert). Ist
// der Samstag ein Feiertag, geht statt der Zusammenfassung eine kurze Info
// "Ausgabe entfällt" an alle Empfänger. Fasst die Einladungen der aktuellen Ausgabeperiode
// zusammen - wer zugesagt, abgesagt oder noch nicht geantwortet hat - und
// schickt das Ergebnis an alle Organisatoren. Liest direkt aus "invites"
// (dort steht der Status ohnehin schon aktuell, angelegt von
// send-weekly-invites), nicht aus "attendance". Die Zusagen kommen als
// Tabelle mit den Haushaltsdaten aus "clients" (wie die gedruckte
// Ausgabeliste, hier zusätzlich mit Namen - diese Mail geht nur an die
// Organisatoren, nicht an die Listen-Betrachter).
//
// Verschickt zusätzlich an jeden Listen-Betrachter (Tabelle
// "mail_recipients", kind = 'list_viewer') einen personalisierten,
// 14 Tage gültigen Link auf die Ausgabeliste (liste-drucken.html?token=...)
// statt des früheren gemeinsamen Listen-Kontos - siehe
// get_print_list_by_token() im README. Jeder Empfänger bekommt einen
// eigenen Token, damit sich ein veröffentlichter/geleakter Token im
// Nachhinein einer Person zuordnen lässt.
//
// Empfänger (Organisatoren wie Listen-Betrachter) stehen bewusst in der
// Tabelle "mail_recipients" statt in einem Secret: Secrets sind in Supabase
// write-only (nicht mehr einsehbar, sobald gesetzt), damit ungeeignet für
// eine Liste, die sich ändert. Jede Mail geht einzeln raus (eigenes "to"
// pro Empfänger), nie mit mehreren Adressen im selben "to"-Feld.
//
// Für die übrigen benötigten Secrets siehe den Kommentar in
// send-weekly-invites/index.ts; diese Funktion nutzt zusätzlich SITE_URL
// für die Listen-Links.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Portiert von getPeriodSaturday()/formatPeriodLabel() in shared.js, damit
// diese Mail dasselbe "kommender Samstag" wie das Frontend und
// current_period_start() in Postgres anzeigt. Bewusst inline statt als
// gemeinsamer Import aus einer _shared-Datei: eine einzelne Datei pro
// Funktion lässt sich auch ohne Supabase CLI direkt im Dashboard-Editor
// anlegen. Bei einer Änderung der Perioden-Logik müssen alle Stellen
// (hier, send-weekly-invites/index.ts, shared.js, current_period_start())
// synchron bleiben.
function getViennaParts(date: Date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Vienna',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = parseInt(part.value, 10);
    }
  }

  if (parts.hour === 24) {
    parts.hour = 0;
  }

  return parts;
}

function getPeriodSaturday(date: Date = new Date()) {
  const p = getViennaParts(date);
  const wallClock = new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second));
  const dayOfWeek = wallClock.getUTCDay();
  let daysUntilSaturday = (6 - dayOfWeek + 7) % 7;

  if (daysUntilSaturday === 0 && p.hour >= 19) {
    daysUntilSaturday = 7;
  }

  const saturday = new Date(Date.UTC(p.year, p.month - 1, p.day));
  saturday.setUTCDate(saturday.getUTCDate() + daysUntilSaturday);
  return saturday;
}

function formatSaturday(saturday: Date) {
  return new Intl.DateTimeFormat('de-DE', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(saturday);
}

function formatPeriodLabel(date: Date = new Date()) {
  return formatSaturday(getPeriodSaturday(date));
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const SITE_URL = Deno.env.get('SITE_URL')!;
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') ?? 'onboarding@resend.dev';

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

// Kurzzeitige Fehler (z. B. "JWT issued at future" durch eine minimale
// Zeitabweichung zwischen Supabase-Servern) würden sonst die ganze Woche
// kosten: es gibt pro Woche nur einen Cron-Lauf, der den Versand nicht
// nachholt. Bewusst eigenständig kopiert (wie die Perioden-Funktionen),
// damit die Function ohne gemeinsame Datei im Dashboard-Editor anlegbar
// bleibt.
async function withRetry<T extends { error: unknown }>(
  label: string,
  run: () => PromiseLike<T>,
  attempts = 5,
  delayMs = 1000
): Promise<T> {
  let result = await run();

  for (let attempt = 2; result.error && attempt <= attempts; attempt++) {
    console.warn(`${label}: Fehler, neuer Versuch ${attempt}/${attempts}:`, result.error);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await run();
  }

  return result;
}

// Resend begrenzt die Anfragen pro Sekunde (je nach Tarif ca. 2-5) und lehnt
// darüber mit 429 ab. Deshalb gehen die Mails nacheinander mit kurzer Pause
// raus (Aufrufer warten jeweils auf sendMail), und eine abgelehnte Mail wird
// wiederholt. Bewusst eigenständig kopiert (wie withRetry).
const MAIL_PAUSE_MS = 600;
const MAIL_ATTEMPTS = 4;
let lastMailAt = 0;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendMail(rawTo: string, subject: string, html: string): Promise<boolean> {
  // Ein Leerzeichen am Ende der gespeicherten Adresse würde Resend ablehnen.
  const to = rawTo.trim();

  // Gleicher Schlüssel für alle Versuche dieser Mail: kam ein Versuch trotz
  // Fehlermeldung doch an, verschickt Resend sie kein zweites Mal.
  const idempotencyKey = crypto.randomUUID();

  for (let attempt = 1; attempt <= MAIL_ATTEMPTS; attempt++) {
    const wait = lastMailAt + MAIL_PAUSE_MS - Date.now();
    if (wait > 0) {
      await sleep(wait);
    }
    lastMailAt = Date.now();

    let retryDelayMs = attempt * 1000;

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify({ from: FROM_EMAIL, to: [to], subject, html })
      });

      if (response.ok) {
        return true;
      }

      // 429 (Rate-Limit) und 5xx (Problem bei Resend) gehen beim nächsten
      // Versuch oft durch; alles andere (ungültige Adresse, nicht
      // verifizierte Domain, ...) ändert sich durch Wiederholen nicht.
      const retryable = response.status === 429 || response.status >= 500;
      console.error(
        `Resend-Fehler für ${to} (Versuch ${attempt}/${MAIL_ATTEMPTS}, HTTP ${response.status}):`,
        await response.text()
      );

      if (!retryable) {
        return false;
      }

      const retryAfterSeconds = Number(response.headers.get('retry-after'));
      if (retryAfterSeconds > 0) {
        retryDelayMs = Math.min(retryAfterSeconds * 1000, 10000);
      }
    } catch (error) {
      console.error(`Resend nicht erreichbar für ${to} (Versuch ${attempt}/${MAIL_ATTEMPTS}):`, error);
    }

    if (attempt < MAIL_ATTEMPTS) {
      await sleep(retryDelayMs);
    }
  }

  return false;
}

interface ClientRow {
  nummer: number;
  name: string;
  ew: number;
  ki: number;
  gf: boolean;
  ep: boolean;
  musl: boolean;
  hund: number;
  katze: number;
  sonstiges: string | null;
  gruppe: number | null;
}

function renderSection(title: string, names: string[]) {
  const items = names.length
    ? names.map((n) => `<li>${n}</li>`).join('')
    : '<li><em>-</em></li>';
  return `<h3>${title} (${names.length})</h3><ul>${items}</ul>`;
}

function renderKommtTable(rows: ClientRow[]) {
  if (!rows.length) {
    return '<h3>Kommt (0)</h3><p><em>-</em></p>';
  }

  const sums = rows.reduce(
    (acc, r) => ({
      ew: acc.ew + (r.ew || 0),
      ki: acc.ki + (r.ki || 0),
      hund: acc.hund + (r.hund || 0),
      katze: acc.katze + (r.katze || 0),
      ep: acc.ep + (r.ep ? 1 : 0),
      musl: acc.musl + (r.musl ? 1 : 0)
    }),
    { ew: 0, ki: 0, hund: 0, katze: 0, ep: 0, musl: 0 }
  );

  const bodyRows = rows
    .map(
      (r) => `
      <tr>
        <td>${r.nummer}</td>
        <td>${r.name}</td>
        <td>${r.gruppe ?? ''}</td>
        <td>${r.ew}</td>
        <td>${r.ki}</td>
        <td>${r.gf ? 'Ja' : ''}</td>
        <td>${r.ep ? 'Ja' : ''}</td>
        <td>${r.musl ? 'Ja' : ''}</td>
        <td>${r.hund}</td>
        <td>${r.katze}</td>
        <td>${r.sonstiges ?? ''}</td>
      </tr>`
    )
    .join('');

  return `
    <h3>Kommt (${rows.length})</h3>
    <table border="1" cellpadding="6" cellspacing="0">
      <thead>
        <tr>
          <th>Nr.</th><th>Name</th><th>Gr.</th><th>EW</th><th>Ki</th><th>GF</th><th>EP</th>
          <th>Musl.</th><th>Hund</th><th>Katze</th><th>Sonstiges</th>
        </tr>
      </thead>
      <tbody>
        ${bodyRows}
        <tr>
          <td colspan="3"><strong>Summe</strong></td>
          <td><strong>${sums.ew}</strong></td>
          <td><strong>${sums.ki}</strong></td>
          <td></td>
          <td><strong>${sums.ep}</strong></td>
          <td><strong>${sums.musl}</strong></td>
          <td><strong>${sums.hund}</strong></td>
          <td><strong>${sums.katze}</strong></td>
          <td></td>
        </tr>
      </tbody>
    </table>
  `;
}

// Gesetzliche Feiertage in Österreich mit festem Datum (Tag.Monat). Die
// beweglichen (Ostermontag, Christi Himmelfahrt, Pfingstmontag, Fronleichnam)
// fallen nie auf einen Samstag und müssen hier daher nicht berechnet werden.
// Karsamstag, Heiligabend und Silvester sind keine gesetzlichen Feiertage und
// deshalb nicht enthalten. Bewusst eigenständig kopiert (wie withRetry).
const FIXED_HOLIDAYS = new Set(['1.1', '6.1', '1.5', '15.8', '26.10', '1.11', '8.12', '25.12', '26.12']);

function isHoliday(date: Date): boolean {
  return FIXED_HOLIDAYS.has(`${date.getUTCDate()}.${date.getUTCMonth() + 1}`);
}

// Nächster Samstag nach dem Feiertag, an dem wieder ausgegeben wird.
function nextOutputSaturday(saturday: Date): Date {
  const next = new Date(saturday);
  do {
    next.setUTCDate(next.getUTCDate() + 7);
  } while (isHoliday(next));
  return next;
}

// Pro Empfänger und Periode trägt die Function nach dem erfolgreichen Versand
// einen Marker in "mail_runs" ein (job = "send-summary:<art>:<adresse>"). Der
// zweite Lauf der Woche schickt nur an Empfänger ohne Marker: ein
// fehlgeschlagener oder falsch eingetragener Empfänger betrifft so niemanden
// sonst, und niemand bekommt etwas doppelt.
const JOB_PREFIX = 'send-summary';

function markerJob(kind: string, email: string) {
  return `${JOB_PREFIX}:${kind}:${email.toLowerCase()}`;
}

async function loadSentMarkers(periodStart: string) {
  const { data, error } = await withRetry('Versandstatus laden', () =>
    supabase.from('mail_runs').select('job').eq('period_start', periodStart)
  );

  const sent = new Set(
    (data ?? []).map((r) => r.job as string).filter((job) => job.startsWith(`${JOB_PREFIX}:`))
  );

  return { sent, error };
}

async function markSent(job: string, periodStart: string) {
  const { error } = await withRetry('Versandstatus speichern', () =>
    supabase.from('mail_runs').insert({ job, period_start: periodStart })
  );
  if (error) {
    console.error(`Konnte den Versandstatus für ${job} nicht speichern:`, error);
  }
}

// Das Gateway hat die Signatur des Bearer-Tokens bereits geprüft (verify_jwt
// ist aktiv), hier genügt daher die Rolle im Token. Ein Vergleich mit
// SUPABASE_SERVICE_ROLE_KEY würde nie passen: das ist inzwischen ein neuer
// "sb_secret_..."-Key, während der Cron den klassischen service_role-JWT aus
// dem Vault sendet.
function isServiceRoleRequest(req: Request): boolean {
  const payload = req.headers.get('Authorization')?.replace(/^Bearer /, '').split('.')[1];

  if (!payload) {
    return false;
  }

  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    return JSON.parse(json).role === 'service_role';
  } catch {
    return false;
  }
}

Deno.serve(async (req) => {
  // Nur der Cron (service_role-Token aus dem Vault) darf den Versand
  // auslösen. Der anon-Key ist öffentlich und käme durch verify_jwt: ohne
  // diese Prüfung könnte jeder damit Mails an alle Klienten auslösen.
  if (!isServiceRoleRequest(req)) {
    return new Response(JSON.stringify({ error: 'forbidden' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const saturday = getPeriodSaturday();

  // Dieselbe Grenze wie current_attendance_base/print_list, statt die
  // Vienna-Wochenlogik hier ein drittes Mal nachzubauen.
  const { data: periodStart, error: periodStartError } = await withRetry('Periode laden', () =>
    supabase.rpc('current_period_start')
  );

  if (periodStartError) {
    console.error('Fehler beim Laden der aktuellen Periode:', periodStartError);
    return new Response(JSON.stringify({ error: periodStartError.message }), { status: 500 });
  }

  // Der Cron startet die Function pro Woche zweimal (siehe README). Empfänger,
  // die in dieser Periode schon etwas bekommen haben (Marker in "mail_runs"),
  // werden übersprungen: der zweite Lauf holt so nur nach, was beim ersten
  // fehlgeschlagen ist.
  const { sent: sentMarkers, error: runError } = await loadSentMarkers(periodStart);

  if (runError) {
    console.error('Fehler beim Laden des Versandstatus:', runError);
    return new Response(JSON.stringify({ error: runError.message }), { status: 500 });
  }

  const { data: recipientRows, error: recipientsError } = await withRetry('Empfänger laden', () =>
    supabase.from('mail_recipients').select('email, kind')
  );

  if (recipientsError) {
    console.error('Fehler beim Laden der Empfänger:', recipientsError);
    return new Response(JSON.stringify({ error: recipientsError.message }), { status: 500 });
  }

  // Adressen von Leerzeichen befreien (sonst lehnt Resend sie ab).
  const recipients = (recipientRows ?? [])
    .map((r) => ({ kind: r.kind as string, email: String(r.email).trim() }))
    .filter((r) => r.email.length > 0);
  const organizers = recipients.filter((r) => r.kind === 'organizer');
  const listViewers = recipients.filter((r) => r.kind === 'list_viewer');

  // Fällt der Ausgabetag (heute, Samstag) auf einen Feiertag, gibt es keine
  // Ausgabe und keine Ausgabeliste: statt der Zusammenfassung und der Links
  // geht eine kurze Info an alle Empfänger (jede Adresse nur einmal, auch
  // wenn sie Organisator und Listen-Betrachter ist).
  if (isHoliday(saturday)) {
    const holidayEmails = new Map<string, string>();
    for (const r of [...organizers, ...listViewers]) {
      holidayEmails.set(r.email.toLowerCase(), r.email);
    }

    const pending = [...holidayEmails.values()].filter(
      (email) => !sentMarkers.has(markerJob('holiday', email))
    );
    const date = saturday.toISOString().slice(0, 10);

    if (pending.length === 0) {
      return new Response(JSON.stringify({ skipped: 'holiday notice already sent', date }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const de = formatSaturday(saturday);
    const html = `
      <p>Am <strong>${de}</strong> ist Feiertag. Die Tafel-Ausgabe fällt daher <strong>aus</strong>,
      es gibt keine Ausgabeliste.</p>
      <p>Die nächste Ausgabe ist am <strong>${formatSaturday(nextOutputSaturday(saturday))}</strong>.</p>
    `;

    let noticesSent = 0;
    for (const email of pending) {
      if (await sendMail(email, `Tafel-Ausgabe am ${de} entfällt (Feiertag)`, html)) {
        noticesSent++;
        await markSent(markerJob('holiday', email), periodStart);
      }
    }

    return new Response(
      JSON.stringify({
        holiday: date,
        noticesSent,
        noticesFailed: pending.length - noticesSent,
        alreadySent: holidayEmails.size - pending.length,
        completed: noticesSent === pending.length
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  }

  const pendingOrganizers = organizers.filter(
    (r) => !sentMarkers.has(markerJob('organizer', r.email))
  );
  const pendingListViewers = listViewers.filter(
    (r) => !sentMarkers.has(markerJob('list_viewer', r.email))
  );

  if (pendingOrganizers.length === 0 && pendingListViewers.length === 0) {
    return new Response(JSON.stringify({ skipped: 'already sent' }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const [{ data: invites, error: invitesError }, { data: clients, error: clientsError }] =
    await Promise.all([
      withRetry('Einladungen laden', () =>
        supabase.from('invites').select('family_number, status').gte('created_at', periodStart)
      ),
      withRetry('Klienten laden', () =>
        supabase
          .from('clients')
          .select('nummer, name, ew, ki, gf, ep, musl, hund, katze, sonstiges, gruppe')
      )
    ]);

  if (invitesError || clientsError) {
    console.error('Fehler beim Laden der Daten:', invitesError ?? clientsError);
    return new Response(JSON.stringify({ error: (invitesError ?? clientsError)?.message }), {
      status: 500
    });
  }

  const clientByNummer = new Map((clients ?? []).map((c) => [c.nummer, c as ClientRow]));

  const kommt: ClientRow[] = [];
  const kommtNicht: string[] = [];
  const offen: string[] = [];

  for (const invite of invites ?? []) {
    const client = clientByNummer.get(invite.family_number);
    const name = client?.name ?? `Familie ${invite.family_number}`;

    if (invite.status === 'ja') {
      kommt.push(
        client ?? {
          nummer: invite.family_number,
          name,
          ew: 0,
          ki: 0,
          gf: false,
          ep: false,
          musl: false,
          hund: 0,
          katze: 0,
          sonstiges: null,
          gruppe: null
        }
      );
    } else if (invite.status === 'nein') {
      kommtNicht.push(name);
    } else {
      offen.push(name);
    }
  }

  const dateLabel = formatPeriodLabel();
  const organizerHtml = `
    <h2>Ausgabeliste für ${dateLabel}</h2>
    ${renderKommtTable(kommt)}
    ${renderSection('Kommt nicht', kommtNicht)}
    ${renderSection('Keine Rückmeldung', offen)}
  `;

  // Bewusst nacheinander statt parallel (siehe sendMail).
  let organizerMailsSent = 0;
  for (const r of pendingOrganizers) {
    const ok = await sendMail(
      r.email,
      `Ausgabeliste ${dateLabel}: ${kommt.length} Zusagen`,
      organizerHtml
    );
    if (ok) {
      organizerMailsSent++;
      await markSent(markerJob('organizer', r.email), periodStart);
    }
  }

  let listViewerMailsSent = 0;
  for (const r of pendingListViewers) {
    const { data: tokenRow, error: tokenError } = await withRetry(
      `Listen-Token ${r.email}`,
      () => supabase.from('list_view_tokens').insert({ email: r.email }).select('token').single()
    );

    if (tokenError || !tokenRow) {
      console.error(`Konnte keinen Listen-Token für ${r.email} anlegen:`, tokenError);
      continue;
    }

    const link = `${SITE_URL}/liste-drucken.html?token=${tokenRow.token}`;
    const html = `
      <p>Ausgabeliste für ${dateLabel}:</p>
      <p><a href="${link}">${link}</a></p>
      <p>Dieser Link ist 14 Tage gültig und zeigt immer den aktuellen Stand.</p>
    `;

    if (await sendMail(r.email, `Ausgabeliste ${dateLabel}`, html)) {
      listViewerMailsSent++;
      await markSent(markerJob('list_viewer', r.email), periodStart);
    }
  }

  return new Response(
    JSON.stringify({
      kommt: kommt.length,
      kommtNicht: kommtNicht.length,
      offen: offen.length,
      organizerMailsSent,
      organizerMailsFailed: pendingOrganizers.length - organizerMailsSent,
      listViewerMailsSent,
      listViewerMailsFailed: pendingListViewers.length - listViewerMailsSent,
      alreadySent:
        organizers.length - pendingOrganizers.length + (listViewers.length - pendingListViewers.length),
      completed:
        organizerMailsSent === pendingOrganizers.length &&
        listViewerMailsSent === pendingListViewers.length
    }),
    { headers: { 'Content-Type': 'application/json' } }
  );
});

// Wird montags per pg_cron aufgerufen (siehe README, Abschnitt
// "Automatisierung"). pg_cron läuft in UTC; der erste Aufruf um 07:30 UTC
// kommt bewusst ohne Sommer-/Winterzeit-Ausgleich an: um 9:30 Uhr im Sommer
// und um 8:30 Uhr im Winter. Ein zweiter Aufruf um 08:30 UTC fängt einen
// ausgefallenen ersten ab: er lädt nur Klienten ein, die in der aktuellen
// Periode noch keine Einladung haben. Fällt der kommende Samstag auf einen
// Feiertag, geht stattdessen eine Info "Ausgabe entfällt" an alle. Legt für jeden aktiven Klienten mit E-Mail-Adresse
// eine neue "invites"-Zeile mit einem frischen Token an (status 'offen')
// und schickt einen personalisierten Link mit genau diesem Token - je
// einen zum direkten Zusagen und einen zum direkten Absagen. Ein älterer
// Token aus einer vorigen Einladung wird damit automatisch ungültig, weil
// submit_attendance_by_token() nur den jeweils neuesten Token pro
// Familiennummer akzeptiert. Die Mail ist deutsch, ukrainisch und
// kroatisch/serbisch (lateinische Schrift) formuliert.
//
// Benötigte Secrets (per `supabase secrets set` gesetzt, siehe README):
//   RESEND_API_KEY - API-Key von resend.com
//   SITE_URL - Basis-URL der Seite:
//     https://www.toet-marchfeld.at
//   FROM_EMAIL - Absenderadresse; muss eine bei Resend verifizierte Domain
//     sein, sonst kann testweise "onboarding@resend.dev" verwendet werden
//     (liefert dann aber nur an die eigene Resend-Account-E-Mail aus)
//
// SUPABASE_URL und SUPABASE_SERVICE_ROLE_KEY sind in Edge Functions von
// Supabase automatisch als Umgebungsvariablen gesetzt, dafür ist kein
// eigenes Secret nötig. Der Service-Role-Key wird hier bewusst verwendet
// (nicht der anon-Key), weil die Funktion alle Klienten lesen und
// Einladungen anlegen muss - das darf laut RLS auf "clients"/"invites"
// sonst nur ein eingeloggter Admin.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Portiert von getPeriodSaturday()/formatPeriodLabel() in shared.js, damit
// diese Mail dasselbe "kommender Samstag" wie das Frontend und
// current_period_start() in Postgres anzeigt. Bewusst inline statt als
// gemeinsamer Import aus einer _shared-Datei: eine einzelne Datei pro
// Funktion lässt sich auch ohne Supabase CLI direkt im Dashboard-Editor
// anlegen. Bei einer Änderung der Perioden-Logik müssen alle Stellen
// (hier, send-summary/index.ts, shared.js, current_period_start()) synchron
// bleiben.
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

function formatSaturday(saturday: Date, locale = 'de-DE') {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(saturday);
}

function formatPeriodLabel(date: Date = new Date(), locale = 'de-DE') {
  return formatSaturday(getPeriodSaturday(date), locale);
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

interface Client {
  nummer: number;
  name: string;
  email: string;
  gruppe: number | null;
}

async function sendInvite(client: Client, token: string, abholzeit: string | null): Promise<boolean> {
  const link = (wahl: 'ja' | 'nein') => `${SITE_URL}/antwort.html?token=${token}&wahl=${wahl}`;
  const de = formatPeriodLabel(new Date(), 'de-DE');
  const uk = formatPeriodLabel(new Date(), 'uk-UA');
  const hr = formatPeriodLabel(new Date(), 'hr-HR');

  const slot = (text: (g: number, t: string) => string) =>
    abholzeit && client.gruppe ? `<p>${text(client.gruppe, abholzeit)}</p>` : '';

  const html = `
    <div style="max-width:560px;font-family:Arial,Helvetica,sans-serif;line-height:1.5">
      <h3 style="margin-bottom:4px">Deutsch</h3>
      <p>Hallo ${client.name},</p>
      <p>kommst du zur Tafel-Ausgabe? Termin: <strong>${de}</strong></p>
      ${slot((g, t) => `Deine Gruppe: <strong>${g}</strong>, Abholzeit: <strong>${t} Uhr</strong>`)}
      <p>
        <a href="${link('ja')}">&#10004; Ja, ich komme</a><br />
        <a href="${link('nein')}">&#10008; Nein, ich komme nicht</a>
      </p>
      <hr />
      <h3 style="margin-bottom:4px">Українська</h3>
      <p>Доброго дня, ${client.name}!</p>
      <p>Чи прийдете ви на видачу продуктів Tafel? Дата: <strong>${uk}</strong></p>
      ${slot((g, t) => `Ваша група: <strong>${g}</strong>, час видачі: <strong>${t}</strong>`)}
      <p>
        <a href="${link('ja')}">&#10004; Так, я прийду</a><br />
        <a href="${link('nein')}">&#10008; Ні, я не прийду</a>
      </p>
      <hr />
      <h3 style="margin-bottom:4px">Hrvatski / Srpski</h3>
      <p>Dobar dan, ${client.name}!</p>
      <p>Dolazite li na podjelu namirnica (Tafel)? Termin: <strong>${hr}</strong></p>
      ${slot((g, t) => `Vaša grupa: <strong>${g}</strong>, termin preuzimanja: <strong>${t}</strong>`)}
      <p>
        <a href="${link('ja')}">&#10004; Da, dolazim</a><br />
        <a href="${link('nein')}">&#10008; Ne, ne dolazim</a>
      </p>
    </div>
  `;

  return sendMail(client.email, `Tafel Marchfeld ${de} · ${uk} · ${hr}`, html);
}

async function inviteClient(client: Client, abholzeiten: Map<number, string>): Promise<boolean> {
  const { data: invite, error } = await withRetry(`Einladung Familie ${client.nummer}`, () =>
    supabase.from('invites').insert({ family_number: client.nummer }).select('token').single()
  );

  if (error || !invite) {
    console.error(`Konnte keine Einladung für Familie ${client.nummer} anlegen:`, error);
    return false;
  }

  const sent = await sendInvite(
    client,
    invite.token,
    client.gruppe ? (abholzeiten.get(client.gruppe) ?? null) : null
  );

  if (!sent) {
    // Einladung wieder entfernen, damit der zweite Cron-Lauf der Woche diese
    // Familie nachholt (er überspringt alle, die schon eine Einladung haben).
    // Kam die Mail doch an, bekommt die Familie dann eine zweite; nur deren
    // Link gilt (der jeweils neueste Token), der erste wird ungültig.
    const { error: deleteError } = await supabase.from('invites').delete().eq('token', invite.token);
    if (deleteError) {
      console.error(`Konnte fehlgeschlagene Einladung für Familie ${client.nummer} nicht entfernen:`, deleteError);
    }
  }

  return sent;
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

// Für die Feiertags-Info trägt die Function pro Klient und Periode nach dem
// erfolgreichen Versand einen Marker in "mail_runs" ein (job =
// "send-weekly-invites:holiday:<nummer>"). Der zweite Lauf der Woche schickt
// nur an Klienten ohne Marker, niemand bekommt etwas doppelt, und eine
// fehlerhafte Adresse betrifft keinen anderen. Die normalen Einladungen
// erkennt der zweite Lauf an der Tabelle "invites".
const JOB_PREFIX = 'send-weekly-invites';

function holidayMarkerJob(nummer: number) {
  return `${JOB_PREFIX}:holiday:${nummer}`;
}

// Statt der Einladung: Info, dass der Samstag ein Feiertag ist und die
// Ausgabe ausfällt (deutsch, ukrainisch, kroatisch/serbisch wie die Einladung).
async function sendHolidayNotice(client: Client, saturday: Date): Promise<boolean> {
  const next = nextOutputSaturday(saturday);
  const de = formatSaturday(saturday, 'de-DE');
  const uk = formatSaturday(saturday, 'uk-UA');
  const hr = formatSaturday(saturday, 'hr-HR');

  const html = `
    <div style="max-width:560px;font-family:Arial,Helvetica,sans-serif;line-height:1.5">
      <h3 style="margin-bottom:4px">Deutsch</h3>
      <p>Hallo ${client.name},</p>
      <p>am <strong>${de}</strong> ist Feiertag. Die Tafel-Ausgabe fällt daher <strong>aus</strong>.</p>
      <p>Die nächste Ausgabe ist am <strong>${formatSaturday(next, 'de-DE')}</strong>.</p>
      <hr />
      <h3 style="margin-bottom:4px">Українська</h3>
      <p>Доброго дня, ${client.name}!</p>
      <p>У <strong>${uk}</strong> — державне свято. Тому видача продуктів Tafel <strong>не відбудеться</strong>.</p>
      <p>Наступна видача: <strong>${formatSaturday(next, 'uk-UA')}</strong>.</p>
      <hr />
      <h3 style="margin-bottom:4px">Hrvatski / Srpski</h3>
      <p>Dobar dan, ${client.name}!</p>
      <p><strong>${hr}</strong> je državni praznik. Zato se podjela namirnica (Tafel) <strong>ne održava</strong>.</p>
      <p>Sljedeća podjela: <strong>${formatSaturday(next, 'hr-HR')}</strong>.</p>
    </div>
  `;

  return sendMail(
    client.email,
    `Tafel Marchfeld: Ausgabe entfällt (Feiertag) · Видачі не буде · Nema podjele`,
    html
  );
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

  const [
    { data: clients, error },
    { data: gruppen, error: gruppenError },
    { data: periodStart, error: periodStartError }
  ] = await Promise.all([
    withRetry('Klienten laden', () =>
      supabase
        .from('clients')
        .select('nummer, name, email, gruppe')
        .eq('aktiv', true)
        .not('email', 'is', null)
    ),
    withRetry('Gruppen laden', () => supabase.from('gruppen').select('nummer, abholzeit')),
    withRetry('Periode laden', () => supabase.rpc('current_period_start'))
  ]);

  if (error || gruppenError || periodStartError) {
    const loadError = error ?? gruppenError ?? periodStartError;
    console.error('Fehler beim Laden der Daten:', loadError);
    return new Response(JSON.stringify({ error: loadError?.message }), { status: 500 });
  }

  // Fällt der Ausgabetag auf einen Feiertag, gibt es keine Ausgabe: statt der
  // Einladung geht eine Info an alle. Wer sie in dieser Periode schon hat
  // (Marker in "mail_runs"), wird vom zweiten Lauf der Woche übersprungen.
  if (isHoliday(saturday)) {
    const { data: markerRows, error: runError } = await withRetry('Versandstatus laden', () =>
      supabase.from('mail_runs').select('job').eq('period_start', periodStart)
    );

    if (runError) {
      console.error('Fehler beim Laden des Versandstatus:', runError);
      return new Response(JSON.stringify({ error: runError.message }), { status: 500 });
    }

    const informiert = new Set((markerRows ?? []).map((r) => r.job as string));
    const pending = (clients ?? []).filter((c) => !informiert.has(holidayMarkerJob(c.nummer)));
    const date = saturday.toISOString().slice(0, 10);

    if (pending.length === 0) {
      return new Response(JSON.stringify({ skipped: 'holiday notice already sent', date }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let noticesSent = 0;
    for (const c of pending) {
      if (await sendHolidayNotice(c as Client, saturday)) {
        noticesSent++;
        const { error: markError } = await withRetry('Versandstatus speichern', () =>
          supabase
            .from('mail_runs')
            .insert({ job: holidayMarkerJob(c.nummer), period_start: periodStart })
        );
        if (markError) {
          console.error(`Konnte den Versandstatus für Familie ${c.nummer} nicht speichern:`, markError);
        }
      }
    }

    return new Response(
      JSON.stringify({
        holiday: date,
        noticesSent,
        noticesFailed: pending.length - noticesSent,
        alreadyNotified: (clients?.length ?? 0) - pending.length,
        completed: noticesSent === pending.length
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Der Cron startet die Function pro Woche zweimal (siehe README). Wer in
  // dieser Periode schon eine Einladung hat, wird übersprungen: der zweite
  // Lauf holt so nur nach, was beim ersten fehlgeschlagen ist, und
  // verschickt nichts doppelt.
  const { data: eingeladene, error: eingeladeneError } = await withRetry('Einladungen laden', () =>
    supabase.from('invites').select('family_number').gte('created_at', periodStart)
  );

  if (eingeladeneError) {
    console.error('Fehler beim Laden der Einladungen:', eingeladeneError);
    return new Response(JSON.stringify({ error: eingeladeneError.message }), { status: 500 });
  }

  const bereitsEingeladen = new Set((eingeladene ?? []).map((i) => i.family_number));
  const offen = (clients ?? []).filter((c) => !bereitsEingeladen.has(c.nummer));

  // "18:30:00" -> "18:30"
  const abholzeiten = new Map<number, string>(
    (gruppen ?? []).map((g) => [g.nummer, String(g.abholzeit).slice(0, 5)])
  );

  // Bewusst nacheinander statt parallel (siehe sendMail).
  let sent = 0;
  for (const c of offen) {
    if (await inviteClient(c as Client, abholzeiten)) {
      sent++;
    }
  }

  if (sent < offen.length) {
    console.error(`${offen.length - sent} von ${offen.length} Einladungen konnten nicht verschickt werden.`);
  }

  return new Response(
    JSON.stringify({
      sent,
      failed: offen.length - sent,
      alreadyInvited: (clients?.length ?? 0) - offen.length
    }),
    { headers: { 'Content-Type': 'application/json' } }
  );
});

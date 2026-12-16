-- Migration: Monitoring mit Alarm (unabhängig vom Versandcode).
--
-- Ändert nichts an send-weekly-invites / send-summary. Drei Prüfungen
-- schauen nach den Cron-Läufen in die Datenbank und melden das Ergebnis an
-- einen externen Dead-Man's-Switch (z. B. healthchecks.io):
--
--   invites  Montag  10:00 UTC  Haben alle aktiven Klienten mit E-Mail ihre
--                               Einladung (bzw. an Feiertagen die Info)?
--   summary  Samstag 10:00 UTC  Haben alle Empfänger aus mail_recipients ihre
--                               Zusammenfassung / ihren Listen-Link (bzw. die
--                               Feiertags-Info)?
--   bounces  täglich 10:15 UTC  Gab es in den letzten 24 h Bounces oder
--                               Spam-Beschwerden? (Quelle: Resend-Webhook)
--
-- Ist alles in Ordnung, geht ein Ping an die Check-URL, sonst ein Ping an
-- "<URL>/fail" mit einer kurzen Beschreibung. Bleibt der Ping ganz aus (Cron,
-- pg_net oder Supabase ausgefallen), schlägt der Dienst nach der Karenzzeit
-- von selbst an. In der Meldung stehen nur Klienten-Nummern, keine Namen
-- oder Adressen.
--
-- Einspielen: dieses Skript im SQL Editor ausführen, dann die drei URLs im
-- Vault ablegen und die Cron-Jobs anlegen (siehe unten).

-- ---------------------------------------------------------------------------
-- Resend-Ereignisse (Zustellung, Bounce, ...) aus dem Webhook
-- ---------------------------------------------------------------------------

create table if not exists public.email_events (
  id bigint generated always as identity primary key,
  svix_id text not null unique,       -- Idempotenz: Resend wiederholt Webhooks
  type text not null,                 -- z. B. email.delivered, email.bounced
  email_id text,                      -- Resend-ID der Mail
  recipient text,                     -- Empfänger (to)
  subject text,
  data jsonb,                         -- Rohdaten des Ereignisses
  occurred_at timestamptz,
  received_at timestamptz not null default now()
);

create index if not exists email_events_received_idx on public.email_events (received_at desc);
create index if not exists email_events_type_idx on public.email_events (type, received_at desc);

-- Kein Zugriff für anon/authenticated: nur die Edge Function (service_role)
-- schreibt, gelesen wird über den SQL Editor.
alter table public.email_events enable row level security;
revoke all on public.email_events from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Prüfungen: geben NULL zurück (alles in Ordnung) oder einen Fehlertext
-- ---------------------------------------------------------------------------

-- Gesetzliche Feiertage mit festem Datum, wie FIXED_HOLIDAYS in den Functions.
create or replace function public.monitor_is_holiday(p_day date)
returns boolean
language sql
immutable
as $$
  select to_char(p_day, 'FMDD.FMMM') = any (
    array['1.1', '6.1', '1.5', '15.8', '26.10', '1.11', '8.12', '25.12', '26.12']
  );
$$;

-- Samstag der aktuellen Periode: Periodenbeginn ist der Samstag davor,
-- 19:00 Uhr Wiener Zeit.
create or replace function public.monitor_weekly_invites()
returns text
language plpgsql
stable
as $$
declare
  v_start timestamptz := public.current_period_start();
  v_saturday date := (v_start at time zone 'Europe/Vienna')::date + 7;
  v_holiday boolean := public.monitor_is_holiday(v_saturday);
  v_count integer;
  v_numbers text;
begin
  if v_holiday then
    select count(*), string_agg(c.nummer::text, ', ' order by c.nummer)
      into v_count, v_numbers
    from public.clients c
    where c.aktiv
      and c.email is not null and trim(c.email) <> ''
      and not exists (
        select 1 from public.mail_runs m
        where m.period_start = v_start
          and m.job = 'send-weekly-invites:holiday:' || c.nummer
      );

    if v_count > 0 then
      return format('Feiertagsinfo (%s) fehlt für %s Klienten: Nr %s', v_saturday, v_count, v_numbers);
    end if;
  else
    select count(*), string_agg(c.nummer::text, ', ' order by c.nummer)
      into v_count, v_numbers
    from public.clients c
    where c.aktiv
      and c.email is not null and trim(c.email) <> ''
      and not exists (
        select 1 from public.invites i
        where i.family_number = c.nummer and i.created_at >= v_start
      );

    if v_count > 0 then
      return format('Einladung für %s fehlt bei %s Klienten: Nr %s', v_saturday, v_count, v_numbers);
    end if;
  end if;

  return null;
end;
$$;

create or replace function public.monitor_weekly_summary()
returns text
language plpgsql
stable
as $$
declare
  v_start timestamptz := public.current_period_start();
  v_saturday date := (v_start at time zone 'Europe/Vienna')::date + 7;
  v_missing integer;
  v_total integer;
begin
  if public.monitor_is_holiday(v_saturday) then
    -- Feiertag: jede Adresse einmal, Marker "send-summary:holiday:<adresse>"
    select count(*) filter (where not exists (
             select 1 from public.mail_runs m
             where m.period_start = v_start
               and m.job = 'send-summary:holiday:' || r.email_lc)),
           count(*)
      into v_missing, v_total
    from (
      select distinct lower(trim(email)) as email_lc
      from public.mail_recipients
      where trim(email) <> ''
    ) r;
  else
    -- Normal: ein Marker pro Empfänger und Art
    select count(*) filter (where not exists (
             select 1 from public.mail_runs m
             where m.period_start = v_start
               and m.job = 'send-summary:' || r.kind || ':' || r.email_lc)),
           count(*)
      into v_missing, v_total
    from (
      select distinct kind, lower(trim(email)) as email_lc
      from public.mail_recipients
      where trim(email) <> ''
    ) r;
  end if;

  if v_total = 0 then
    return 'Keine Empfänger in mail_recipients eingetragen';
  end if;

  if v_missing > 0 then
    return format('Samstag %s: %s von %s Empfängern haben noch nichts bekommen', v_saturday, v_missing, v_total);
  end if;

  return null;
end;
$$;

create or replace function public.monitor_bounces()
returns text
language plpgsql
stable
as $$
declare
  v_count integer;
  v_detail text;
begin
  -- Nur Klienten-Nummern und Ereignisart, keine Adressen (die Meldung geht
  -- an einen externen Dienst). Adressen stehen in email_events.
  select count(*),
         string_agg(
           coalesce(
             (select 'Nr ' || string_agg(c.nummer::text, '/' order by c.nummer)
                from public.clients c where lower(trim(c.email)) = lower(trim(e.recipient))),
             'unbekannte Adresse'
           ) || ' (' || e.type || ')',
           ', ' order by e.received_at
         )
    into v_count, v_detail
  from public.email_events e
  where e.type in ('email.bounced', 'email.complained', 'email.failed', 'email.suppressed')
    and e.received_at > now() - interval '24 hours';

  if v_count > 0 then
    return format('%s Zustellprobleme in den letzten 24 h: %s', v_count, v_detail);
  end if;

  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- Ping an den Dead-Man's-Switch
-- ---------------------------------------------------------------------------

-- p_check: 'invites' | 'summary' | 'bounces'. Die Check-URL steht im Vault
-- unter "hc_<check>_url". Fehler in der Prüfung selbst werden ebenfalls als
-- Fehlschlag gemeldet.
create or replace function public.monitor_run(p_check text)
returns void
language plpgsql
as $$
declare
  v_problem text;
  v_url text;
begin
  select decrypted_secret into v_url
  from vault.decrypted_secrets
  where name = 'hc_' || p_check || '_url';

  if v_url is null then
    raise exception 'Vault-Secret hc_%_url fehlt', p_check;
  end if;

  begin
    v_problem := case p_check
      when 'invites' then public.monitor_weekly_invites()
      when 'summary' then public.monitor_weekly_summary()
      when 'bounces' then public.monitor_bounces()
      else 'Unbekannte Prüfung: ' || p_check
    end;

    if p_check = 'bounces' then
      -- Alte Ereignisse aufräumen (90 Tage).
      delete from public.email_events where received_at < now() - interval '90 days';
    end if;
  exception when others then
    v_problem := 'Prüfung ' || p_check || ' fehlgeschlagen: ' || sqlerrm;
  end;

  perform net.http_post(
    url := case when v_problem is null then v_url else rtrim(v_url, '/') || '/fail' end,
    body := to_jsonb(coalesce(v_problem, 'OK')),
    timeout_milliseconds := 10000
  );
end;
$$;

-- Nicht über die öffentliche API aufrufbar (die Prüfungen nennen Nummern).
revoke all on function public.monitor_is_holiday(date) from public, anon, authenticated;
revoke all on function public.monitor_weekly_invites() from public, anon, authenticated;
revoke all on function public.monitor_weekly_summary() from public, anon, authenticated;
revoke all on function public.monitor_bounces() from public, anon, authenticated;
revoke all on function public.monitor_run(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Danach (einmalig, mit den echten URLs aus healthchecks.io; nur ausführen,
-- sobald die Checks angelegt sind):
--
--   select vault.create_secret('https://hc-ping.com/DEINE-UUID-INVITES', 'hc_invites_url');
--   select vault.create_secret('https://hc-ping.com/DEINE-UUID-SUMMARY', 'hc_summary_url');
--   select vault.create_secret('https://hc-ping.com/DEINE-UUID-BOUNCES', 'hc_bounces_url');
--
--   select cron.schedule('monitor-invites', '0 10 * * 1', $$ select public.monitor_run('invites'); $$);
--   select cron.schedule('monitor-summary', '0 10 * * 6', $$ select public.monitor_run('summary'); $$);
--   select cron.schedule('monitor-bounces', '15 10 * * *', $$ select public.monitor_run('bounces'); $$);
--
-- Testen ohne auf den Cron zu warten (verschickt nichts an Klienten, löst
-- nur den Ping aus):
--
--   select public.monitor_weekly_invites();  -- NULL = in Ordnung
--   select public.monitor_run('invites');
-- ---------------------------------------------------------------------------

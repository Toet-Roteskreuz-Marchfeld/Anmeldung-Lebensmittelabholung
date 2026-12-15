-- Migration: Marker für den zweiten wöchentlichen Cron-Lauf.
--
-- Beide Edge Functions werden pro Woche zweimal aufgerufen (07:30 und
-- 08:30 UTC). Der zweite Lauf soll nur nachholen, was beim ersten
-- fehlgeschlagen ist. Die normalen Einladungen erkennt send-weekly-invites
-- an der Tabelle "invites". Für alles andere (die Zusammenfassung und die
-- Listen-Links von send-summary sowie die Feiertags-Info beider Functions)
-- legen die Functions nach jedem erfolgreichen Versand einen Eintrag pro
-- Empfänger und Periode an: job = "<function>:<art>:<empfänger>", z. B.
-- "send-summary:organizer:name@example.com" oder
-- "send-weekly-invites:holiday:111". Der zweite Lauf schickt nur an
-- Empfänger ohne Eintrag, ein fehlgeschlagener oder falsch eingetragener
-- Empfänger betrifft so niemanden sonst.

create table if not exists mail_runs (
  job text not null,
  period_start timestamptz not null,
  completed_at timestamptz not null default now(),
  primary key (job, period_start)
);

-- Kein Zugriff für anon/authenticated: nur der service_role-Key der Edge
-- Function liest und schreibt hier.
alter table mail_runs enable row level security;

-- Reihenfolge beim Einspielen (sonst würde eine alte Function-Version bei
-- zwei Läufen pro Woche doppelt verschicken):
--   1) dieses Skript ausführen
--   2) beide Edge Functions mit dem neuen Code deployen
--   3) erst dann den Zeitplan der Cron-Jobs umstellen:
--
--   select cron.alter_job((select jobid from cron.job where jobname = 'send-weekly-invites'), schedule := '30 7,8 * * 1');
--   select cron.alter_job((select jobid from cron.job where jobname = 'send-summary'), schedule := '30 7,8 * * 6');

-- Migration: Zusage/Absage händisch durch einen Admin eintragen.
--
-- Für Klienten, bei denen die Mail nicht funktioniert oder die keine Adresse
-- haben, kann ein angemeldeter Admin in der Klientenverwaltung
-- (admin-clients.html) die Antwort für die aktuelle Ausgabeperiode selbst
-- eintragen. Das Ergebnis ist dasselbe wie ein Klick auf den Mail-Link
-- (siehe submit_attendance_by_token()):
--   - "attendance" bekommt eine neue Zeile (daraus liest get_print_list(),
--     also die Ausgabeliste der Tagesleiter),
--   - "invites" der aktuellen Periode bekommt den Status (daraus liest
--     send-summary die Zusammenfassung für die Organisatoren). Gibt es in
--     dieser Periode noch keine Einladung (Klient ohne Adresse oder inaktiv),
--     wird eine angelegt, ohne dass eine Mail verschickt wird. Der zweite
--     Cron-Lauf von send-weekly-invites überspringt diese Familie dann.
-- Mehrfaches Eintragen ist unkritisch: die zeitlich neueste Antwort zählt.
--
-- Reihenfolge: dieses Skript ausführen, dann die Webseite veröffentlicht
-- (admin-clients.js ruft beide Funktionen auf).

create or replace function public.admin_set_attendance(
  p_family_number integer,
  p_attendance text
)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_invite_id bigint;
begin
  if not public.is_admin_account() then
    raise exception 'not allowed';
  end if;

  if p_attendance not in ('ja', 'nein') then
    raise exception 'invalid attendance value: %', p_attendance;
  end if;

  if not exists (select 1 from clients c where c.nummer = p_family_number) then
    raise exception 'unknown family number: %', p_family_number;
  end if;

  select i.id into v_invite_id
  from invites i
  where i.family_number = p_family_number
    and i.created_at >= public.current_period_start()
  order by i.created_at desc
  limit 1;

  if v_invite_id is null then
    insert into invites (family_number, status)
    values (p_family_number, p_attendance);
  else
    update invites
    set status = p_attendance, updated_at = now()
    where id = v_invite_id;
  end if;

  insert into attendance (family_number, attendance)
  values (p_family_number, p_attendance);
end;
$$;

-- Die zuletzt gespeicherte Antwort jeder Familie in der aktuellen Periode
-- (wie get_print_list(), aber für alle Antworten, nicht nur die Zusagen).
create or replace function public.admin_attendance_status()
returns table (
  family_number integer,
  attendance text
)
language plpgsql
stable
security definer
set search_path = public, auth
as $$
begin
  if not public.is_admin_account() then
    raise exception 'not allowed';
  end if;

  return query
  select distinct on (a.family_number) a.family_number, a.attendance
  from attendance a
  where a.created_at >= public.current_period_start()
  order by a.family_number, a.created_at desc;
end;
$$;

-- Supabase vergibt EXECUTE auf neue Funktionen standardmäßig auch an anon;
-- beide Funktionen prüfen zusätzlich is_admin_account().
revoke all on function public.admin_set_attendance(integer, text) from public, anon;
grant execute on function public.admin_set_attendance(integer, text) to authenticated;

revoke all on function public.admin_attendance_status() from public, anon;
grant execute on function public.admin_attendance_status() to authenticated;

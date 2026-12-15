-- Migration: dieselbe E-Mail-Adresse darf bei mehreren Klienten stehen.
--
-- Bisher war "email" in "clients" eindeutig (clients_email_key). Das passt
-- nicht zur Praxis: Partner teilen sich oft ein Postfach, und für Klienten
-- ohne eigene Adresse trägt eine Betreuerin ihre eigene ein und bestätigt
-- für sie. Jede Familie bekommt weiterhin ihre eigene Mail mit eigenem Link
-- (eigener Token in "invites"), bei gleicher Adresse landen also mehrere
-- Mails im selben Postfach, je mit dem richtigen Namen.
--
-- Die Edge Functions und die Webseite setzen keine eindeutige Adresse
-- voraus; Eindeutig bleiben nummer, k_nr und ean.

drop index if exists public.clients_email_key;

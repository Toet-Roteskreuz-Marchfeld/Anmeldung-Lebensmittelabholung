// Empfängt die Webhooks von Resend (Zustellung, Bounce, Spam-Beschwerde, ...)
// und speichert sie in der Tabelle "email_events" (siehe
// supabase/sql/006-monitoring.sql). Eigenständig: verschickt nichts und
// berührt weder send-weekly-invites noch send-summary.
//
// Einrichtung:
//  - Function im Dashboard mit dem Namen "resend-webhook" anlegen und die
//    Option "Verify JWT" ausschalten. Resend kennt kein Supabase-JWT; die
//    Echtheit wird stattdessen über die Svix-Signatur geprüft (unten).
//  - Secret RESEND_WEBHOOK_SECRET setzen: das "Signing Secret" (whsec_...)
//    des Webhooks aus dem Resend-Dashboard.
//  - In Resend unter Webhooks einen Endpoint mit der URL
//    https://<projekt-ref>.supabase.co/functions/v1/resend-webhook anlegen
//    und die Ereignisse email.delivered, email.delivery_delayed,
//    email.bounced, email.complained und email.failed auswählen.
//
// SUPABASE_URL und SUPABASE_SERVICE_ROLE_KEY setzt Supabase automatisch.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

// Resend signiert mit Svix: HMAC-SHA256 über "<id>.<timestamp>.<body>", der
// Schlüssel ist das base64-dekodierte Secret ohne Präfix "whsec_".
const TOLERANCE_SECONDS = 5 * 60;

function base64ToBytes(value: string): Uint8Array {
  const bin = atob(value);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

// Vergleich in konstanter Zeit, damit die Signatur nicht per Laufzeit
// erraten werden kann.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function isValidSignature(req: Request, body: string): Promise<boolean> {
  const secret = Deno.env.get('RESEND_WEBHOOK_SECRET');
  const id = req.headers.get('svix-id');
  const timestamp = req.headers.get('svix-timestamp');
  const signatureHeader = req.headers.get('svix-signature');

  if (!secret || !id || !timestamp || !signatureHeader) {
    return false;
  }

  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    'raw',
    base64ToBytes(secret.replace(/^whsec_/, '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signed = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`)
  );
  const expected = bytesToBase64(new Uint8Array(signed));

  // Der Header kann mehrere Signaturen enthalten: "v1,<base64> v1,<base64>".
  return signatureHeader
    .split(' ')
    .map((part) => part.split(','))
    .some(([version, signature]) => version === 'v1' && safeEqual(signature ?? '', expected));
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('method not allowed', { status: 405 });
  }

  const body = await req.text();

  if (!(await isValidSignature(req, body))) {
    return new Response('invalid signature', { status: 401 });
  }

  let event: { type?: string; created_at?: string; data?: Record<string, unknown> };
  try {
    event = JSON.parse(body);
  } catch {
    return new Response('invalid json', { status: 400 });
  }

  const data = event.data ?? {};
  const to = data.to;

  const { error } = await supabase.from('email_events').upsert(
    {
      svix_id: req.headers.get('svix-id'),
      type: event.type ?? 'unknown',
      email_id: typeof data.email_id === 'string' ? data.email_id : null,
      recipient: Array.isArray(to) ? to.join(', ') : typeof to === 'string' ? to : null,
      subject: typeof data.subject === 'string' ? data.subject : null,
      data,
      occurred_at: event.created_at ?? null
    },
    { onConflict: 'svix_id', ignoreDuplicates: true }
  );

  if (error) {
    // 500: Resend wiederholt den Webhook später.
    console.error('Konnte das Ereignis nicht speichern:', error);
    return new Response('error', { status: 500 });
  }

  return new Response('ok');
});

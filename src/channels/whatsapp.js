// WhatsApp Cloud API.
//
// Inbound: Meta posts to /whatsapp, signed with the app secret. Outbound:
// a plain text message through the Graph API. There are no inline buttons
// here, so approvals are answered in words ("yes" / "no").

export function graphBase(env) {
  return (env.WHATSAPP_GRAPH_BASE || 'https://graph.facebook.com').replace(/\/+$/, '');
}

export function verifyTokenMatches(env, token) {
  const expected = String(env.WHATSAPP_VERIFY_TOKEN || '').trim();
  return Boolean(expected) && String(token || '').trim() === expected;
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// X-Hub-Signature-256: sha256=<hex hmac of the raw body, keyed with the app secret>
export async function signatureIsValid(env, rawBody, header) {
  const secret = env.WHATSAPP_APP_SECRET;
  if (!secret) return false;
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const expected = toHex(mac);
  const given = header.slice('sha256='.length).toLowerCase();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// Pull the text messages out of a webhook payload, ignoring statuses.
export function parseIncoming(body) {
  const out = [];
  const entries = (body && body.entry) || [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const message of value.messages || []) {
        const text = message.text && message.text.body ? message.text.body : '';
        out.push({
          id: message.from,
          text: String(text).trim(),
          messageId: message.id,
          type: message.type,
          timestamp: message.timestamp,
        });
      }
    }
  }
  return out;
}

export const whatsapp = {
  name: 'whatsapp',
  async send(env, to, text, extra = {}) {
    const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
    const token = env.WHATSAPP_TOKEN;
    if (!phoneNumberId || !token) throw new Error('whatsapp: missing WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_TOKEN');
    const res = await fetch(`${graphBase(env)}/v21.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body: String(text) },
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = data && data.error ? data.error.message : `http ${res.status}`;
      throw new Error(`whatsapp send failed: ${detail}`);
    }
    return data;
  },
};

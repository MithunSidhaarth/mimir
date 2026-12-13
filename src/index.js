// Cloudflare Worker entry point.
//
//   POST /telegram   <- Telegram webhook
//   GET  /whatsapp   <- Meta webhook verification handshake
//   POST /whatsapp   <- WhatsApp Cloud API webhook (signed)
//   GET  /health     <- liveness
//   scheduled()      <- cron: reminders + morning digest

import { handleUpdate, handleMessage, isAllowed } from './agent.js';
import { runDueReminders, maybeDigest, pruneInbound } from './scheduler.js';
import { modelName } from './model.js';
import { verifyTokenMatches, signatureIsValid, parseIncoming } from './channels/whatsapp.js';

function page(env, startedAt) {
  return {
    name: 'mimir',
    up: true,
    model: modelName(env),
    timezone: env.TIMEZONE || 'Asia/Kolkata',
    digest: String(env.DIGEST_ENABLED || 'true') === 'false' ? 'off' : (env.DIGEST_TIME || '07:30'),
    channels: ['telegram', 'whatsapp'],
    started_at: new Date(startedAt).toISOString(),
  };
}

async function handleWhatsApp(env, body) {
  const messages = parseIncoming(body);
  for (const message of messages) {
    // The signature proves the request came from Meta, not who sent the message.
    // Drop anyone who is not the owner before a single row is written.
    if (!(await isAllowed(env, 'whatsapp', message.id))) continue;
    if (message.messageId) {
      try {
        await env.DB.prepare('INSERT INTO inbound_ids (id, created_at) VALUES (?, ?)')
          .bind(message.messageId, Date.now())
          .run();
      } catch {
        continue; // already handled: Meta redelivered it
      }
    }
    if (message.type && message.type !== 'text') {
      await handleMessage(env, {
        channel: 'whatsapp',
        id: message.id,
        text: 'I can only read text for now.',
      });
      continue;
    }
    await handleMessage(env, { channel: 'whatsapp', id: message.id, text: message.text });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return Response.json(page(env, Date.now()));
    }

    if (url.pathname === '/telegram' && request.method === 'POST') {
      const expected = env.TELEGRAM_WEBHOOK_SECRET;
      const got = request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!expected || got !== expected) {
        return new Response('forbidden', { status: 403 });
      }
      let update = null;
      try {
        update = await request.json();
      } catch {
        return new Response('bad json', { status: 400 });
      }
      // Answer Telegram straight away; the thinking happens in the background.
      ctx.waitUntil(
        handleUpdate(env, update).catch((err) => {
          console.error('telegram update failed', err && err.stack ? err.stack : err);
        }),
      );
      return new Response('ok');
    }

    if (url.pathname === '/whatsapp' && request.method === 'GET') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge') || '';
      if (mode === 'subscribe' && verifyTokenMatches(env, token)) {
        return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response('forbidden', { status: 403 });
    }

    if (url.pathname === '/whatsapp' && request.method === 'POST') {
      const raw = await request.text();
      const signature = request.headers.get('x-hub-signature-256') || '';
      if (!(await signatureIsValid(env, raw, signature))) {
        return new Response('forbidden', { status: 403 });
      }
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        return new Response('bad json', { status: 400 });
      }
      ctx.waitUntil(
        handleWhatsApp(env, body).catch((err) => {
          console.error('whatsapp update failed', err && err.stack ? err.stack : err);
        }),
      );
      return new Response('ok');
    }

    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const reminders = await runDueReminders(env);
          if (reminders) console.log('sent reminders', reminders);
          const digest = await maybeDigest(env);
          if (digest) console.log('digest sent');
          await pruneInbound(env);
        } catch (err) {
          console.error('cron failed', err && err.stack ? err.stack : err);
        }
      })(),
    );
  },
};

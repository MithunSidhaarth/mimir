// Cloudflare Worker entry point.
//
//   POST /telegram  <- Telegram webhook
//   GET  /health    <- liveness, also what an uptime check would ping
//   GET  /          <- one line about the bot
//   scheduled()     <- cron: reminders + morning digest

import { handleUpdate } from './agent.js';
import { runDueReminders, maybeDigest } from './scheduler.js';
import { modelName } from './model.js';

function page(env, startedAt) {
  return {
    name: 'mimir',
    up: true,
    model: modelName(env),
    timezone: env.TIMEZONE || 'Asia/Kolkata',
    digest: String(env.DIGEST_ENABLED || 'true') === 'false' ? 'off' : (env.DIGEST_TIME || '07:30'),
    started_at: new Date(startedAt).toISOString(),
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return Response.json(page(env, Date.now()));
    }

    if (request.method === 'POST' && url.pathname === '/telegram') {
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
          console.error('update failed', err && err.stack ? err.stack : err);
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
        } catch (err) {
          console.error('cron failed', err && err.stack ? err.stack : err);
        }
      })(),
    );
  },
};

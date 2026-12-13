// Offline test run: no Cloudflare account, no API key, no network.
//
//   npm test
//
// Three fakes stand in for the platform:
//   - a D1 binding backed by node:sqlite, running the real schema.sql
//   - a Workers AI binding that replays scripted model responses
//   - a local HTTP server that speaks enough of the Telegram Bot API
// Everything else (the agent loop, tools, approval gate, cron) is the real code.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { parseWhen, zonedToUtc, humanTime } from '../src/time.js';
import { chunk } from '../src/channels/telegram.js';

const schema = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const realFetch = globalThis.fetch;

function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  return {
    prepare(sql) {
      let params = [];
      const api = {
        bind(...args) {
          params = args;
          return api;
        },
        async all() {
          const rows = db.prepare(sql).all(...params).map((r) => ({ ...r }));
          return { results: rows, success: true, meta: {} };
        },
        async first(column) {
          const row = db.prepare(sql).get(...params);
          if (!row) return null;
          const out = { ...row };
          return column ? out[column] : out;
        },
        async run() {
          const info = db.prepare(sql).run(...params);
          return {
            success: true,
            meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
          };
        },
      };
      return api;
    },
    async batch(statements) {
      const out = [];
      for (const statement of statements) out.push(await statement.run());
      return out;
    },
    _raw: db,
  };
}

function makeAI(script) {
  const calls = [];
  return {
    calls,
    async run(model, params) {
      calls.push(params);
      const next = script.shift();
      if (!next) throw new Error('ran out of scripted model responses');
      return typeof next === 'function' ? next(params) : next;
    },
  };
}

function startTelegram() {
  const state = { calls: [], messageId: 100 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => {
      body += part;
    });
    req.on('end', () => {
      const isGraph = req.url.startsWith('/v21.0/');
      const method = isGraph ? 'whatsappSend' : req.url.split('/').pop();
      let payload = {};
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        payload = { raw: body };
      }
      state.calls.push({ method, payload, path: req.url });
      state.messageId += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: state.messageId, message_thread_id: null } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        calls: state.calls,
        sent: () => state.calls.filter((c) => c.method === 'sendMessage').map((c) => c.payload.text),
        waSent: () => state.calls.filter((c) => c.method === 'whatsappSend').map((c) => c.payload.text.body),
        last: () => state.calls[state.calls.length - 1],
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function fakeUpstream() {
  let hooks = 0;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const json = (obj) =>
      new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('geocoding-api.open-meteo.com')) {
      return json({ results: [{ name: 'Bengaluru', admin1: 'Karnataka', country: 'India', latitude: 12.97, longitude: 77.59 }] });
    }
    if (url.includes('api.open-meteo.com')) {
      return json({
        current: { temperature_2m: 21.4, apparent_temperature: 22.1, relative_humidity_2m: 78, precipitation: 0, weather_code: 3 },
        daily: {
          temperature_2m_max: [28.2, 27.4],
          temperature_2m_min: [18.1, 17.6],
          precipitation_probability_max: [40, 20],
          weather_code: [3, 61],
        },
      });
    }
    if (url.includes('news.google.com')) {
      return new Response(
        '<rss><channel>' +
          '<item><title>Test headline one</title><link>https://example.test/1</link><pubDate>Sat, 13 Dec 2026 02:00:00 GMT</pubDate><source>Test Wire</source></item>' +
          '<item><title>Test headline two</title><link>https://example.test/2</link><pubDate>Sat, 13 Dec 2026 01:00:00 GMT</pubDate><source>Test Wire</source></item>' +
          '</channel></rss>',
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    if (url.includes('example.test/hook')) {
      hooks += 1;
      return json({ received: true });
    }
    if (url.includes('127.0.0.1')) return realFetch(input, init);
    throw new Error(`unexpected outbound fetch: ${url}`);
  };
  return { hooks: () => hooks };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function makeEnv(telegram, ai, extra = {}) {
  return {
    AI: ai,
    DB: makeD1(),
    TELEGRAM_BOT_TOKEN: '123456:TEST',
    TELEGRAM_API_BASE: `http://127.0.0.1:${telegram.port}`,
    TELEGRAM_WEBHOOK_SECRET: 'secret-token',
    OWNER_CHAT_ID: '',
    TIMEZONE: 'Asia/Kolkata',
    MODEL: '@cf/test/model',
    DIGEST_ENABLED: 'true',
    DIGEST_TIME: '07:30',
    DIGEST_CITY: 'Bengaluru',
    MAX_HISTORY: '14',
    APPROVAL_TTL_MINUTES: '30',
    WHATSAPP_VERIFY_TOKEN: 'verify-me',
    WHATSAPP_APP_SECRET: 'app-secret',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_TOKEN: 'wa-test-token',
    WHATSAPP_OWNER: '',
    WHATSAPP_GRAPH_BASE: `http://127.0.0.1:${telegram.port}`,
    ...extra,
  };
}

async function deliver(env, update) {
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p), passThroughOnException() {} };
  const request = new Request('https://mimir.test/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET },
    body: JSON.stringify(update),
  });
  const response = await worker.fetch(request, env, ctx);
  await Promise.all(pending);
  return response;
}

function waPayload(from, text, id = `wamid.${Math.random().toString(36).slice(2)}`) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'WABA',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550001111', phone_number_id: '1234567890' },
          messages: [{ from, id, timestamp: '1765000000', type: 'text', text: { body: text } }],
        },
      }],
    }],
  };
}

async function deliverWhatsApp(env, body, { sign = true } = {}) {
  const raw = JSON.stringify(body);
  const headers = { 'content-type': 'application/json' };
  if (sign) {
    const mac = crypto.createHmac('sha256', env.WHATSAPP_APP_SECRET).update(raw).digest('hex');
    headers['x-hub-signature-256'] = `sha256=${mac}`;
  } else {
    headers['x-hub-signature-256'] = 'sha256=deadbeef';
  }
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p), passThroughOnException() {} };
  const response = await worker.fetch(
    new Request('https://mimir.test/whatsapp', { method: 'POST', headers, body: raw }),
    env,
    ctx,
  );
  await Promise.all(pending);
  return response;
}

async function tick(env) {
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  await worker.scheduled({ cron: '*/5 * * * *' }, env, ctx);
  await Promise.all(pending);
}

const text = (body) => ({ message: { chat: { id: 42 }, from: { id: 42 }, text: body } });

// ---------------------------------------------------------------- tests

test('time parser understands the ways people say "when"', () => {
  const tz = 'Asia/Kolkata';
  const now = zonedToUtc(2026, 12, 13, 10, 0, tz);
  assert.equal(parseWhen('in 20m', now, tz), now + 20 * 60000);
  assert.equal(parseWhen('in 2 hours', now, tz), now + 2 * 3600000);
  assert.equal(parseWhen('tomorrow 9am', now, tz), zonedToUtc(2026, 12, 14, 9, 0, tz));
  assert.equal(parseWhen('9pm', now, tz), zonedToUtc(2026, 12, 13, 21, 0, tz));
  // a time that already passed rolls to tomorrow
  assert.equal(parseWhen('8am', now, tz), zonedToUtc(2026, 12, 14, 8, 0, tz));
  assert.equal(parseWhen('2026-12-20 07:15', now, tz), zonedToUtc(2026, 12, 20, 7, 15, tz));
  assert.equal(parseWhen('sometime soon', now, tz), null);
});

test('long replies are split under the Telegram limit', () => {
  const parts = chunk('a'.repeat(9000));
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= 3800));
});

test('health endpoint answers', async () => {
  const response = await worker.fetch(new Request('https://mimir.test/health'), makeEnv({ port: 1 }, makeAI([])), {
    waitUntil() {},
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.name, 'mimir');
});

test('a webhook without the right secret is refused', async () => {
  const env = makeEnv({ port: 1 }, makeAI([]));
  const request = new Request('https://mimir.test/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' },
    body: JSON.stringify(text('hello')),
  });
  const response = await worker.fetch(request, env, { waitUntil() {} });
  assert.equal(response.status, 403);
});

test('a plain message gets a plain answer and is remembered', async () => {
  const telegram = await startTelegram();
  const ai = makeAI([{ response: 'Evening. What do you need?' }]);
  const env = makeEnv(telegram, ai);
  await deliver(env, text('hey'));
  assert.deepEqual(telegram.sent(), ['Evening. What do you need?']);
  const stored = await env.DB.prepare('SELECT role, content FROM messages ORDER BY id').all();
  assert.deepEqual(stored.results.map((r) => r.role), ['user', 'assistant']);
  assert.equal(ai.calls[0].messages[0].role, 'system');
  assert.ok(Array.isArray(ai.calls[0].tools) && ai.calls[0].tools.length >= 10);
  await telegram.close();
});

test('/start claims the bot and greets', async () => {
  const telegram = await startTelegram();
  const env = makeEnv(telegram, makeAI([]));
  await deliver(env, text('/start'));
  assert.match(telegram.sent()[0], /Online/);
  const owner = await env.DB.prepare("SELECT value FROM settings WHERE key = 'owner_chat_id'").first();
  assert.equal(owner.value, '42');
  await telegram.close();
});

test('a second chat cannot take over the bot', async () => {
  const telegram = await startTelegram();
  const env = makeEnv(telegram, makeAI([]), { OWNER_CHAT_ID: '42' });
  await deliver(env, { message: { chat: { id: 999 }, from: { id: 999 }, text: 'hi' } });
  assert.equal(telegram.sent().length, 0, 'a stranger gets nothing at all');
  await telegram.close();
});

test('a tool call is executed and fed back to the model', async () => {
  const telegram = await startTelegram();
  const ai = makeAI([
    { response: '', tool_calls: [{ name: 'remember', arguments: { body: 'Semester exam starts 5 January', tags: 'college' } }] },
    { response: 'Noted, 5 January.' },
  ]);
  const env = makeEnv(telegram, ai);
  await deliver(env, text('remember my exam starts 5 jan'));
  assert.deepEqual(telegram.sent(), ['Noted, 5 January.']);
  const note = await env.DB.prepare('SELECT body, tags FROM notes').first();
  assert.equal(note.body, 'Semester exam starts 5 January');
  const secondCall = ai.calls[1].messages;
  const toolMessage = secondCall.find((m) => m.role === 'tool');
  assert.ok(toolMessage, 'tool result went back to the model');
  assert.match(toolMessage.content, /saved/);
  await telegram.close();
});

test('a reminder can be scheduled and then fires on the cron', async () => {
  const telegram = await startTelegram();
  const ai = makeAI([
    { response: '', tool_calls: [{ name: 'remind', arguments: { body: 'Call home', when: 'in 30m' } }] },
    { response: 'Will do, in 30 minutes.' },
  ]);
  const env = makeEnv(telegram, ai);
  await deliver(env, text('remind me to call home in 30m'));
  const row = await env.DB.prepare('SELECT id, body, due_at FROM reminders').first();
  assert.equal(row.body, 'Call home');
  assert.ok(row.due_at > Date.now());

  // pull the due date into the past, then let the cron run
  await env.DB.prepare('UPDATE reminders SET due_at = ? WHERE id = ?').bind(Date.now() - 1000, row.id).run();
  telegram.calls.length = 0;
  await tick(env);
  assert.deepEqual(telegram.sent(), ['Reminder: Call home']);
  const after = await env.DB.prepare('SELECT status FROM reminders WHERE id = ?').bind(row.id).first();
  assert.equal(after.status, 'sent');
  await telegram.close();
});

test('a side effect waits for approval, and Deny really does nothing', async () => {
  const telegram = await startTelegram();
  const upstream = fakeUpstream();
  const ai = makeAI([
    {
      response: 'That sends a webhook, so confirm first.',
      tool_calls: [{ name: 'post_json', arguments: { url: 'https://example.test/hook', body: '{"ping":true}' } }],
    },
  ]);
  const env = makeEnv(telegram, ai);
  await deliver(env, text('post a ping to my webhook'));

  const card = telegram.calls.find((c) => c.method === 'sendMessage' && c.payload.reply_markup);
  assert.ok(card, 'approval card was sent');
  assert.equal(card.payload.reply_markup.inline_keyboard[0].length, 2);
  assert.equal(upstream.hooks(), 0, 'nothing was sent before approval');

  const actionId = card.payload.reply_markup.inline_keyboard[0][1].callback_data.split(':')[1];
  const pending = await env.DB.prepare('SELECT status FROM pending_actions WHERE id = ?').bind(actionId).first();
  assert.equal(pending.status, 'pending');

  await deliver(env, {
    callback_query: { id: 'cb1', data: `no:${actionId}`, message: { chat: { id: 42 }, message_id: 7 } },
  });
  assert.equal(upstream.hooks(), 0, 'denied, so still nothing sent');
  const denied = await env.DB.prepare('SELECT status FROM pending_actions WHERE id = ?').bind(actionId).first();
  assert.equal(denied.status, 'denied');
  const edit = telegram.calls.find((c) => c.method === 'editMessageText');
  assert.match(edit.payload.text, /Denied/);
  await telegram.close();
});

test('Approve runs the side effect exactly once', async () => {
  const telegram = await startTelegram();
  const upstream = fakeUpstream();
  const ai = makeAI([
    { response: '', tool_calls: [{ name: 'post_json', arguments: { url: 'https://example.test/hook', body: '{"ping":true}' } }] },
  ]);
  const env = makeEnv(telegram, ai);
  await deliver(env, text('post a ping to my webhook'));
  const card = telegram.calls.find((c) => c.method === 'sendMessage' && c.payload.reply_markup);
  const actionId = card.payload.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1];

  await deliver(env, {
    callback_query: { id: 'cb2', data: `ap:${actionId}`, message: { chat: { id: 42 }, message_id: 8 } },
  });
  assert.equal(upstream.hooks(), 1);
  const approved = await env.DB.prepare('SELECT status FROM pending_actions WHERE id = ?').bind(actionId).first();
  assert.equal(approved.status, 'approved');

  // tapping again does nothing
  await deliver(env, {
    callback_query: { id: 'cb3', data: `ap:${actionId}`, message: { chat: { id: 42 }, message_id: 8 } },
  });
  assert.equal(upstream.hooks(), 1, 'second tap is ignored');
  await telegram.close();
});

test('an expired approval does not run', async () => {
  const telegram = await startTelegram();
  const upstream = fakeUpstream();
  const ai = makeAI([
    { response: '', tool_calls: [{ name: 'post_json', arguments: { url: 'https://example.test/hook', body: '{}' } }] },
  ]);
  const env = makeEnv(telegram, ai);
  await deliver(env, text('post it'));
  const card = telegram.calls.find((c) => c.method === 'sendMessage' && c.payload.reply_markup);
  const actionId = card.payload.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1];
  await env.DB.prepare('UPDATE pending_actions SET expires_at = ? WHERE id = ?').bind(Date.now() - 1000, actionId).run();
  await deliver(env, {
    callback_query: { id: 'cb4', data: `ap:${actionId}`, message: { chat: { id: 42 }, message_id: 9 } },
  });
  assert.equal(upstream.hooks(), 0);
  const row = await env.DB.prepare('SELECT status FROM pending_actions WHERE id = ?').bind(actionId).first();
  assert.equal(row.status, 'expired');
  await telegram.close();
});

test('the morning digest goes out once and includes weather and headlines', async () => {
  const telegram = await startTelegram();
  fakeUpstream();
  const tz = 'Asia/Kolkata';
  const now = Date.now();
  const localTime = humanTime(now, tz); // "Sat 13 Dec 2026, 02:20"
  const clock = localTime.split(', ')[1];
  const ai = makeAI([
    { response: 'Morning. 21C and overcast in Bengaluru, 40% chance of rain later. Nothing due today.' },
    { response: 'duplicate digest, should not happen' },
  ]);
  const env = makeEnv(telegram, ai, { DIGEST_TIME: clock, OWNER_CHAT_ID: '42' });
  await tick(env);
  assert.equal(telegram.sent().length, 1);
  assert.match(telegram.sent()[0], /Morning\./);
  assert.match(telegram.sent()[0], /Bengaluru/);

  await tick(env);
  assert.equal(telegram.sent().length, 1, 'second cron in the same window is silent');
  await telegram.close();
});

test('the digest falls back to a template when the model is down', async () => {
  const telegram = await startTelegram();
  fakeUpstream();
  const tz = 'Asia/Kolkata';
  const clock = humanTime(Date.now(), tz).split(', ')[1];
  const ai = makeAI([() => { throw new Error('workers ai quota exceeded'); }]);
  const env = makeEnv(telegram, ai, { DIGEST_TIME: clock, OWNER_CHAT_ID: '42' });
  await tick(env);
  assert.equal(telegram.sent().length, 1);
  assert.match(telegram.sent()[0], /Bengaluru/);
  assert.match(telegram.sent()[0], /Test headline one/);
  await telegram.close();
});

test('/status reports usage without calling the model', async () => {
  const telegram = await startTelegram();
  const ai = makeAI([]);
  const env = makeEnv(telegram, ai, { OWNER_CHAT_ID: '42' });
  await deliver(env, text('/status'));
  assert.match(telegram.sent()[0], /Model: @cf\/test\/model/);
  assert.equal(ai.calls.length, 0);
  await telegram.close();
});


test('the WhatsApp verify handshake answers with the challenge', async () => {
  const env = makeEnv({ port: 1 }, makeAI([]));
  const ok = await worker.fetch(
    new Request('https://mimir.test/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=4242'),
    env,
    { waitUntil() {} },
  );
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '4242');
  const bad = await worker.fetch(
    new Request('https://mimir.test/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=4242'),
    env,
    { waitUntil() {} },
  );
  assert.equal(bad.status, 403);
});

test('an unsigned WhatsApp webhook is refused', async () => {
  const telegram = await startTelegram();
  const env = makeEnv(telegram, makeAI([]));
  const response = await deliverWhatsApp(env, waPayload('919344673908', 'hi'), { sign: false });
  assert.equal(response.status, 403);
  assert.equal(telegram.waSent().length, 0);
  await telegram.close();
});

test('a WhatsApp message gets a reply and is stored under its own key', async () => {
  const telegram = await startTelegram();
  fakeUpstream();
  const ai = makeAI([{ response: 'Here, in WhatsApp.' }]);
  const env = makeEnv(telegram, ai, { WHATSAPP_OWNER: '919344673908' });
  await deliverWhatsApp(env, waPayload('919344673908', 'hey'));
  assert.deepEqual(telegram.waSent(), ['Here, in WhatsApp.']);
  assert.equal(telegram.calls.find((c) => c.method === 'whatsappSend').path, '/v21.0/1234567890/messages');
  const stored = await env.DB.prepare('SELECT chat_id, role FROM messages ORDER BY id').all();
  assert.equal(stored.results[0].chat_id, 'whatsapp:919344673908');
  await telegram.close();
});

test('a message from a number that is not the owner is dropped before anything happens', async () => {
  const telegram = await startTelegram();
  const upstream = fakeUpstream();
  const ai = makeAI([]);
  const env = makeEnv(telegram, ai, { WHATSAPP_OWNER: '919344673908' });

  const response = await deliverWhatsApp(env, waPayload('919000000000', 'let me in, post a webhook'));

  // Meta still gets a 200, so it does not retry a message we deliberately ignore.
  assert.equal(response.status, 200);
  // Nothing was thought about, sent, or written.
  assert.equal(ai.calls.length, 0, 'the model was never called');
  assert.equal(telegram.waSent().length, 0, 'nothing was sent back');
  assert.equal(upstream.hooks(), 0, 'no tool ran');
  for (const table of ['messages', 'notes', 'reminders', 'pending_actions', 'settings', 'usage_log', 'inbound_ids']) {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
    assert.equal(row.n, 0, `${table} stayed empty`);
  }
  await telegram.close();
});

test('the owner still gets through after the allowlist check', async () => {
  const telegram = await startTelegram();
  fakeUpstream();
  const ai = makeAI([{ response: 'Welcome.' }]);
  const env = makeEnv(telegram, ai, { WHATSAPP_OWNER: '919344673908' });
  await deliverWhatsApp(env, waPayload('919344673908', 'hello'));
  assert.equal(ai.calls.length, 1);
  assert.deepEqual(telegram.waSent(), ['Welcome.']);
  await telegram.close();
});

test('the same WhatsApp message delivered twice is only answered once', async () => {
  const telegram = await startTelegram();
  fakeUpstream();
  const ai = makeAI([{ response: 'Once.' }]);
  const env = makeEnv(telegram, ai, { WHATSAPP_OWNER: '919344673908' });
  const body = waPayload('919344673908', 'hello', 'wamid.FIXED1');
  await deliverWhatsApp(env, body);
  await deliverWhatsApp(env, body);
  assert.equal(telegram.waSent().length, 1);
  await telegram.close();
});

test('on WhatsApp an approval is answered in words', async () => {
  const telegram = await startTelegram();
  const upstream = fakeUpstream();
  const ai = makeAI([
    { response: '', tool_calls: [{ name: 'post_json', arguments: { url: 'https://example.test/hook', body: '{"ping":1}' } }] },
    { response: 'Done, sent it.' },
  ]);
  const env = makeEnv(telegram, ai, { WHATSAPP_OWNER: '919344673908' });
  await deliverWhatsApp(env, waPayload('919344673908', 'post the ping'));
  const card = telegram.waSent().find((t) => /Reply YES/.test(t));
  assert.ok(card, 'asked for confirmation in words');
  assert.equal(upstream.hooks(), 0);

  await deliverWhatsApp(env, waPayload('919344673908', 'yes'));
  assert.equal(upstream.hooks(), 1);
  const row = await env.DB.prepare('SELECT status FROM pending_actions').first();
  assert.equal(row.status, 'approved');
  await telegram.close();
});

test('on WhatsApp a no leaves the action unrun', async () => {
  const telegram = await startTelegram();
  const upstream = fakeUpstream();
  const ai = makeAI([
    { response: '', tool_calls: [{ name: 'post_json', arguments: { url: 'https://example.test/hook', body: '{}' } }] },
  ]);
  const env = makeEnv(telegram, ai, { WHATSAPP_OWNER: '919344673908' });
  await deliverWhatsApp(env, waPayload('919344673908', 'post the ping'));
  await deliverWhatsApp(env, waPayload('919344673908', 'no'));
  assert.equal(upstream.hooks(), 0);
  const row = await env.DB.prepare('SELECT status FROM pending_actions').first();
  assert.equal(row.status, 'denied');
  await telegram.close();
});

// ---------------------------------------------------------------- runner

let failures = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`ok   ${t.name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${t.name}`);
    console.log(`     ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n     ') : err}`);
  }
}
console.log(`\n${tests.length - failures}/${tests.length} passing`);
process.exit(failures ? 1 : 0);

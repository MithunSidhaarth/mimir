// Cron work: fire due reminders, send the morning digest once a day.

import * as db from './db.js';
import { sendTo, chatKey } from './channels/index.js';
import { complete, modelName } from './model.js';
import { humanTime, dayKey, minutesOfDay, weekday } from './time.js';
import { ownerChatId } from './agent.js';
import { weather } from './tools/weather.js';
import { news } from './tools/news.js';

const DIGEST_WINDOW_MINUTES = 25;

export async function runDueReminders(env) {
  const now = Date.now();
  const rows = await db.dueReminders(env, now);
  let sent = 0;
  for (const row of rows) {
    try {
      await sendTo(env, row.chat_id, `Reminder: ${row.body}`);
      await db.closeReminder(env, row.id, 'sent');
      sent += 1;
    } catch (err) {
      console.error('reminder send failed', row.id, err && err.message);
    }
  }
  return sent;
}

// Where proactive messages go: whichever channel he last spoke on.
export async function notifyTarget(env) {
  const stored = await db.getSetting(env, 'notify_target', '');
  if (stored) return stored;
  const owner = await ownerChatId(env);
  return owner ? chatKey('telegram', owner) : null;
}

export async function pruneInbound(env) {
  await db.pruneInbound(env, Date.now() - 7 * 86400000).catch(() => {});
}

export async function maybeDigest(env) {
  if (String(env.DIGEST_ENABLED || 'true').toLowerCase() === 'false') return false;
  const tz = env.TIMEZONE || 'Asia/Kolkata';
  const [hours, minutes] = String(env.DIGEST_TIME || '07:30').split(':').map(Number);
  const targetMinute = (Number(hours) || 0) * 60 + (Number(minutes) || 0);
  const now = Date.now();
  const local = minutesOfDay(now, tz);
  if (local < targetMinute || local > targetMinute + DIGEST_WINDOW_MINUTES) return false;

  const target = await notifyTarget(env);
  if (!target) return false;

  const today = dayKey(now, tz);
  const key = `digest:${target}`;
  const last = await db.getSetting(env, key, '');
  if (last === today) return false;

  await db.setSetting(env, key, today);
  await sendDigest(env, target, { reason: 'scheduled' });
  return true;
}

async function safely(fn, fallback = null) {
  try {
    return await fn();
  } catch (err) {
    console.error('digest step failed', err && err.message);
    return fallback;
  }
}

export async function sendDigest(env, chatKeyTarget, opts = {}) {
  const tz = env.TIMEZONE || 'Asia/Kolkata';
  const now = Date.now();
  const ctx = {
    env,
    key: chatKeyTarget,
    chatId: chatKeyTarget,
    now,
    timeZone: tz,
    city: env.DIGEST_CITY || 'Bengaluru',
    model: modelName(env),
    dateKey: dayKey(now, tz),
  };

  const [forecast, headlines, reminders, notes] = await Promise.all([
    safely(() => weather.run({ city: ctx.city }, ctx)),
    safely(() => news.run({ limit: 3 }, ctx)),
    safely(() => db.pendingReminders(env, chatKeyTarget, 5), []),
    safely(() => db.listNotes(env, chatKeyTarget, 4), []),
  ]);

  const data = {
    date: humanTime(now, tz),
    weekday: weekday(now, tz),
    weather: forecast,
    reminders: (reminders || []).map((r) => ({ body: r.body, due: humanTime(r.due_at, tz) })),
    notes: (notes || []).map((n) => n.body),
    headlines: headlines && headlines.items ? headlines.items.map((i) => i.title) : [],
  };

  let text = '';
  try {
    const resp = await complete(env, {
      messages: [
        {
          role: 'system',
          content:
            'You write a short morning briefing for one person. Plain text, no markdown, under 90 words. ' +
            'Lead with the weather, then anything due today, then one or two headlines if they matter. ' +
            'If a field is null or empty, leave that part out. Never invent data that is not in the JSON.',
        },
        { role: 'user', content: JSON.stringify(data) },
      ],
      system: 'You write a short morning briefing. Plain text, no markdown, under 90 words.',
      temperature: 0.3,
      maxTokens: 220,
    });
    await db.logUsage(env, ctx.dateKey, resp.model, resp.inTokens, resp.outTokens);
    text = resp.text;
  } catch (err) {
    console.error('digest model failed', err && err.message);
  }

  if (!text) text = fallbackDigest(data);
  await sendTo(env, chatKeyTarget, `Morning.\n\n${text}`);
  return text;
}

function fallbackDigest(data) {
  const lines = [`${data.weekday}, ${data.date.split(',')[0]}`];
  const w = data.weather;
  if (w && w.now) {
    lines.push(
      `${w.place}: ${w.now.temp_c}C now, ${w.today.conditions}, high ${w.today.high_c}C, ` +
        `${w.today.rain_chance == null ? 'no rain data' : `${w.today.rain_chance}% chance of rain`}.`,
    );
  }
  if (data.reminders.length) {
    lines.push('Due:');
    for (const r of data.reminders) lines.push(`- ${r.body} (${r.due})`);
  }
  if (data.headlines.length) {
    lines.push('Headlines:');
    for (const h of data.headlines) lines.push(`- ${h}`);
  }
  return lines.join('\n');
}

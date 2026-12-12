// The conversation loop: build context, call the model, run tools, gate side effects.

import { complete, modelName } from './model.js';
import { toolSpecs, findTool } from './tools/index.js';
import { send, edit, typing, answerCallback, setCommands } from './telegram.js';
import { humanTime, weekday, dayKey } from './time.js';
import * as db from './db.js';

const MAX_ROUNDS = 4;
const HISTORY_DEFAULT = 14;

function config(env) {
  return {
    timeZone: env.TIMEZONE || 'Asia/Kolkata',
    city: env.DIGEST_CITY || 'Bengaluru',
    history: Math.min(Math.max(Number(env.MAX_HISTORY) || HISTORY_DEFAULT, 2), 40),
    approvalTtlMinutes: Math.min(Math.max(Number(env.APPROVAL_TTL_MINUTES) || 30, 1), 240),
  };
}

export async function ownerChatId(env) {
  const fromEnv = env.OWNER_CHAT_ID ? String(env.OWNER_CHAT_ID).trim() : '';
  if (fromEnv) return Number(fromEnv);
  const stored = await db.getSetting(env, 'owner_chat_id', '');
  return stored ? Number(stored) : null;
}

async function claimOwner(env, chatId) {
  const current = await ownerChatId(env);
  if (current) return current === chatId ? chatId : null;
  await db.setSetting(env, 'owner_chat_id', chatId);
  return chatId;
}

function buildSystemPrompt(env, ctx, notes) {
  const cfg = config(env);
  const lines = [
    `You are Mimir, ${env.OWNER_NAME || 'Mithun'}'s personal assistant. You run on his own Cloudflare Worker and you only talk to him, in Telegram.`,
    '',
    `Right now it is ${humanTime(ctx.now, cfg.timeZone)} (${weekday(ctx.now, cfg.timeZone)}), timezone ${cfg.timeZone}.`,
    '',
    'How to answer:',
    '- Short and concrete. Two or three sentences unless he asks for detail.',
    '- Plain text. No markdown headers, no tables, no bold. Line breaks are fine.',
    '- Never invent facts, prices, dates, news or links. Call a tool when you need current information. If a tool fails, say plainly that it failed.',
    '- When you use a tool, answer from its output and mention where it came from if it matters.',
    '',
    'Tools:',
    '- remember: save anything durable he tells you (a deadline, a preference, a person, a project). Do it without asking.',
    '- remind: schedule a reminder when he says "remind me", or when a deadline matters.',
    '- post_json and wipe_memory change something outside this chat. They always need his tap first, so just call them and let the bot ask.',
    '',
    'His timezone is Asia/Kolkata, so "today" and "tomorrow" mean his local time.',
  ];
  if (notes && notes.length) {
    lines.push('', 'Things you have saved about him:');
    for (const n of notes.slice(0, 15)) lines.push(`- ${n.body}`);
  }
  return lines.join('\n');
}

async function runTool(tool, args, ctx) {
  try {
    const out = await tool.run(args || {}, ctx);
    return JSON.stringify(out);
  } catch (err) {
    return JSON.stringify({ error: String((err && err.message) || err) });
  }
}

async function askApproval(env, ctx, tool, args) {
  const cfg = config(env);
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  const summary = tool.summarise ? tool.summarise(args || {}) : `${tool.name} with ${JSON.stringify(args)}`;
  await db.createPending(env, {
    id,
    chatId: ctx.chatId,
    tool: tool.name,
    args: args || {},
    summary,
    createdAt: ctx.now,
    expiresAt: ctx.now + cfg.approvalTtlMinutes * 60000,
  });
  await send(
    env,
    ctx.chatId,
    `Before I do this, your call:\n\n${summary}\n\nExpires in ${cfg.approvalTtlMinutes} minutes.`,
    {
      reply_markup: {
        inline_keyboard: [[
          { text: 'Approve', callback_data: `ap:${id}` },
          { text: 'Deny', callback_data: `no:${id}` },
        ]],
      },
    },
  );
}

export async function handleMessage(env, msg) {
  const chatId = msg.chat && msg.chat.id;
  const text = (msg.text || '').trim();
  if (!chatId || !text) return;

  const owner = await claimOwner(env, chatId);
  if (owner !== chatId) {
    await send(env, chatId, 'This bot belongs to one person. Ask him for his own.');
    return;
  }

  const cfg = config(env);
  const now = Date.now();
  const ctx = {
    env,
    chatId,
    now,
    timeZone: cfg.timeZone,
    city: cfg.city,
    model: modelName(env),
    dateKey: dayKey(now, cfg.timeZone),
  };

  if (text.startsWith('/')) {
    await handleCommand(env, ctx, text);
    return;
  }

  await typing(env, chatId);
  await db.addMessage(env, chatId, 'user', text);

  const notes = await db.listNotes(env, chatId, 15);
  const system = buildSystemPrompt(env, ctx, notes);
  const history = await db.recentMessages(env, chatId, cfg.history);
  const messages = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: text },
  ];

  let reply = '';
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    let resp;
    try {
      resp = await complete(env, {
        messages: [{ role: 'system', content: system }, ...messages],
        tools: toolSpecs(),
        system,
        temperature: 0.4,
        maxTokens: 700,
      });
    } catch (err) {
      await send(env, chatId, `My model call failed: ${(err && err.message) || err}`);
      return;
    }
    await db.logUsage(env, ctx.dateKey, resp.model, resp.inTokens, resp.outTokens);

    if (!resp.toolCalls.length) {
      reply = resp.text || '';
      break;
    }

    messages.push({ role: 'assistant', content: resp.text || '', toolCalls: resp.toolCalls });

    for (const call of resp.toolCalls) {
      const tool = findTool(call.name);
      if (!tool) {
        messages.push({ role: 'tool', name: call.name, content: JSON.stringify({ error: 'unknown tool' }) });
        continue;
      }
      if (tool.needsApproval) {
        if (resp.text) await send(env, chatId, resp.text);
        await askApproval(env, ctx, tool, call.args);
        if (resp.text) await db.addMessage(env, chatId, 'assistant', resp.text);
        await db.trimMessages(env, chatId, 200);
        return;
      }
      const out = await runTool(tool, call.args, ctx);
      messages.push({ role: 'tool', name: call.name, content: out });
    }
  }

  if (!reply) reply = 'I could not finish that one. Try asking again in a simpler way.';
  await send(env, chatId, reply);
  await db.addMessage(env, chatId, 'assistant', reply);
  await db.trimMessages(env, chatId, 200);
}

async function handleCommand(env, ctx, text) {
  const [raw, ...rest] = text.split(/\s+/);
  const cmd = raw.slice(1).toLowerCase().split('@')[0];
  const arg = rest.join(' ').trim();

  if (cmd === 'start') {
    await setCommands(env).catch(() => {});
    await send(
      env,
      ctx.chatId,
      'Online. I am running on a Cloudflare Worker, so I stay up without a server.\n\n' +
        'Things to try:\n' +
        '- remind me to call home at 9pm\n' +
        '- what is the weather today\n' +
        '- remember that my semester exam starts on 5 January\n' +
        '- search for the latest Cloudflare Workers limits\n' +
        '- /digest for the morning briefing now',
    );
    return;
  }

  if (cmd === 'reminders') {
    const rows = await db.pendingReminders(env, ctx.chatId);
    if (!rows.length) {
      await send(env, ctx.chatId, 'Nothing scheduled.');
      return;
    }
    const lines = rows.map((r) => `#${r.id} ${r.body} - ${humanTime(r.due_at, ctx.timeZone)}`);
    await send(env, ctx.chatId, lines.join('\n'));
    return;
  }

  if (cmd === 'notes') {
    const rows = await db.listNotes(env, ctx.chatId, 20);
    if (!rows.length) {
      await send(env, ctx.chatId, 'Nothing saved yet. Tell me something and I will keep it.');
      return;
    }
    await send(env, ctx.chatId, rows.map((r) => `#${r.id} ${r.body}`).join('\n'));
    return;
  }

  if (cmd === 'status') {
    const usage = await db.usageToday(env, ctx.dateKey);
    const notes = await env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?').bind(ctx.chatId).first();
    await send(
      env,
      ctx.chatId,
      [
        `Model: ${ctx.model}`,
        `Calls today: ${usage.calls}`,
        `Tokens in/out: ${usage.in_tokens}/${usage.out_tokens}`,
        `Notes saved: ${notes ? notes.n : 0}`,
        `Time: ${humanTime(ctx.now, ctx.timeZone)}`,
      ].join('\n'),
    );
    return;
  }

  if (cmd === 'digest') {
    const { sendDigest } = await import('./scheduler.js');
    await sendDigest(env, ctx.chatId, { force: true });
    return;
  }

  if (cmd === 'forget') {
    if (!arg) {
      await send(env, ctx.chatId, 'Which note? /notes lists them, then /forget <id>.');
      return;
    }
    const removed = await db.deleteNote(env, ctx.chatId, Number(arg));
    await send(env, ctx.chatId, removed ? `Deleted #${arg}.` : `No note #${arg}.`);
    return;
  }

  await send(env, ctx.chatId, `Unknown command ${raw}.`);
}

export async function handleCallback(env, query) {
  const data = query.data || '';
  const [verb, id] = data.split(':');
  const message = query.message || {};
  const chatId = message.chat && message.chat.id;
  const messageId = message.message_id;
  if (!chatId || !id) return;

  const row = await db.getPending(env, id);
  if (!row || row.chat_id !== chatId) {
    await answerCallback(env, query.id, 'That one is gone.');
    return;
  }
  if (row.status !== 'pending') {
    await answerCallback(env, query.id, `Already ${row.status}.`);
    return;
  }
  if (Date.now() > row.expires_at) {
    await db.closePending(env, id, 'expired');
    await edit(env, chatId, messageId, `${row.summary}\n\nExpired without an answer. Nothing was sent.`);
    await answerCallback(env, query.id, 'Expired');
    return;
  }

  const original = `Before I do this, your call:\n\n${row.summary}`;

  if (verb === 'no') {
    await db.closePending(env, id, 'denied');
    await edit(env, chatId, messageId, `${original}\n\nDenied. Nothing was sent.`);
    await answerCallback(env, query.id, 'Denied');
    return;
  }

  const tool = findTool(row.tool);
  if (!tool) {
    await db.closePending(env, id, 'failed', 'unknown tool');
    await edit(env, chatId, messageId, `${original}\n\nThat tool no longer exists. Nothing was sent.`);
    await answerCallback(env, query.id, 'Unknown tool');
    return;
  }

  await answerCallback(env, query.id, 'Running');
  const ctx = {
    env,
    chatId,
    now: Date.now(),
    timeZone: env.TIMEZONE || 'Asia/Kolkata',
    city: env.DIGEST_CITY || 'Bengaluru',
    model: modelName(env),
    dateKey: dayKey(Date.now(), env.TIMEZONE || 'Asia/Kolkata'),
  };

  let result;
  try {
    result = await tool.run(JSON.parse(row.args), ctx);
  } catch (err) {
    result = { error: String((err && err.message) || err) };
  }
  const failed = result && result.error;
  await db.closePending(env, id, failed ? 'failed' : 'approved', JSON.stringify(result));
  const outcome = failed
    ? `Failed: ${result.error}`
    : `Done. ${JSON.stringify(result).slice(0, 600)}`;
  await edit(env, chatId, messageId, `${original}\n\n${outcome}`);
}

export async function handleUpdate(env, update) {
  if (update.message) return handleMessage(env, update.message);
  if (update.callback_query) return handleCallback(env, update.callback_query);
  return undefined;
}

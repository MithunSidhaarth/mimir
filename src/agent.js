// The conversation loop: build context, call the model, run tools, gate side effects.
// It is channel-agnostic: it gets a chat key and a channel name, nothing more.

import { complete, modelName } from './model.js';
import { toolSpecs, findTool } from './tools/index.js';
import { CHANNELS, chatKey } from './channels/index.js';
import { humanTime, weekday, dayKey } from './time.js';
import * as db from './db.js';

const MAX_ROUNDS = 4;
const HISTORY_DEFAULT = 14;
const YES = /^(yes|y|yeah|approve|approved|ok|okay|do it|go ahead)\b/i;
const NO = /^(no|n|nope|deny|denied|cancel|stop)\b/i;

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

async function telegramAllowed(env, id) {
  const owner = await ownerChatId(env);
  if (owner) return owner === Number(id);
  await db.setSetting(env, 'owner_chat_id', String(id));
  return true;
}

// The WhatsApp test number only ever talks to one person. Anyone else is ignored.
function whatsappAllowed(env, id) {
  const allowed = String(env.WHATSAPP_OWNER || '').replace(/[^0-9]/g, '');
  const sender = String(id || '').replace(/[^0-9]/g, '');
  if (!allowed) return true; // not configured yet: the first sender claims it
  return allowed === sender;
}

export async function isAllowed(env, channel, id) {
  if (channel === 'telegram') return telegramAllowed(env, id);
  if (channel === 'whatsapp') return whatsappAllowed(env, id);
  return false;
}

function buildSystemPrompt(env, ctx, notes) {
  const cfg = config(env);
  const lines = [
    `You are Mimir, ${env.OWNER_NAME || 'Mithun'}'s personal assistant. You run on his own Cloudflare Worker and you only talk to him, in Telegram or WhatsApp.`,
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
    '- post_json and wipe_memory change something outside this chat. They always need his confirmation first, so just call them and let the bot ask.',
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
    chatId: ctx.key,
    tool: tool.name,
    args: args || {},
    summary,
    createdAt: ctx.now,
    expiresAt: ctx.now + cfg.approvalTtlMinutes * 60000,
  });

  if (ctx.channel === 'telegram') {
    await CHANNELS.telegram.send(
      env,
      ctx.id,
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
    return;
  }
  await CHANNELS.whatsapp.send(
    env,
    ctx.id,
    `Before I do this, your call:\n\n${summary}\n\nReply YES to approve or NO to deny. Expires in ${cfg.approvalTtlMinutes} minutes.`,
  );
}

// WhatsApp has no buttons, so a plain yes/no answers the newest open request.
async function answerPendingByText(env, ctx, text) {
  const wantsYes = YES.test(text);
  const wantsNo = NO.test(text);
  if (!wantsYes && !wantsNo) return false;

  const row = await env.DB.prepare(
    "SELECT * FROM pending_actions WHERE chat_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
  ).bind(ctx.key).first();
  if (!row) return false;

  if (Date.now() > row.expires_at) {
    await db.closePending(env, row.id, 'expired');
    await ctx.channelSend(`That request expired without an answer. Nothing was sent.`);
    return true;
  }
  if (wantsNo) {
    await db.closePending(env, row.id, 'denied');
    await ctx.channelSend(`Denied. Nothing was sent.`);
    return true;
  }

  const tool = findTool(row.tool);
  if (!tool) {
    await db.closePending(env, row.id, 'failed', 'unknown tool');
    await ctx.channelSend(`That tool no longer exists. Nothing was sent.`);
    return true;
  }
  let result;
  try {
    result = await tool.run(JSON.parse(row.args), ctx);
  } catch (err) {
    result = { error: String((err && err.message) || err) };
  }
  const failed = result && result.error;
  await db.closePending(env, row.id, failed ? 'failed' : 'approved', JSON.stringify(result));
  await ctx.channelSend(
    failed ? `Failed: ${result.error}` : `Done. ${JSON.stringify(result).slice(0, 600)}`,
  );
  return true;
}

export async function handleMessage(env, incoming) {
  const { channel: channelName, id, text } = incoming;
  const clean = String(text || '').trim();
  const channel = CHANNELS[channelName];
  if (!channel || !id || !clean) return;
  if (!(await isAllowed(env, channelName, id))) return;

  const cfg = config(env);
  const now = Date.now();
  const key = chatKey(channelName, id);
  const ctx = {
    env,
    key,
    chatId: key,
    id,
    channel: channelName,
    channelSend: (body) => channel.send(env, id, body),
    now,
    timeZone: cfg.timeZone,
    city: cfg.city,
    model: modelName(env),
    dateKey: dayKey(now, cfg.timeZone),
  };

  // Remember where to deliver proactive messages (reminders, the digest).
  await db.setSetting(env, 'notify_target', key);

  if (clean.startsWith('/')) {
    await handleCommand(env, ctx, clean);
    return;
  }

  if (await answerPendingByText(env, ctx, clean)) return;

  if (channel.typing) await channel.typing(env, id);
  await db.addMessage(env, key, 'user', clean);

  const notes = await db.listNotes(env, key, 15);
  const system = buildSystemPrompt(env, ctx, notes);
  const history = await db.recentMessages(env, key, cfg.history);
  const messages = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: clean },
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
      await ctx.channelSend(`My model call failed: ${(err && err.message) || err}`);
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
        if (resp.text) await ctx.channelSend(resp.text);
        await askApproval(env, ctx, tool, call.args);
        if (resp.text) await db.addMessage(env, key, 'assistant', resp.text);
        await db.trimMessages(env, key, 200);
        return;
      }
      const out = await runTool(tool, call.args, ctx);
      messages.push({ role: 'tool', name: call.name, content: out });
    }
  }

  if (!reply) reply = 'I could not finish that one. Try asking again in a simpler way.';
  await ctx.channelSend(reply);
  await db.addMessage(env, key, 'assistant', reply);
  await db.trimMessages(env, key, 200);
}

async function handleCommand(env, ctx, text) {
  const [raw, ...rest] = text.split(/\s+/);
  const cmd = raw.slice(1).toLowerCase().split('@')[0];
  const arg = rest.join(' ').trim();

  if (cmd === 'start') {
    await CHANNELS.telegram.setCommands(env).catch(() => {});
    await ctx.channelSend(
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
    const rows = await db.pendingReminders(env, ctx.key);
    if (!rows.length) {
      await ctx.channelSend('Nothing scheduled.');
      return;
    }
    await ctx.channelSend(rows.map((r) => `#${r.id} ${r.body} - ${humanTime(r.due_at, ctx.timeZone)}`).join('\n'));
    return;
  }

  if (cmd === 'notes') {
    const rows = await db.listNotes(env, ctx.key, 20);
    if (!rows.length) {
      await ctx.channelSend('Nothing saved yet. Tell me something and I will keep it.');
      return;
    }
    await ctx.channelSend(rows.map((r) => `#${r.id} ${r.body}`).join('\n'));
    return;
  }

  if (cmd === 'status') {
    const usage = await db.usageToday(env, ctx.dateKey);
    const notes = await env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?').bind(ctx.key).first();
    await ctx.channelSend(
      [
        `Model: ${ctx.model}`,
        `Channel: ${ctx.channel}`,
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
    await sendDigest(env, ctx.key, { force: true });
    return;
  }

  if (cmd === 'forget') {
    if (!arg) {
      await ctx.channelSend('Which note? /notes lists them, then /forget <id>.');
      return;
    }
    const removed = await db.deleteNote(env, ctx.key, Number(arg));
    await ctx.channelSend(removed ? `Deleted #${arg}.` : `No note #${arg}.`);
    return;
  }

  await ctx.channelSend(`Unknown command ${raw}.`);
}

export async function handleCallback(env, query) {
  const data = query.data || '';
  const [verb, id] = data.split(':');
  const message = query.message || {};
  const chatId = message.chat && message.chat.id;
  const messageId = message.message_id;
  if (!chatId || !id) return;

  const key = chatKey('telegram', chatId);
  const row = await db.getPending(env, id);
  if (!row || row.chat_id !== key) {
    await CHANNELS.telegram.answerCallback(env, query.id, 'That one is gone.');
    return;
  }
  if (row.status !== 'pending') {
    await CHANNELS.telegram.answerCallback(env, query.id, `Already ${row.status}.`);
    return;
  }
  if (Date.now() > row.expires_at) {
    await db.closePending(env, id, 'expired');
    await CHANNELS.telegram.edit(env, chatId, messageId, `${row.summary}\n\nExpired without an answer. Nothing was sent.`);
    await CHANNELS.telegram.answerCallback(env, query.id, 'Expired');
    return;
  }

  const original = `Before I do this, your call:\n\n${row.summary}`;

  if (verb === 'no') {
    await db.closePending(env, id, 'denied');
    await CHANNELS.telegram.edit(env, chatId, messageId, `${original}\n\nDenied. Nothing was sent.`);
    await CHANNELS.telegram.answerCallback(env, query.id, 'Denied');
    return;
  }

  const tool = findTool(row.tool);
  if (!tool) {
    await db.closePending(env, id, 'failed', 'unknown tool');
    await CHANNELS.telegram.edit(env, chatId, messageId, `${original}\n\nThat tool no longer exists. Nothing was sent.`);
    await CHANNELS.telegram.answerCallback(env, query.id, 'Unknown tool');
    return;
  }

  await CHANNELS.telegram.answerCallback(env, query.id, 'Running');
  const now = Date.now();
  const ctx = {
    env,
    key,
    chatId: key,
    id: chatId,
    channel: 'telegram',
    channelSend: (body) => CHANNELS.telegram.send(env, chatId, body),
    now,
    timeZone: env.TIMEZONE || 'Asia/Kolkata',
    city: env.DIGEST_CITY || 'Bengaluru',
    model: modelName(env),
    dateKey: dayKey(now, env.TIMEZONE || 'Asia/Kolkata'),
  };

  let result;
  try {
    result = await tool.run(JSON.parse(row.args), ctx);
  } catch (err) {
    result = { error: String((err && err.message) || err) };
  }
  const failed = result && result.error;
  await db.closePending(env, id, failed ? 'failed' : 'approved', JSON.stringify(result));
  const outcome = failed ? `Failed: ${result.error}` : `Done. ${JSON.stringify(result).slice(0, 600)}`;
  await CHANNELS.telegram.edit(env, chatId, messageId, `${original}\n\n${outcome}`);
}

export async function handleUpdate(env, update) {
  if (update.message) {
    return handleMessage(env, {
      channel: 'telegram',
      id: update.message.chat && update.message.chat.id,
      text: update.message.text,
    });
  }
  if (update.callback_query) return handleCallback(env, update.callback_query);
  return undefined;
}

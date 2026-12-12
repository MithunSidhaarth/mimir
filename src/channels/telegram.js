// Telegram Bot API over fetch. Long replies get split; 429s get retried once.

const LIMIT = 3800;

function base(env) {
  return (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
}

export async function call(env, method, payload = {}) {
  const url = `${base(env)}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 429 && data && data.parameters && data.parameters.retry_after) {
    const wait = Math.min(Number(data.parameters.retry_after) || 1, 10) * 1000;
    await new Promise((r) => setTimeout(r, wait));
    return call(env, method, payload);
  }
  if (!data || data.ok !== true) {
    const detail = data && data.description ? data.description : `http ${res.status}`;
    throw new Error(`telegram ${method} failed: ${detail}`);
  }
  return data.result;
}

export function chunk(text, limit = LIMIT) {
  const body = String(text == null ? '' : text).trim();
  if (!body) return [];
  if (body.length <= limit) return [body];
  const out = [];
  let rest = body;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export async function send(env, chatId, text, extra = {}) {
  const parts = chunk(text);
  let last = null;
  for (const part of parts) {
    last = await call(env, 'sendMessage', {
      chat_id: chatId,
      text: part,
      disable_web_page_preview: true,
      ...extra,
    });
  }
  return last;
}

export async function edit(env, chatId, messageId, text, extra = {}) {
  return call(env, 'editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    ...extra,
  });
}

export async function answerCallback(env, id, text = '') {
  return call(env, 'answerCallbackQuery', { callback_query_id: id, text });
}

export async function setCommands(env) {
  return call(env, 'setMyCommands', {
    commands: [
      { command: 'start', description: 'say hello' },
      { command: 'reminders', description: 'what is scheduled' },
      { command: 'notes', description: 'what I have remembered' },
      { command: 'digest', description: 'send the morning digest now' },
      { command: 'status', description: 'model usage and uptime' },
    ],
  });
}

export async function typing(env, chatId) {
  try {
    await call(env, 'sendChatAction', { chat_id: chatId, action: 'typing' });
  } catch {
    // cosmetic only
  }
}

export const telegram = {
  name: 'telegram',
  send,
  edit,
  typing,
  answerCallback,
  setCommands,
};

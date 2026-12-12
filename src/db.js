// Thin helpers over the D1 binding. Everything the assistant remembers is here.

export async function getSetting(env, key, fallback = null) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : fallback;
}

export async function setSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).bind(key, String(value)).run();
}

export async function addMessage(env, chatId, role, content) {
  await env.DB.prepare(
    'INSERT INTO messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)',
  ).bind(chatId, role, content, Date.now()).run();
}

export async function recentMessages(env, chatId, limit) {
  const { results } = await env.DB.prepare(
    'SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?',
  ).bind(chatId, limit).all();
  return (results || []).reverse();
}

export async function trimMessages(env, chatId, keep) {
  await env.DB.prepare(
    `DELETE FROM messages WHERE chat_id = ? AND id NOT IN (
       SELECT id FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?
     )`,
  ).bind(chatId, chatId, keep).run();
}

export async function addNote(env, chatId, body, tags = '') {
  const res = await env.DB.prepare(
    'INSERT INTO notes (chat_id, body, tags, created_at) VALUES (?, ?, ?, ?)',
  ).bind(chatId, body, tags, Date.now()).run();
  return res.meta ? res.meta.last_row_id : null;
}

export async function listNotes(env, chatId, limit = 25) {
  const { results } = await env.DB.prepare(
    'SELECT id, body, tags, created_at FROM notes WHERE chat_id = ? ORDER BY id DESC LIMIT ?',
  ).bind(chatId, limit).all();
  return results || [];
}

export async function searchNotes(env, chatId, query, limit = 10) {
  const like = `%${query}%`;
  const { results } = await env.DB.prepare(
    'SELECT id, body, tags FROM notes WHERE chat_id = ? AND (body LIKE ? OR tags LIKE ?) ORDER BY id DESC LIMIT ?',
  ).bind(chatId, like, like, limit).all();
  return results || [];
}

export async function deleteNote(env, chatId, id) {
  const res = await env.DB.prepare('DELETE FROM notes WHERE chat_id = ? AND id = ?').bind(chatId, id).run();
  return res.meta ? res.meta.changes : 0;
}

export async function deleteAllNotes(env, chatId) {
  const res = await env.DB.prepare('DELETE FROM notes WHERE chat_id = ?').bind(chatId).run();
  return res.meta ? res.meta.changes : 0;
}

export async function addReminder(env, chatId, body, dueAt) {
  const res = await env.DB.prepare(
    'INSERT INTO reminders (chat_id, body, due_at, status, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(chatId, body, dueAt, 'pending', Date.now()).run();
  return res.meta ? res.meta.last_row_id : null;
}

export async function pendingReminders(env, chatId, limit = 20) {
  const { results } = await env.DB.prepare(
    "SELECT id, body, due_at FROM reminders WHERE chat_id = ? AND status = 'pending' ORDER BY due_at ASC LIMIT ?",
  ).bind(chatId, limit).all();
  return results || [];
}

export async function dueReminders(env, nowMs, limit = 10) {
  const { results } = await env.DB.prepare(
    "SELECT id, chat_id, body, due_at FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT ?",
  ).bind(nowMs, limit).all();
  return results || [];
}

export async function closeReminder(env, id, status) {
  await env.DB.prepare('UPDATE reminders SET status = ? WHERE id = ?').bind(status, id).run();
}

export async function createPending(env, action) {
  await env.DB.prepare(
    `INSERT INTO pending_actions (id, chat_id, tool, args, summary, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).bind(action.id, action.chatId, action.tool, JSON.stringify(action.args), action.summary,
    action.createdAt, action.expiresAt).run();
}

export async function getPending(env, id) {
  return env.DB.prepare('SELECT * FROM pending_actions WHERE id = ?').bind(id).first();
}

export async function closePending(env, id, status, result = null) {
  await env.DB.prepare('UPDATE pending_actions SET status = ?, result = ? WHERE id = ?')
    .bind(status, result, id).run();
}

export async function logUsage(env, day, model, inTokens, outTokens) {
  await env.DB.prepare(
    'INSERT INTO usage_log (day, model, in_tokens, out_tokens, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(day, model, inTokens || 0, outTokens || 0, Date.now()).run();
}

export async function usageToday(env, day) {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS calls, COALESCE(SUM(in_tokens),0) AS in_tokens, COALESCE(SUM(out_tokens),0) AS out_tokens FROM usage_log WHERE day = ?',
  ).bind(day).first();
  return row || { calls: 0, in_tokens: 0, out_tokens: 0 };
}

export async function pruneInbound(env, beforeMs) {
  await env.DB.prepare('DELETE FROM inbound_ids WHERE created_at < ?').bind(beforeMs).run();
}

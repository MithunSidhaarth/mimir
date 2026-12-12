import { addNote, listNotes, searchNotes, deleteNote, deleteAllNotes } from '../db.js';

export const remember = {
  name: 'remember',
  description: 'Save a durable fact or preference about the user so it survives across chats. Use it whenever he tells you something worth keeping: a deadline, a preference, a person, a project.',
  parameters: {
    type: 'object',
    properties: {
      body: { type: 'string', description: 'The fact, written as a short standalone sentence.' },
      tags: { type: 'string', description: 'Optional comma separated tags, for example "internship,college".' },
    },
    required: ['body'],
  },
  run: async (args, ctx) => {
    const body = String(args.body || '').trim();
    if (!body) return { error: 'nothing to remember' };
    const id = await addNote(ctx.env, ctx.chatId, body, String(args.tags || ''));
    return { saved: true, id, body };
  },
};

export const recall = {
  name: 'recall',
  description: 'Look up things previously saved with remember. Pass a query to search, or leave it empty to list the most recent notes.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Word or phrase to search for. Leave empty for the latest notes.' },
      limit: { type: 'integer', description: 'How many notes, default 10.' },
    },
  },
  run: async (args, ctx) => {
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 40);
    const query = String(args.query || '').trim();
    const rows = query
      ? await searchNotes(ctx.env, ctx.chatId, query, limit)
      : await listNotes(ctx.env, ctx.chatId, limit);
    return { count: rows.length, notes: rows.map((r) => ({ id: r.id, body: r.body, tags: r.tags || '' })) };
  },
};

export const forget = {
  name: 'forget',
  description: 'Delete one saved note by its id.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'integer', description: 'Note id from recall.' } },
    required: ['id'],
  },
  run: async (args, ctx) => {
    const removed = await deleteNote(ctx.env, ctx.chatId, Number(args.id));
    return removed ? { deleted: true, id: Number(args.id) } : { deleted: false, reason: 'no note with that id' };
  },
};

// Destructive, so it needs an explicit tap in Telegram before it runs.
export const wipeMemory = {
  name: 'wipe_memory',
  description: 'Delete every saved note. Destructive and irreversible. Only use when the user clearly asks to forget everything.',
  needsApproval: true,
  parameters: {
    type: 'object',
    properties: { reason: { type: 'string', description: 'Why the user wants this.' } },
  },
  summarise: (args) => `Delete every saved note${args.reason ? ` (${args.reason})` : ''}. This cannot be undone.`,
  run: async (_args, ctx) => {
    const removed = await deleteAllNotes(ctx.env, ctx.chatId);
    return { deleted: removed };
  },
};

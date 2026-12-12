import { usageToday } from '../db.js';

export const status = {
  name: 'status',
  description: 'What this bot has used today: model calls, tokens, notes, reminders. Use when asked about usage, limits or whether it is running.',
  parameters: { type: 'object', properties: {} },
  run: async (_args, ctx) => {
    const usage = await usageToday(ctx.env, ctx.dateKey);
    const notes = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?').bind(ctx.chatId).first();
    const pending = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM reminders WHERE chat_id = ? AND status = 'pending'").bind(ctx.chatId).first();
    return {
      today: ctx.dateKey,
      model_calls: usage.calls,
      tokens_in: usage.in_tokens,
      tokens_out: usage.out_tokens,
      model: ctx.model,
      notes_saved: notes ? notes.n : 0,
      reminders_pending: pending ? pending.n : 0,
    };
  },
};

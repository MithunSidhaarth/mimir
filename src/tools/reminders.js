import { addReminder, pendingReminders, closeReminder } from '../db.js';
import { parseWhen, humanTime } from '../time.js';

export const remind = {
  name: 'remind',
  description: 'Schedule a reminder. The bot messages the user when it is due, even hours later. Use the user\'s own words for the body.',
  parameters: {
    type: 'object',
    properties: {
      body: { type: 'string', description: 'What to remind him about.' },
      when: {
        type: 'string',
        description: 'When. Accepts "in 20m", "in 3h", "tomorrow 9am", "today 18:30", "9pm", "2026-12-14 09:00".',
      },
    },
    required: ['body', 'when'],
  },
  run: async (args, ctx) => {
    const body = String(args.body || '').trim();
    const dueAt = parseWhen(args.when, ctx.now, ctx.timeZone);
    if (!dueAt) return { error: `could not read the time "${args.when}". Try "in 2h", "tomorrow 9am" or "2026-12-14 09:00".` };
    const id = await addReminder(ctx.env, ctx.chatId, body, dueAt);
    return { scheduled: true, id, due_at: humanTime(dueAt, ctx.timeZone), in_minutes: Math.round((dueAt - ctx.now) / 60000) };
  },
};

export const listReminders = {
  name: 'list_reminders',
  description: 'List reminders that are still pending.',
  parameters: { type: 'object', properties: {} },
  run: async (_args, ctx) => {
    const rows = await pendingReminders(ctx.env, ctx.chatId);
    return {
      count: rows.length,
      reminders: rows.map((r) => ({ id: r.id, body: r.body, due_at: humanTime(r.due_at, ctx.timeZone) })),
    };
  },
};

export const cancelReminder = {
  name: 'cancel_reminder',
  description: 'Cancel a pending reminder by id.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'integer', description: 'Reminder id from list_reminders.' } },
    required: ['id'],
  },
  run: async (args, ctx) => {
    await closeReminder(ctx.env, Number(args.id), 'cancelled');
    return { cancelled: true, id: Number(args.id) };
  },
};

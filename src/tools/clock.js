import { humanTime, weekday, dayKey } from '../time.js';

export const now = {
  name: 'now',
  description: 'Current date and time in the user\'s timezone. Use before answering anything about today, tomorrow, or how long until something.',
  parameters: { type: 'object', properties: {} },
  run: async (_args, ctx) => ({
    local: humanTime(ctx.now, ctx.timeZone),
    weekday: weekday(ctx.now, ctx.timeZone),
    date: dayKey(ctx.now, ctx.timeZone),
    iso: new Date(ctx.now).toISOString(),
    timezone: ctx.timeZone,
  }),
};

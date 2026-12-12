import { now } from './clock.js';
import { weather } from './weather.js';
import { webSearch } from './search.js';
import { news } from './news.js';
import { remember, recall, forget, wipeMemory } from './memory.js';
import { remind, listReminders, cancelReminder } from './reminders.js';
import { readUrl, postJson } from './web.js';
import { status } from './status.js';

export const TOOLS = [
  now, weather, webSearch, news, readUrl,
  remember, recall, forget,
  remind, listReminders, cancelReminder,
  status, postJson, wipeMemory,
];

export function toolSpecs() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters || { type: 'object', properties: {} },
  }));
}

export function findTool(name) {
  return TOOLS.find((t) => t.name === name) || null;
}

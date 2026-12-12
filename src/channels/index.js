// Two ways in, one assistant. A channel knows how to talk and how to read an
// inbound update; everything else in the bot is shared.

import { telegram } from './telegram.js';
import { whatsapp } from './whatsapp.js';

export const CHANNELS = { telegram, whatsapp };

export function chatKey(name, id) {
  return `${name}:${id}`;
}

export function splitKey(key) {
  const at = String(key || '').indexOf(':');
  if (at < 0) return null;
  return { name: key.slice(0, at), id: key.slice(at + 1) };
}

export async function sendTo(env, key, text, extra = {}) {
  const target = splitKey(key);
  if (!target) return null;
  const channel = CHANNELS[target.name];
  if (!channel) return null;
  return channel.send(env, target.id, text, extra);
}

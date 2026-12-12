// Timezone helpers. Workers has Intl, so no date library is needed.

export function partsInZone(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const out = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

function offsetMs(ms, timeZone) {
  const p = partsInZone(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (ms - (ms % 1000));
}

// Wall clock time in `timeZone` -> epoch ms.
export function zonedToUtc(y, mo, d, h, mi, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  let offset = offsetMs(guess, timeZone);
  let ms = guess - offset;
  const again = offsetMs(ms, timeZone);
  if (again !== offset) ms = guess - again;
  return ms;
}

export function weekday(ms, timeZone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long' }).format(new Date(ms));
}

export function humanTime(ms, timeZone) {
  const p = partsInZone(ms, timeZone);
  const h = String(p.hour).padStart(2, '0');
  const m = String(p.minute).padStart(2, '0');
  const month = new Intl.DateTimeFormat('en-GB', { timeZone, month: 'short' }).format(new Date(ms));
  return `${weekday(ms, timeZone)} ${p.day} ${month} ${p.year}, ${h}:${m}`;
}

export function dayKey(ms, timeZone) {
  const p = partsInZone(ms, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function minutesOfDay(ms, timeZone) {
  const p = partsInZone(ms, timeZone);
  return p.hour * 60 + p.minute;
}

export function parseClock(text) {
  // "9", "9am", "9:30 pm", "18:00" -> {hour, minute}
  const m = String(text).trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] || 0);
  const suffix = m[3];
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

// Understands: "in 20m", "in 3 hours", "tomorrow 9am", "today 18:30",
// "9pm", "2026-12-14T09:00", "2026-12-14 09:00".
export function parseWhen(input, nowMs, timeZone) {
  const text = String(input || '').trim().toLowerCase();
  if (!text) return null;

  const rel = text.match(/^in\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2][0];
    const factor = unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000;
    return nowMs + n * factor;
  }

  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2}))?$/);
  if (iso) {
    const ms = zonedToUtc(
      Number(iso[1]), Number(iso[2]), Number(iso[3]),
      iso[4] === undefined ? 9 : Number(iso[4]), Number(iso[5] || 0), timeZone,
    );
    return ms > nowMs ? ms : null;
  }

  const today = partsInZone(nowMs, timeZone);
  const tomorrow = partsInZone(nowMs + 86400000, timeZone);

  const tomorrowMatch = text.match(/^tomorrow\s+(.+)$/);
  if (tomorrowMatch) {
    const clock = parseClock(tomorrowMatch[1]);
    if (!clock) return null;
    return zonedToUtc(tomorrow.year, tomorrow.month, tomorrow.day, clock.hour, clock.minute, timeZone);
  }

  const todayMatch = text.match(/^today\s+(.+)$/);
  if (todayMatch) {
    const clock = parseClock(todayMatch[1]);
    if (!clock) return null;
    return zonedToUtc(today.year, today.month, today.day, clock.hour, clock.minute, timeZone);
  }

  const bare = parseClock(text.replace(/^at\s+/, ''));
  if (bare) {
    const todayMs = zonedToUtc(today.year, today.month, today.day, bare.hour, bare.minute, timeZone);
    if (todayMs > nowMs) return todayMs;
    return zonedToUtc(tomorrow.year, tomorrow.month, tomorrow.day, bare.hour, bare.minute, timeZone);
  }

  return null;
}

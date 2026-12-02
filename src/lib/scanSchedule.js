// Clock helpers for the daily store-check cycle, which runs on Chicago time.

const TIME_ZONE = 'America/Chicago';
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const formatters = new Map(); // "kind:time zone" -> Intl.DateTimeFormat (slow to create)
const formatter = (kind, timeZone, options) => {
  const key = `${kind}:${timeZone}`;
  if (!formatters.has(key)) formatters.set(key, new Intl.DateTimeFormat('en-US', { timeZone, ...options }));
  return formatters.get(key);
};

/** A moment's Chicago date as YYYY-MM-DD (every saved and shown day is a Chicago day). */
export const localDay = (date = new Date()) => scheduleDayKey(new Date(date));

/** The day after a YYYY-MM-DD day (calendar arithmetic, no time zone). */
export const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

/** The weekday name of a YYYY-MM-DD day, e.g. "Monday". */
export const weekdayOf = (day) => WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];

/** A moment as Chicago time with its UTC offset, e.g. "2026-12-01T05:59:12-06:00" (for status pages). */
export function localTime(date, timeZone = TIME_ZONE) {
  const d = new Date(date);
  const offset = formatter('offset', timeZone, { timeZoneName: 'longOffset' }).formatToParts(d)
    .find((p) => p.type === 'timeZoneName').value.replace('GMT', '') || '+00:00';
  const t = localParts(d, timeZone);
  const pad = (n) => String(n).padStart(2, '0');
  return `${t.year}-${pad(t.month)}-${pad(t.day)}T${pad(Math.floor(t.hour))}:${pad(t.minute)}:${pad(d.getUTCSeconds())}${offset}`;
}

/** Calendar parts of a moment in the schedule's time zone; hour is fractional (5.5 = 5:30), minute whole. */
export function localParts(date, timeZone = TIME_ZONE) {
  const parts = Object.fromEntries(
    formatter('parts', timeZone, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) + Number(parts.minute) / 60,
    minute: Number(parts.minute),
  };
}

/**
 * The schedule "day" a moment belongs to, when days start at `startHour`
 * (local, possibly fractional) instead of midnight: before 4am counts as the
 * previous day for a 4am start. Returns YYYY-MM-DD.
 */
export function scheduleDayKey(date, startHour = 0, timeZone = TIME_ZONE) {
  const t = localParts(new Date(date.getTime() - startHour * 3600000), timeZone);
  return `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
}

/** "05:30" -> 5.5; anything unparseable -> fallback. */
export function parseClock(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return fallback;
  return Number(m[1]) + Number(m[2]) / 60;
}

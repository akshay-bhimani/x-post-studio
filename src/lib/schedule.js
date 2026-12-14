// Calendar-day schedules anchored to a local wall time.
//
// Slot n occurs on local date (start_date + n * interval_days) at local_time in the schedule's IANA timezone.
// DST handling (documented in README):
//   * Nonexistent local time (spring-forward gap, e.g. 02:30 when clocks jump 02:00→03:00) resolves FORWARD
//     by the size of the gap (02:30 → 03:30 local). The run still happens on the same local date.
//   * Repeated local time (fall-back overlap, e.g. 01:30 occurs twice) resolves to the FIRST occurrence
//     (the earlier UTC instant, i.e. the pre-transition offset).
// Execution instants are stored in UTC; the slot key is the local date, so each local day yields at most one slot.
import { DateTime, IANAZone } from 'luxon';

export function validateSchedule({ interval_days, local_time, timezone, start_date }) {
  const errors = [];
  const n = Number(interval_days);
  if (!Number.isInteger(n) || n < 1 || n > 365) errors.push('Interval must be a positive whole number of days (1–365).');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(local_time || ''))) errors.push('Local time must be HH:MM (24-hour).');
  if (!timezone || !IANAZone.isValidZone(timezone)) errors.push('Timezone must be a valid IANA zone such as America/New_York.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(start_date || '')) || !DateTime.fromISO(start_date).isValid) errors.push('Start date must be YYYY-MM-DD.');
  return errors;
}

/** Resolve a local date + wall time to a UTC instant using the documented DST policy. */
export function resolveLocal(dateStr, hhmm, zone) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = DateTime.fromISO(dateStr, { zone });
  const want = { year: d.year, month: d.month, day: d.day, hour: h, minute: m };
  // Candidates: interpret wall time with the offsets in effect a day before and after.
  const offsets = new Set([
    DateTime.fromObject({ ...want, hour: 0, minute: 0 }, { zone }).offset,
    DateTime.fromObject({ ...want, hour: 23, minute: 59 }, { zone }).offset,
    DateTime.fromObject(want, { zone }).offset,
  ]);
  const matches = [];
  for (const off of offsets) {
    const utcMs = Date.UTC(want.year, want.month - 1, want.day, h, m) - off * 60000;
    const back = DateTime.fromMillis(utcMs, { zone });
    if (back.hour === h && back.minute === m && back.day === want.day) matches.push(utcMs);
  }
  if (matches.length) {
    const first = Math.min(...matches); // repeated time → first occurrence
    return { utc: DateTime.fromMillis(first, { zone: 'utc' }), adjusted: null, ambiguous: matches.length > 1 };
  }
  // Nonexistent: shift forward by the gap. Use the pre-transition offset to compute the instant.
  const pre = DateTime.fromObject({ ...want, hour: 0, minute: 0 }, { zone }).offset;
  const utcMs = Date.UTC(want.year, want.month - 1, want.day, h, m) - pre * 60000;
  const shifted = DateTime.fromMillis(utcMs, { zone });
  return { utc: DateTime.fromMillis(utcMs, { zone: 'utc' }), adjusted: `Nonexistent local time ${hhmm} shifted to ${shifted.toFormat('HH:mm')}`, ambiguous: false };
}

export function slotAt(schedule, n) {
  const date = DateTime.fromISO(schedule.start_date, { zone: schedule.timezone }).plus({ days: n * schedule.interval_days });
  const key = date.toFormat('yyyy-MM-dd');
  const r = resolveLocal(key, schedule.local_time, schedule.timezone);
  return { index: n, key, utc: r.utc.toISO(), local: r.utc.setZone(schedule.timezone).toFormat("yyyy-MM-dd HH:mm ZZZZ"), note: r.adjusted, ambiguous: r.ambiguous };
}

/** Index of the last slot whose instant is <= now (or -1). */
export function lastDueIndex(schedule, now = new Date()) {
  const start = slotAt(schedule, 0);
  if (new Date(start.utc) > now) return -1;
  const days = DateTime.fromJSDate(now, { zone: schedule.timezone }).startOf('day')
    .diff(DateTime.fromISO(schedule.start_date, { zone: schedule.timezone }).startOf('day'), 'days').days;
  let n = Math.max(0, Math.floor(days / schedule.interval_days) + 1);
  while (n > 0 && new Date(slotAt(schedule, n).utc) > now) n--;
  return n;
}

export function nextSlots(schedule, now = new Date(), count = 3) {
  const out = [];
  let n = lastDueIndex(schedule, now) + 1;
  while (out.length < count) { out.push(slotAt(schedule, n)); n++; }
  return out;
}

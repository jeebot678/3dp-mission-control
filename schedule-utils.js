/**
 * Shared scheduling helpers for the three backup streams.
 *
 * The schedule shape is persisted in each module's manifest:
 *   { daysOfWeek: number[], hour: number, minute: number }
 *
 * daysOfWeek uses JavaScript's Date.getDay() convention: 0=Sun..6=Sat.
 * Times are interpreted in the server's local timezone — same as
 * everything else in this app.
 */

function validateSchedule(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('schedule must be an object with daysOfWeek, hour, minute');
  }
  if (!Array.isArray(input.daysOfWeek)) {
    throw new Error('daysOfWeek must be an array of integers 0-6');
  }
  // Coerce, dedupe, validate each, and sort. An empty array is allowed and
  // means "paused" — nextScheduledAt returns null so the tick loop never
  // fires. (Previously this also threw and required the separate `enabled`
  // toggle to pause; now empty days is the single pause mechanism.)
  const days = Array.from(new Set(input.daysOfWeek.map(Number)));
  for (const d of days) {
    if (!Number.isInteger(d) || d < 0 || d > 6) {
      throw new Error(`daysOfWeek contains invalid day ${d} (must be integer 0-6)`);
    }
  }
  days.sort();

  const hour = Number(input.hour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`hour must be an integer 0-23 (got ${input.hour})`);
  }
  const minute = Number(input.minute);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`minute must be an integer 0-59 (got ${input.minute})`);
  }

  return { daysOfWeek: days, hour, minute };
}

/**
 * Returns the ISO timestamp of the next scheduled fire time strictly after
 * `fromMs`, or null if the schedule has no days. Walks up to 8 days forward
 * looking for a matching weekday at the given hour:minute. Walking 8 (not
 * 7) handles the edge case where today matches but the time has already
 * passed — we'll find the same weekday again in 7 days.
 */
function nextScheduledAt(fromMs, schedule) {
  if (!schedule || !Array.isArray(schedule.daysOfWeek) || schedule.daysOfWeek.length === 0) {
    return null;
  }
  const from = new Date(fromMs);
  for (let i = 0; i < 8; i++) {
    const c = new Date(from);
    c.setDate(c.getDate() + i);
    c.setHours(schedule.hour, schedule.minute, 0, 0);
    if (schedule.daysOfWeek.includes(c.getDay()) && c.getTime() > from.getTime()) {
      return c.toISOString();
    }
  }
  return null;
}

/**
 * Human-readable schedule string. Recognizes a few common shapes:
 *   - all 7 days        → "Daily at HH:MM"
 *   - Mon-Fri           → "Weekdays at HH:MM"
 *   - Sat+Sun           → "Weekends at HH:MM"
 *   - anything else     → "Mon, Wed, Fri at HH:MM"
 */
function formatSchedule(schedule) {
  if (!schedule) return '—';
  const NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const days = [...schedule.daysOfWeek].sort();
  let dayPart;
  const key = days.join(',');
  if (key === '0,1,2,3,4,5,6') dayPart = 'Daily';
  else if (key === '1,2,3,4,5') dayPart = 'Weekdays';
  else if (key === '0,6') dayPart = 'Weekends';
  else dayPart = days.map(d => NAMES[d]).join(', ');
  const hh = String(schedule.hour).padStart(2, '0');
  const mm = String(schedule.minute).padStart(2, '0');
  return `${dayPart} at ${hh}:${mm}`;
}

module.exports = { validateSchedule, nextScheduledAt, formatSchedule };

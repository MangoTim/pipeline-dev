// Timezone helpers.
//
// The leave digest is a *business* schedule: "send the daily digest at
// 08:00" means 08:00 in the organisation's local time, not 08:00 UTC.
// The original implementation used setUTCHours, so a deployment in Hong
// Kong fired its 08:00 digest at 16:00 local.
//
// The deployment timezone comes from (in order of precedence):
//   1. the LEAVE_DIGEST_TIMEZONE row in app_config (settable by an admin
//      on /admin/email without a redeploy),
//   2. the APP_TIMEZONE environment variable,
//   3. Asia/Hong_Kong — the organisation's home timezone.
//
// Only the IANA zone database is used; there is no bundled offset table,
// so DST transitions are handled by the platform's own tzdata.

import { getConfigValue } from './appConfig.ts';

/** Fallback timezone — HKU / ENGG's home timezone. */
export const DEFAULT_TIMEZONE = 'Asia/Hong_Kong';

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface LocalParts {
  year: number;
  month: number;   // 1-12
  day: number;     // 1-31
  hour: number;    // 0-23
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday … 6 = Saturday
}

/** Is this a timezone name the platform's Intl implementation understands? */
export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Normalise a timezone name, falling back to the default when it is not
 *  a zone the platform can resolve. */
export function normaliseTimezone(tz: string | null | undefined): string {
  const t = (tz || '').trim();
  if (!t) return DEFAULT_TIMEZONE;
  if (isValidTimezone(t)) return t;
  console.warn(`[tz] unknown timezone "${t}" — falling back to ${DEFAULT_TIMEZONE}`);
  return DEFAULT_TIMEZONE;
}

/** Break a UTC instant into its wall-clock parts in the given zone. */
export function localParts(date: Date, timeZone: string): LocalParts {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const parts: Record<string, string> = {};
  for (const p of dtf.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    // Some locales render midnight as '24' even with hour12: false.
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_NAMES.indexOf(parts.weekday)
  };
}

/** The zone's UTC offset (in ms) at the given instant. Positive east of UTC. */
export function offsetMs(date: Date, timeZone: string): number {
  const p = localParts(date, timeZone);
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  // Drop the sub-second part so the two sides of the subtraction line up.
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

/** The UTC instant at which the given wall-clock time occurs in `timeZone`.
 *
 *  Two-pass offset correction: guess that the wall time is UTC, measure
 *  the zone's offset at that guess, then correct for it. The second pass
 *  settles the DST-boundary case where the offset differs between the
 *  guess and the answer. */
export function instantOfLocal(
  year: number, month: number, day: number, hour: number,
  timeZone: string,
  minute = 0
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let ts = guess - offsetMs(new Date(guess), timeZone);
  ts = guess - offsetMs(new Date(ts), timeZone);
  return new Date(ts);
}

/** Calendar arithmetic on a Y/M/D triple — no timezone involved. */
export function addDays(year: number, month: number, day: number, n: number) {
  const t = new Date(Date.UTC(year, month - 1, day) + n * 86400000);
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

/** YYYY-MM-DD for an instant, rendered in the given zone. */
export function isoDateInZone(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone);
  const m = String(p.month).padStart(2, '0');
  const d = String(p.day).padStart(2, '0');
  return `${p.year}-${m}-${d}`;
}

/** YYYY-MM-DD for the calendar day `n` days after `date`, counted in the
 *  given zone's calendar (not by adding 24h spans — that drifts across a
 *  DST transition). */
export function isoDateNDaysLater(date: Date, n: number, timeZone: string): string {
  const p = localParts(date, timeZone);
  const d = addDays(p.year, p.month, p.day, n);
  const m = String(d.month).padStart(2, '0');
  const day = String(d.day).padStart(2, '0');
  return `${d.year}-${m}-${day}`;
}

/** ms until the next occurrence of `hour` local time in `timeZone`. */
export function msUntilNextLocalHour(hour: number, timeZone: string, from = new Date()): number {
  const p = localParts(from, timeZone);
  let target = instantOfLocal(p.year, p.month, p.day, hour, timeZone);
  if (target.getTime() <= from.getTime()) {
    const next = addDays(p.year, p.month, p.day, 1);
    target = instantOfLocal(next.year, next.month, next.day, hour, timeZone);
  }
  return target.getTime() - from.getTime();
}

/** ms until the next Monday at `hour` local time in `timeZone`. */
export function msUntilNextLocalMonday(hour: number, timeZone: string, from = new Date()): number {
  const p = localParts(from, timeZone);
  const daysUntilMonday = (1 - p.weekday + 7) % 7;
  if (daysUntilMonday === 0) {
    const today = instantOfLocal(p.year, p.month, p.day, hour, timeZone);
    if (today.getTime() > from.getTime()) return today.getTime() - from.getTime();
  }
  const offset = daysUntilMonday === 0 ? 7 : daysUntilMonday;
  const d = addDays(p.year, p.month, p.day, offset);
  return instantOfLocal(d.year, d.month, d.day, hour, timeZone).getTime() - from.getTime();
}

/** Human-readable local timestamp, e.g. "2026-10-30 08:00 HKT". */
export function formatLocal(ts: number, timeZone: string): string {
  const p = localParts(new Date(ts), timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)} ${timeZone}`;
}

/**
 * The deployment timezone, resolved in precedence order:
 *   1. the LEAVE_DIGEST_TIMEZONE row in app_config (an admin can change
 *      it on /admin/email without a redeploy),
 *   2. the APP_TIMEZONE environment variable,
 *   3. Asia/Hong_Kong.
 *
 * Lives here rather than in scheduler.ts because the digest renderer needs
 * the same zone to decide which calendar day a run belongs to.
 */
export async function resolveDeploymentTimezone(): Promise<string> {
  const fromConfig = await getConfigValue('LEAVE_DIGEST_TIMEZONE').catch(() => null);
  const fromEnv = (process.env.APP_TIMEZONE || '').trim();
  return normaliseTimezone(fromConfig || fromEnv || DEFAULT_TIMEZONE);
}

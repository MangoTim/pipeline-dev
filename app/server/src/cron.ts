// cron — a minimal 5-field cron evaluator.
//
// Fields, in order:  minute  hour  day-of-month  month  day-of-week
//
//   *         every value
//   */n       every n-th value
//   a-b       inclusive range
//   a-b/n     range with a step
//   a         a single value
//   a/n       a, a+n, a+2n … up to the field maximum (Vixie cron)
//   lists     comma-separated combination of any of the above
//
// Month names (JAN..DEC) and weekday names (SUN..SAT) are accepted, and
// day-of-week 7 is an alias for Sunday.
//
// Day-of-month / day-of-week combination follows Vixie cron: when BOTH
// fields are restricted the day matches if EITHER matches; when only one
// is restricted, that one has to match. ("0 0 13 * 5" = the 13th OR any
// Friday.)
//
// The scan runs on the *wall clock*, not on UTC instants. The caller
// passes the deployment time zone and we walk a pure calendar (Date.UTC
// used as a calendar, never read back as an instant) so the answer is
// "02:00 on the wall clock in this zone" — the way a human reads a cron
// line. Only the final match is converted back to an instant.

import { localParts, instantOfLocal } from './timezone.ts';

export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  /** True when the field was not a bare `*` — drives the dom/dow rule. */
  domRestricted: boolean;
  dowRestricted: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6
};

interface FieldSpec {
  min: number;
  max: number;
  names?: Record<string, number>;
}

const MINUTE_FIELD: FieldSpec = { min: 0, max: 59 };
const HOUR_FIELD: FieldSpec = { min: 0, max: 23 };
const DOM_FIELD: FieldSpec = { min: 1, max: 31 };
const MONTH_FIELD: FieldSpec = { min: 1, max: 12, names: MONTH_NAMES };
const DOW_FIELD: FieldSpec = { min: 0, max: 7, names: DOW_NAMES };

/** Parse a single cron field into the set of values it matches. */
function parseField(
  raw: string,
  spec: FieldSpec,
  label: string
): { values: number[]; restricted: boolean } {
  const field = raw.trim();
  if (!field) throw new Error(`cron: empty ${label} field`);

  const values = new Set<number>();
  for (const part of field.split(',')) {
    const seg = part.trim();
    if (!seg) throw new Error(`cron: empty ${label} entry in "${raw}"`);

    let step = 1;
    let rangePart = seg;
    const slash = seg.indexOf('/');
    if (slash >= 0) {
      rangePart = seg.slice(0, slash).trim();
      const stepRaw = seg.slice(slash + 1).trim();
      if (!/^\d+$/.test(stepRaw)) throw new Error(`cron: bad step "${stepRaw}" in ${label}`);
      step = Number(stepRaw);
      if (step < 1) throw new Error(`cron: step must be 1 or more in ${label}`);
    }

    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = spec.min;
      hi = spec.max;
    } else {
      const dash = rangePart.indexOf('-');
      if (dash >= 0) {
        lo = parseValue(rangePart.slice(0, dash), spec, label);
        hi = parseValue(rangePart.slice(dash + 1), spec, label);
      } else {
        lo = parseValue(rangePart, spec, label);
        // "a/n" means "from a to the end of the field, every n".
        hi = slash >= 0 ? spec.max : lo;
      }
    }
    if (lo > hi) throw new Error(`cron: inverted range in ${label} ("${seg}")`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }

  const out = [...values].sort((a, b) => a - b);
  return { values: out, restricted: field !== '*' };
}

function parseValue(token: string, spec: FieldSpec, label: string): number {
  const t = token.trim().toLowerCase();
  let n: number;
  if (spec.names && t in spec.names) {
    n = spec.names[t];
  } else if (/^\d+$/.test(t)) {
    n = Number(t);
  } else {
    throw new Error(`cron: bad ${label} value "${token}"`);
  }
  if (n < spec.min || n > spec.max) {
    throw new Error(`cron: ${label} value ${n} is outside ${spec.min}-${spec.max}`);
  }
  return n;
}

/** Parse a 5-field cron expression. Throws on anything malformed. */
export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron: expected 5 fields (minute hour dom month dow), got ${fields.length}`);
  }
  const minutes = parseField(fields[0], MINUTE_FIELD, 'minute');
  const hours = parseField(fields[1], HOUR_FIELD, 'hour');
  const dom = parseField(fields[2], DOM_FIELD, 'day-of-month');
  const months = parseField(fields[3], MONTH_FIELD, 'month');
  const dow = parseField(fields[4], DOW_FIELD, 'day-of-week');

  // Day-of-week 7 is Sunday, same as 0.
  const daysOfWeek = dow.values.map(d => (d === 7 ? 0 : d));
  // The 31st is not a valid day in every month, but that is the cron
  // convention — the schedule simply skips the months that are too short.

  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: [...new Set(daysOfWeek)].sort((a, b) => a - b),
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted
  };
}

/** Does this wall-clock instant satisfy the spec? */
export function cronMatches(
  spec: CronSpec,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  weekday: number
): boolean {
  if (!spec.minutes.includes(minute)) return false;
  if (!spec.hours.includes(hour)) return false;
  if (!spec.months.includes(month)) return false;

  if (spec.domRestricted && spec.dowRestricted) {
    if (!spec.daysOfMonth.includes(day) && !spec.daysOfWeek.includes(weekday)) return false;
  } else if (spec.domRestricted) {
    if (!spec.daysOfMonth.includes(day)) return false;
  } else if (spec.dowRestricted) {
    if (!spec.daysOfWeek.includes(weekday)) return false;
  }
  return true;
}

/** How far ahead the scan looks before giving up (366 days of minutes). */
const MAX_SCAN_MINUTES = 366 * 24 * 60;

/**
 * The next instant strictly after `from` that matches the cron
 * expression, or null when nothing matches within the scan horizon.
 */
export function nextCronMatch(
  expr: string,
  from: Date,
  timeZone: string
): Date | null {
  const spec = parseCron(expr);
  const p = localParts(from, timeZone);

  // Walk the wall clock as a pure calendar. `cursor` is a Date.UTC value
  // used only to carry (year, month, day, hour, minute) — it is never
  // read as an instant.
  let cursor = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);

  for (let i = 0; i < MAX_SCAN_MINUTES; i++) {
    cursor += 60_000;
    const d = new Date(cursor);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();

    if (cronMatches(spec, year, month, day, hour, minute, weekday)) {
      return instantOfLocal(year, month, day, hour, timeZone, minute);
    }
  }
  return null;
}

/** A one-line human-readable rendering of a spec, for the admin UI. */
export function describeCron(spec: CronSpec): string {
  const list = (v: number[]) => (v.length > 8 ? `${v.length} values` : v.join(','));
  return `${list(spec.minutes)} ${list(spec.hours)} ${list(spec.daysOfMonth)} ${list(spec.months)} ${list(spec.daysOfWeek)}`;
}

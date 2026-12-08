// Unit tests for the cron evaluator and the backup schedule's next-run
// computation. Both are pure functions over wall-clock times, so they
// can be tested without a database.
//
// Run with:  cd products/Demo_hku/webpage-react && bun test server/src/__tests__

import { describe, test, expect } from 'bun:test';
import { parseCron, cronMatches, nextCronMatch } from '../cron.ts';
import { nextRunAt, validateSchedule, type BackupSchedule } from '../backupSchedule.ts';

const TZ = 'Asia/Hong_Kong';

/** A schedule with everything explicit, so a test only states what it cares about. */
function schedule(patch: Partial<BackupSchedule> = {}): BackupSchedule {
  return {
    enabled: true,
    frequency: 'DAILY',
    hourOfDay: 2,
    dayOfWeek: 1,
    dayOfMonth: 1,
    customCron: '',
    retentionCount: 7,
    timezone: TZ,
    lastRunAt: null,
    lastRunResult: null,
    nextRunAt: null,
    ...patch
  };
}

/** Wall-clock parts of an instant in the test zone. */
function parts(d: Date): string {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  });
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(d)) if (p.type !== 'literal') o[p.type] = p.value;
  return `${o.year}-${o.month}-${o.day} ${o.hour}:${o.minute}`;
}

// ---------------------------------------------------------------- cron ---

describe('parseCron', () => {
  test('expands * to the full range', () => {
    const spec = parseCron('* * * * *');
    expect(spec.minutes).toHaveLength(60);
    expect(spec.hours).toHaveLength(24);
    expect(spec.daysOfMonth).toHaveLength(31);
    expect(spec.months).toHaveLength(12);
    expect(spec.daysOfWeek).toHaveLength(7);
    expect(spec.domRestricted).toBe(false);
    expect(spec.dowRestricted).toBe(false);
  });

  test('expands a step', () => {
    const spec = parseCron('*/15 * * * *');
    expect(spec.minutes).toEqual([0, 15, 30, 45]);
    expect(spec.minutes).toHaveLength(4);
  });

  test('expands a range', () => {
    const spec = parseCron('0 9-17 * * *');
    expect(spec.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
  });

  test('expands a range with a step', () => {
    const spec = parseCron('0 0-12/6 * * *');
    expect(spec.hours).toEqual([0, 6, 12]);
  });

  test('expands a comma list', () => {
    const spec = parseCron('0,30 8,20 * * *');
    expect(spec.minutes).toEqual([0, 30]);
    expect(spec.hours).toEqual([8, 20]);
  });

  test('treats day-of-week 7 as Sunday', () => {
    const spec = parseCron('0 0 * * 7');
    expect(spec.daysOfWeek).toEqual([0]);
  });

  test('accepts month and weekday names', () => {
    const spec = parseCron('0 0 * JAN MON');
    expect(spec.months).toEqual([1]);
    expect(spec.daysOfWeek).toEqual([1]);
  });

  test('rejects the wrong number of fields', () => {
    expect(() => parseCron('0 0 * *')).toThrow(/expected 5 fields/);
  });

  test('rejects an out-of-range value', () => {
    expect(() => parseCron('99 0 * * *')).toThrow(/outside/);
  });

  test('rejects a bad step', () => {
    expect(() => parseCron('*/x * * * *')).toThrow(/bad step/);
  });
});

describe('cronMatches', () => {
  test('a bare * matches every minute', () => {
    const spec = parseCron('* * * * *');
    expect(cronMatches(spec, 2026, 11, 16, 13, 37, 1)).toBe(true);
  });

  test('respects the minute and hour fields', () => {
    const spec = parseCron('30 2 * * *');
    expect(cronMatches(spec, 2026, 11, 16, 2, 30, 1)).toBe(true);
    expect(cronMatches(spec, 2026, 11, 16, 2, 31, 1)).toBe(false);
    expect(cronMatches(spec, 2026, 11, 16, 3, 30, 1)).toBe(false);
  });

  test('day-of-week 0 is Sunday', () => {
    const spec = parseCron('0 0 * * 0');
    // 2026-11-15 is a Sunday.
    expect(cronMatches(spec, 2026, 11, 15, 0, 0, 0)).toBe(true);
    expect(cronMatches(spec, 2026, 11, 16, 0, 0, 1)).toBe(false);
  });

  test('a restricted day-of-month AND day-of-week matches either', () => {
    // The 13th OR any Friday.
    const spec = parseCron('0 0 13 * 5');
    expect(cronMatches(spec, 2026, 11, 13, 0, 0, 5)).toBe(true);  // the 13th
    expect(cronMatches(spec, 2026, 11, 20, 0, 0, 5)).toBe(true);  // a Friday
    expect(cronMatches(spec, 2026, 11, 21, 0, 0, 6)).toBe(false); // neither
  });

  test('a restricted day-of-month alone requires that day', () => {
    const spec = parseCron('0 0 13 * *');
    expect(cronMatches(spec, 2026, 11, 13, 0, 0, 5)).toBe(true);
    expect(cronMatches(spec, 2026, 11, 20, 0, 0, 5)).toBe(false);
  });
});

describe('nextCronMatch', () => {
  test('finds the next daily run in the local zone', () => {
    // 2026-11-16 13:00 HKT → next 02:00 is the following morning.
    const from = new Date('2026-11-16T05:00:00Z');
    const next = nextCronMatch('0 2 * * *', from, TZ);
    expect(next).not.toBeNull();
    expect(parts(next!)).toBe('2026-11-17 02:00');
  });

  test('finds a run later the same day', () => {
    const from = new Date('2026-11-16T00:00:00Z'); // 08:00 HKT
    const next = nextCronMatch('0 2 * * *', from, TZ);
    expect(parts(next!)).toBe('2026-11-17 02:00');
  });

  test('handles a cron with minutes', () => {
    const from = new Date('2026-11-16T00:00:00Z'); // 08:00 HKT
    const next = nextCronMatch('*/30 * * * *', from, TZ);
    expect(parts(next!)).toBe('2026-11-16 08:30');
  });

  test('jumps to the right weekday', () => {
    const from = new Date('2026-11-16T00:00:00Z'); // Monday 08:00 HKT
    const next = nextCronMatch('0 3 * * 3', from, TZ); // Wednesdays
    expect(parts(next!)).toBe('2026-11-18 03:00');
  });

  test('respects the month field', () => {
    const from = new Date('2026-11-16T00:00:00Z');
    const next = nextCronMatch('0 0 1 1 *', from, TZ); // 1 January
    expect(parts(next!)).toBe('2027-01-01 00:00');
  });

  test('returns null for an expression that can never fire', () => {
    // 30 February.
    expect(nextCronMatch('0 0 30 2 *', new Date('2026-01-01T00:00:00Z'), TZ)).toBeNull();
  });
});

// ------------------------------------------------------------ schedule ---

describe('nextRunAt', () => {
  test('DAILY — rolls to tomorrow once today has passed', () => {
    const from = new Date('2026-11-16T03:00:00Z'); // 11:00 HKT
    const next = nextRunAt(schedule({ frequency: 'DAILY', hourOfDay: 2 }), from);
    expect(parts(next!)).toBe('2026-11-17 02:00');
  });

  test('DAILY — stays today when the hour is still ahead', () => {
    const from = new Date('2026-11-15T20:00:00Z'); // 2026-11-16 04:00 HKT
    const next = nextRunAt(schedule({ frequency: 'DAILY', hourOfDay: 5 }), from);
    expect(parts(next!)).toBe('2026-11-16 05:00');
  });

  test('HOURLY — fires on the next whole hour', () => {
    const from = new Date('2026-11-16T03:20:00Z'); // 11:20 HKT
    const next = nextRunAt(schedule({ frequency: 'HOURLY' }), from);
    expect(parts(next!)).toBe('2026-11-16 12:00');
  });

  test('HOURLY — crosses midnight', () => {
    const from = new Date('2026-11-15T16:30:00Z'); // 2026-11-16 00:30 HKT
    const next = nextRunAt(schedule({ frequency: 'HOURLY' }), from);
    expect(parts(next!)).toBe('2026-11-16 01:00');
  });

  test('WEEKLY — lands on the configured weekday', () => {
    // Monday 2026-11-16 11:00 HKT, weekly on Wednesday at 03:00.
    const from = new Date('2026-11-16T03:00:00Z');
    const next = nextRunAt(schedule({ frequency: 'WEEKLY', dayOfWeek: 3, hourOfDay: 3 }), from);
    expect(parts(next!)).toBe('2026-11-18 03:00');
  });

  test('WEEKLY — a week later when today\'s slot has passed', () => {
    // Monday 2026-11-16 11:00 HKT, weekly on Monday at 02:00.
    const from = new Date('2026-11-16T03:00:00Z');
    const next = nextRunAt(schedule({ frequency: 'WEEKLY', dayOfWeek: 1, hourOfDay: 2 }), from);
    expect(parts(next!)).toBe('2026-11-23 02:00');
  });

  test('MONTHLY — same month when the day is still ahead', () => {
    // 16 Nov 2026, monthly on the 20th at 01:00.
    const from = new Date('2026-11-16T03:00:00Z');
    const next = nextRunAt(schedule({ frequency: 'MONTHLY', dayOfMonth: 20, hourOfDay: 1 }), from);
    expect(parts(next!)).toBe('2026-11-20 01:00');
  });

  test('MONTHLY — next month when the day has passed', () => {
    const from = new Date('2026-11-16T03:00:00Z');
    const next = nextRunAt(schedule({ frequency: 'MONTHLY', dayOfMonth: 10, hourOfDay: 1 }), from);
    expect(parts(next!)).toBe('2026-12-10 01:00');
  });

  test('MONTHLY — rolls over the year boundary', () => {
    const from = new Date('2026-12-20T03:00:00Z'); // 20 Dec 2026 HKT
    const next = nextRunAt(schedule({ frequency: 'MONTHLY', dayOfMonth: 5, hourOfDay: 1 }), from);
    expect(parts(next!)).toBe('2027-01-05 01:00');
  });

  test('CUSTOM — uses the cron expression', () => {
    const from = new Date('2026-11-16T03:00:00Z'); // 11:00 HKT
    const next = nextRunAt(schedule({ frequency: 'CUSTOM', customCron: '0 */6 * * *' }), from);
    expect(parts(next!)).toBe('2026-11-16 12:00');
  });

  test('CUSTOM — no expression means no run', () => {
    const from = new Date('2026-11-16T03:00:00Z');
    expect(nextRunAt(schedule({ frequency: 'CUSTOM', customCron: '' }), from)).toBeNull();
  });

  test('CUSTOM — a broken expression means no run rather than a crash', () => {
    const from = new Date('2026-11-16T03:00:00Z');
    expect(nextRunAt(schedule({ frequency: 'CUSTOM', customCron: 'not a cron' }), from)).toBeNull();
  });

  test('the next run is always in the future', () => {
    const from = new Date('2026-11-16T03:00:00Z');
    for (const freq of ['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY'] as const) {
      const next = nextRunAt(schedule({ frequency: freq }), from);
      expect(next!.getTime()).toBeGreaterThan(from.getTime());
    }
  });
});

describe('validateSchedule', () => {
  const base = {
    enabled: true,
    frequency: 'DAILY',
    hourOfDay: 2,
    dayOfWeek: 1,
    dayOfMonth: 1,
    customCron: '',
    retentionCount: 7
  };

  test('accepts a sane schedule', () => {
    expect(validateSchedule(base)).toEqual([]);
  });

  test('rejects an unknown frequency', () => {
    expect(validateSchedule({ ...base, frequency: 'FORTNIGHTLY' })).toHaveLength(1);
  });

  test('rejects an out-of-range hour', () => {
    expect(validateSchedule({ ...base, hourOfDay: 24 })).toHaveLength(1);
    expect(validateSchedule({ ...base, hourOfDay: -1 })).toHaveLength(1);
  });

  test('rejects a bad retention count', () => {
    expect(validateSchedule({ ...base, retentionCount: 0 })).toHaveLength(1);
    expect(validateSchedule({ ...base, retentionCount: 400 })).toHaveLength(1);
  });

  test('CUSTOM needs a cron expression', () => {
    const problems = validateSchedule({ ...base, frequency: 'CUSTOM', customCron: '' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/cron expression is required/);
  });

  test('CUSTOM rejects a malformed cron expression', () => {
    const problems = validateSchedule({ ...base, frequency: 'CUSTOM', customCron: '0 0 *' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/invalid cron/);
  });
});

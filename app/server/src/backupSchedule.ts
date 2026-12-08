// backupSchedule — the server-side half of the backup schedule.
//
// The browser's localStorage snapshot cannot be scheduled from here: that
// data only exists in the browser, so no daemon can capture it while
// nobody is looking at the page. What the server DOES own is the
// PostgreSQL database, so the scheduled job takes a logical dump of it —
// the same dump the "Dump now" button takes — and prunes old copies.
//
// The schedule lives in `app_config`, the same key/value store the leave
// digest uses, so an admin can change it from the UI without a redeploy
// and the scheduler picks it up on the next tick.
//
// Times are LOCAL wall-clock times in the schedule's time zone (default:
// the deployment time zone, Asia/Hong_Kong unless an admin changed it).

import { getConfigValue, setConfigValue } from './appConfig.ts';
import { dumpDatabase, saveDbBackup, pruneOldDbBackups } from './dbBackup.ts';
import { databaseName } from './db.ts';
import { logAudit } from './audit.ts';
import { nextCronMatch, parseCron } from './cron.ts';
import {
  localParts,
  instantOfLocal,
  addDays,
  resolveDeploymentTimezone,
  normaliseTimezone
} from './timezone.ts';

export type BackupFrequency = 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'CUSTOM';

export const BACKUP_FREQUENCIES: BackupFrequency[] = [
  'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'CUSTOM'
];

export interface BackupSchedule {
  enabled: boolean;
  frequency: BackupFrequency;
  /** Local hour of day the job fires (0-23). */
  hourOfDay: number;
  /** Day of week for WEEKLY (0 = Sunday … 6 = Saturday). */
  dayOfWeek: number;
  /** Day of month for MONTHLY (1-28, so every month has it). */
  dayOfMonth: number;
  /** 5-field cron expression, used when frequency is CUSTOM. */
  customCron: string;
  /** How many dumps to keep on disk. */
  retentionCount: number;
  /** IANA time zone the schedule is expressed in. */
  timezone: string;
  /** ISO timestamp of the last run, or null if it never ran. */
  lastRunAt: string | null;
  /** Short result summary of the last run ("OK (1234 bytes)"). */
  lastRunResult: string | null;
  /** ISO timestamp of the next planned run, or null when disabled. */
  nextRunAt: string | null;
}

// app_config keys. Kept as constants so the seed in db.ts and the reader
// here cannot drift apart.
export const CONFIG_KEYS = {
  enabled: 'BACKUP_SCHEDULE_ENABLED',
  frequency: 'BACKUP_SCHEDULE_FREQUENCY',
  hour: 'BACKUP_SCHEDULE_HOUR',
  dayOfWeek: 'BACKUP_SCHEDULE_DAY_OF_WEEK',
  dayOfMonth: 'BACKUP_SCHEDULE_DAY_OF_MONTH',
  customCron: 'BACKUP_SCHEDULE_CUSTOM_CRON',
  retention: 'BACKUP_SCHEDULE_RETENTION',
  timezone: 'BACKUP_SCHEDULE_TIMEZONE',
  lastRunAt: 'BACKUP_SCHEDULE_LAST_RUN_AT',
  lastRunResult: 'BACKUP_SCHEDULE_LAST_RUN_RESULT'
} as const;

export const DEFAULT_SCHEDULE: Omit<
  BackupSchedule, 'timezone' | 'lastRunAt' | 'lastRunResult' | 'nextRunAt'
> = {
  enabled: true,
  frequency: 'DAILY',
  hourOfDay: 2,
  dayOfWeek: 1,
  dayOfMonth: 1,
  customCron: '',
  retentionCount: 7
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

async function readRaw(key: string): Promise<string | null> {
  try {
    return await getConfigValue(key);
  } catch {
    return null;
  }
}

/** Read the whole schedule from app_config, filling in defaults. */
export async function readSchedule(): Promise<BackupSchedule> {
  const [enabled, frequency, hour, dow, dom, cron, retention, tz, lastRunAt, lastRunResult] =
    await Promise.all([
      readRaw(CONFIG_KEYS.enabled),
      readRaw(CONFIG_KEYS.frequency),
      readRaw(CONFIG_KEYS.hour),
      readRaw(CONFIG_KEYS.dayOfWeek),
      readRaw(CONFIG_KEYS.dayOfMonth),
      readRaw(CONFIG_KEYS.customCron),
      readRaw(CONFIG_KEYS.retention),
      readRaw(CONFIG_KEYS.timezone),
      readRaw(CONFIG_KEYS.lastRunAt),
      readRaw(CONFIG_KEYS.lastRunResult)
    ]);

  const freq = (BACKUP_FREQUENCIES as string[]).includes(String(frequency))
    ? (String(frequency) as BackupFrequency)
    : DEFAULT_SCHEDULE.frequency;

  const deploymentTz = await resolveDeploymentTimezone();

  const schedule: BackupSchedule = {
    enabled: enabled === null ? DEFAULT_SCHEDULE.enabled : enabled !== 'false',
    frequency: freq,
    hourOfDay: clampInt(hour, 0, 23, DEFAULT_SCHEDULE.hourOfDay),
    dayOfWeek: clampInt(dow, 0, 6, DEFAULT_SCHEDULE.dayOfWeek),
    dayOfMonth: clampInt(dom, 1, 28, DEFAULT_SCHEDULE.dayOfMonth),
    customCron: (cron || '').trim(),
    retentionCount: clampInt(retention, 1, 365, DEFAULT_SCHEDULE.retentionCount),
    timezone: normaliseTimezone(tz || deploymentTz),
    lastRunAt: lastRunAt || null,
    lastRunResult: lastRunResult || null,
    nextRunAt: null
  };

  schedule.nextRunAt = schedule.enabled ? nextRunAt(schedule, new Date())?.toISOString() ?? null : null;
  return schedule;
}

/** Persist the schedule. `adminUserId` is recorded in app_config.updated_by. */
export async function writeSchedule(
  schedule: BackupSchedule,
  adminUserId: number | null
): Promise<void> {
  await setConfigValue(CONFIG_KEYS.enabled, schedule.enabled ? 'true' : 'false', adminUserId);
  await setConfigValue(CONFIG_KEYS.frequency, schedule.frequency, adminUserId);
  await setConfigValue(CONFIG_KEYS.hour, String(schedule.hourOfDay), adminUserId);
  await setConfigValue(CONFIG_KEYS.dayOfWeek, String(schedule.dayOfWeek), adminUserId);
  await setConfigValue(CONFIG_KEYS.dayOfMonth, String(schedule.dayOfMonth), adminUserId);
  await setConfigValue(CONFIG_KEYS.customCron, schedule.customCron, adminUserId);
  await setConfigValue(CONFIG_KEYS.retention, String(schedule.retentionCount), adminUserId);
  await setConfigValue(CONFIG_KEYS.timezone, schedule.timezone, adminUserId);
}

/** Days in a given month (1-12) of a given year. */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * The next instant the schedule fires, strictly after `from`.
 *
 * Returns null when the schedule cannot fire — a CUSTOM frequency whose
 * cron expression is missing or malformed.
 */
export function nextRunAt(
  schedule: BackupSchedule,
  from: Date,
  timeZone = schedule.timezone
): Date | null {
  const tz = normaliseTimezone(timeZone);
  const p = localParts(from, tz);

  switch (schedule.frequency) {
    case 'HOURLY': {
      let target = instantOfLocal(p.year, p.month, p.day, p.hour, tz, 0);
      if (target.getTime() <= from.getTime()) {
        const nextHour = (p.hour + 1) % 24;
        const day = p.hour === 23 ? addDays(p.year, p.month, p.day, 1) : p;
        target = instantOfLocal(day.year, day.month, day.day, nextHour, tz, 0);
      }
      return target;
    }

    case 'DAILY': {
      let target = instantOfLocal(p.year, p.month, p.day, schedule.hourOfDay, tz, 0);
      if (target.getTime() <= from.getTime()) {
        const d = addDays(p.year, p.month, p.day, 1);
        target = instantOfLocal(d.year, d.month, d.day, schedule.hourOfDay, tz, 0);
      }
      return target;
    }

    case 'WEEKLY': {
      const daysUntil = (schedule.dayOfWeek - p.weekday + 7) % 7;
      let d = addDays(p.year, p.month, p.day, daysUntil);
      let target = instantOfLocal(d.year, d.month, d.day, schedule.hourOfDay, tz, 0);
      if (target.getTime() <= from.getTime()) {
        d = addDays(d.year, d.month, d.day, 7);
        target = instantOfLocal(d.year, d.month, d.day, schedule.hourOfDay, tz, 0);
      }
      return target;
    }

    case 'MONTHLY': {
      let target = instantOfLocal(
        p.year, p.month,
        Math.min(schedule.dayOfMonth, daysInMonth(p.year, p.month)),
        schedule.hourOfDay, tz, 0
      );
      if (target.getTime() <= from.getTime()) {
        const year = p.month === 12 ? p.year + 1 : p.year;
        const month = p.month === 12 ? 1 : p.month + 1;
        target = instantOfLocal(
          year, month,
          Math.min(schedule.dayOfMonth, daysInMonth(year, month)),
          schedule.hourOfDay, tz, 0
        );
      }
      return target;
    }

    case 'CUSTOM': {
      if (!schedule.customCron.trim()) return null;
      try {
        return nextCronMatch(schedule.customCron, from, tz);
      } catch {
        return null;
      }
    }

    default:
      return null;
  }
}

/** Validate a candidate schedule, returning the list of problems. */
export function validateSchedule(candidate: {
  enabled: boolean;
  frequency: string;
  hourOfDay: number;
  dayOfWeek: number;
  dayOfMonth: number;
  customCron: string;
  retentionCount: number;
}): string[] {
  const problems: string[] = [];
  if (!(BACKUP_FREQUENCIES as string[]).includes(candidate.frequency)) {
    problems.push(`unknown frequency "${candidate.frequency}"`);
  }
  if (candidate.hourOfDay < 0 || candidate.hourOfDay > 23) {
    problems.push('hour must be 0–23');
  }
  if (candidate.dayOfWeek < 0 || candidate.dayOfWeek > 6) {
    problems.push('day of week must be 0–6');
  }
  if (candidate.dayOfMonth < 1 || candidate.dayOfMonth > 28) {
    problems.push('day of month must be 1–28');
  }
  if (candidate.retentionCount < 1 || candidate.retentionCount > 365) {
    problems.push('retention must be 1–365');
  }
  if (candidate.frequency === 'CUSTOM') {
    if (!candidate.customCron.trim()) {
      problems.push('a cron expression is required when the frequency is CUSTOM');
    } else {
      try {
        parseCron(candidate.customCron);
      } catch (e: any) {
        problems.push(`invalid cron expression — ${(e as Error).message}`);
      }
    }
  }
  return problems;
}

export interface BackupRunResult {
  ok: boolean;
  id?: string;
  createdAt?: string;
  sizeBytes?: number;
  counts?: Record<string, number>;
  pruned?: number;
  error?: string;
}

/**
 * Take a dump of the database, save it, prune old copies and record the
 * outcome. Used by both the scheduled job and the manual "Dump now"
 * button so retention is enforced the same way either way.
 */
export async function runBackupNow(
  retentionCount: number,
  actor: { username: string; userId: number | null; ipAddress: string }
): Promise<BackupRunResult> {
  try {
    const dump = await dumpDatabase(databaseName());
    const meta = await saveDbBackup(dump);
    const pruned = await pruneOldDbBackups(retentionCount);
    const rows = Object.values(meta.counts).reduce((a, b) => a + b, 0);

    await setConfigValue(CONFIG_KEYS.lastRunAt, new Date().toISOString(), actor.userId);
    await setConfigValue(
      CONFIG_KEYS.lastRunResult,
      `OK (${meta.sizeBytes} bytes · ${rows} rows)`,
      actor.userId
    );
    await logAudit({
      actorUsername: actor.username,
      actorUserId: actor.userId,
      actionType: 'DB_BACKUP_CREATE',
      resourceType: 'db_backup',
      resourceId: meta.id,
      summary:
        `PostgreSQL logical dump written (${meta.sizeBytes} bytes, ${rows} rows)` +
        (pruned > 0 ? ` · pruned ${pruned} old dump(s) (retention=${retentionCount})` : ''),
      ipAddress: actor.ipAddress
    });
    return {
      ok: true,
      id: meta.id,
      createdAt: meta.createdAt,
      sizeBytes: meta.sizeBytes,
      counts: meta.counts,
      pruned
    };
  } catch (e: any) {
    const message = (e as Error).message;
    await setConfigValue(CONFIG_KEYS.lastRunAt, new Date().toISOString(), actor.userId);
    await setConfigValue(CONFIG_KEYS.lastRunResult, `FAILED (${message})`, actor.userId);
    await logAudit({
      actorUsername: actor.username,
      actorUserId: actor.userId,
      actionType: 'DB_BACKUP_CREATE',
      resourceType: 'db_backup',
      resourceId: '',
      summary: `PostgreSQL logical dump failed — ${message}`,
      ipAddress: actor.ipAddress,
      success: false
    });
    return { ok: false, error: message };
  }
}

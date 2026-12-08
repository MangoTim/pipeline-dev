// scheduler — RFQ §2(c) leave digest schedules + the database backup job.
//
// Three jobs, each fired by a self-rescheduling setTimeout (not setInterval
// — that would drift). Each tick re-reads the schedule from app_config so
// an admin's edit on /admin/email (or /admin/backup) takes effect on the
// NEXT tick.
//
// The hours are LOCAL hours in the deployment timezone (default
// Asia/Hong_Kong), not UTC hours — "the daily digest at 08:00" has to
// mean 08:00 on the wall clock the recipients see. See timezone.ts.
//
// Idempotency is enforced by digest_runs inside runLeaveDigest /
// runWeeklyLeaveReport — re-entry on the same (job, date) is a no-op,
// so server restarts don't double-send.
//
// Shutdown: all timers are cleared on SIGTERM / SIGINT. No resources
// other than the timers are held.
//
// Note this handler does NOT exit the process — it does not own the HTTP
// server. index.ts registers the handler that closes the server and exits.

import { getConfigValue } from './appConfig.ts';
import { runLeaveDigest, runWeeklyLeaveReport } from './digest.ts';
import { readSchedule, nextRunAt, runBackupNow } from './backupSchedule.ts';
import {
  msUntilNextLocalHour,
  msUntilNextLocalMonday,
  resolveDeploymentTimezone,
  formatLocal
} from './timezone.ts';

// Bun's `setTimeout` returns a `Timer`, not the NodeJS-flavored Timeout
// that `NodeJS.Timeout` would suggest. Use the runtime-neutral
// `ReturnType<typeof setTimeout>` so the same code type-checks under
// both runtimes and under CI's `bun run`/Node fallback.
//
// A Set rather than an array: the backup job re-arms itself every few
// minutes, and an array would accumulate one stale handle per re-check
// for the lifetime of the process.
const timers = new Set<ReturnType<typeof setTimeout>>();

/** Arm a timer and forget it once it has fired. */
function arm(ms: number, fn: () => void): void {
  const t = setTimeout(() => {
    timers.delete(t);
    fn();
  }, ms);
  timers.add(t);
}

// How often the backup schedule is re-evaluated. A schedule change made
// in the admin UI has to take effect without waiting for the currently
// scheduled run, so the job never sleeps longer than this — it wakes up,
// re-reads app_config and recomputes the next run.
const BACKUP_RECHECK_MS = 5 * 60_000;

// The last "next backup at …" line written to the log, so the re-check
// loop only logs when the answer changes.
let lastLoggedNextRun = '';

export function startScheduler(): void {
  // Daily tick (configurable hour; default 08:00).
  scheduleDaily();
  // Weekly Monday tick (configurable hour; default 08:00 on Monday).
  scheduleWeekly();
  // Scheduled database dump (hourly / daily / weekly / monthly / cron).
  scheduleBackup();

  process.on('SIGTERM', stopScheduler);
  process.on('SIGINT', stopScheduler);
  console.log(
    '[scheduler] started — daily leave digest + weekly Monday leave report + scheduled backup'
  );
}

function stopScheduler(): void {
  for (const t of timers) clearTimeout(t);
  timers.clear();
  console.log('[scheduler] stopped');
}

function scheduleDaily(): void {
  void (async () => {
    try {
      const hour = await readHour('LEAVE_DIGEST_HOUR');
      const tz = await resolveDeploymentTimezone();
      const ms = msUntilNextLocalHour(hour, tz);
      console.log(
        `[scheduler] next daily leave digest at ${formatLocal(Date.now() + ms, tz)} ` +
        `(LEAVE_DIGEST_HOUR=${hour}, tz=${tz})`
      );
      arm(ms, () => {
        void (async () => {
          try {
            await runLeaveDigest();
          } catch (e: any) {
            console.error('[scheduler] daily digest crashed:', e);
          } finally {
            scheduleDaily();
          }
        })();
      });
    } catch (e: any) {
      console.error('[scheduler] scheduleDaily failed:', e);
    }
  })();
}

function scheduleWeekly(): void {
  void (async () => {
    try {
      const hour = await readHour('WEEKLY_LEAVE_REPORT_HOUR');
      const tz = await resolveDeploymentTimezone();
      const ms = msUntilNextLocalMonday(hour, tz);
      console.log(
        `[scheduler] next weekly leave report at ${formatLocal(Date.now() + ms, tz)} ` +
        `(WEEKLY_LEAVE_REPORT_HOUR=${hour}, tz=${tz})`
      );
      arm(ms, () => {
        void (async () => {
          try {
            await runWeeklyLeaveReport();
          } catch (e: any) {
            console.error('[scheduler] weekly digest crashed:', e);
          } finally {
            scheduleWeekly();
          }
        })();
      });
    } catch (e: any) {
      console.error('[scheduler] scheduleWeekly failed:', e);
    }
  })();
}

async function readHour(key: string): Promise<number> {
  const v = await getConfigValue(key).catch(() => null);
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 23) return 8;
  return Math.floor(n);
}

/**
 * The scheduled database dump.
 *
 * The schedule lives in app_config, so it is re-read on every tick: an
 * admin changing the hour or the frequency on /admin/backup takes effect
 * on the next run without a redeploy. The job dumps the PostgreSQL
 * tables the server owns and prunes old copies — the browser's
 * localStorage snapshot cannot be scheduled from here because that data
 * only exists in the browser.
 */
function scheduleBackup(): void {
  void (async () => {
    try {
      const schedule = await readSchedule();

      if (!schedule.enabled) {
        console.log('[scheduler] backup schedule is disabled — re-checking in 5 min');
        arm(BACKUP_RECHECK_MS, scheduleBackup);
        return;
      }

      const next = nextRunAt(schedule, new Date());
      if (!next) {
        console.warn(
          `[scheduler] backup schedule (${schedule.frequency}) has no valid next run — re-checking in 5 min`
        );
        arm(BACKUP_RECHECK_MS, scheduleBackup);
        return;
      }

      const ms = next.getTime() - Date.now();
      // The schedule is re-checked every few minutes, so only log when the
      // next run actually changes — otherwise the log fills with the same
      // line every five minutes.
      const nextKey = `${next.getTime()}|${schedule.frequency}|${schedule.retentionCount}`;
      if (nextKey !== lastLoggedNextRun) {
        lastLoggedNextRun = nextKey;
        console.log(
          `[scheduler] next backup at ${formatLocal(next.getTime(), schedule.timezone)} ` +
          `(${schedule.frequency}, keeping ${schedule.retentionCount})`
        );
      }

      if (ms > BACKUP_RECHECK_MS) {
        // The next run is further away than the re-check interval: sleep
        // for one interval and recompute, so an admin's change to the
        // schedule takes effect within minutes rather than at the next
        // scheduled run.
        arm(BACKUP_RECHECK_MS, scheduleBackup);
        return;
      }

      arm(ms, () => {
        void (async () => {
          try {
            // Re-read the schedule at fire time so a retention change made
            // since the run was scheduled is honoured.
            const current = await readSchedule();
            const r = await runBackupNow(current.retentionCount, {
              username: 'scheduler',
              userId: null,
              ipAddress: 'scheduler'
            });
            if (r.ok) {
              console.log(`[scheduler] backup written: ${r.id} (${r.sizeBytes} bytes)`);
            } else {
              console.error(`[scheduler] backup failed: ${r.error}`);
            }
          } catch (e: any) {
            console.error('[scheduler] backup crashed:', e);
          } finally {
            scheduleBackup();
          }
        })();
      });
    } catch (e: any) {
      console.error('[scheduler] scheduleBackup failed:', e);
      arm(BACKUP_RECHECK_MS, scheduleBackup);
    }
  })();
}

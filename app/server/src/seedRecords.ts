// Seed the database with the demo dataset.
//
// The browser bundle carries the same fixtures (BOOKINGS / LEAVE in
// src/lib/data.ts), but a bundle is per-browser: a booking filed by
// Calvin on his laptop was invisible to Michael until the demo was
// restarted with a new build. The database is the shared copy, so the
// fixtures are written into it here and every browser reads the same
// rows back.
//
// The fixtures are relative to "today" (dPlus(+1), dPlus(+2), …) so a
// demo that runs for a week would otherwise show a week-old calendar.
// A fixture that has fallen into the past is moved forward again — the
// offset it was authored with is preserved, the status and the booker
// are not touched (a booking somebody cancelled stays cancelled).
import type pg from 'pg';
import { BOOKINGS, LEAVE, ROOMS, TASKS, USERS } from '../../src/lib/data.ts';
import { todayISO, addDaysISO } from '../../src/lib/app.ts';

/** The day the server booted — the anchor the fixture offsets were
 *  authored against. */
const BOOT_TODAY = todayISO();

/** Whole days between two YYYY-MM-DD strings. */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/** The fixture offsets, derived once from the imported fixtures. */
const BOOKING_OFFSETS = BOOKINGS.map(b => daysBetween(BOOT_TODAY, b.date));
const LEAVE_START_OFFSETS = LEAVE.map(l => daysBetween(BOOT_TODAY, l.startDate));
const LEAVE_END_OFFSETS = LEAVE.map(l => daysBetween(BOOT_TODAY, l.endDate));
const TASK_DUE_OFFSETS = TASKS.map(t => daysBetween(BOOT_TODAY, t.dueDate));

export interface SeedSyncResult {
  bookingsInserted: number;
  bookingsRefreshed: number;
  leaveInserted: number;
  leaveRefreshed: number;
  tasksInserted: number;
  tasksRefreshed: number;
}

/**
 * Write the demo fixtures into the database.
 *
 * Bookings are identified by their ref (RB-0001 …), which never
 * changes. Leave records have no stable key of their own (the natural
 * key contains the start date, which moves with the fixture), so they
 * carry a `source = 'SEED'` marker and are matched on
 * (user_source, user_id, type).
 */
export async function syncSeedRecords(pool: pg.Pool): Promise<SeedSyncResult> {
  const result: SeedSyncResult = {
    bookingsInserted: 0, bookingsRefreshed: 0,
    leaveInserted: 0, leaveRefreshed: 0,
    tasksInserted: 0, tasksRefreshed: 0
  };
  const today = todayISO();

  // ---------------- Bookings ----------------
  for (let i = 0; i < BOOKINGS.length; i++) {
    const b = BOOKINGS[i];
    const date = addDaysISO(today, BOOKING_OFFSETS[i]);
    const room = ROOMS.find(r => r.id === b.roomId);
    const booker = USERS.find(u => u.id === b.bookedById);
    const existing = await pool.query(
      `SELECT date::text FROM booking_records WHERE ref = $1`,
      [b.ref]
    );
    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO booking_records
           (ref, room_id, room_name, booked_by_id, booked_by_source,
            booked_by_name, booked_by_email, booked_by_team,
            date, start_time, end_time, purpose, status, support_requests,
            it_support, team, cups_of_tea, warm_water, cool_water, ipads,
            created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW(),NOW())
         ON CONFLICT (ref) DO NOTHING`,
        [
          b.ref,
          b.roomId,
          room?.name || '',
          b.bookedById,
          booker?.source || 'LOCAL',
          booker?.displayName || '',
          booker?.email || '',
          booker?.team || '',
          date,
          b.startTime,
          b.endTime,
          b.purpose,
          b.status,
          b.supportRequests || '',
          !!b.itSupport,
          booker?.team || '',
          b.cupsOfTea || 0,
          b.warmWater || 0,
          b.coolWater || 0,
          b.iPads || 0
        ]
      );
      result.bookingsInserted++;
    } else if (String(existing.rows[0].date) < today) {
      // The fixture has aged out — move it forward again, keeping the
      // status and the booker (a cancelled booking stays cancelled).
      await pool.query(
        `UPDATE booking_records
            SET date = $1, start_time = $2, end_time = $3, purpose = $4,
                room_id = $5, room_name = $6, support_requests = $7,
                it_support = $8, cups_of_tea = $9, warm_water = $10,
                cool_water = $11, ipads = $12, updated_at = NOW()
          WHERE ref = $13`,
        [
          date, b.startTime, b.endTime, b.purpose,
          b.roomId, room?.name || '', b.supportRequests || '',
          !!b.itSupport, b.cupsOfTea || 0, b.warmWater || 0,
          b.coolWater || 0, b.iPads || 0, b.ref
        ]
      );
      result.bookingsRefreshed++;
    }
  }

  // ---------------- Leave ----------------
  for (let i = 0; i < LEAVE.length; i++) {
    const l = LEAVE[i];
    const start = addDaysISO(today, LEAVE_START_OFFSETS[i]);
    const end = addDaysISO(today, LEAVE_END_OFFSETS[i]);
    const person = USERS.find(u => u.id === l.userId);
    const existing = await pool.query(
      `SELECT id, end_date::text FROM leave_records
        WHERE source = 'SEED' AND user_source = 'LOCAL' AND user_id = $1 AND type = $2`,
      [l.userId, l.type]
    );
    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO leave_records
           (id, user_source, user_id, type, start_date, end_date, note,
            status, team, display_name, source, created_at, updated_at)
         VALUES (nextval('leave_records_id_seq'::regclass), 'LOCAL', $1, $2, $3, $4, $5,
                 'APPROVED', $6, $7, 'SEED', NOW(), NOW())
         ON CONFLICT (user_source, user_id, start_date, type) DO NOTHING`,
        [l.userId, l.type, start, end, l.note || '', person?.team || '', person?.displayName || '']
      );
      result.leaveInserted++;
    } else if (String(existing.rows[0].end_date) < today) {
      await pool.query(
        `UPDATE leave_records
            SET start_date = $1, end_date = $2, note = $3, updated_at = NOW()
          WHERE id = $4`,
        [start, end, l.note || '', existing.rows[0].id]
      );
      result.leaveRefreshed++;
    }
  }

  // ---------------- Tasks ----------------
  //
  // A task keeps its bundle id, so the fixture is matched on the id and
  // the browser drops its own copy once the database holds the row. Only
  // the due date is re-dated — an admin who retitled a task or moved it
  // to another assignee keeps that edit across a restart.
  for (let i = 0; i < TASKS.length; i++) {
    const t = TASKS[i];
    const due = addDaysISO(today, TASK_DUE_OFFSETS[i]);
    const existing = await pool.query(
      `SELECT due_date::text FROM task_records WHERE id = $1`,
      [t.id]
    );
    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO task_records
           (id, title, description, status, priority, due_date, assigned_by_id,
            assignee_id, progress_percent, completion_note, completed_at, source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SEED')
         ON CONFLICT (id) DO NOTHING`,
        [
          t.id, t.title, t.description || '', t.status, t.priority, due,
          t.assignedById, t.assigneeId, t.progressPercent || 0,
          t.completionNote || '', t.completedAt ?? null
        ]
      );
      result.tasksInserted++;
    } else if (String(existing.rows[0].due_date) < today) {
      await pool.query(
        `UPDATE task_records SET due_date = $1, updated_at = NOW() WHERE id = $2`,
        [due, t.id]
      );
      result.tasksRefreshed++;
    }
  }

  return result;
}

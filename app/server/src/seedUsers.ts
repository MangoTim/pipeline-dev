// Write the bundle's seed accounts into the database.
//
// The seed USERS[] used to live only in the browser bundle, which meant
// an admin's edit (a new team, a new title, a disabled account) was
// invisible on every other machine — and an account created through
// /admin/users was invisible everywhere, because it was only ever
// written to one browser's localStorage.
//
// The database is now the shared copy. The bundle rows are inserted
// once (INSERT … ON CONFLICT DO NOTHING) and never overwritten, so an
// admin's edit to a seed account survives every restart.

import type pg from 'pg';
import { USERS } from '../../src/lib/data.ts';

export interface SeedUsersResult {
  inserted: number;
  skipped: number;
}

export async function syncSeedUsers(pool: pg.Pool): Promise<SeedUsersResult> {
  const result: SeedUsersResult = { inserted: 0, skipped: 0 };
  for (const u of USERS) {
    const r = await pool.query(
      `INSERT INTO app_users
         (id, username, display_name, email, team, title, role, source, enabled,
          morning_digest_enabled, monday_report_enabled, origin)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'SEED')
       ON CONFLICT DO NOTHING`,
      [
        u.id,
        u.username,
        u.displayName,
        u.email ?? '',
        u.team || 'Unassigned',
        u.title ?? '',
        u.role,
        u.source === 'DEMO' ? 'DEMO' : 'LOCAL',
        u.enabled !== false,
        u.morningTeamDigestEnabled !== false,
        u.mondayTwoWeekLeaveReportEnabled === true
      ]
    );
    if ((r.rowCount ?? 0) > 0) result.inserted++;
    else result.skipped++;
  }
  return result;
}

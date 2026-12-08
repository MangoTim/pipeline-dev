// app_users — the admin-managed LOCAL/DEMO account directory.
//
// The bundle USERS[] used to be the only copy of a seed account, and an
// admin-created account only ever lived in one browser's localStorage.
// Both are gone: the bundle seeds are written into this table at boot
// (server/src/seedUsers.ts) and every admin edit lands here, so an
// account created on one laptop is selectable on the /login picker of
// every other one.
//
// SSO accounts are NOT stored here — they live in sso_users (a separate
// allowlist with ids >= 10000). This table only carries LOCAL/DEMO
// accounts, which keeps the two id spaces apart.

import { getPool } from './db.ts';

export type AppRole = 'USER' | 'TASK_MANAGER' | 'ADMIN' | 'AUDITOR';
export type AppSource = 'LOCAL' | 'DEMO';

export interface AppDbUser {
  id: number;
  username: string;
  displayName: string;
  email: string;
  team: string;
  title: string;
  role: AppRole;
  source: AppSource;
  enabled: boolean;
  morningTeamDigestEnabled: boolean;
  mondayTwoWeekLeaveReportEnabled: boolean;
  origin: 'SEED' | 'ADMIN';
  createdAt: string;
  updatedAt: string;
}

export interface AppUserInput {
  displayName: string;
  username?: string;
  email?: string;
  role: AppRole;
  team?: string;
  title?: string;
  enabled?: boolean;
  source?: AppSource;
}

export class AppUsernameTakenError extends Error {
  constructor(username: string) { super(`username already registered: ${username}`); }
}

const SELECT_COLS = `id, username, display_name, email, team, title, role, source, enabled,
                     morning_digest_enabled, monday_report_enabled, origin, created_at, updated_at`;

export async function listAppUsers(): Promise<AppDbUser[]> {
  const r = await getPool().query(`SELECT ${SELECT_COLS} FROM app_users ORDER BY id`);
  return r.rows.map(rowToUser);
}

export async function getAppUserById(id: number): Promise<AppDbUser | null> {
  const r = await getPool().query(`SELECT ${SELECT_COLS} FROM app_users WHERE id = $1 LIMIT 1`, [id]);
  if (r.rowCount === 0) return null;
  return rowToUser(r.rows[0]);
}

export async function getAppUserByUsername(username: string): Promise<AppDbUser | null> {
  const r = await getPool().query(
    `SELECT ${SELECT_COLS} FROM app_users WHERE lower(username) = lower($1) LIMIT 1`,
    [username]
  );
  if (r.rowCount === 0) return null;
  return rowToUser(r.rows[0]);
}

/** Create a LOCAL/DEMO account. The id comes from app_users_id_seq
 *  (starts at 900000) so it can never collide with a seed id (1..24)
 *  or with an SSO id (10000+). */
export async function createAppUser(input: AppUserInput): Promise<AppDbUser> {
  const username = (input.username || deriveUsername(input.displayName)).slice(0, 64);
  try {
    const r = await getPool().query(
      `INSERT INTO app_users
         (id, username, display_name, email, team, title, role, source, enabled,
          morning_digest_enabled, monday_report_enabled, origin)
       VALUES (nextval('app_users_id_seq'::regclass), $1, $2, $3, $4, $5, $6, $7, $8, TRUE, FALSE, 'ADMIN')
       RETURNING ${SELECT_COLS}`,
      [
        username,
        input.displayName,
        input.email ?? '',
        input.team || 'Unassigned',
        input.title ?? '',
        input.role,
        input.source ?? 'LOCAL',
        input.enabled !== false
      ]
    );
    return rowToUser(r.rows[0]);
  } catch (e: any) {
    if (e && e.code === '23505') throw new AppUsernameTakenError(username);
    throw e;
  }
}

export async function updateAppUser(
  id: number,
  input: Partial<AppUserInput>,
  updatedBy: number | null = null
): Promise<AppDbUser | null> {
  const sets: string[] = [];
  const vals: any[] = [];
  let i = 1;
  if (input.displayName !== undefined) { sets.push(`display_name = $${i++}`); vals.push(input.displayName); }
  if (input.username    !== undefined) { sets.push(`username = $${i++}`);    vals.push(input.username); }
  if (input.email       !== undefined) { sets.push(`email = $${i++}`);       vals.push(input.email); }
  if (input.team        !== undefined) { sets.push(`team = $${i++}`);        vals.push(input.team); }
  if (input.title       !== undefined) { sets.push(`title = $${i++}`);       vals.push(input.title); }
  if (input.role        !== undefined) { sets.push(`role = $${i++}`);        vals.push(input.role); }
  if (input.enabled     !== undefined) { sets.push(`enabled = $${i++}`);     vals.push(input.enabled); }
  sets.push(`updated_at = NOW()`);
  void updatedBy;
  vals.push(id);
  try {
    const r = await getPool().query(
      `UPDATE app_users SET ${sets.join(', ')} WHERE id = $${i} RETURNING ${SELECT_COLS}`,
      vals
    );
    if (r.rowCount === 0) return null;
    return rowToUser(r.rows[0]);
  } catch (e: any) {
    if (e && e.code === '23505') throw new AppUsernameTakenError(String(input.username ?? ''));
    throw e;
  }
}

export async function deleteAppUser(id: number): Promise<boolean> {
  const r = await getPool().query('DELETE FROM app_users WHERE id = $1 AND origin = $2', [id, 'ADMIN']);
  return (r.rowCount ?? 0) > 0;
}

/** Seed rows are written by the boot-time sync, never by an admin
 *  action — an admin "deletes" one by disabling it. */
export async function isSeedAppUser(id: number): Promise<boolean> {
  const r = await getPool().query(`SELECT origin FROM app_users WHERE id = $1 LIMIT 1`, [id]);
  if (r.rowCount === 0) return false;
  return String(r.rows[0].origin) === 'SEED';
}

// ---------- helpers ----------

/** "Dr. Jane Doe" → "dr.jane.doe"; matches the browser's own derivation
 *  so a user created through the API and one created through the page
 *  end up with the same username. */
function deriveUsername(displayName: string): string {
  const s = String(displayName || '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '.')
    .replace(/^\.+|\.+$/g, '');
  return s || `user${Date.now().toString(36)}`;
}

function rowToUser(r: any): AppDbUser {
  const ts = (v: any): string => v instanceof Date ? v.toISOString() : (v ?? null);
  return {
    id: Number(r.id),
    username: r.username,
    displayName: r.display_name,
    email: r.email ?? '',
    team: r.team ?? '',
    title: r.title ?? '',
    role: r.role,
    source: r.source === 'DEMO' ? 'DEMO' : 'LOCAL',
    enabled: r.enabled !== false,
    morningTeamDigestEnabled: r.morning_digest_enabled !== false,
    mondayTwoWeekLeaveReportEnabled: r.monday_report_enabled === true,
    origin: r.origin === 'SEED' ? 'SEED' : 'ADMIN',
    createdAt: ts(r.created_at),
    updatedAt: ts(r.updated_at)
  };
}

// User admin — enable/disable + role change, admin-created local users.
//
// Persistence: the DATABASE is the shared copy (see api/users.ts); the
// browser's localStorage is a cache of it. That is what makes an account
// an admin created show up on the /login picker of every other browser,
// and what makes an edit to a seeded account (a new team, a disabled
// login) visible to the whole demo.
//
// The localStorage buckets below are still written on every change —
// they keep the app usable when the server cannot be reached, and they
// carry the browser-only preferences (the digest toggles).
//
// Three storage buckets:
//   1. engg_user_user_overrides  — id/enabled/role patches for SEED users
//   2. engg_user_created         — full LocalUser objects admins created
//                                  (id starts at 900000 to stay clear of
//                                  the seed ids and the SSO id space)
//   3. the server directory       — the authoritative copy of both
import type { User, Role } from './types';
import { USERS } from './data';
import { AppUsers } from './api/users';
import { Session, ROLE } from './app';

const LS_KEY_OVERRIDES   = 'engg_user_user_overrides';
const LS_KEY_CREATED     = 'engg_user_created';
const LS_KEY_PROFILE_OVR = 'engg_user_profile_overrides';

/** First id handed out to an admin-created account. Well clear of the
 *  seed ids (1..24) and of the SSO id space (10000+), so a LOCAL account
 *  and an SSO account can never be confused for one another. The server
 *  hands out the same range (app_users_id_seq). */
export const CREATED_USER_ID_BASE = 900000;

/** Fired on `window` whenever the admin-managed user records change
 *  (create / delete / role / enable-disable). Consumers that cache the
 *  directory (UsersContext) listen for it so a newly created admin
 *  account shows up immediately — e.g. on the /login picker — without
 *  needing a full page reload. */
export const USERS_CHANGED_EVENT = 'engg:users-changed';

function notifyUsersChanged(): void {
  try { window.dispatchEvent(new Event(USERS_CHANGED_EVENT)); }
  catch { /* ignore — non-browser context */ }
}

// ---------------------------------------------------------------------------
// The server directory (cached)
//
// GET /api/users returns every LOCAL/DEMO account the server knows
// about. It is cached here — module level — because AuthContext cannot
// use the UsersContext hook (it sits above it in the tree) and both need
// to resolve the same account by id: the /login picker lists a row and
// signIn() has to find that exact row.
// ---------------------------------------------------------------------------
let dbDirectory: User[] = [];

/** Replace the cached server directory. */
export function setDbDirectory(list: User[]): void {
  dbDirectory = list.map(u => ({ ...u, source: u.source === 'DEMO' ? 'DEMO' : 'LOCAL' }));
  notifyUsersChanged();
}

/** The cached server directory. */
export function getDbDirectory(): User[] {
  return dbDirectory;
}

/** True when the server knows this account (i.e. it can be written back
 *  through /api/users). */
export function isDbUser(id: number): boolean {
  return dbDirectory.some(u => u.id === id);
}

/** Guards against two concurrent push-ups (the boot reload and the
 *  session-change reload can overlap) creating the same account twice. */
let pushInFlight = false;


export interface UserProfileOverride {
  id: number;                   // any user id (seed, created, or SSO — keyed by their local id)
  displayName?: string;
  title?: string;
  team?: string;
  email?: string;               // for LOCAL/DEMO users only; SSO emails persist via /api/sso/users/me
}

function loadProfileOverrides(): UserProfileOverride[] {
  try { return JSON.parse(localStorage.getItem(LS_KEY_PROFILE_OVR) || '[]'); }
  catch { return []; }
}
function persistProfileOverrides(list: UserProfileOverride[]): void {
  try { localStorage.setItem(LS_KEY_PROFILE_OVR, JSON.stringify(list)); }
  catch { /* ignore */ }
}

/** Returns the active profile override for `userId`, or undefined if none.
 *  Used by AuthContext to apply the user's self-service changes to the
 *  session-derived User view, so the rest of the app sees the new values
 *  immediately after Save. */
export function getProfileOverride(userId: number): UserProfileOverride | undefined {
  return loadProfileOverrides().find(o => o.id === userId);
}

/** User-driven profile edit (RFQ §2(d) — "Allows users to manage their own
 *  profile settings"). Stores displayName / title / team / email in LS
 *  keyed by the user's id. Pass `undefined` to leave a field untouched;
 *  pass `null` to clear it (used by the form to differentiate "user
 *  cleared the input" from "user didn't include this field in the
 *  save").
 *
 *  Note: for SSO users the email is persisted separately via
 *  /api/sso/users/me — this helper's `email` field is only effective
 *  for LOCAL/DEMO users (no DB row to update). The form on /profile
 *  branches by `user.source` and calls the right path. */
export function setSelfProfile(
  userId: number,
  patch: {
    displayName?: string | null;
    title?: string | null;
    team?: string | null;
    email?: string | null;
  }
): UserProfileOverride {
  const list = loadProfileOverrides();
  let entry = list.find(o => o.id === userId);
  if (!entry) {
    entry = { id: userId };
    list.push(entry);
  }
  if ('displayName' in patch) entry.displayName = patch.displayName ?? undefined;
  if ('title'       in patch) entry.title       = patch.title       ?? undefined;
  if ('team'        in patch) entry.team        = patch.team        ?? undefined;
  if ('email'       in patch) entry.email       = patch.email       ?? undefined;
  persistProfileOverrides(list);
  return entry;
}

interface UserOverride {
  id: number;            // seed user id
  enabled: boolean;
  role: Role;
  /** Fields the admin edited locally. The server copy is authoritative,
   *  but these keep the edit visible in this browser even when the
   *  server could not be reached at the time. */
  displayName?: string;
  username?: string;
  email?: string;
  team?: string;
  title?: string;
}

export interface CreatedLocalUser {
  id: number;
  username: string;
  displayName: string;
  team: string;
  title: string;
  role: Role;
  source: 'LOCAL';
  email?: string;
  enabled: boolean;
  morningTeamDigestEnabled: boolean;
  mondayTwoWeekLeaveReportEnabled: boolean;
}

function loadOverrides(): UserOverride[] {
  try { return JSON.parse(localStorage.getItem(LS_KEY_OVERRIDES) || '[]'); } catch { return []; }
}
function persistOverrides(list: UserOverride[]): void {
  try { localStorage.setItem(LS_KEY_OVERRIDES, JSON.stringify(list)); } catch { /* ignore */ }
  notifyUsersChanged();
}

function loadCreated(): CreatedLocalUser[] {
  try { return JSON.parse(localStorage.getItem(LS_KEY_CREATED) || '[]'); } catch { return []; }
}
function persistCreated(list: CreatedLocalUser[]): void {
  try { localStorage.setItem(LS_KEY_CREATED, JSON.stringify(list)); } catch { /* ignore */ }
  notifyUsersChanged();
}

function applySeedOverrides(users: User[]): User[] {
  const overrides = loadOverrides();
  return users.map(u => {
    const o = overrides.find(x => x.id === u.id);
    if (!o) return u;
    return {
      ...u,
      enabled: o.enabled,
      role: o.role,
      displayName: o.displayName ?? u.displayName,
      username: o.username ?? u.username,
      email: o.email ?? u.email,
      team: o.team ?? u.team,
      title: o.title ?? u.title
    };
  });
}

/** True if a user with this id originates from the seed USERS array (vs an
 *  admin-created local user stored in LS). */
export function isSeedUser(id: number): boolean {
  return USERS.some(u => u.id === id);
}

export const UserAdmin = {
  all(): User[] {
    // Three sources, merged by id:
    //
    //   1. the bundled seed accounts, with the browser's own
    //      enabled/role overrides applied
    //   2. accounts this browser created before the server knew about them
    //   3. the server directory — the authoritative copy
    //
    // The server wins for the ids it knows. A bundled row whose username
    // the server has taken over is dropped, so renaming an account never
    // leaves two rows for the same person in the directory.
    const db = dbDirectory;
    const dbIds = new Set(db.map(u => u.id));
    const dbNames = new Set(db.map(u => (u.username || '').toLowerCase()).filter(Boolean));

    const out: User[] = [];
    const at = new Map<number, number>();
    const put = (u: User) => {
      const i = at.get(u.id);
      if (i != null) { out[i] = u; return; }
      at.set(u.id, out.length);
      out.push(u);
    };

    for (const u of applySeedOverrides(USERS)) {
      if (dbNames.has((u.username || '').toLowerCase())) continue;  // the server has this person
      put(u);
    }
    for (const u of loadCreated()) {
      if (dbIds.has(u.id)) continue;
      if (dbNames.has((u.username || '').toLowerCase())) continue;
      put(u);
    }
    for (const u of db) put(u);
    return out;
  },
  byId(id: number): User | undefined {
    return this.all().find(u => u.id === id);
  },

  /** Enable / disable an account. Writes to the server when it knows the
   *  account (so the change applies everywhere) and always updates the
   *  browser's own copy. */
  async setEnabled(userId: number, enabled: boolean): Promise<User | null> {
    const target = this.byId(userId);
    if (!target) return null;
    // Seed accounts carry their patch in the overrides bucket.
    const list = loadOverrides();
    let entry = list.find(o => o.id === userId);
    if (!entry) {
      const seed = USERS.find(u => u.id === userId);
      entry = { id: userId, enabled: seed?.enabled ?? true, role: seed?.role ?? target.role };
      list.push(entry);
    }
    entry.enabled = enabled;
    persistOverrides(list);
    await this.pushToServer(userId, { enabled });
    return { ...target, enabled };
  },

  /** Change an account's role. Writes to the server when it knows the
   *  account (so the change applies everywhere) and always updates the
   *  browser's own copy. */
  async setRole(userId: number, role: Role): Promise<User | null> {
    const target = this.byId(userId);
    if (!target) return null;
    const list = loadOverrides();
    let entry = list.find(o => o.id === userId);
    if (!entry) {
      const seed = USERS.find(u => u.id === userId);
      entry = { id: userId, enabled: seed?.enabled ?? target.enabled, role: seed?.role ?? target.role };
      list.push(entry);
    }
    entry.role = role;
    persistOverrides(list);
    await this.pushToServer(userId, { role });
    return { ...target, role };
  },

  /** Send a field change to the server when the account is one it knows.
   *  Best-effort: a failure leaves the browser copy as it is. */
  async pushToServer(id: number, patch: Partial<{
    displayName: string; username: string; email: string;
    team: string; title: string; role: Role; enabled: boolean;
  }>): Promise<boolean> {
    if (!isDbUser(id)) return false;
    try {
      const { user } = await AppUsers.update(id, patch);
      // Keep the cached directory in step with what the server stored.
      setDbDirectory(dbDirectory.map(u => (u.id === id ? { ...u, ...user } : u)));
      return true;
    } catch {
      return false;
    }
  },

  /** Create a new local account. The server assigns the id (900000+) so
   *  the account is selectable on the /login picker of every browser;
   *  when the server cannot be reached the account is created in this
   *  browser only, so the admin can still keep working. */
  async createLocalUser(input: {
    displayName: string;
    username?: string;
    email?: string;
    role: Role;
    team?: string;
    title?: string;
    enabled?: boolean;
  }): Promise<User> {
    try {
      const { user } = await AppUsers.create({
        displayName: input.displayName.trim(),
        username: input.username?.trim() || undefined,
        email: input.email?.trim() || undefined,
        role: input.role,
        team: input.team?.trim() || undefined,
        title: input.title?.trim() || undefined,
        enabled: input.enabled !== false
      });
      // Cache it locally too, so the browser keeps working if the server
      // goes away later.
      const local: CreatedLocalUser = {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        team: user.team,
        title: user.title,
        role: user.role,
        source: 'LOCAL',
        email: user.email,
        enabled: user.enabled,
        morningTeamDigestEnabled: user.morningTeamDigestEnabled,
        mondayTwoWeekLeaveReportEnabled: user.mondayTwoWeekLeaveReportEnabled
      };
      persistCreated([...loadCreated().filter(c => c.id !== user.id), local]);
      // Fold it into the cached directory so the /login picker and the
      // people pickers show it without waiting for the next fetch.
      setDbDirectory([...dbDirectory.filter(u => u.id !== user.id), { ...user, source: 'LOCAL' }]);
      return user;
    } catch (e) {
      // The server is unreachable (or rejected the row) — fall back to a
      // browser-local account so the admin is not blocked.
      const list = loadCreated();
      const seedMax = USERS.reduce((m, u) => Math.max(m, u.id), 0);
      const createdMax = list.reduce((m, u) => Math.max(m, u.id), 0);
      const nextId = Math.max(CREATED_USER_ID_BASE, createdMax + 1, seedMax + 1);
      const generated = (input.displayName || '')
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, '.')
        .replace(/^\.+|\.+$/g, '');
      const u: CreatedLocalUser = {
        id: nextId,
        username: (((input.username ?? generated) || `user${nextId}`)).trim(),
        displayName: input.displayName.trim(),
        team: (input.team ?? '').trim() || 'Unassigned',
        title: (input.title ?? '').trim(),
        role: input.role,
        source: 'LOCAL',
        email: input.email?.trim() || undefined,
        enabled: input.enabled ?? true,
        morningTeamDigestEnabled: true,
        mondayTwoWeekLeaveReportEnabled: false
      };
      persistCreated([...list, u]);
      return u;
    }
  },

  /** Upload the accounts this browser created that the server has never
   *  seen.
   *
   *  Leave, booking and task rows are all re-pushed to the server when it
   *  reads them back. Users were not — so an account created before the
   *  server knew about users (or created while the server was down) stayed
   *  in this browser's localStorage and never reached another browser's
   *  /login picker. That is exactly what "the user I added is not in the
   *  database" looked like.
   *
   *  The server owns the id, so the local copy is re-keyed afterwards, and
   *  the session with it when the signed-in user is that account.
   *
   *  Creating an account is admin-only on the server, so this is a no-op
   *  in a browser that is not signed in as an admin. */
  async pushLocalToServer(): Promise<number> {
    // Only an admin may create accounts; skip the round-trip otherwise.
    if (!ROLE.isAdmin()) return 0;
    if (pushInFlight) return 0;
    const dbIds = new Set(dbDirectory.map(u => u.id));
    const dbNames = new Set(dbDirectory.map(u => (u.username || '').toLowerCase()).filter(Boolean));
    const pending = loadCreated().filter(u =>
      !dbIds.has(u.id) && !dbNames.has((u.username || '').toLowerCase()));
    if (pending.length === 0) return 0;

    pushInFlight = true;
    let pushed = 0;
    try {
      for (const local of pending) {
        // The admin cookie is minted a tick after sign-in, so the first
        // attempt can lose the race with it — retry a couple of times
        // before giving up on this account.
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const { user } = await AppUsers.create({
              displayName: local.displayName,
              username: local.username,
              email: local.email,
              role: local.role,
              team: local.team,
              title: local.title,
              enabled: local.enabled
            });
            // The server assigned the id — re-key the local copy.
            const list = loadCreated().filter(c => c.id !== local.id);
            list.push({ ...local, id: user.id });
            persistCreated(list);
            setDbDirectory([...dbDirectory.filter(u => u.id !== user.id), { ...user, source: 'LOCAL' }]);
            // The signed-in user may be the account that just moved.
            const s = Session.get();
            if (s && s.userId === local.id) Session.set({ ...local, id: user.id });
            pushed++;
            break;
          } catch (e) {
            const msg = String((e as Error)?.message || '');
            if (/\u2192 40[13]\b/.test(msg) && attempt < 2) {
              await new Promise(r => setTimeout(r, 700));
              continue;
            }
            // 409 — the server already has that username (another admin
            // created it). Drop the local copy so the two do not fight.
            if (/\u2192 409\b/.test(msg)) {
              persistCreated(loadCreated().filter(c => c.id !== local.id));
            }
            break;  // the server is unreachable — retried on the next reload
          }
        }
      }
    } finally {
      pushInFlight = false;
    }
    return pushed;
  },

  /** Edit an account's fields. Persisted on the server when it knows the
   *  account, so the change shows up in every browser. */
  async updateLocalUser(id: number, patch: Partial<{
    displayName: string; username: string; email: string;
    team: string; title: string; role: Role; enabled: boolean;
  }>): Promise<User | null> {
    const target = this.byId(id);
    if (!target) return null;
    // Apply locally first so the table reflects the edit immediately.
    const list = loadCreated();
    const idx = list.findIndex(u => u.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...patch } as CreatedLocalUser;
      persistCreated(list);
    } else {
      const overrides = loadOverrides();
      let o = overrides.find(x => x.id === id);
      if (!o) {
        o = { id, enabled: target.enabled, role: target.role };
        overrides.push(o);
      }
      if (patch.role !== undefined) o.role = patch.role;
      if (patch.enabled !== undefined) o.enabled = patch.enabled;
      if (patch.displayName !== undefined) o.displayName = patch.displayName;
      if (patch.username !== undefined) o.username = patch.username;
      if (patch.email !== undefined) o.email = patch.email;
      if (patch.team !== undefined) o.team = patch.team;
      if (patch.title !== undefined) o.title = patch.title;
      persistOverrides(overrides);
    }
    const saved = await this.pushToServer(id, patch);
    if (!saved) return { ...target, ...patch };
    const fresh = this.byId(id);
    return fresh ?? { ...target, ...patch };
  },

  /** Delete an admin-created account. Returns false when the id belongs
   *  to a seed account (use setEnabled(false) for those). */
  async deleteLocalUser(id: number): Promise<boolean> {
    if (isSeedUser(id) && !isDbUser(id)) return false;
    if (isDbUser(id)) {
      try { await AppUsers.remove(id); } catch { /* fall through to the local cleanup */ }
    }
    const list = loadCreated();
    const filtered = list.filter(u => u.id !== id);
    if (filtered.length !== list.length) persistCreated(filtered);
    setDbDirectory(dbDirectory.filter(u => u.id !== id));
    notifyUsersChanged();
    return true;
  },

  /** Toggle enabled flag on an admin-created account. */
  async toggleCreatedEnabled(id: number, enabled: boolean): Promise<User | null> {
    if (isSeedUser(id)) return null;
    const list = loadCreated();
    const idx = list.findIndex(u => u.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], enabled };
      persistCreated(list);
    }
    await this.pushToServer(id, { enabled });
    return this.byId(id) ?? null;
  },

  /** Change the role of an admin-created account. */
  async setCreatedRole(id: number, role: Role): Promise<User | null> {
    if (isSeedUser(id)) return null;
    const list = loadCreated();
    const idx = list.findIndex(u => u.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], role };
      persistCreated(list);
    }
    await this.pushToServer(id, { role });
    return this.byId(id) ?? null;
  },

  rolesAll(): Role[] {
    return ['USER', 'TASK_MANAGER', 'ADMIN', 'AUDITOR'];
  },

  counts() {
    const list = this.all();
    return {
      total: list.length,
      enabled: list.filter(u => u.enabled).length,
      disabled: list.filter(u => !u.enabled).length,
      admins: list.filter(u => u.role === 'ADMIN').length,
      taskManagers: list.filter(u => u.role === 'TASK_MANAGER').length,
      auditors: list.filter(u => u.role === 'AUDITOR').length,
      seed: USERS.length,
      created: loadCreated().length
    };
  }
};

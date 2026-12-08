// UsersContext — exposes a unified user directory spanning seed USERS,
// LS-created local users, and admin-managed SSO users (loaded from the
// backend on mount). Pages that previously did `USERS.find(u.id === X)`
// now do `users.findById(X)`, which never collides on id 1–21 the way
// the seed-only lookup did for SSO-only identities like Tim Wong.
import { createContext, useContext, useEffect, useState, useMemo, useCallback } from 'react';
import type { ReactNode } from 'react';
import type { User } from '../lib/types';
import { UserAdmin, USERS_CHANGED_EVENT, setDbDirectory } from '../lib/userAdmin';
import { SsoUsers } from '../lib/api/ssoUsers';
import { AppUsers } from '../lib/api/users';
import { useAuth } from './AuthContext';

interface UsersCtx {
  /** Merged list: seed USERS (with overrides) + LS-created + server directory + SSO. */
  users: User[];
  /** Convenience: search by numeric id across all sources. */
  findById: (id: number | null | undefined) => User | undefined;
  /** Case-insensitive email match across all sources. */
  findByEmail: (email: string | null | undefined) => User | undefined;
  /** True while the directory fetch is in flight. */
  loading: boolean;
  /** Force a re-read of both directories (e.g. after admin CRUD). */
  reload: () => Promise<void>;
}

const Ctx = createContext<UsersCtx | null>(null);

export function UsersProvider({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const [ssoUsers, setSsoUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  // Bumped whenever the admin-managed local records change (userAdmin
  // fires USERS_CHANGED_EVENT) so the directory re-reads localStorage.
  // Without it the merged list would stay stale until a page reload —
  // a user created in /admin/users would not appear on /login.
  const [localRev, setLocalRev] = useState(0);

  const reload = useCallback(async () => {
    // The LOCAL/DEMO directory first: it is public, so it answers even
    // before anybody is signed in. This is what puts an admin-created
    // account on the /login picker of a fresh browser — it used to be
    // written to one browser's localStorage and nowhere else.
    try {
      const r = await AppUsers.directory();
      setDbDirectory(r.users);
      // Accounts this browser created that the server has never seen are
      // pushed up now, so they reach every other browser's /login picker.
      // Without this they would live in this browser's localStorage only
      // — which is how "the user I added is not in the database" happened.
      await UserAdmin.pushLocalToServer();
    } catch {
      // The server is unreachable — the browser's own copy (seed +
      // LS-created) stays in use.
    }
    try {
      // `directory` (not `list`) — the directory endpoint is open to any
      // signed-in user so a non-admin SSO user (USER / TASK_MANAGER /
      // AUDITOR) still sees their colleagues in the people pickers on
      // Tasks / Leave / Bookings. `list` is admin-gated and would 403.
      const r = await SsoUsers.directory();
      setSsoUsers(r.users);
    } catch {
      // Directory fetch can fail before sign-in (no session cookie yet);
      // we silently fall back to seed+LS users. Pages that need SSO users
      // can check `loading` for pending state — `reload()` re-fetches when
      // the session is established (see the session effect below).
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-read the local (seed + admin-created) records when they change:
  // the custom event fires in this tab, the `storage` event fires in
  // other tabs (both are cheap and idempotent).
  useEffect(() => {
    const bump = () => setLocalRev(v => v + 1);
    window.addEventListener(USERS_CHANGED_EVENT, bump);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener(USERS_CHANGED_EVENT, bump);
      window.removeEventListener('storage', bump);
    };
  }, []);

  // Re-fetch the directory whenever the session userId changes — covers
  // the bootstrap case where the very first directory() call 401'd
  // because no session cookie was present yet (cold visit to /sso-finish,
  // or first paint of /login before the user picks an account).
  const sessionUserId = session?.userId ?? null;
  useEffect(() => { if (sessionUserId != null) reload(); }, [sessionUserId, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const users = useMemo<User[]>(() => {
    const seed = UserAdmin.all();
    // Stable order: seed first, LS-created next, SSO last. SSOs have ids
    // from the SERIAL sequence so they can collide with seed ids; we keep
    // the array order dense so a later `find` that wins on later positions
    // (SSO) takes precedence — this matters for id collisions.
    return [...seed, ...ssoUsers];
  }, [ssoUsers, localRev]); // eslint-disable-line react-hooks/exhaustive-deps

  const findById = useCallback((id: number | null | undefined): User | undefined => {
    if (id == null) return undefined;
    // sso_users.id is re-based past 10000 in `server/src/db.ts` so it
    // can never collide with seed USERS[0..20] (ids 1–21) — plain `find`
    // is unambiguous. SSO is still placed last in `users` as belt-and-
    // braces, but a true match is one row at most.
    return users.find(u => u.id === id);
  }, [users]);

  const findByEmail = useCallback((email: string | null | undefined): User | undefined => {
    if (!email) return undefined;
    const lower = email.toLowerCase();
    // Same as above — case-insensitive email is unique, so find() is fine.
    return users.find(u => (u.email ?? '').toLowerCase() === lower);
  }, [users]);

  const value = useMemo<UsersCtx>(() => ({ users, findById, findByEmail, loading, reload }), [users, findById, findByEmail, loading, reload]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useUsers(): UsersCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useUsers must be used inside <UsersProvider>');
  return v;
}

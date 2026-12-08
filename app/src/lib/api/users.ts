// Local (non-SSO) account directory client.
//
// The admin-managed accounts that are NOT Entra identities. They used to
// live only in one browser's localStorage, so an account an admin
// created was invisible on every other machine — including the /login
// picker of a fresh browser. The database is the shared copy now: this
// client writes to it and reads it back.
//
// SSO accounts have their own client (api/ssoUsers.ts) because they
// live in a different table with a different id space.
import { jsonFetch } from './fetch';
import type { Role, User } from '../types';

export interface AppUserView extends User {
  /** 'SEED' = a bundled demo account, 'ADMIN' = one an admin created. */
  origin?: 'SEED' | 'ADMIN';
  createdAt?: string;
  updatedAt?: string;
}

export interface AppUserInput {
  displayName: string;
  username?: string;
  email?: string;
  role: Role;
  team?: string;
  title?: string;
  enabled?: boolean;
}

/** The server's app_users table only carries LOCAL/DEMO accounts, so the
 *  payload needs no `source` fix-up the way sso_users does — but a row
 *  that somehow arrives without a source would break every consumer that
 *  branches on it (the login picker's filter, the source badge). Stamp
 *  it defensively. */
function asLocalUser(u: AppUserView): AppUserView {
  return { ...u, source: u.source === 'DEMO' ? 'DEMO' : 'LOCAL' };
}

export const AppUsers = {
  /** Read the directory. Open to anyone — the /login picker has to list
   *  the accounts before anybody is signed in. */
  async directory(): Promise<{ users: AppUserView[] }> {
    const r = await jsonFetch<{ users: AppUserView[] }>('/api/users');
    return { users: r.users.map(asLocalUser) };
  },

  /** Create an account. The server assigns the id (900000+), so the
   *  account is addressable from every browser. Throws on 409 when the
   *  username is taken. */
  async create(input: AppUserInput): Promise<{ user: AppUserView }> {
    const r = await jsonFetch<{ user: AppUserView }>('/api/users', {
      method: 'POST',
      body: JSON.stringify(input)
    });
    return { user: asLocalUser(r.user) };
  },

  /** Update an account — display name, username, email, team, title,
   *  role and enabled flag. */
  async update(id: number, input: Partial<AppUserInput>): Promise<{ user: AppUserView }> {
    const r = await jsonFetch<{ user: AppUserView }>(`/api/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(input)
    });
    return { user: asLocalUser(r.user) };
  },

  /** Delete an account. A seed account is disabled instead of deleted
   *  (the server decides which). */
  async remove(id: number): Promise<{ ok: true }> {
    return jsonFetch<{ ok: true }>(`/api/users/${id}`, { method: 'DELETE' });
  }
};

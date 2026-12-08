// Leave API client — writes to /api/leave and reads the rows back.
//
// The database is the durable copy: a leave record filed in one browser
// is still there in the next one, and clearing the browser cache does
// not lose it. The server also owns the numeric id (leave_records.id),
// so every browser addresses the same record by the same number.
//
// All write methods swallow errors so a network blip never blocks a save.
import { jsonFetch } from './fetch';
import { Session } from '../app';
import { USERS } from '../data';
import type { Leave } from '../types';

interface LeaveMirrorInput {
  user_source: 'LOCAL' | 'DEMO' | 'SSO';
  user_id: number;
  type: string;
  start_date: string;
  end_date: string;
  note: string;
  status: 'APPROVED' | 'CANCELLED';
  team: string;
  display_name: string;
}

export const LeaveMirror = {
  /** Upsert a leave row keyed by (user_source, user_id, start_date, type).
   *  Server uses those four as the natural key so re-saves / edits collapse
   *  onto the same row without an explicit id. Returns the id the server
   *  assigned to the row (null when the write failed). */
  async upsert(input: {
    userId: number;
    type: string;
    startDate: string;
    endDate: string;
    note: string;
    status: 'APPROVED' | 'CANCELLED';
  }): Promise<number | null> {
    try {
      const session = Session.get();
      const user = USERS.find(u => u.id === Number(input.userId));
      const payload: LeaveMirrorInput = {
        user_source: session?.source || (user?.source ?? 'LOCAL'),
        user_id: Number(input.userId),
        type: input.type,
        start_date: input.startDate,
        end_date: input.endDate,
        note: input.note || '',
        status: input.status,
        team: user?.team || session?.team || '',
        display_name: user?.displayName || session?.displayName || ''
      };
      const r = await jsonFetch<{ ok: boolean; id?: number }>('/api/leave', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      return Number.isFinite(Number(r?.id)) ? Number(r.id) : null;
    } catch {
      // Best-effort: swallow so a network failure never blocks a save.
      return null;
    }
  },

  /** Cancel a leave record. By default the server soft-cancels it
   *  (status → CANCELLED, the row stays for the audit trail). `purge`
   *  removes the row outright — used when an edit moved the record to a
   *  different start date, where the old row must not linger. */
  async cancel(input: {
    userId: number;
    type: string;
    startDate: string;
    purge?: boolean;
  }): Promise<void> {
    try {
      const session = Session.get();
      const user = USERS.find(u => u.id === Number(input.userId));
      await jsonFetch('/api/leave', {
        method: 'DELETE',
        body: JSON.stringify({
          user_source: session?.source || (user?.source ?? 'LOCAL'),
          user_id: Number(input.userId),
          start_date: input.startDate,
          type: input.type,
          purge: input.purge === true
        })
      });
    } catch {
      // Best-effort.
    }
  },

  /** Read every leave record back from the database, cancelled ones
   *  included. This is what makes a leave record survive a browser
   *  change or a cache clear. */
  async fetchAll(): Promise<Leave[]> {
    const r = await jsonFetch<{ records: ServerLeaveRow[] }>('/api/leave?include=all');
    return r.records.map(row => ({
      id: Number(row.id),
      userId: Number(row.user_id),
      type: row.type as Leave['type'],
      startDate: row.start_date,
      endDate: row.end_date,
      note: row.note || '',
      status: row.status === 'CANCELLED' ? 'CANCELLED' : 'APPROVED',
      source: row.source === 'SEED' ? 'SEED' : 'USER',
      createdAt: row.created_at || undefined
    }));
  }
};

interface ServerLeaveRow {
  id: number;
  user_source: string;
  user_id: number;
  type: string;
  start_date: string;
  end_date: string;
  note: string;
  status: string;
  team: string;
  display_name: string;
  source?: string;
  created_at?: string;
  updated_at?: string;
}

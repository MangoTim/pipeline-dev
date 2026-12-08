// Bookings API client — writes to /api/bookings and reads them back.
//
// The database is the durable copy: a booking created in one browser is
// still there in the next one, and clearing the browser cache does not
// lose it. The browser's localStorage is only a cache of that copy, and
// the upsert below still swallows errors so a network blip never blocks
// a save — the scheduler (server/src/scheduler.ts) reads the same table
// for the daily digest, so a booking is in the email pipeline even when
// no browser is open.
import { jsonFetch } from './fetch';
import { Session } from '../app';
import { USERS } from '../data';
import { Rooms } from '../rooms';
import type { Booking } from '../types';

export const BookingMirror = {
  /** Build the wire payload for a booking row. */
  payload(b: Booking) {
    const session = Session.get();
    const booker = USERS.find(u => u.id === Number(b.bookedById));
    const room = Rooms.byId(b.roomId);
    return {
      ref: b.ref,
      room_id: b.roomId,
      room_name: room?.name || '',
      booked_by_id: b.bookedById,
      booked_by_source: session?.source || (booker?.source ?? 'LOCAL'),
      booked_by_name: booker?.displayName || session?.displayName || '',
      booked_by_email: booker?.email || session?.email || '',
      booked_by_team: booker?.team || session?.team || '',
      date: b.date,
      start_time: b.startTime,
      end_time: b.endTime,
      purpose: b.purpose,
      status: b.status,
      support_requests: b.supportRequests || '',
      it_support: !!b.itSupport,
      team: booker?.team || session?.team || '',
      cups_of_tea: b.cupsOfTea || 0,
      warm_water: b.warmWater || 0,
      cool_water: b.coolWater || 0,
      ipads: b.iPads || 0
    };
  },

  /** File a NEW booking. The SERVER allocates the ref (RB-1000, RB-1001,
   *  …) from booking_ref_seq, so two people filing at the same moment
   *  can no longer pick the same number and overwrite each other — the
   *  browser used to count up from the fixtures for that. Returns the
   *  ref the server assigned (null when the write failed). */
  async create(b: Booking): Promise<string | null> {
    try {
      const r = await jsonFetch<{ ok: boolean; ref?: string }>('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({ ...BookingMirror.payload(b), intent: 'create' })
      });
      return typeof r?.ref === 'string' && r.ref ? r.ref : null;
    } catch {
      // Best-effort: swallow so a network failure never blocks a save.
      return null;
    }
  },

  /** Upsert a booking row by ref. Server uses `ref` as the primary key so
   *  FE edits/cancels naturally land on the same row. The row is only
   *  updated when it belongs to the same person, so a stray push can
   *  never clobber somebody else's booking. Returns the effective ref. */
  async upsert(b: Booking): Promise<string | null> {
    try {
      const r = await jsonFetch<{ ok: boolean; ref?: string }>('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({ ...BookingMirror.payload(b), intent: 'upsert' })
      });
      return typeof r?.ref === 'string' && r.ref ? r.ref : null;
    } catch {
      // Best-effort: swallow so a network failure never blocks a save.
      return null;
    }
  },

  /** Soft-delete via DELETE /api/bookings/:ref — server flips status to
   *  CANCELLED and advances updated_at. */
  async cancel(ref: string): Promise<void> {
    try {
      await jsonFetch(`/api/bookings/${encodeURIComponent(ref)}`, { method: 'DELETE' });
    } catch {
      // Best-effort.
    }
  },

  /** Read every booking back from the database, cancelled ones included.
   *  This is what makes a booking survive a browser change or a cache
   *  clear: the DB row is the durable copy, the browser's localStorage
   *  is only a cache of it. */
  async fetchAll(): Promise<Booking[]> {
    const r = await jsonFetch<{ records: ServerBookingRow[] }>('/api/bookings?include=all');
    return r.records.map(row => ({
      id: refToId(row.ref),
      ref: row.ref,
      roomId: Number(row.room_id),
      bookedById: Number(row.booked_by_id),
      date: row.date,
      startTime: row.start_time,
      endTime: row.end_time,
      purpose: row.purpose || '',
      status: (row.status === 'CANCELLED' ? 'CANCELLED' : 'CONFIRMED'),
      supportRequests: row.support_requests || '',
      itSupport: !!row.it_support,
      cupsOfTea: Number(row.cups_of_tea || 0),
      warmWater: Number(row.warm_water || 0),
      coolWater: Number(row.cool_water || 0),
      iPads: Number(row.ipads || 0),
      createdAt: row.created_at || undefined
    }));
  }
};

/** A booking's numeric id is the number in its ref (RB-0021 → 21). The
 *  FE has always generated the two in lockstep, so the mapping holds for
 *  the seed rows, the browser-created rows and the legacy DB rows. */
export function refToId(ref: string): number {
  const n = parseInt(String(ref || '').split('-')[1] || '', 10);
  return Number.isFinite(n) ? n : 0;
}

interface ServerBookingRow {
  ref: string;
  room_id: number;
  room_name: string;
  booked_by_id: number;
  booked_by_source: string;
  booked_by_name: string;
  booked_by_email: string;
  booked_by_team: string;
  date: string;
  start_time: string;
  end_time: string;
  purpose: string;
  status: string;
  support_requests: string;
  it_support: boolean;
  team: string;
  cups_of_tea: number;
  warm_water: number;
  cool_water: number;
  ipads: number;
  created_at?: string;
  updated_at?: string;
}

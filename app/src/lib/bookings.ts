// Bookings module — port of static /assets/js/bookings.js
// FCFS · conflict · holiday · quantities · ICS · calendar grid helpers
//
// Persistence: the database is the durable copy (see api/bookings.ts), the
// browser's localStorage is a cache of it. `mergeServer()` folds the rows
// read back from the database into that cache; every write goes to both.
import type { Booking } from './types';
import { BOOKINGS, ROOMS, USERS } from './data';
import { todayISO, isPast, localISO } from './app';
import { BookingMirror, refToId } from './api/bookings';
import { notifyRecordsChanged } from './recordsEvent';

const LS_KEY = 'engg_user_bookings';

// ---------------- Local-storage helpers ----------------
function loadUserBookings(): Booking[] {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); }
  catch { return []; }
}
function persistUserBookings(list: Booking[]): void {
  try { localStorage.setItem(LS_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

// Last-wins dedup by ref (the booking's identity — RB-0021). The id is
// the number in the ref, so keying by ref also keeps legacy rows and
// rows that came back from the database in one bucket.
function mergeWithUser(seedArr: Booking[], userArr: Booking[]): Booking[] {
  const byRef = new Map<string, Booking>();
  for (const item of userArr) byRef.set(item.ref, item);
  const userDedupe = Array.from(byRef.values());
  const userRefs = new Set(userDedupe.map(x => x.ref));
  const seedOnly = seedArr.filter(x => !userRefs.has(x.ref));
  return [...seedOnly, ...userDedupe];
}

// ---------------- Public CRUD ----------------
export const Bookings = {
  all(): Booking[] {
    return mergeWithUser(BOOKINGS, loadUserBookings());
  },
  byId(id: number | string): Booking | undefined {
    return this.all().find(b => b.id === Number(id));
  },
  nextRef(): string {
    const max = this.all().reduce((acc, b) => {
      const m = String(b.ref || 'RB-0000').split('-')[1];
      return Math.max(acc, parseInt(m, 10) || 0);
    }, 0);
    return 'RB-' + String(max + 1).padStart(4, '0');
  },
  nextId(): number {
    // The numeric part of the ref IS the id (RB-0021 → 21). Deriving it
    // from nextRef() keeps the two in lockstep even after rows come back
    // from the database carrying ids this browser never allocated.
    const n = parseInt(this.nextRef().split('-')[1] || '', 10);
    return Number.isFinite(n) ? n : 1;
  },
  /** Fold the rows read back from the database into the browser cache.
   *  The server copy wins for a ref it knows about; a row the server has
   *  never seen (its write never made it up) is pushed back up, so a
   *  failed request does not lose the record. */
  async mergeServer(rows: Booking[]): Promise<void> {
    const byRef = new Map<string, Booking>();
    for (const b of loadUserBookings()) byRef.set(b.ref, b);
    const serverRefs = new Set<string>();
    for (const row of rows) {
      serverRefs.add(row.ref);
      byRef.set(row.ref, row);
    }
    // A row the server has never seen is pushed up as a NEW booking, so
    // the server allocates its ref — a client-side ref can then never
    // collide with a ref the server hands out. The local copy is
    // re-keyed to the ref the server gave it.
    for (const [ref, b] of Array.from(byRef.entries())) {
      if (serverRefs.has(ref)) continue;
      const serverRef = await BookingMirror.create(b);
      if (!serverRef || serverRef === ref) continue;
      byRef.delete(ref);
      byRef.set(serverRef, { ...b, ref: serverRef, id: refToId(serverRef) });
    }
    persistUserBookings(Array.from(byRef.values()));
    notifyRecordsChanged();
  },
  /** Write a booking into the browser cache and announce the change. */
  writeThrough(b: Booking): void {
    const userList = mergeWithUser([], loadUserBookings());
    const i = userList.findIndex(x => x.ref === b.ref);
    if (i >= 0) userList[i] = b;
    else userList.push(b);
    persistUserBookings(userList);
    notifyRecordsChanged();
  },
  /** File a new booking. The SERVER owns the ref (booking_ref_seq), the
   *  same way it owns the id of a leave and of a task — so two people
   *  filing at the same moment can no longer pick the same number and
   *  overwrite each other. The write is awaited, so the record handed
   *  back is the one the database holds and closing the tab right after
   *  the form cannot lose it. */
  async create(b: Omit<Booking, 'id' | 'ref' | 'status' | 'createdAt'>): Promise<Booking> {
    const provisional: Booking = {
      ...b,
      id: this.nextId(),
      ref: this.nextRef(),
      status: 'CONFIRMED',
      createdAt: new Date().toISOString()
    };
    const serverRef = await BookingMirror.create(provisional);
    // When the server could not be reached the provisional ref stays —
    // mergeServer() pushes the row up (and re-keys it) on the next read.
    const full: Booking = serverRef
      ? { ...provisional, ref: serverRef, id: refToId(serverRef) }
      : provisional;
    this.writeThrough(full);
    return full;
  },
  update(id: number | string, patch: Partial<Booking>): Booking | null {
    const all2 = this.all();
    const i = all2.findIndex(b => b.id === Number(id));
    if (i < 0) return null;
    const target = all2[i];
    const updated: Booking = { ...target, ...patch };
    // Coalesce stale duplicates so this write targets the same entry byId() returned.
    this.writeThrough(updated);
    void BookingMirror.upsert(updated);
    return updated;
  },
  cancel(id: number | string): Booking | null {
    const updated = this.update(id, { status: 'CANCELLED' });
    if (updated) void BookingMirror.cancel(updated.ref);
    return updated;
  },

  // ---------------- Validation ----------------
  // Async because the holiday check needs the (remote, cached) holiday name.
  // Callers pass the resolver from `useHoliday().holidayName` so the
  // validator stays free of React context and can be unit-tested.
  async validate(
    input: Partial<Booking>,
    excludeBookingId: number | string | undefined,
    ctx: { holidayName: (d: string) => string | null }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const todayIso = todayISO();
    if (!input.date) return { ok: false, error: 'Date is required.' };
    if (isPast(input.date)) return { ok: false, error: 'Date cannot be in the past.' };
    const hname = ctx.holidayName(input.date);
    if (hname) return { ok: false, error: `Date falls on a Hong Kong public holiday: ${hname}.` };
    if (!input.startTime || !input.endTime) return { ok: false, error: 'Start and end time are required.' };
    if (input.endTime <= input.startTime) return { ok: false, error: 'End time must be after start time.' };
    if (input.date === todayIso) {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      const nowHm = `${hh}:${mm}`;
      if (input.endTime <= nowHm) return { ok: false, error: 'End time must be later than the current time for today.' };
    }
    if (!input.roomId) return { ok: false, error: 'Room is required.' };
    if (!input.purpose || !input.purpose.trim()) return { ok: false, error: 'Purpose is required.' };

    const quantities: Array<keyof Booking> = ['cupsOfTea', 'warmWater', 'coolWater', 'iPads'];
    for (const q of quantities) {
      const v = Number(input[q] || 0);
      if (!Number.isFinite(v) || v < 0) return { ok: false, error: `${q} must be ≥ 0.` };
    }
    if (Number(input.cupsOfTea) > 50) return { ok: false, error: 'Cups of tea must be ≤ 50.' };
    if (Number(input.warmWater) > 50) return { ok: false, error: 'Warm water cups must be ≤ 50.' };
    if (Number(input.coolWater) > 50) return { ok: false, error: 'Cool water cups must be ≤ 50.' };
    if (Number(input.iPads) > 20) return { ok: false, error: 'iPads must be ≤ 20.' };

    // Conflict (same room, overlapping times, ignoring CANCELLED; edit excludes self)
    const conflict = this.all().find(b =>
      b.id !== Number(excludeBookingId) &&
      b.status !== 'CANCELLED' &&
      b.roomId === Number(input.roomId) &&
      b.date === input.date &&
      !(input.endTime! <= b.startTime || input.startTime! >= b.endTime)
    );
    if (conflict) {
      const room = ROOMS.find(r => r.id === Number(input.roomId));
      return { ok: false, error: `Conflicts with existing booking ${conflict.ref} (${conflict.startTime}–${conflict.endTime}) in ${room?.name || 'this room'}.` };
    }
    return { ok: true };
  },

  // ---------------- ICS export ----------------
  buildIcs(bookings: Booking[], calendarName = 'HKU ENGG Bookings'): string {
    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//HKU ENGG Intranet//Bookings//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      `X-WR-CALNAME:${escapeIcs(calendarName)}`
    ];
    const fmtIcsDate = (date: string, time: string) => {
      const [y, m, d] = date.split('-');
      const [hh, mm] = time.split(':');
      return `${y}${m}${d}T${hh}${mm}00`;
    };
    bookings.forEach(b => {
      const room = ROOMS.find(r => r.id === b.roomId);
      const booker = USERS.find(u => u.id === b.bookedById);
      const desc = [
        `Purpose: ${b.purpose}`,
        `Booked by: ${booker?.displayName || '—'}`,
        b.supportRequests ? `Support: ${b.supportRequests}` : null,
        b.itSupport ? 'IT support requested' : null
      ].filter(Boolean).join('\\n');
      lines.push(
        'BEGIN:VEVENT',
        `UID:${b.ref}@engg.hku.hk`,
        `DTSTAMP:${fmtIcsDate(b.date || todayISO(), '00:00')}`,
        `DTSTART:${fmtIcsDate(b.date, b.startTime)}`,
        `DTEND:${fmtIcsDate(b.date, b.endTime)}`,
        `SUMMARY:${escapeIcs(`${b.ref} — ${room?.name || 'Room'}`)}`,
        `DESCRIPTION:${escapeIcs(desc)}`,
        `LOCATION:${escapeIcs(`${room?.name || ''} (${room?.building || ''})`)}`,
        'STATUS:' + (b.status === 'CANCELLED' ? 'CANCELLED' : 'CONFIRMED'),
        'END:VEVENT'
      );
    });
    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  },
  downloadIcs(bookings: Booking[], filename?: string): void {
    const blob = new Blob([this.buildIcs(bookings)], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'hkU-ENGG-bookings.ics';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // ---------------- Calendar grid helpers ----------------
  startOfWeek(d: Date): Date {
    const day = d.getDay();
    const diff = (day + 6) % 7;
    const r = new Date(d);
    r.setDate(d.getDate() - diff);
    r.setHours(0, 0, 0, 0);
    return r;
  },
  startOfMonth(d: Date): Date {
    const r = new Date(d.getFullYear(), d.getMonth(), 1);
    r.setHours(0, 0, 0, 0);
    return r;
  },
  buildMonthGrid(anchor: Date): { cells: Date[]; month: Date; end: Date } {
    const start = this.startOfMonth(anchor);
    const end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
    const first = this.startOfWeek(start);
    const cells: Date[] = [];
    const cursor = new Date(first);
    while (cells.length < 42 && cursor <= new Date(end.getTime() + 7 * 86400000)) {
      cells.push(new Date(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
    return { cells, month: start, end };
  },
  buildWeekGrid(anchor: Date): { cells: Date[]; start: Date } {
    const start = this.startOfWeek(anchor);
    const cells: Date[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      cells.push(d);
    }
    return { cells, start };
  }
};

// Re-export helper for callers that already imported it from elsewhere
export { localISO };

function escapeIcs(s: string): string {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}
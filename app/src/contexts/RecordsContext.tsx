// RecordsContext — keeps the browser's booking + leave records in step
// with the database.
//
// The database is the durable copy: a record filed in one browser is
// still there in the next one, and clearing the browser cache does not
// lose it. This provider re-reads both record sets on start-up and
// whenever the tab comes back to the foreground (a colleague may have
// booked a room in another browser meanwhile), and folds them into the
// browser's cache.
//
// `rev` is the revision counter the pages read: the record modules are
// plain objects with no React dependency, so a write announces itself
// with a window event and the pages re-render off this counter.
import { createContext, useContext, useEffect, useState, useCallback, useMemo } from 'react';
import type { ReactNode } from 'react';
import { Bookings } from '../lib/bookings';
import { Leave } from '../lib/leave';
import { Tasks } from '../lib/tasks';
import { BookingMirror } from '../lib/api/bookings';
import { LeaveMirror } from '../lib/api/leave';
import { TaskMirror } from '../lib/api/tasks';
import { RECORDS_CHANGED_EVENT } from '../lib/recordsEvent';

interface RecordsCtx {
  /** Bumped on every write / re-hydrate. Read it to re-render. */
  rev: number;
  /** Force a re-read of both record sets from the database. */
  refresh: () => Promise<void>;
  /** True while the first read is still in flight. */
  loading: boolean;
}

const Ctx = createContext<RecordsCtx | null>(null);

/** How long the app waits for the first read before rendering anyway.
 *  A database that is down must not hold the whole UI hostage. */
const BOOT_TIMEOUT_MS = 2500;

export function RecordsProvider({ children }: { children: ReactNode }) {
  const [rev, setRev] = useState(0);
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);

  const refresh = useCallback(async () => {
    // Each set is merged on its own: a failure on one must not stop the
    // others from landing (the task table is newer than the others and
    // may not exist on an older server).
    const [bookings, leave, tasks] = await Promise.allSettled([
      BookingMirror.fetchAll(),
      LeaveMirror.fetchAll(),
      TaskMirror.fetchAll()
    ]);
    if (bookings.status === 'fulfilled') await Bookings.mergeServer(bookings.value);
    if (leave.status === 'fulfilled') Leave.mergeServer(leave.value);
    if (tasks.status === 'fulfilled') Tasks.mergeServer(tasks.value);
    setLoading(false);
  }, []);

  // First read. The gate opens as soon as it lands, or after the boot
  // timeout, whichever comes first.
  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => { if (!cancelled) setReady(true); }, BOOT_TIMEOUT_MS);
    refresh().finally(() => {
      clearTimeout(t);
      if (!cancelled) setReady(true);
    });
    return () => { cancelled = true; clearTimeout(t); };
  }, [refresh]);

  // A write (this tab or another tab in the same browser) bumps the
  // revision so the pages re-read the record modules.
  useEffect(() => {
    const bump = () => setRev(v => v + 1);
    window.addEventListener(RECORDS_CHANGED_EVENT, bump);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener(RECORDS_CHANGED_EVENT, bump);
      window.removeEventListener('storage', bump);
    };
  }, []);

  // Re-read when the tab comes back to the foreground.
  useEffect(() => {
    const onActive = () => { void refresh(); };
    window.addEventListener('focus', onActive);
    document.addEventListener('visibilitychange', onActive);
    return () => {
      window.removeEventListener('focus', onActive);
      document.removeEventListener('visibilitychange', onActive);
    };
  }, [refresh]);

  const value = useMemo<RecordsCtx>(() => ({ rev, refresh, loading }), [rev, refresh, loading]);

  if (!ready) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', minHeight: '100vh', color: '#6b7280' }}>
        Loading records…
      </div>
    );
  }

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Read the record revision. Call it in any component that renders
 *  bookings or leave so it re-renders when the records change. */
export function useRecordsRev(): number {
  const v = useContext(Ctx);
  return v?.rev ?? 0;
}

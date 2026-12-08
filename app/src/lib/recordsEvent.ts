// Records-changed signal — one event for the two browser-persisted
// record sets (bookings + leave).
//
// The modules below are plain objects with no React dependency, so they
// announce a write by dispatching this event on `window`. The
// RecordsContext listens for it and bumps a revision counter; the pages
// that render bookings or leave read that counter so they re-render
// after a write or after a re-hydrate from the database.
export const RECORDS_CHANGED_EVENT = 'engg:records-changed';

export function notifyRecordsChanged(): void {
  try {
    window.dispatchEvent(new Event(RECORDS_CHANGED_EVENT));
  } catch {
    // Non-browser context (tests, SSR) — nothing to notify.
  }
}

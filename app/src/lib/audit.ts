// Audit + System Logs — remote API client (proxied to :8092 via vite.config).
import type { AuditEvent, SystemLog } from './types';
import { jsonFetch } from './api/fetch';
import { Session } from './app';

export const AuditEvents = {
  async all(): Promise<AuditEvent[]> {
    return jsonFetch<AuditEvent[]>('/api/audit-events');
  },
  async create(partial: Omit<AuditEvent, 'id' | 'createdAt'>): Promise<AuditEvent> {
    return jsonFetch<AuditEvent>('/api/audit-events', { method: 'POST', body: JSON.stringify(partial) });
  }
};

/**
 * Fire-and-forget audit event for a browser-side mutation.
 *
 * Rooms, tasks and announcements live in the browser's localStorage, so
 * the database only ever sees what the client reports. This is the only
 * server-side trace of those changes — without it the audit trail shows
 * seed data and nothing else.
 *
 * Never throws and never blocks the action that triggered it: a failed
 * audit write must not roll back the user's edit.
 */
export function emitAudit(evt: {
  actionType: string;
  resourceType: string;
  resourceId?: string | number | null;
  summary: string;
}): void {
  const s = Session.get();
  void AuditEvents.create({
    actorUsername: s ? (s.email || s.username || s.displayName) : 'anonymous',
    actorUserId: s ? s.userId : null,
    actionType: evt.actionType,
    resourceType: evt.resourceType,
    resourceId: evt.resourceId == null ? '' : String(evt.resourceId),
    summary: evt.summary,
    ipAddress: '',
    success: true
  }).catch(() => { /* audit is best-effort — never surface this to the user */ });
}

export const SystemLogs = {
  async all(): Promise<SystemLog[]> {
    return jsonFetch<SystemLog[]>('/api/system-logs');
  },
  async create(partial: Omit<SystemLog, 'id' | 'createdAt'>): Promise<SystemLog> {
    return jsonFetch<SystemLog>('/api/system-logs', { method: 'POST', body: JSON.stringify(partial) });
  },
  async setResolved(id: number, resolved: boolean): Promise<SystemLog> {
    return jsonFetch<SystemLog>(`/api/system-logs/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ resolved })
    });
  }
};

// Health-check helper for the System status row.
//
// Uses the READINESS probe (/health/ready), which runs a real `SELECT 1`
// against PostgreSQL. The liveness probe (/health) only proves the
// process is up and would report "online" even with the database down.
export async function apiHealth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const r = await fetch('/health/ready');
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { ok: false, detail: j?.error ? `db unreachable - ${j.error}` : `HTTP ${r.status}` };
    }
    return j?.db === 'ok'
      ? { ok: true, detail: `${j.status} / db ${j.db}${j?.database ? ` (${j.database})` : ''}` }
      : { ok: false, detail: 'no db' };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

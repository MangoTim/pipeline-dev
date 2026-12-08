// Admin backup — two halves, deliberately kept apart:
//
//   1. Browser localStorage snapshot — captured here, in the browser, and
//      pushed to :8092. The data only exists in this browser, so it can
//      only be captured by a person clicking "Run now".
//   2. PostgreSQL dump — the data lives on the API server, so the server
//      can take it on a schedule with no browser open. The schedule is
//      server-side (/api/backup-config) and is executed by the scheduler
//      in server/src/scheduler.ts.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AppShell } from '../components/AppShell';
import { Settings } from '../lib/settings';
import {
  Backup,
  DbBackup,
  BackupScheduleApi,
  labelForLsKey,
  labelForDbTable,
  BACKUP_LS_KEYS
} from '../lib/backup';
import type { BackupMeta, BackupSnapshot, BackupSchedule, DbBackupMeta } from '../lib/types';
import { fmt, escapeHtml } from '../lib/app';

const FREQUENCIES = [
  { value: 'HOURLY',  label: 'Hourly' },
  { value: 'DAILY',   label: 'Daily' },
  { value: 'WEEKLY',  label: 'Weekly' },
  { value: 'MONTHLY', label: 'Monthly' },
  { value: 'CUSTOM',  label: 'Custom (cron)' }
];

const WEEKDAY = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' }
];

/** Mirrors the server's seeded defaults (server/src/backupSchedule.ts). */
const FALLBACK_SCHEDULE: BackupSchedule = {
  enabled: true,
  frequency: 'DAILY',
  hourOfDay: 2,
  dayOfWeek: 1,
  dayOfMonth: 1,
  customCron: '',
  retentionCount: 7,
  timezone: 'Asia/Hong_Kong',
  lastRunAt: null,
  lastRunResult: null,
  nextRunAt: null
};

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** "daily at 02:00", "weekly on Monday at 03:00", "on cron 0 6/2 ...". */
function describeSchedule(s: BackupSchedule): string {
  if (!s.enabled) return 'disabled';
  switch (s.frequency) {
    case 'CUSTOM':
      return `on cron \`${s.customCron || '(no expression)'}\``;
    case 'HOURLY':
      return 'hourly, on the hour';
    case 'WEEKLY':
      return `weekly on ${WEEKDAY.find(d => d.value === s.dayOfWeek)?.label ?? '?'} at ${s.hourOfDay}:00`;
    case 'MONTHLY':
      return `monthly on day ${s.dayOfMonth} at ${s.hourOfDay}:00`;
    default:
      return `daily at ${s.hourOfDay}:00`;
  }
}

export function AdminBackup() {
  // The localStorage snapshot's own last-run metadata lives in the
  // browser (it describes a browser action); the schedule below is
  // server-side.
  const lsConfig = Settings.backupConfig();
  const [form, setForm] = useState<BackupSchedule>(FALLBACK_SCHEDULE);
  const [saved, setSaved] = useState(false);
  const [running, setRunning] = useState(false);
  const [schedErr, setSchedErr] = useState<string | null>(null);
  const [schedLoading, setSchedLoading] = useState(true);
  // Manual re-render trigger: setRev() bumps state after backup mutations so the
  // list re-fetches. The value itself is never read, so we skip-bind to satisfy
  // the noUnusedLocals flag under `tsc -b`.
  const [, setRev] = useState(0);

  // Live list of backups from the server.
  const [backups, setBackups] = useState<BackupMeta[]>([]);
  const [backupsErr, setBackupsErr] = useState<string | null>(null);
  const [backupsLoading, setBackupsLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refreshList = async () => {
    setBackupsLoading(true);
    try {
      const list = await Backup.list();
      setBackups(list);
      setBackupsErr(null);
    } catch (e) {
      setBackupsErr((e as Error).message);
    } finally {
      setBackupsLoading(false);
    }
  };

  const refreshSchedule = async () => {
    setSchedLoading(true);
    try {
      setForm(await BackupScheduleApi.get());
      setSchedErr(null);
    } catch (e) {
      setSchedErr((e as Error).message);
    } finally {
      setSchedLoading(false);
    }
  };

  useEffect(() => {
    void refreshList();
    void refreshSchedule();
  }, []);

  const onChange = (patch: Partial<BackupSchedule>) => setForm({ ...form, ...patch });

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (form.frequency === 'CUSTOM' && !form.customCron.trim()) {
      alert('Custom cron expression is required when frequency is CUSTOM.'); return;
    }
    if (form.hourOfDay < 0 || form.hourOfDay > 23) {
      alert('Hour must be 0–23.'); return;
    }
    try {
      const savedSchedule = await BackupScheduleApi.save({
        enabled: form.enabled,
        frequency: form.frequency,
        hourOfDay: form.hourOfDay,
        dayOfWeek: form.dayOfWeek,
        dayOfMonth: form.dayOfMonth,
        customCron: form.customCron,
        retentionCount: form.retentionCount,
        timezone: form.timezone
      });
      setForm(savedSchedule);
      setSaved(true);
      setRev(v => v + 1);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      alert(`Could not save the schedule: ${(e as Error).message}`);
    }
  };

  const onRunNow = async () => {
    const label = window.prompt('Optional label for this backup:', `Backup @ ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`) ?? '';
    if (label === null) return; // user clicked Cancel
    setRunning(true);
    try {
      const snap = Backup.collectSnapshot(label);
      const keyCount = Object.keys(snap.keys).length;
      if (keyCount === 0) {
        if (!confirm('Nothing to back up — localStorage has no `engg_user_*` overrides yet. Save an empty snapshot anyway?')) {
          setRunning(false);
          return;
        }
      }
      const meta = await Backup.save(snap, form.retentionCount || 30);
      Settings.setBackupConfig({
        ...Settings.backupConfig(),
        lastBackupAt: new Date().toISOString(),
        lastBackupResult: `OK (${fmtSize(meta.sizeBytes)} · ${keyCount} keys)`
      });
      setRev(v => v + 1);
      await refreshList();
    } catch (e) {
      alert(`Backup failed: ${(e as Error).message}`);
    } finally {
      setRunning(false);
    }
  };

  const onRestore = async (meta: BackupMeta) => {
    const proceed = confirm(
      `Restore from "${meta.label}" (${fmt.dateTime(meta.createdAt)})?\n\n` +
      `This will overwrite the current localStorage overrides with the snapshot contents. ` +
      `The page will reload after restore.`
    );
    if (!proceed) return;
    setBusyId(meta.id);
    try {
      const snap: BackupSnapshot = await Backup.load(meta.id);
      const result = Backup.restoreSnapshot(snap);
      alert(
        `Restored ${result.keysRestored} key(s)` +
        (result.keysMissing ? ` · ${result.keysMissing} failed` : '') +
        `.\n\nReloading…`
      );
      window.location.reload();
    } catch (e) {
      alert(`Restore failed: ${(e as Error).message}`);
      setBusyId(null);
    }
  };

  const onDelete = async (meta: BackupMeta) => {
    if (!confirm(`Delete backup "${meta.label}"?\n\nThis only removes the server-side archive — your current localStorage is unchanged.`)) return;
    setBusyId(meta.id);
    try {
      await Backup.remove(meta.id);
      await refreshList();
    } catch (e) {
      alert(`Delete failed: ${(e as Error).message}`);
    } finally {
      setBusyId(null);
    }
  };

  // ----- Server-side PostgreSQL dumps -----
  const [dbBackups, setDbBackups] = useState<DbBackupMeta[]>([]);
  const [dbBackupsErr, setDbBackupsErr] = useState<string | null>(null);
  const [dbBackupsLoading, setDbBackupsLoading] = useState(true);
  const [dbDumping, setDbDumping] = useState(false);
  const [dbBusyId, setDbBusyId] = useState<string | null>(null);

  const refreshDbList = async () => {
    setDbBackupsLoading(true);
    try {
      setDbBackups(await DbBackup.list());
      setDbBackupsErr(null);
    } catch (e) {
      setDbBackupsErr((e as Error).message);
    } finally {
      setDbBackupsLoading(false);
    }
  };

  useEffect(() => { void refreshDbList(); }, []);

  const onDbDump = async () => {
    setDbDumping(true);
    try {
      const meta = await DbBackup.create();
      await refreshDbList();
      await refreshSchedule();
      alert(
        `PostgreSQL dump written.\n\n` +
        `${meta.sizeBytes} bytes · ${Object.values(meta.counts).reduce((a, b) => a + b, 0)} rows\n` +
        `Stored as ${meta.id}.json on the server.`
      );
    } catch (e) {
      alert(`Database dump failed: ${(e as Error).message}`);
    } finally {
      setDbDumping(false);
    }
  };

  const onDbRestore = async (meta: DbBackupMeta) => {
    const rows = Object.values(meta.counts).reduce((a, b) => a + b, 0);
    const proceed = confirm(
      `Restore the PostgreSQL dump from ${fmt.dateTime(meta.createdAt)}?\n\n` +
      `This OVERWRITES the live contents of every table in the dump (${rows} rows) — ` +
      `audit trail, system log, SSO allowlist, holidays, email templates, leave and booking mirrors.\n\n` +
      `The SSO client configuration is left untouched.\n\n` +
      `This cannot be undone. Continue?`
    );
    if (!proceed) return;
    setDbBusyId(meta.id);
    try {
      const r = await DbBackup.restore(meta.id);
      alert(`Restored ${r.totalRows} rows. Reloading…`);
      window.location.reload();
    } catch (e) {
      alert(`Database restore failed: ${(e as Error).message}`);
      setDbBusyId(null);
    }
  };

  const onDbDelete = async (meta: DbBackupMeta) => {
    if (!confirm('Delete this PostgreSQL dump from the server? The live database is not affected.')) return;
    setDbBusyId(meta.id);
    try {
      await DbBackup.remove(meta.id);
      await refreshDbList();
    } catch (e) {
      alert(`Delete failed: ${(e as Error).message}`);
    } finally {
      setDbBusyId(null);
    }
  };

  const onReset = async () => {
    if (!confirm('Reset the schedule back to the server defaults?')) return;
    try {
      setForm(await BackupScheduleApi.save({
        enabled: FALLBACK_SCHEDULE.enabled,
        frequency: FALLBACK_SCHEDULE.frequency,
        hourOfDay: FALLBACK_SCHEDULE.hourOfDay,
        dayOfWeek: FALLBACK_SCHEDULE.dayOfWeek,
        dayOfMonth: FALLBACK_SCHEDULE.dayOfMonth,
        customCron: FALLBACK_SCHEDULE.customCron,
        retentionCount: FALLBACK_SCHEDULE.retentionCount,
        timezone: FALLBACK_SCHEDULE.timezone
      }));
      setRev(v => v + 1);
    } catch (e) {
      alert(`Could not reset the schedule: ${(e as Error).message}`);
    }
  };

  // Summary of what a backup will (or did) capture.
  const keyPreview = BACKUP_LS_KEYS.map(k => labelForLsKey(k));

  return (
    <AppShell title="Backup">
      <div className="page-header">
        <div>
          <h1>Backup</h1>
          <div className="page-header__sub">
            Browser localStorage snapshot + scheduled PostgreSQL dump · stored as JSON on the API server (:8092)
          </div>
        </div>
        <div className="page-header__actions">
          <Link className="btn" to="/admin">← Back to admin</Link>
        </div>
      </div>

      {lsConfig.lastBackupAt && (
        <div
          className={`alert ${lsConfig.lastBackupResult.startsWith('OK') ? 'alert--success' : 'alert--warning'}`}
          role="status"
        >
          <strong>Last localStorage snapshot:</strong> {escapeHtml(lsConfig.lastBackupResult)} ·{' '}
          <span className="text-muted text-sm">{fmt.dateTime(lsConfig.lastBackupAt)}</span>
        </div>
      )}

      <div className="dash-grid dash-grid--2">
        <button
          type="button"
          className="card stat-card"
          onClick={onRunNow}
          disabled={running}
          style={{ textAlign: 'left', cursor: running ? 'wait' : 'pointer' }}
        >
          <div className="text-muted text-sm">Run now</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 6 }}>
            {running ? '⏳ Running…' : '▶ Start backup'}
          </div>
          <div className="text-muted text-sm" style={{ marginTop: 6 }}>
            Captures all <code>engg_user_*</code> LS keys and pushes to :8092
          </div>
        </button>
        <div className="card stat-card" style={{ textAlign: 'left' }}>
          <div className="text-muted text-sm">Archives</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 6 }}>
            {backupsLoading ? '…' : `${backups.length} on server`}
          </div>
          <div className="text-muted text-sm" style={{ marginTop: 6 }}>
            Retention: {form.retentionCount} most recent (older pruned on save)
          </div>
        </div>
      </div>

      {/* ---- Archive list (real data from :8092) ---- */}
      <section className="card" style={{ marginTop: 'var(--space-4)', padding: 0 }} aria-label="Backup archives">
        <div className="card__head" style={{ padding: 'var(--space-3) var(--space-4) 0' }}>
          <h2 style={{ margin: 0 }}>Archives on server</h2>
          <button className="btn btn--sm" onClick={() => void refreshList()} disabled={backupsLoading}>
            ↻ Refresh
          </button>
        </div>

        {backupsErr && (
          <div className="alert alert--danger" role="alert" style={{ margin: 'var(--space-3) var(--space-4) 0' }}>
            ⚠️ Failed to reach the backup API: {escapeHtml(backupsErr)}. Is <code>:8092</code> running?
          </div>
        )}

        <div className="table-wrap" style={{ marginTop: 'var(--space-3)' }}>
          <table className="table" aria-label="Backup archives">
            <thead>
              <tr>
                <th>Created</th>
                <th>Label</th>
                <th>Size</th>
                <th>Captured keys</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {!backupsLoading && backups.length === 0 && !backupsErr && (
                <tr><td colSpan={5} className="empty" style={{ border: 'none' }}>
                  No archives yet — hit Run now to create one.
                </td></tr>
              )}
              {backups.map(meta => {
                const nonEmpty = Object.entries(meta.counts).filter(([, n]) => n > 0);
                return (
                  <tr key={meta.id}>
                    <td>
                      <div>{fmt.dateTime(meta.createdAt)}</div>
                      <code className="text-muted text-sm">{escapeHtml(meta.id)}</code>
                    </td>
                    <td>{escapeHtml(meta.label)}</td>
                    <td>{fmtSize(meta.sizeBytes)}</td>
                    <td className="text-sm">
                      {nonEmpty.length === 0
                        ? <span className="text-muted">empty</span>
                        : (
                          <details>
                            <summary>{nonEmpty.length} key{nonEmpty.length === 1 ? '' : 's'}</summary>
                            <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                              {nonEmpty.map(([k, n]) => (
                                <li key={k}>
                                  <code>{escapeHtml(labelForLsKey(k))}</code>{' '}
                                  <span className="text-muted">({n})</span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                    </td>
                    <td className="actions">
                      <button
                        className="btn btn--primary btn--sm"
                        onClick={() => void onRestore(meta)}
                        disabled={busyId === meta.id}
                        title="Write every captured LS key back, then reload"
                      >
                        {busyId === meta.id ? '⏳' : '↩ Restore'}
                      </button>{' '}
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() => void onDelete(meta)}
                        disabled={busyId === meta.id}
                        style={{ color: 'var(--color-danger)' }}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* ---- Server-side PostgreSQL dumps ---- */}
      <section className="card" style={{ marginTop: 'var(--space-4)', padding: 0 }} aria-label="PostgreSQL dumps">
        <div className="card__head" style={{ padding: 'var(--space-3) var(--space-4) 0' }}>
          <h2 style={{ margin: 0 }}>Database dumps (PostgreSQL)</h2>
          <div className="btn-row">
            <button className="btn btn--sm" onClick={() => void refreshDbList()} disabled={dbBackupsLoading}>
              ↻ Refresh
            </button>
            <button className="btn btn--primary btn--sm" onClick={() => void onDbDump()} disabled={dbDumping}>
              {dbDumping ? '⏳ Dumping…' : '⤓ Dump now'}
            </button>
          </div>
        </div>

        <p className="text-muted text-sm" style={{ margin: 'var(--space-2) var(--space-4) 0' }}>
          A logical dump of the tables the API server owns — audit trail, system log, SSO
          allowlist, holidays, email templates and the leave/booking mirrors. Written as JSON
          under <code>server/backups/db/</code> so it can be copied off the host. The Entra
          client configuration (<code>sso_config</code>) is intentionally excluded.
        </p>

        {dbBackupsErr && (
          <div className="alert alert--danger" role="alert" style={{ margin: 'var(--space-3) var(--space-4) 0' }}>
            ⚠️ Failed to reach the database backup API: {escapeHtml(dbBackupsErr)}. Is <code>:8092</code> running?
          </div>
        )}

        <div className="table-wrap" style={{ marginTop: 'var(--space-3)' }}>
          <table className="table" aria-label="PostgreSQL dumps">
            <thead>
              <tr>
                <th>Created</th>
                <th>Size</th>
                <th>Tables</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {!dbBackupsLoading && dbBackups.length === 0 && !dbBackupsErr && (
                <tr><td colSpan={4} className="empty" style={{ border: 'none' }}>
                  No database dumps yet — hit Dump now to create one.
                </td></tr>
              )}
              {dbBackups.map(meta => {
                const nonEmpty = Object.entries(meta.counts).filter(([, n]) => n > 0);
                const total = Object.values(meta.counts).reduce((a, b) => a + b, 0);
                return (
                  <tr key={meta.id}>
                    <td>
                      <div>{fmt.dateTime(meta.createdAt)}</div>
                      <code className="text-muted text-sm">{escapeHtml(meta.id)}</code>
                    </td>
                    <td>{fmtSize(meta.sizeBytes)}</td>
                    <td className="text-sm">
                      {total === 0
                        ? <span className="text-muted">empty</span>
                        : (
                          <details>
                            <summary>{nonEmpty.length} table{nonEmpty.length === 1 ? '' : 's'} · {total} rows</summary>
                            <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                              {nonEmpty.map(([t, n]) => (
                                <li key={t}>
                                  <code>{escapeHtml(labelForDbTable(t))}</code>{' '}
                                  <span className="text-muted">({n})</span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                    </td>
                    <td className="actions">
                      <button
                        className="btn btn--primary btn--sm"
                        onClick={() => void onDbRestore(meta)}
                        disabled={dbBusyId === meta.id}
                        title="Overwrite the live database with this dump"
                      >
                        {dbBusyId === meta.id ? '⏳' : '↩ Restore'}
                      </button>{' '}
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() => void onDbDelete(meta)}
                        disabled={dbBusyId === meta.id}
                        style={{ color: 'var(--color-danger)' }}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* ---- Schedule form (server-owned) ---- */}
      <form className="form card" onSubmit={onSave} noValidate style={{ marginTop: 'var(--space-4)' }}>
        <div className="card__head" style={{ padding: 0, marginBottom: 'var(--space-3)' }}>
          <h2 style={{ margin: 0 }}>Automatic schedule</h2>
          <span className="text-muted text-sm">
            Runs on the API server — the PostgreSQL dump happens with no browser open.
          </span>
        </div>

        {schedErr && (
          <div className="alert alert--danger" role="alert">
            ⚠️ Could not read the schedule from :8092 — {escapeHtml(schedErr)}. The values below are the last known defaults; saving will fail until the API is reachable.
          </div>
        )}

        <div className="form__row form__row--2">
          <div className="form__row">
            <label className="form__label" htmlFor="enabled">Schedule</label>
            <select
              id="enabled"
              className="form__select"
              value={form.enabled ? 'true' : 'false'}
              onChange={e => onChange({ enabled: e.target.value === 'true' })}
            >
              <option value="true">Enabled</option>
              <option value="false">Disabled</option>
            </select>
          </div>
          <div className="form__row">
            <label className="form__label" htmlFor="frequency">Frequency</label>
            <select
              id="frequency"
              className="form__select"
              value={form.frequency}
              onChange={e => onChange({ frequency: e.target.value as BackupSchedule['frequency'] })}
            >
              {FREQUENCIES.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
          </div>
        </div>

        <div className="form__row form__row--2">
          <div className="form__row">
            <label className="form__label" htmlFor="hourOfDay">Hour of day (0–23)</label>
            <input
              id="hourOfDay"
              type="number"
              className="form__input"
              min={0}
              max={23}
              value={form.hourOfDay}
              onChange={e => onChange({ hourOfDay: Number(e.target.value) })}
            />
            <span className="form__hint text-muted">
              Local time in <code>{form.timezone}</code>.
            </span>
          </div>
          {form.frequency === 'WEEKLY' && (
            <div className="form__row">
              <label className="form__label" htmlFor="dayOfWeek">Day of week</label>
              <select
                id="dayOfWeek"
                className="form__select"
                value={form.dayOfWeek}
                onChange={e => onChange({ dayOfWeek: Number(e.target.value) })}
              >
                {WEEKDAY.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
              </select>
            </div>
          )}
          {form.frequency === 'MONTHLY' && (
            <div className="form__row">
              <label className="form__label" htmlFor="dayOfMonth">Day of month (1–28)</label>
              <input
                id="dayOfMonth"
                type="number"
                className="form__input"
                min={1}
                max={28}
                value={form.dayOfMonth}
                onChange={e => onChange({ dayOfMonth: Number(e.target.value) })}
              />
              <span className="form__hint text-muted">
                Capped at 28 so every month has the day.
              </span>
            </div>
          )}
          {form.frequency === 'CUSTOM' && (
            <div className="form__row">
              <label className="form__label" htmlFor="customCron">Custom cron expression</label>
              <input
                id="customCron"
                type="text"
                className="form__input"
                value={form.customCron}
                maxLength={100}
                placeholder="0 */6 * * *"
                onChange={e => onChange({ customCron: e.target.value })}
              />
              <span className="form__hint text-muted">
                5 fields: minute hour day-of-month month day-of-week.
              </span>
            </div>
          )}
        </div>

        <div className="form__row form__row--2">
          <div className="form__row">
            <label className="form__label" htmlFor="retentionCount">Retention count</label>
            <input
              id="retentionCount"
              type="number"
              className="form__input"
              min={1}
              max={365}
              value={form.retentionCount}
              onChange={e => onChange({ retentionCount: Number(e.target.value) })}
            />
            <span className="form__hint text-muted">
              On every save, prune older archives beyond this count. Range 1–365.
            </span>
          </div>
          <div className="form__row">
            <label className="form__label" htmlFor="timezone">Time zone</label>
            <input
              id="timezone"
              type="text"
              className="form__input"
              value={form.timezone}
              maxLength={60}
              onChange={e => onChange({ timezone: e.target.value })}
            />
            <span className="form__hint text-muted">
              IANA name, e.g. <code>Asia/Hong_Kong</code>. The hour above is a local time.
            </span>
          </div>
        </div>

        <div className="form__row">
          <label className="form__label" htmlFor="targetDirectory">Server-side location</label>
          <input
            id="targetDirectory"
            type="text"
            className="form__input"
            value="<backup root>/db/*.json"
            readOnly
            aria-readonly="true"
          />
          <span className="form__hint text-muted">
            Each dump is its own file, inspectable on disk. The localStorage snapshots above live
            in the backup root (<code>&lt;backup root&gt;/*.json</code>) — the two kinds keep
            separate retention.
          </span>
        </div>

        <div className="form__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => void onReset()}
            style={{ color: 'var(--color-danger)' }}
          >
            Reset to seed
          </button>
          <button type="submit" className="btn btn--primary" disabled={saved || schedLoading}>
            {saved ? '✅ Saved' : 'Save schedule'}
          </button>
        </div>
      </form>

      <section className="card" style={{ marginTop: 'var(--space-4)' }}>
        <h2>Current effective schedule</h2>
        <p>
          Backups run{' '}
          <strong>{describeSchedule(form)}</strong>
          , keeping the last <strong>{form.retentionCount}</strong> archives.{' '}
          <span className="text-muted text-sm">
            Stored on the API server and executed by its scheduler — no browser needs to be open.
          </span>
        </p>
        <p className="text-sm">
          {form.nextRunAt
            ? <>Next run: <strong>{fmt.dateTime(form.nextRunAt)}</strong> ({form.timezone})</>
            : <span className="text-muted">Next run: — (schedule disabled or not runnable)</span>}
          {' · '}
          {form.lastRunAt
            ? <>Last run: <strong>{escapeHtml(form.lastRunResult ?? '—')}</strong> · {fmt.dateTime(form.lastRunAt)}</>
            : <span className="text-muted">Last run: never</span>}
        </p>

        <details style={{ marginTop: 'var(--space-3)' }}>
          <summary><strong>What a backup captures</strong></summary>
          <ul style={{ marginTop: 'var(--space-2)' }}>
            {keyPreview.map(label => <li key={label}><code>{escapeHtml(label)}</code></li>)}
          </ul>
          <p className="text-muted text-sm">
            The list above is what the <em>browser</em> snapshot captures — that data lives in
            localStorage, so it is taken on demand with <strong>Run now</strong> and cannot be
            scheduled. Audit events + system logs in the intranet database are intentionally
            excluded from the localStorage snapshot — they are append-only audit history and
            would be corrupted by a restore. They are covered by the
            <strong> Database dumps</strong> section above, which takes a consistent
            PostgreSQL-level copy and is what the automatic schedule runs.
          </p>
        </details>
      </section>
    </AppShell>
  );
}

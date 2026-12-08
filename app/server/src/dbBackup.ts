// Server-side PostgreSQL logical backup / restore.
//
// The existing ./backups directory holds *localStorage* snapshots (the FE's
// override keys). Those cover the browser-resident data only. This module
// covers the other half: the 11 server tables that PostgreSQL owns.
//
// The dump is plain JSON rather than pg_dump's custom archive format
// because it needs no postgresql-client binary in the image — adding an
// OS package to the runtime layer would change the Trivy scan result and
// can break the "Image Is Compliant" CI gate. A JSON dump is also
// directly inspectable and diffable, which suits a POC handover.
//
// The table list is FIXED, not discovered from information_schema: a
// backup must never be able to pull in a customer table that happens to
// live in the same schema.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { getPool } from './db.ts';

/** The root of the backup volume. Mounted as a volume in the container
 *  (`-v $(pwd)/backups:/app/backups`), so a dump survives an image
 *  upgrade and can be handed to the customer as a file.
 *
 *  BACKUP_DIR points at the ROOT, not at the dump directory itself: the
 *  browser's localStorage snapshots live in the same root, and the two
 *  kinds of file have separate retention rules. Dumps therefore always
 *  go into a `db/` subdirectory so the two prune passes can never delete
 *  each other's files. */
const BACKUP_ROOT = path.resolve(
  process.env.BACKUP_DIR || path.join(process.cwd(), 'backups')
);

/** Where the dumps land. Always a subdirectory of the backup root. */
const BACKUP_DIR = path.join(BACKUP_ROOT, 'db');

/** The application tables, in dependency-free order.
 *
 *  `sso_config` is deliberately NOT here. It is a per-deployment singleton
 *  holding the Entra client secret, and it is seeded from the environment
 *  on first boot — restoring one deployment's credentials into another
 *  would break that deployment's Entra app registration. Everything else
 *  is operational data the customer expects a restore to carry over.
 */
interface TableSpec {
  name: string;
  columns: string[];
  /** Sequence to rebase after a restore (SERIAL-backed id columns). */
  sequence?: string;
}

const APP_TABLES: TableSpec[] = [
  {
    name: 'audit_events',
    columns: ['id', 'created_at', 'actor_username', 'actor_user_id', 'action_type',
              'resource_type', 'resource_id', 'summary', 'ip_address', 'success'],
    sequence: 'audit_events_id_seq'
  },
  {
    name: 'system_logs',
    columns: ['id', 'created_at', 'level', 'category', 'message', 'detail', 'resolved'],
    sequence: 'system_logs_id_seq'
  },
  {
    name: 'holidays',
    columns: ['date', 'name', 'import_id', 'created_at', 'created_by']
  },
  {
    name: 'holiday_seed_removed',
    columns: ['date', 'removed_at', 'removed_by']
  },
  {
    name: 'holiday_imports',
    columns: ['import_id', 'filename', 'format', 'imported_at', 'imported_by', 'count']
  },
  {
    name: 'sso_users',
    columns: ['id', 'email', 'display_name', 'username', 'oid', 'role', 'team', 'title',
              'enabled', 'created_at', 'created_by', 'updated_at', 'updated_by'],
    sequence: 'sso_users_id_seq'
  },
  {
    name: 'email_templates',
    columns: ['code', 'subject', 'body_text', 'body_html', 'description', 'updated_at', 'updated_by']
  },
  {
    name: 'app_config',
    columns: ['key', 'value', 'updated_at', 'updated_by']
  },
  {
    name: 'leave_records',
    columns: ['user_id', 'user_source', 'type', 'start_date', 'end_date', 'note', 'status',
              'team', 'display_name', 'created_at', 'updated_at']
  },
  {
    name: 'booking_records',
    columns: ['ref', 'room_id', 'room_name', 'booked_by_id', 'booked_by_source',
              'booked_by_name', 'booked_by_email', 'booked_by_team', 'date', 'start_time',
              'end_time', 'purpose', 'status', 'support_requests', 'it_support', 'team',
              'created_at', 'updated_at']
  },
  {
    name: 'digest_runs',
    columns: ['job_name', 'run_date', 'started_at', 'finished_at', 'status',
              'recipients_count', 'error']
  }
];

export interface DbDump {
  version: 1;
  kind: 'pg-logical-dump';
  createdAt: string;
  database: string;
  /** Row counts per table, for the summary shown in the admin UI. */
  counts: Record<string, number>;
  /** table name → array of rows; each row is an array of column values
   *  in the order given by the matching TableSpec.columns. */
  tables: Record<string, unknown[][]>;
}

export interface DbBackupMeta {
  id: string;
  createdAt: string;
  sizeBytes: number;
  counts: Record<string, number>;
}

function nowId(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function ensureDir(): Promise<void> {
  await fs.mkdir(BACKUP_DIR, { recursive: true });
}

/** Read every app table into a JSON-serialisable structure.
 *
 *  Every column is read as text (`col::text`) so the dump is a faithful
 *  representation of what PostgreSQL stores, independent of the client
 *  driver's date/timezone parsing. PostgreSQL casts the text back to the
 *  column type on INSERT, so the round-trip is lossless for the types
 *  this schema uses (int, bool, date, timestamptz, jsonb, text). */
export async function dumpDatabase(database: string): Promise<DbDump> {
  const pool = getPool();
  const tables: Record<string, unknown[][]> = {};
  const counts: Record<string, number> = {};

  for (const spec of APP_TABLES) {
    const cols = spec.columns.map(c => `${c}::text`).join(', ');
    const r = await pool.query(`SELECT ${cols} FROM ${spec.name}`);
    tables[spec.name] = r.rows.map(row => spec.columns.map(c => (row as any)[c] ?? null));
    counts[spec.name] = r.rows.length;
  }

  return {
    version: 1,
    kind: 'pg-logical-dump',
    createdAt: new Date().toISOString(),
    database,
    counts,
    tables
  };
}

export async function listDbBackups(): Promise<DbBackupMeta[]> {
  await ensureDir();
  const entries = await fs.readdir(BACKUP_DIR);
  const metas: DbBackupMeta[] = [];
  for (const file of entries) {
    if (!file.endsWith('.json')) continue;
    const full = path.join(BACKUP_DIR, file);
    try {
      const raw = await fs.readFile(full, 'utf8');
      const dump = JSON.parse(raw) as DbDump;
      if (dump.kind !== 'pg-logical-dump') continue;
      const stat = await fs.stat(full);
      metas.push({
        id: file.replace(/\.json$/, ''),
        createdAt: dump.createdAt,
        sizeBytes: stat.size,
        counts: dump.counts || {}
      });
    } catch (e) {
      console.warn(`[db-backup] skipping ${file}: ${(e as Error).message}`);
    }
  }
  metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return metas;
}

export async function saveDbBackup(dump: DbDump): Promise<DbBackupMeta> {
  await ensureDir();
  const id = nowId();
  const file = path.join(BACKUP_DIR, `${id}.json`);
  const body = JSON.stringify(dump, null, 2);
  await fs.writeFile(file, body, 'utf8');
  return {
    id,
    createdAt: dump.createdAt,
    sizeBytes: Buffer.byteLength(body, 'utf8'),
    counts: dump.counts || {}
  };
}

export async function loadDbBackup(id: string): Promise<DbDump> {
  // Re-anchor to BACKUP_DIR so a crafted id cannot escape the directory.
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_');
  const file = path.join(BACKUP_DIR, `${safe}.json`);
  const raw = await fs.readFile(file, 'utf8');
  const dump = JSON.parse(raw) as DbDump;
  if (dump.kind !== 'pg-logical-dump' || dump.version !== 1) {
    throw new Error(`Unsupported backup file (kind=${dump.kind} version=${dump.version})`);
  }
  return dump;
}

export async function deleteDbBackup(id: string): Promise<boolean> {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_');
  const file = path.join(BACKUP_DIR, `${safe}.json`);
  try {
    await fs.unlink(file);
    return true;
  } catch (e: any) {
    if (e?.code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Keep only the newest `retention` dumps and delete the rest.
 *
 * Called after every dump — the manual "Dump now" button and the
 * scheduled job alike — so the retention count configured in the admin
 * UI is enforced by the server rather than by whatever the browser
 * happened to send. Returns how many files were pruned.
 */
export async function pruneOldDbBackups(retention: number): Promise<number> {
  await ensureDir();
  const keep = Math.max(1, Math.floor(retention) || 1);
  const entries = (await fs.readdir(BACKUP_DIR))
    .filter(f => f.endsWith('.json'))
    .map(f => ({ file: f, full: path.join(BACKUP_DIR, f) }));

  const stats = await Promise.all(entries.map(async e => {
    const s = await fs.stat(e.full);
    return { ...e, mtime: s.mtimeMs };
  }));
  stats.sort((a, b) => b.mtime - a.mtime);

  const toDelete = stats.slice(keep);
  for (const e of toDelete) {
    try { await fs.unlink(e.full); } catch { /* swallow */ }
  }
  return toDelete.length;
}

export interface RestoreResult {
  restored: Record<string, number>;
  totalRows: number;
}

/**
 * Restore a dump over the live database.
 *
 * Destructive by design — this is what "restore" means. The target
 * database is truncated table by table and repopulated from the dump.
 * `sso_config` is never touched (see APP_TABLES).
 *
 * The whole restore runs inside a single transaction so a failure part-way
 * leaves the database exactly as it was rather than half-populated.
 */
export async function restoreDatabase(dump: DbDump): Promise<RestoreResult> {
  const pool = getPool();
  const client = await pool.connect();
  const restored: Record<string, number> = {};
  let totalRows = 0;

  try {
    await client.query('BEGIN');
    for (const spec of APP_TABLES) {
      const rows = dump.tables?.[spec.name];
      if (!Array.isArray(rows)) {
        // Table absent from the dump — leave the live table untouched.
        continue;
      }
      await client.query(`TRUNCATE TABLE ${spec.name}`);
      if (rows.length > 0) {
        const placeholders = spec.columns.map((_, i) => `$${i + 1}`).join(', ');
        const cols = spec.columns.join(', ');
        for (const row of rows) {
          await client.query(
            `INSERT INTO ${spec.name} (${cols}) VALUES (${placeholders})`,
            row as unknown[]
          );
        }
      }
      restored[spec.name] = rows.length;
      totalRows += rows.length;
    }
    // Rebase the SERIAL sequences so the next INSERT does not collide with
    // a restored id. The sequence may be missing entirely on a database
    // that was created without one (see the id-rebase note in db.ts), so
    // create-and-bind it before rebasing.
    for (const spec of APP_TABLES) {
      if (!spec.sequence) continue;
      await client.query(`CREATE SEQUENCE IF NOT EXISTS ${spec.sequence}`);
      const bound = await client.query(
        `SELECT pg_get_serial_sequence($1, 'id') AS seq`, [spec.name]
      );
      if (!bound.rows[0]?.seq) {
        await client.query(
          `ALTER TABLE ${spec.name} ALTER COLUMN id SET DEFAULT nextval('${spec.sequence}')`
        );
      }
      await client.query(
        `SELECT setval($1::regclass,
                       GREATEST(COALESCE((SELECT MAX(id) FROM ${spec.name}), 0), 1),
                       EXISTS (SELECT 1 FROM ${spec.name}))`,
        [spec.sequence]
      );
    }
    await client.query('COMMIT');
    return { restored, totalRows };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { /* the tx is already dead */ });
    throw e;
  } finally {
    client.release();
  }
}

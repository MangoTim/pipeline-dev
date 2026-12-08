// DB module — connection pool, schema bootstrap, seed migration.
import pg from 'pg';
import { AUDIT_EVENTS, SYSTEM_LOGS } from '../../src/lib/data.ts';
import { logSystem } from './audit.ts';

// Coerce DATE / TIME columns to ISO strings at the driver layer so they
// round-trip losslessly in any server timezone (the .105 / local / .103 VMs
// don't all run in UTC). Without this, `new Date('2025-10-29')` from a DATE
// column comes back as a local-midnight Date whose toISOString() shifts the
// date by ±1 day. Type OIDs:
//   1082 = date
//   1083 = time
//   1266 = timetz
//   1114 = timestamp
//   1184 = timestamptz → keep as Date (already correct)
pg.types.setTypeParser(1082, (val: string) => val);        // date → 'YYYY-MM-DD'
pg.types.setTypeParser(1083, (val: string) => val);        // time → 'HH:MM:SS'
pg.types.setTypeParser(1266, (val: string) => val);        // timetz → 'HH:MM:SS+Z'

// Connection settings come from the environment only. There is deliberately
// NO built-in host and NO built-in password: the image used to carry the
// provider's development host and a development password, which meant a
// customer who forgot to override them got a silent connection timeout to
// an unreachable address instead of a clear "you forgot to set this"
// message. DB_HOST is required; DB_PASSWORD is required unless the server
// trusts the connection (e.g. a local socket or a pg_hba trust rule).
const HOST = (process.env.DB_HOST || '').trim();
const PORT = Number(process.env.DB_PORT || 5432);
const USER = (process.env.DB_USER || '').trim();
const PASSWORD = process.env.DB_PASSWORD || '';
const DATABASE = (process.env.DB_NAME || 'engg_intranet').trim();

const { Pool: PgPool } = pg;

let pool: pg.Pool | null = null;

/** True once the schema exists and the seed has run. False while the
 *  database is unreachable — /health/ready reports this. */
let dbReady = false;

/** How long to wait for a TCP connection to PostgreSQL before giving up.
 *  Without this, `pg` waits forever and a wrong DB_HOST hangs the
 *  container at boot instead of reporting the problem. */
const CONNECT_TIMEOUT_MS = Number(process.env.DB_CONNECT_TIMEOUT_MS || 5000);

/** How often to re-try the schema/seed while the database is down. */
const RECONNECT_INTERVAL_MS = Number(process.env.DB_RECONNECT_INTERVAL_MS || 5000);

async function ensureDatabaseExists(): Promise<void> {
  const adminPool = new PgPool({
    host: HOST, port: PORT, user: USER, password: PASSWORD, database: 'postgres',
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS
  });
  try {
    const r = await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [DATABASE]);
    if (r.rowCount === 0) {
      // pg_database name must be safe identifier (no quotes)
      console.log(`[db] creating database "${DATABASE}" on ${HOST}:${PORT}`);
      await adminPool.query(`CREATE DATABASE "${DATABASE}"`);
    } else {
      console.log(`[db] database "${DATABASE}" already exists`);
    }
  } finally {
    await adminPool.end();
  }
}

async function ensureSchema(): Promise<void> {
  await pool!.query(`
    CREATE TABLE IF NOT EXISTS audit_events (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      actor_username TEXT NOT NULL,
      actor_user_id INTEGER,
      action_type TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      summary TEXT,
      ip_address TEXT,
      success BOOLEAN NOT NULL DEFAULT TRUE
    );
    CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events (actor_username);

    CREATE TABLE IF NOT EXISTS system_logs (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      level TEXT NOT NULL CHECK (level IN ('INFO','WARN','ERROR','CRITICAL')),
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      detail TEXT,
      resolved BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE INDEX IF NOT EXISTS idx_system_logs_created_at ON system_logs (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_system_logs_level ON system_logs (level);

    -- Holiday storage (shared, org-wide). The HK 1823 canonical seed lives in
    -- code (HOLIDAYS_FLAT imported from src/lib/data.ts) — only deltas are
    -- persisted here: user-added/imported holidays + dates the admin has
    -- chosen to hide from the seed.
    CREATE TABLE IF NOT EXISTS holidays (
      date DATE PRIMARY KEY,
      name TEXT NOT NULL,
      import_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_holidays_import_id ON holidays (import_id);

    CREATE TABLE IF NOT EXISTS holiday_seed_removed (
      date DATE PRIMARY KEY,
      removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_by INTEGER
    );

    CREATE TABLE IF NOT EXISTS holiday_imports (
      import_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      format TEXT NOT NULL CHECK (format IN ('vcalendar','json','csv','xlsx')),
      imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      imported_by INTEGER,
      count INTEGER NOT NULL DEFAULT 0
    );

    -- Singleton row (id=1) for the Microsoft Entra / SSO integration
    -- managed by /admin/sso. Seeded from env on first boot; admins edit
    -- through the UI after that. client_secret is stored plaintext
    -- server-side (masked on read) — rotatable via Azure Portal.
    CREATE TABLE IF NOT EXISTS sso_config (
      id                INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      mode              TEXT NOT NULL CHECK (mode IN ('LOCAL','MIXED','SSO')),
      directory_mode    TEXT NOT NULL CHECK (directory_mode IN ('DEMO','GRAPH')),
      tenant_id         TEXT NOT NULL,
      authority_url     TEXT NOT NULL,
      client_id         TEXT NOT NULL,
      client_secret     TEXT NOT NULL,
      last_tested_at    TIMESTAMPTZ,
      last_test_result  TEXT,
      last_test_steps   JSONB,
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_by        INTEGER
    );

    -- Admin-controlled SSO allowlist. The bridge (/api/sso/callback) only
    -- signs a user in if their email (case-insensitive) matches a row here.
    -- Admins populate via /admin/users; empty by design at boot. The oid
    -- column records the last-seen Azure OID (fire-and-forget side-effect).
    CREATE TABLE IF NOT EXISTS sso_users (
      id                                  SERIAL PRIMARY KEY,
      email                               TEXT NOT NULL,
      display_name                        TEXT NOT NULL,
      username                            TEXT NOT NULL,
      oid                                 TEXT,
      role                                TEXT NOT NULL CHECK (role IN ('USER','TASK_MANAGER','ADMIN','AUDITOR')),
      team                                TEXT NOT NULL DEFAULT 'SSO',
      title                               TEXT NOT NULL DEFAULT '',
      enabled                             BOOLEAN NOT NULL DEFAULT TRUE,
      created_at                          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_by                          INTEGER,
      updated_at                          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_by                          INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sso_users_email_lower ON sso_users (lower(email));
    CREATE INDEX IF NOT EXISTS idx_sso_users_role ON sso_users (role);

    -- Admin-editable email templates. One row per template (PRIMARY KEY on
    -- the 'code' column). Seeded from code on first boot so the IT-support
    -- email has something to render before any admin opens the UI. body_text
    -- is the source of truth; body_html is optional and used as-is when
    -- present, otherwise the server auto-generates HTML from body_text (with
    -- line breaks preserved). Variables use {{name}} and are substituted at
    -- send time. See server/src/email.ts for the supported list.
    CREATE TABLE IF NOT EXISTS email_templates (
      code          TEXT PRIMARY KEY,
      subject       TEXT NOT NULL,
      body_text     TEXT NOT NULL,
      body_html     TEXT,
      description   TEXT NOT NULL DEFAULT '',
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_by    INTEGER
    );

    -- Key-value store for runtime-editable app config (e.g. the IT team
    -- email used by /api/email/it-support). The row is seeded with an
    -- empty value on first boot if missing; smtpConfig() then falls
    -- back to the IT_TEAM_EMAIL env var when the row is empty so a
    -- bare dev deploy without IT_TEAM_EMAIL set still gets a sensible
    -- value. Admins edit via /admin/support and the next IT-support
    -- email pick up the new value (no restart needed).
    CREATE TABLE IF NOT EXISTS app_config (
      key         TEXT PRIMARY KEY,
      value       TEXT NOT NULL DEFAULT '',
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_by  INTEGER
    );
    INSERT INTO app_config (key, value) VALUES ('IT_TEAM_EMAIL', '')
      ON CONFLICT (key) DO NOTHING;
    -- Daily + weekly leave digest schedule (RFQ §2(c)). The hour is a
    -- 0-23 integer stored as text (matches the existing app_config pattern).
    -- Admins edit on /admin/email. The scheduler re-reads every tick so
    -- changes take effect on the next run.
    --
    -- LEAVE_DIGEST_DEFAULT_RECIPIENT: fallback recipient used when no
    -- user has the relevant Profile preference enabled. Seeded EMPTY on
    -- purpose — this value ships inside the image, and a provider-side
    -- mailbox baked into a customer deployment would send the customer's
    -- leave data to the wrong party. Until an admin sets a real address
    -- on /admin/email the digest job logs "skipped — no recipient
    -- configured" and sends nothing, which is the correct default.
    INSERT INTO app_config (key, value) VALUES
        ('LEAVE_DIGEST_ENABLED',                  'true'),
        ('LEAVE_DIGEST_HOUR',                     '8'),
        ('WEEKLY_LEAVE_REPORT_HOUR',             '8'),
        ('LEAVE_DIGEST_DEFAULT_RECIPIENT',        ''),
        ('LEAVE_DIGEST_TIMEZONE',                 'Asia/Hong_Kong')
      ON CONFLICT (key) DO NOTHING;

    -- Scheduled database backup. The server owns the PostgreSQL side of
    -- the backup, so unlike the browser's localStorage snapshot this one
    -- CAN run unattended — the scheduler in scheduler.ts re-reads these
    -- rows on every tick, so an admin's edit on /admin/backup takes
    -- effect on the next run without a redeploy.
    --
    -- BACKUP_SCHEDULE_TIMEZONE: empty means "use the deployment time
    -- zone" (LEAVE_DIGEST_TIMEZONE / APP_TIMEZONE / Asia/Hong_Kong).
    -- BACKUP_SCHEDULE_DAY_OF_MONTH is capped at 28 so every month has
    -- the day.
    INSERT INTO app_config (key, value) VALUES
        ('BACKUP_SCHEDULE_ENABLED',         'true'),
        ('BACKUP_SCHEDULE_FREQUENCY',       'DAILY'),
        ('BACKUP_SCHEDULE_HOUR',            '2'),
        ('BACKUP_SCHEDULE_DAY_OF_WEEK',     '1'),
        ('BACKUP_SCHEDULE_DAY_OF_MONTH',    '1'),
        ('BACKUP_SCHEDULE_CUSTOM_CRON',     ''),
        ('BACKUP_SCHEDULE_RETENTION',       '7'),
        ('BACKUP_SCHEDULE_TIMEZONE',        ''),
        ('BACKUP_SCHEDULE_LAST_RUN_AT',     ''),
        ('BACKUP_SCHEDULE_LAST_RUN_RESULT', '')
      ON CONFLICT (key) DO NOTHING;

    -- leave_records — mirror of the FE localStorage leave. The FE books
    -- the save to localStorage first, then POSTs a mirror here. The
    -- scheduler reads from this table to compose the daily + weekly
    -- digest so emails fire even when no browser is open. PRIMARY KEY
    -- is (user_source, id) because seed LOCAL/DEMO users (1-21) and
    -- sso_users (1-N) share an id namespace; the source disambiguates.
    CREATE TABLE IF NOT EXISTS leave_records (
      user_id       INTEGER      NOT NULL,
      user_source   TEXT         NOT NULL CHECK (user_source IN ('LOCAL','DEMO','SSO')),
      type          TEXT         NOT NULL CHECK (type IN ('ANNUAL','SICK','UNPAID','MATERNITY','PATERNITY','COMPASSIONATE','STUDY')),
      start_date    DATE         NOT NULL,
      end_date      DATE         NOT NULL,
      note          TEXT         NOT NULL DEFAULT '',
      status        TEXT         NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('APPROVED','CANCELLED')),
      team          TEXT         NOT NULL DEFAULT '',
      display_name  TEXT         NOT NULL DEFAULT '',
      created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_source, user_id, start_date, type)
    );
    CREATE INDEX IF NOT EXISTS idx_leave_records_team  ON leave_records (team);
    CREATE INDEX IF NOT EXISTS idx_leave_records_dates ON leave_records (start_date, end_date);

    -- booking_records — same idea. ref (e.g. RB-0017) is the natural
    -- primary key because the FE generates it from a counter at save time
    -- and uses it everywhere as the booking handle.
    CREATE TABLE IF NOT EXISTS booking_records (
      ref                TEXT         PRIMARY KEY,
      room_id            INTEGER      NOT NULL,
      room_name          TEXT         NOT NULL DEFAULT '',
      booked_by_id       INTEGER      NOT NULL,
      booked_by_source   TEXT         NOT NULL CHECK (booked_by_source IN ('LOCAL','DEMO','SSO')),
      booked_by_name     TEXT         NOT NULL,
      booked_by_email    TEXT         NOT NULL DEFAULT '',
      booked_by_team     TEXT         NOT NULL DEFAULT '',
      date               DATE         NOT NULL,
      start_time         TEXT         NOT NULL,
      end_time           TEXT         NOT NULL,
      purpose            TEXT         NOT NULL DEFAULT '',
      status             TEXT         NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','CANCELLED')),
      support_requests   TEXT         NOT NULL DEFAULT '',
      it_support         BOOLEAN      NOT NULL DEFAULT FALSE,
      team               TEXT         NOT NULL DEFAULT '',
      created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_booking_records_date     ON booking_records (date);
    CREATE INDEX IF NOT EXISTS idx_booking_records_team     ON booking_records (team);
    CREATE INDEX IF NOT EXISTS idx_booking_records_booked_by ON booking_records (booked_by_source, booked_by_id);

    -- booking_ref_seq hands out the ref of every NEW booking (RB-1000,
    -- RB-1001, …). The ref used to be counted up by the browser from the
    -- fixtures, so two people filing at the same moment both picked the
    -- same number and the second write silently overwrote the first.
    -- The sequence is the same trick leave_records_id_seq /
    -- task_records_id_seq use: the server owns the identity, so every
    -- browser addresses the same booking by the same ref. It starts at
    -- 1000, clear of the fixture refs (RB-0001..RB-0008) and of the
    -- refs older browsers already generated.
    CREATE SEQUENCE IF NOT EXISTS booking_ref_seq START 1000;

    -- app_users — the admin-managed LOCAL/DEMO account directory.
    --
    -- Until now the seed USERS lived only in the browser bundle and the
    -- admin-created ones only in localStorage, so an account an admin
    -- created on one laptop was invisible on every other one (it never
    -- showed up on the /login picker in a fresh browser). The database
    -- is now the shared copy: the bundle seeds are written here at boot
    -- (see server/src/seedUsers.ts) and admin edits land here too.
    --
    -- SSO accounts live in sso_users (a different table, ids >= 10000);
    -- this table only holds LOCAL/DEMO accounts so the two never
    -- collide. Seed rows keep their bundle id (1..24); admin-created
    -- rows get ids from app_users_id_seq (starts at 900000) so they can
    -- never collide with a seed id.
    CREATE TABLE IF NOT EXISTS app_users (
      id            INTEGER     PRIMARY KEY,
      username      TEXT        NOT NULL,
      display_name  TEXT        NOT NULL,
      email         TEXT        NOT NULL DEFAULT '',
      team          TEXT        NOT NULL DEFAULT 'Unassigned',
      title         TEXT        NOT NULL DEFAULT '',
      role          TEXT        NOT NULL CHECK (role IN ('USER','TASK_MANAGER','ADMIN','AUDITOR')),
      source        TEXT        NOT NULL DEFAULT 'LOCAL' CHECK (source IN ('LOCAL','DEMO','SSO')),
      enabled       BOOLEAN     NOT NULL DEFAULT TRUE,
      morning_digest_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      monday_report_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
      origin        TEXT        NOT NULL DEFAULT 'ADMIN' CHECK (origin IN ('SEED','ADMIN')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_app_users_username_lower ON app_users (lower(username));
    CREATE INDEX IF NOT EXISTS idx_app_users_role ON app_users (role);
    CREATE SEQUENCE IF NOT EXISTS app_users_id_seq START 900000;

    -- task_records — the shared task list.
    --
    -- Same story as leave_records / booking_records: the browser keeps a
    -- localStorage cache, the database holds the durable copy, so a task
    -- assigned to a colleague shows up in THEIR browser too. The seed
    -- TASKS[] fixtures are written here at boot (source = 'SEED') and
    -- keep their bundle id (1..10); a task created in the app gets an id
    -- from task_records_id_seq (starts at 1000) so it can never collide
    -- with a fixture id.
    CREATE TABLE IF NOT EXISTS task_records (
      id                BIGINT       PRIMARY KEY,
      title             TEXT         NOT NULL,
      description       TEXT         NOT NULL DEFAULT '',
      status            TEXT         NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','DONE')),
      priority          TEXT         NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('HIGH','NORMAL','LOW')),
      due_date          DATE         NOT NULL,
      assigned_by_id    INTEGER      NOT NULL,
      assignee_id       INTEGER      NOT NULL,
      progress_percent  INTEGER      NOT NULL DEFAULT 0,
      completion_note   TEXT         NOT NULL DEFAULT '',
      completed_at      TIMESTAMPTZ,
      source            TEXT         NOT NULL DEFAULT 'USER',
      created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_task_records_assignee ON task_records (assignee_id);
    CREATE INDEX IF NOT EXISTS idx_task_records_due      ON task_records (due_date);
    CREATE SEQUENCE IF NOT EXISTS task_records_id_seq START 1000;

    -- digest_runs — idempotency log for the scheduler. Each scheduler
    -- tick INSERTs (job_name, run_date) ON CONFLICT DO NOTHING; if the
    -- insert returns 0 rows, the (job, day) was already claimed (e.g.
    -- by a manual-trigger run) and we bail. The row is updated at the
    -- end with finished_at + status + recipients_count.
    CREATE TABLE IF NOT EXISTS digest_runs (
      job_name         TEXT         NOT NULL,
      run_date         DATE         NOT NULL,
      started_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      finished_at      TIMESTAMPTZ,
      status           TEXT         NOT NULL DEFAULT 'STARTED' CHECK (status IN ('STARTED','OK','EMPTY','FAILED')),
      recipients_count INTEGER      NOT NULL DEFAULT 0,
      error            TEXT         NOT NULL DEFAULT '',
      PRIMARY KEY (job_name, run_date)
    );

    -- Id-rebase: keep sso_users.id out of the seed USERS range (1-21) so
    -- the FE's findById lookup can never collide with a seed row by
    -- accident. Idempotent: no-op once every row sits at id >= 10000.
    -- Future inserts get ids from sso_users_id_seq (now RESTARTed past
    -- 10000). Email is still the single source of truth for sign-in
    -- (the sso_session cookie carries email, not id) so existing
    -- cookies keep working through the migration.
    --
    -- Defensive against the on-.105 case where the sso_users table
    -- was created originally without a SERIAL sequence (column was
    -- INTEGER), or where the sequence was dropped afterwards:
    --   1. If the column has a serial sequence and it exists, setval
    --      it to MAX(id)+1.
    --   2. If pg_get_serial_sequence returns a name but the relation
    --      is gone (42P01 undefined_table), create it and bind it.
    --   3. If pg_get_serial_sequence returns NULL (no default on the
    --      column), create sso_users_id_seq from scratch and bind.
    DO $$
    DECLARE
      colliding_count INTEGER;
      next_id         BIGINT;
      seq_name        TEXT;
    BEGIN
      SELECT COUNT(*) INTO colliding_count FROM sso_users WHERE id < 10000;
      IF colliding_count = 0 THEN
        RETURN;
      END IF;
      UPDATE sso_users SET id = id + 10000 WHERE id < 10000;
      SELECT COALESCE(MAX(id), 10000) + 1 INTO next_id FROM sso_users;
      seq_name := pg_get_serial_sequence('sso_users', 'id');
      IF seq_name IS NULL THEN
        -- No default on the id column at all — create the sequence
        -- and bind it so future INSERTs (no explicit id) get fresh
        -- ids from the sso_users_id_seq counter.
        EXECUTE format('CREATE SEQUENCE sso_users_id_seq START WITH %s OWNED BY sso_users.id', next_id);
        EXECUTE 'ALTER TABLE sso_users ALTER COLUMN id SET DEFAULT nextval(''sso_users_id_seq''::regclass)';
        RAISE NOTICE '[db] sso_users: created new sso_users_id_seq starting at %', next_id;
      ELSE
        -- pg_get_serial_sequence can return a name even after the
        -- sequence was dropped (the column's default expression
        -- still references it). setval() raises 42P01 in that case;
        -- catch and recreate.
        BEGIN
          PERFORM setval(seq_name, next_id, false);
        EXCEPTION WHEN undefined_table THEN
          EXECUTE format('CREATE SEQUENCE %I START WITH %s OWNED BY sso_users.id', seq_name, next_id);
          EXECUTE format('ALTER TABLE sso_users ALTER COLUMN id SET DEFAULT nextval(%L::regclass)', seq_name);
          RAISE NOTICE '[db] sso_users: recreated missing sequence % starting at %', seq_name, next_id;
        END;
      END IF;
      RAISE NOTICE '[db] sso_users: rebased % row(s) past collision range (next id = %)', colliding_count, next_id;
    END $$;
  `);

  // ---- Migration: durable browser records ------------------------------
  //
  // leave_records gained a stable numeric `id`. The leave natural key
  // (user_source, user_id, start_date, type) is what the FE upserts on,
  // but the FE addresses a leave record in the URL by id, so the row needs
  // one that survives a cache clear and reads the same in every browser.
  // The sequence starts at 1000 so these ids can never collide with the
  // seed LEAVE[] rows (ids 1-7) the FE merges in.
  //
  // booking_records gained the four quantity columns (cups of tea, warm /
  // cool water, iPads). They only ever lived in the browser's
  // localStorage, so a booking restored from the DB came back without
  // them.
  await pool!.query(`
    CREATE SEQUENCE IF NOT EXISTS leave_records_id_seq START 1000;

    ALTER TABLE leave_records ADD COLUMN IF NOT EXISTS id BIGINT;
    UPDATE leave_records SET id = nextval('leave_records_id_seq') WHERE id IS NULL;
    ALTER TABLE leave_records ALTER COLUMN id SET DEFAULT nextval('leave_records_id_seq'::regclass);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_leave_records_id ON leave_records (id);

    -- source: 'SEED' marks a demo fixture the server wrote (see
    -- server/src/seedRecords.ts), 'USER' a record a browser filed. The
    -- browser uses the marker to drop its own copy of a fixture once the
    -- database holds it, so the two do not show up as duplicates.
    ALTER TABLE leave_records ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'USER';

    ALTER TABLE booking_records ADD COLUMN IF NOT EXISTS cups_of_tea INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE booking_records ADD COLUMN IF NOT EXISTS warm_water  INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE booking_records ADD COLUMN IF NOT EXISTS cool_water  INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE booking_records ADD COLUMN IF NOT EXISTS ipads       INTEGER NOT NULL DEFAULT 0;
  `);
  console.log('[db] schema ensured');
  // Migration event — fires every boot after ensureSchema. Operators
  // reading /admin/system-logs can confirm the server reached the
  // "schema is good" state. Distinguishes "booted but failed before
  // schema" from "booted cleanly". Best-effort: schema/system_logs
  // races on a brand-new DB are impossible (system_logs was just
  // created above), so this should never throw.
  logSystem('INFO', 'db', 'schema ensured',
    `db=${DATABASE} host=${HOST}:${PORT} user=${USER} tables=audit_events,system_logs,holidays,holiday_seed_removed,holiday_imports,sso_config,sso_users`
  ).catch(e => console.error('[syslog] schema-ensured event failed', e));
}

async function seedIfEmpty(): Promise<void> {
  const a = await pool!.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM audit_events');
  if (Number(a.rows[0].count) === 0) {
    console.log(`[db] inserting ${AUDIT_EVENTS.length} seed audit events`);
    for (const e of AUDIT_EVENTS) {
      await pool!.query(
        `INSERT INTO audit_events (id, created_at, actor_username, actor_user_id, action_type, resource_type, resource_id, summary, ip_address, success)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [e.id, e.createdAt, e.actorUsername, e.actorUserId, e.actionType, e.resourceType, e.resourceId, e.summary, e.ipAddress, e.success]
      );
    }
    // Re-sync the sequence past the max seeded id
    await pool!.query(`SELECT setval('audit_events_id_seq', (SELECT MAX(id) FROM audit_events))`);
    logSystem('INFO', 'db', `seeded ${AUDIT_EVENTS.length} audit events`, '').catch(() => {});
  }
  const s = await pool!.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM system_logs');
  if (Number(s.rows[0].count) === 0) {
    console.log(`[db] inserting ${SYSTEM_LOGS.length} seed system logs`);
    for (const l of SYSTEM_LOGS) {
      await pool!.query(
        `INSERT INTO system_logs (id, created_at, level, category, message, detail, resolved)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [l.id, l.createdAt, l.level, l.category, l.message, l.detail, l.resolved]
      );
    }
    await pool!.query(`SELECT setval('system_logs_id_seq', (SELECT MAX(id) FROM system_logs))`);
    logSystem('INFO', 'db', `seeded ${SYSTEM_LOGS.length} system logs`, '').catch(() => {});
  }

  // SSO singleton — seed from env on first boot so the existing .105 deploy
  // works without a manual admin action. After this, admins edit via /admin/sso.
  const ssoCount = await pool!.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM sso_config');
  if (Number(ssoCount.rows[0].count) === 0) {
    const tenant = process.env.AZURE_TENANT_ID || '';
    const client = process.env.AZURE_CLIENT_ID || '';
    const secret = process.env.AZURE_CLIENT_SECRET || '';
    const authority = tenant ? `https://login.microsoftonline.com/${tenant}` : '';
    await pool!.query(
      `INSERT INTO sso_config (id, mode, directory_mode, tenant_id, authority_url, client_id, client_secret)
       VALUES (1, 'MIXED', 'GRAPH', $1, $2, $3, $4)`,
      [tenant, authority, client, secret]
    );
    console.log(`[db] seeded sso_config row from env (tenant=${tenant ? 'set' : 'empty'})`);
    logSystem('INFO', 'db', 'seeded sso_config row from env',
      `tenant=${tenant ? 'set' : 'empty'} clientId=${client ? 'set' : 'empty'} secret=${secret ? 'set' : 'empty'}`
    ).catch(() => {});
  }

  // Bootstrap SSO admin from env. Solves the chicken-and-egg where the
  // admin UI is gated by an sso_session cookie but no sso_users row exists
  // yet for anyone to log in as. Reads SSO_SEED_ADMIN_EMAIL +
  // SSO_SEED_ADMIN_NAME; no-op if either is missing OR a row with that
  // email (case-insensitive) already exists. After bootstrap, admins
  // create the rest of the allowlist via /admin/users.
  const seedEmail = (process.env.SSO_SEED_ADMIN_EMAIL || '').trim();
  const seedName  = (process.env.SSO_SEED_ADMIN_NAME  || '').trim();
  if (seedEmail && seedName) {
    const dupe = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM sso_users WHERE lower(email) = lower($1)`,
      [seedEmail]
    );
    if (Number(dupe.rows[0].count) === 0) {
      const local = seedEmail.split('@')[0] || 'admin';
      await pool!.query(
        `INSERT INTO sso_users (email, display_name, username, role, team, title, enabled)
         VALUES ($1, $2, $3, 'ADMIN', 'SSO', 'Initial SSO Admin', TRUE)`,
        [seedEmail, seedName, local]
      );
      console.log(`[db] seeded initial SSO admin ${seedEmail} (display="${seedName}")`);
      logSystem('INFO', 'db', `seeded initial SSO admin ${seedEmail}`,
        `displayName="${seedName}" username="${local}" role=ADMIN source=SSO_SEED_ADMIN_EMAIL`
      ).catch(() => {});
    } else {
      console.log(`[db] SSO_SEED_ADMIN_EMAIL ${seedEmail} already exists — skipping seed`);
    }
  }

  // Seed the IT-support email template on first boot so /api/email/it-support
  // has a renderable template even before any admin opens /admin/email.
  // Idempotent — the ON CONFLICT DO UPDATE only overwrites empty body_text
  // (i.e., a row was created but never filled in) and never stomps admin edits
  // made through the UI.
  await pool!.query(
    `INSERT INTO email_templates (code, subject, body_text, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (code) DO UPDATE
       SET subject     = COALESCE(NULLIF(email_templates.subject, ''), EXCLUDED.subject),
           body_text   = COALESCE(NULLIF(email_templates.body_text, ''), EXCLUDED.body_text),
           description = COALESCE(NULLIF(email_templates.description, ''), EXCLUDED.description),
           updated_at  = NOW()`,
    [
      'IT_SUPPORT',
      '[IT support] {{ref}} — {{date}} {{startTime}}–{{endTime}} · {{room}}',
      [
        'A room booking has been flagged for IT support.',
        '',
        'Booking reference : {{ref}}',
        'Date              : {{date}}',
        'Time              : {{startTime}} – {{endTime}}',
        'Room              : {{room}}',
        'Purpose           : {{purpose}}',
        '',
        'Booker',
        '  Name            : {{bookerName}}',
        '  Email           : {{bookerEmail}}',
        '  Team            : {{bookerTeam}}',
        '',
        'Support request',
        '  {{supportRequests}}',
        '',
        'Reply to this email to contact the booker directly.'
      ].join('\n'),
      'Sent to the IT team address when a booking is saved with "Request IT support" ticked. Variables in {{double braces}} are substituted at send time.'
    ]
  );

  // LEAVE_DIGEST — sent to opted-in users each morning at the configured
  // hour summarising TODAY's bookings + leave for THEIR team.
  //
  // Body uses simple `{{var}}` substitution (see emailTemplates.ts#renderTemplate).
  // digest.ts builds the per-row text for {{teamReservations}} and
  // {{teamLeave}} before substitution, so no block-helper engine is
  // required. Empty cases fall back to "(none)" / "(no one on leave
  // today)" in email.ts#sendLeaveDigest.
  await pool!.query(
    `INSERT INTO email_templates (code, subject, body_text, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (code) DO UPDATE
       SET subject     = COALESCE(NULLIF(email_templates.subject, ''), EXCLUDED.subject),
           body_text   = COALESCE(NULLIF(email_templates.body_text, ''), EXCLUDED.body_text),
           description = COALESCE(NULLIF(email_templates.description, ''), EXCLUDED.description),
           updated_at  = NOW()`,
    [
      'LEAVE_DIGEST',
      '[ENGG Intranet] {{team}} digest — {{date}} ({{totalBookings}} bookings, {{totalLeave}} on leave)',
      [
        'Good morning, {{displayName}}.',
        '',
        'Here is your {{team}} team digest for {{date}}.',
        '',
        'Bookings today ({{totalBookings}})',
        '{{teamReservations}}',
        '',
        'Leave today ({{totalLeave}})',
        '{{teamLeave}}',
        '',
        'Reply to this email if anything looks wrong.',
        '— ENGG Intranet'
      ].join('\n'),
      'Daily 08:00 (configurable on /admin/email) — per-team summary of today\'s bookings + leave. Sent to users who enabled the "Morning team digest" toggle in Profile. Falls back to LEAVE_DIGEST_DEFAULT_RECIPIENT when no one is opted in.'
    ]
  );

  // WEEKLY_LEAVE_REPORT — Monday-morning, org-wide forward-looking 14 days.
  // Same `{{var}}`-only contract: {{leaveByDate}} is the pre-formatted
  // multi-line block built by digest.ts#loadWeeklyLeaveData.
  await pool!.query(
    `INSERT INTO email_templates (code, subject, body_text, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (code) DO UPDATE
       SET subject     = COALESCE(NULLIF(email_templates.subject, ''), EXCLUDED.subject),
           body_text   = COALESCE(NULLIF(email_templates.body_text, ''), EXCLUDED.body_text),
           description = COALESCE(NULLIF(email_templates.description, ''), EXCLUDED.description),
           updated_at  = NOW()`,
    [
      'WEEKLY_LEAVE_REPORT',
      '[ENGG Intranet] Next 14 days of leave — {{fromDate}} → {{toDate}} ({{totalLeave}} total)',
      [
        'Good morning, {{displayName}}.',
        '',
        'Forward-looking leave report for the next 14 days',
        '({{fromDate}} → {{toDate}}) across all teams.',
        '',
        '{{leaveByDate}}',
        '',
        'Reply to this email if anything looks wrong.',
        '— ENGG Intranet'
      ].join('\n'),
      'Weekly Monday-morning (configurable on /admin/email) — org-wide forward 14-day leave calendar. Sent to users who enabled the "Monday two-week leave report" toggle in Profile. Falls back to LEAVE_DIGEST_DEFAULT_RECIPIENT when no one is opted in.'
    ]
  );
}

export async function initDb(): Promise<void> {
  // A missing host or role is a CONFIGURATION error: no amount of retrying
  // will fix it, so the container refuses to start with an explicit message.
  if (!HOST) {
    throw new Error(
      'DB_HOST is not set. Point it at the PostgreSQL server for this deployment, ' +
      'e.g. -e DB_HOST=db.internal.example.com (or 127.0.0.1 when PostgreSQL runs ' +
      'on the same host). See SOW Section 5.2 and RUNBOOK Section 4.'
    );
  }
  if (!USER) {
    throw new Error(
      'DB_USER is not set. Use the dedicated application role, e.g. -e DB_USER=intranet_app ' +
      '(create it with CREATE ROLE intranet_app LOGIN PASSWORD ...).'
    );
  }

  // The pool is created before the first connection attempt so that a
  // database outage does not leave the process without a pool: queries then
  // fail with a normal connection error, /health/ready reports 503, and the
  // background retry below brings the app up as soon as the database is back.
  pool = new PgPool({
    host: HOST, port: PORT, user: USER, password: PASSWORD, database: DATABASE,
    max: 5,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS
  });

  // Creating the database is best-effort: a deployment usually points at a
  // database the customer has already created, and the dedicated
  // application role often has no rights over the `postgres` maintenance
  // database. If we cannot check, we still try the schema directly.
  try {
    await ensureDatabaseExists();
  } catch (e) {
    console.warn('[db] could not verify that the database exists (continuing):', (e as Error).message);
  }

  try {
    await ensureSchema();
    await seedIfEmpty();
    await runBootSyncs();
    dbReady = true;
    console.log(`[db] connected to "${DATABASE}" at ${HOST}:${PORT} as "${USER}"`);
  } catch (e) {
    dbReady = false;
    console.error(
      `[db] could not reach PostgreSQL at ${HOST}:${PORT} — starting in degraded mode: ${(e as Error).message}`
    );
    console.error('[db] /health will answer, /health/ready will report 503, and the app reconnects automatically');
    startDbRetry();
  }
}

/** Write the bundle fixtures (accounts, bookings, leave, tasks) into the
 *  database so they are shared between browsers. Runs after the schema is
 *  in place and again whenever the database comes back from an outage.
 *
 *  Every step is best-effort: a failure here must not stop the server
 *  from serving the API — the browser falls back to its own copy. */
async function runBootSyncs(): Promise<void> {
  // The seed accounts are written into the database as well, so an
  // admin's edit to a user (a new team, a disabled account) and an
  // admin-created account are visible in every browser — the /login
  // picker included.
  try {
    const { syncSeedUsers } = await import('./seedUsers.ts');
    const sync = await syncSeedUsers(pool!);
    console.log(`[db] seed accounts synced — ${sync.inserted} inserted / ${sync.skipped} already present`);
  } catch (e) {
    console.warn('[db] seed account sync failed (continuing):', (e as Error).message);
  }
  // The demo bookings + leave + tasks are written into the database as
  // well, so they are shared: a record filed in one browser is visible
  // in every other one, and clearing the browser cache does not lose it.
  try {
    const { syncSeedRecords } = await import('./seedRecords.ts');
    const sync = await syncSeedRecords(pool!);
    console.log(
      `[db] demo records synced — bookings: ${sync.bookingsInserted} inserted / ${sync.bookingsRefreshed} refreshed, ` +
      `leave: ${sync.leaveInserted} inserted / ${sync.leaveRefreshed} refreshed, ` +
      `tasks: ${sync.tasksInserted} inserted / ${sync.tasksRefreshed} refreshed`
    );
  } catch (e) {
    console.warn('[db] demo record sync failed (continuing):', (e as Error).message);
  }
}

/** Retry the schema + seed until the database answers. Runs only while the
 *  database is unreachable; stops as soon as it succeeds. */
function startDbRetry(): void {
  const attempt = async () => {
    if (dbReady) return;
    try {
      try {
        await ensureDatabaseExists();
      } catch (e) {
        console.warn('[db] could not verify that the database exists (continuing):', (e as Error).message);
      }
      await ensureSchema();
      await seedIfEmpty();
      await runBootSyncs();
      dbReady = true;
      console.log(`[db] reconnected to "${DATABASE}" at ${HOST}:${PORT} — schema and seed are in place`);
    } catch (e) {
      // Keep trying. The interval is short enough that the app recovers
      // within seconds of the database coming back.
      setTimeout(attempt, RECONNECT_INTERVAL_MS).unref?.();
    }
  };
  setTimeout(attempt, RECONNECT_INTERVAL_MS).unref?.();
}

/** Is the database currently usable (schema in place)? */
export function isDbReady(): boolean {
  return dbReady;
}

export function getPool(): pg.Pool {
  if (!pool) throw new Error('DB pool not initialised — call initDb() first');
  return pool;
}

/** The database name this deployment talks to (DB_NAME). Used by the
 *  backup module to label a dump and by the admin UI to show which
 *  database a restore would overwrite. */
export function databaseName(): string {
  return DATABASE;
}
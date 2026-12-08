// Audit + System Logs + Backups API server (Bun + Express + pg + fs).
// Listens on $PORT (default 8092). In dev it only serves /api + /health; in
// prod (when the Vite `dist/` is present) it also serves the static React
// bundle with SPA fallback so the whole demo lives on a single port.
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { promises as fs } from 'node:fs';
import express from 'express';
import cors from 'cors';
import { initDb, getPool, databaseName } from './db.ts';
import { listBackups, saveBackup, loadBackup, deleteBackup, pruneOldBackups } from './backups.ts';
import {
  listDbBackups,
  loadDbBackup,
  deleteDbBackup,
  restoreDatabase
} from './dbBackup.ts';
import {
  readSchedule,
  writeSchedule,
  validateSchedule,
  runBackupNow,
  type BackupSchedule,
  type BackupFrequency
} from './backupSchedule.ts';
import {
  getMergedHolidays,
  listImports,
  addHoliday,
  removeHoliday,
  importHolidays,
  removeImport,
  resetHolidays
} from './holidays.ts';
import {
  listTables,
  listAllTablesWithColumns,
  listForeignKeys,
  sampleRows,
  countRows,
  refreshAllowList,
  isAllowedTable
} from './introspect.ts';
import { initSso } from './sso.ts';
import { getSsoConfig, saveSsoConfig, testSsoConnection, migratePlaintextSecret } from './ssoConfig.ts';
import { getConfigValue, setConfigValue } from './appConfig.ts';
import { isValidTimezone, resolveDeploymentTimezone } from './timezone.ts';
// Shared secret for sso_session and local_admin cookies. Lives in its own
// module so the default literal is the same in both the signer (sso.ts)
// and the verifier (index.ts) — otherwise an SSO-signed-in admin can
// call /api/auth/session but not /api/sso/users.
import { COOKIE_SECRET } from './cookieSecret.ts';
import { cookieSecure } from './cookiePolicy.ts';
import {
  listSsoUsers,
  findSsoUserByEmail,
  getSsoUserById,
  createSsoUser,
  updateSsoUser,
  deleteSsoUser,
  SsoUserEmailTakenError
} from './ssoUsers.ts';
import type { SsoDbUser } from './ssoUsers.ts';
import {
  listAppUsers,
  getAppUserById,
  createAppUser,
  updateAppUser,
  deleteAppUser,
  isSeedAppUser,
  AppUsernameTakenError
} from './appUsers.ts';
import {
  listTaskRecords,
  getTaskRecord,
  createTaskRecord,
  updateTaskRecord,
  deleteTaskRecord
} from './taskRecords.ts';
import type { HolidayFormat } from '../../src/lib/types.ts';
import * as jose from 'jose';
import { logAudit, logSystem } from './audit.ts';
import { startScheduler } from './scheduler.ts';
import { runLeaveDigest, runWeeklyLeaveReport, lastRun, type DigestJob } from './digest.ts';

const PORT = Number(process.env.PORT || 8092);
const HOST = process.env.HOST || '0.0.0.0';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Resolves /app/dist when this file lives at /app/server/src/index.ts.
const DIST_DIR = resolve(__dirname, '..', '..', 'dist');

await initDb();
const pool = getPool();

// Re-seal any client secret that an older build stored as plaintext.
// Idempotent — a no-op once the row is already encrypted.
migratePlaintextSecret().then(
  (migrated) => {
    if (migrated) console.log('[sso] client secret re-sealed with AES-256-GCM');
  },
  (e) => console.error('[sso] client secret migration failed:', e?.message)
);

const app = express();
// The application is expected to sit behind a TLS-terminating reverse
// proxy (see SOW Section 5.1). Trusting the proxy makes req.secure reflect
// X-Forwarded-Proto, which is what decides the `Secure` flag on the
// session cookies — see server/src/cookiePolicy.ts. Without this, a cookie
// issued behind an HTTPS proxy would be marked non-Secure.
app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// ----- SSO (Phase 7b stub — see server/src/sso.ts) -----
initSso(app);

// ----- SSO admin: config GET/PUT + test -----
// /admin/sso is the UI; these are the endpoints it talks to. The secret is
// sealed with AES-256-GCM before it is written to the database and masked
// before being sent to the FE — the FE never holds the plaintext secret.
app.get('/api/sso/config', requireAdmin, async (_req, res) => {
  try {
    const c = await getSsoConfig();
    const masked = c.clientSecret
      ? '*'.repeat(Math.max(0, c.clientSecret.length - 4)) + c.clientSecret.slice(-4)
      : '';
    res.json({
      mode: c.mode,
      directoryMode: c.directoryMode,
      tenantId: c.tenantId,
      authorityUrl: c.authorityUrl,
      clientId: c.clientId,
      clientSecretMasked: masked,
      clientSecretStored: Boolean(c.clientSecret),
      lastTestedAt: c.lastTestedAt,
      lastTestResult: c.lastTestResult,
      lastTestSteps: c.lastTestSteps
    });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.put('/api/sso/config', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const { mode, directoryMode, tenantId, authorityUrl, clientId, clientSecret } = b;
  if (!['LOCAL', 'MIXED', 'SSO'].includes(mode))          return res.status(400).json({ error: 'invalid mode (must be LOCAL | MIXED | SSO)' });
  if (!['DEMO', 'GRAPH'].includes(directoryMode))        return res.status(400).json({ error: 'invalid directoryMode (must be DEMO | GRAPH)' });
  if (typeof tenantId !== 'string' || !tenantId.trim())  return res.status(400).json({ error: 'tenantId is required' });
  if (typeof authorityUrl !== 'string' || !authorityUrl.trim()) return res.status(400).json({ error: 'authorityUrl is required' });
  if (typeof clientId !== 'string' || !clientId.trim())  return res.status(400).json({ error: 'clientId is required' });
  try {
    await saveSsoConfig(
      {
        mode, directoryMode,
        tenantId: tenantId.trim(),
        authorityUrl: authorityUrl.trim(),
        clientId: clientId.trim(),
        clientSecret: typeof clientSecret === 'string' ? clientSecret : undefined
      },
      null
    );
    await logAudit({
      actorUsername: 'admin',
      actorUserId: null,
      actionType: 'SSO_CONFIG_UPDATE',
      resourceType: 'sso_config',
      summary: `SSO config updated: mode=${mode} directoryMode=${directoryMode} tenant=${tenantId.trim()}`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/sso/test', requireAdmin, async (_req, res) => {
  try {
    const r = await testSsoConnection();
    await logSystem(r.ok ? 'INFO' : 'WARN', 'sso',
      r.ok ? 'SSO connection test passed' : 'SSO connection test failed',
      r.steps.join(' | '));
    res.json(r);
  } catch (e: any) {
    await logSystem('ERROR', 'sso', 'SSO test endpoint error', (e as Error).message);
    res.status(500).json({ error: (e as Error).message, ok: false, steps: [] });
  }
});

// ----- SSO allowlist (admin-controlled) -----
// /admin/users CRUDs these via /api/sso/users; /api/sso/users/lookup is the
// read endpoint used by the FE bridge to map an Azure ID-token email to a
// local account. The admin gate verifies the sso_session cookie matches an
// enabled sso_users row with role='ADMIN' — same shape as the FE bootstrap.

async function readSsoSessionToken(req: express.Request): Promise<string | null> {
  const cookieHeader = req.headers.cookie || '';
  const token = cookieHeader
    .split(';')
    .map(s => s.trim())
    .find(s => s.startsWith('sso_session='))
    ?.slice('sso_session='.length);
  return token ? decodeURIComponent(token) : null;
}

/** Client IP for audit logs. Trusts the first hop in X-Forwarded-For if
 *  present (the demo runs behind ngrok / a reverse proxy); otherwise
 *  falls back to the socket remote address. */
function clientIp(req: express.Request): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) return xff.split(',')[0].trim();
  if (Array.isArray(xff) && xff.length > 0) return xff[0];
  return req.socket?.remoteAddress ?? '';
}

async function readLocalAdminToken(req: express.Request): Promise<string | null> {
  const cookieHeader = req.headers.cookie || '';
  const token = cookieHeader
    .split(';')
    .map(s => s.trim())
    .find(s => s.startsWith('local_admin='))
    ?.slice('local_admin='.length);
  return token ? decodeURIComponent(token) : null;
}

async function readLocalSessionToken(req: express.Request): Promise<string | null> {
  const cookieHeader = req.headers.cookie || '';
  const token = cookieHeader
    .split(';')
    .map(s => s.trim())
    .find(s => s.startsWith('local_session='))
    ?.slice('local_session='.length);
  return token ? decodeURIComponent(token) : null;
}

/** Resolve the acting principal from whichever session cookie the request
 *  carries. Returns null when the request has no recognised session.
 *
 *  Used by the audit write path so the actor recorded in the trail is
 *  derived server-side from a signed cookie rather than asserted by the
 *  browser. The browser still supplies the free-text `summary` — that is
 *  a description, not an identity claim. */
async function resolveActor(
  req: express.Request
): Promise<{ actorUsername: string; actorUserId: number | null } | null> {
  const ssoToken = await readSsoSessionToken(req);
  if (ssoToken) {
    try {
      const v = await jose.jwtVerify(ssoToken, COOKIE_SECRET, { algorithms: ['HS256'] });
      const email = String((v.payload as any)?.email || '').toLowerCase();
      if (email) {
        const u = await findSsoUserByEmail(email);
        if (u && u.enabled) return { actorUsername: u.email, actorUserId: u.id };
      }
    } catch { /* fall through to the local cookies */ }
  }
  const localTokens = [await readLocalSessionToken(req), await readLocalAdminToken(req)];
  for (const token of localTokens) {
    if (!token) continue;
    try {
      const v = await jose.jwtVerify(token, COOKIE_SECRET, { algorithms: ['HS256'] });
      const userId = Number((v.payload as any)?.userId);
      if (Number.isFinite(userId)) {
        return { actorUsername: `local:${userId}`, actorUserId: userId };
      }
    } catch { /* try the next cookie */ }
  }
  return null;
}

/** "Is there any valid session cookie on this request?" — accepts either
 *  sso_session (SSO sign-in) or local_admin (LOCAL/DEMO sign-in via the
 *  /login picker). No role check. Used by endpoints that should be open to
 *  any signed-in user (e.g. the SSO directory read used to populate people
 *  pickers on the Tasks / Leave / Bookings pages). */
async function requireSignedIn(req: express.Request, res: express.Response, next: express.NextFunction) {
  // Path 1: SSO session.
  const ssoToken = await readSsoSessionToken(req);
  if (ssoToken) {
    try {
      const v = await jose.jwtVerify(ssoToken, COOKIE_SECRET, { algorithms: ['HS256'] });
      const email = String((v.payload as any)?.email || '').toLowerCase();
      if (email) {
        const u = await findSsoUserByEmail(email);
        if (u && u.enabled) {
          (req as any).userId = u.id;
          (req as any).userSource = 'sso';
          return next();
        }
      }
    } catch { /* fall through to local_admin */ }
  }
  // Path 2: local cookies (LOCAL/DEMO sign-in via /login picker).
  // `local_session` is minted for every signed-in local user; `local_admin`
  // is minted only for ADMIN/AUDITOR and doubles as a signed-in signal.
  for (const token of [await readLocalSessionToken(req), await readLocalAdminToken(req)]) {
    if (!token) continue;
    try {
      const v = await jose.jwtVerify(token, COOKIE_SECRET, { algorithms: ['HS256'] });
      const p = v.payload as any;
      const userId = Number(p?.userId);
      if (Number.isFinite(userId)) {
        (req as any).userId = userId;
        (req as any).userSource = String(p?.source || '').toLowerCase() || 'local';
        return next();
      }
    } catch { /* try the next cookie */ }
  }
  return res.status(401).json({ error: 'sign-in required' });
}

/** Two-path admin gate:
 *
 *   1. sso_session cookie (verified + looked up in sso_users, requires role
 *      ADMIN, account enabled).
 *   2. local_admin cookie (verified HS256, claims { userId, role } — the
 *      FE only mints this for LOCAL/DEMO users whose localStorage session
 *      has role=ADMIN and is enabled). Lets admins who signed in via the
 *      /login picker (no Azure identity, no SSO cookie) reach the admin
 *      API too.
 *
 *  Both paths populate `req.adminUserId` so audit-trail handlers can record
 *  the acting principal. */
async function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  // Path 1: SSO session.
  const ssoToken = await readSsoSessionToken(req);
  if (ssoToken) {
    try {
      const v = await jose.jwtVerify(ssoToken, COOKIE_SECRET, { algorithms: ['HS256'] });
      const email = String((v.payload as any)?.email || '').toLowerCase();
      if (email) {
        const u = await findSsoUserByEmail(email);
        if (u && u.enabled && u.role === 'ADMIN') {
          (req as any).adminUserId = u.id;
          (req as any).adminSource = 'sso';
          (req as any).adminUsername = u.email;
          return next();
        }
      }
    } catch { /* fall through to local_admin */ }
  }
  // Path 2: Local admin cookie (LOCAL/DEMO sign-in via /login picker).
  const localToken = await readLocalAdminToken(req);
  if (localToken) {
    try {
      const v = await jose.jwtVerify(localToken, COOKIE_SECRET, { algorithms: ['HS256'] });
      const p = v.payload as any;
      const userId = Number(p?.userId);
      const role = String(p?.role || '');
      const source = String(p?.source || '');
      if (Number.isFinite(userId) && role === 'ADMIN' && (source === 'LOCAL' || source === 'DEMO') && p?.enabled !== false) {
        (req as any).adminUserId = userId;
        (req as any).adminSource = source.toLowerCase();
        (req as any).adminUsername = `local:${userId}`;
        return next();
      }
    } catch { /* fall through */ }
  }
  // Audit auth failure — note this fires on every admin-API call that
  // lacked a valid SSO or local_admin cookie. Helps catch scanning /
  // misconfigured-client attempts. The summary keeps the source IP and
  // method+path so it survives without an actor identity.
  const ip = clientIp(req);
  await logAudit({
    actorUsername: 'anonymous',
    actorUserId: null,
    actionType: 'ADMIN_AUTH_FAILURE',
    resourceType: req.baseUrl + req.path,
    summary: `${req.method} ${req.originalUrl} from ${ip} (no valid SSO/local_admin cookie)`,
    ipAddress: ip,
    success: false
  });
  return res.status(401).json({ error: 'admin session required (sign in as an ADMIN role via /login or SSO)' });
}

/** Auditor gate: ADMIN or AUDITOR may read the audit trail and the system
 *  log. Kept separate from requireAdmin because an AUDITOR is explicitly
 *  NOT allowed to administer users, but IS expected to be able to review
 *  the trail (acceptance criterion A4).
 *
 *  Same two paths as requireAdmin — an sso_session whose allowlist row
 *  carries the role, or a local_admin cookie minted for a seeded
 *  LOCAL/DEMO auditor. */
async function requireAuditor(req: express.Request, res: express.Response, next: express.NextFunction) {
  const ssoToken = await readSsoSessionToken(req);
  if (ssoToken) {
    try {
      const v = await jose.jwtVerify(ssoToken, COOKIE_SECRET, { algorithms: ['HS256'] });
      const email = String((v.payload as any)?.email || '').toLowerCase();
      if (email) {
        const u = await findSsoUserByEmail(email);
        if (u && u.enabled && (u.role === 'ADMIN' || u.role === 'AUDITOR')) {
          (req as any).adminUserId = u.id;
          (req as any).adminSource = 'sso';
          (req as any).adminUsername = u.email;
          (req as any).adminRole = u.role;
          return next();
        }
      }
    } catch { /* fall through to local_admin */ }
  }
  const localToken = await readLocalAdminToken(req);
  if (localToken) {
    try {
      const v = await jose.jwtVerify(localToken, COOKIE_SECRET, { algorithms: ['HS256'] });
      const p = v.payload as any;
      const userId = Number(p?.userId);
      const role = String(p?.role || '');
      const source = String(p?.source || '');
      if (Number.isFinite(userId) && (role === 'ADMIN' || role === 'AUDITOR') &&
          (source === 'LOCAL' || source === 'DEMO') && p?.enabled !== false) {
        (req as any).adminUserId = userId;
        (req as any).adminSource = source.toLowerCase();
        (req as any).adminUsername = `local:${userId}`;
        (req as any).adminRole = role;
        return next();
      }
    } catch { /* fall through */ }
  }
  const ip = clientIp(req);
  await logAudit({
    actorUsername: 'anonymous',
    actorUserId: null,
    actionType: 'ADMIN_AUTH_FAILURE',
    resourceType: req.baseUrl + req.path,
    summary: `${req.method} ${req.originalUrl} from ${ip} (no valid ADMIN/AUDITOR session)`,
    ipAddress: ip,
    success: false
  });
  return res.status(401).json({ error: 'ADMIN or AUDITOR session required' });
}

/** Issue a `local_session` cookie for ANY signed-in LOCAL/DEMO user.
 *
 *  The /login picker has no password, so this is a demonstration
 *  affordance rather than an authentication control (see the note on
 *  /api/sso/local-admin-session). It exists so the server can derive the
 *  acting principal for the audit trail — and for requireSignedIn — for
 *  ordinary users, not just admins.
 *
 *  Claims: userId, role, source, enabled. Signed with the same
 *  COOKIE_SECRET as the other session cookies. */
app.post('/api/sso/local-session', async (req, res) => {
  const b = req.body ?? {};
  const userId = Number(b.userId);
  const role = String(b.role || 'USER');
  const source = String(b.source || '');
  const enabled = b.enabled !== false;
  if (!Number.isFinite(userId)) return res.status(400).json({ error: 'valid userId required' });
  if (source !== 'LOCAL' && source !== 'DEMO') return res.status(400).json({ error: 'source must be LOCAL or DEMO' });
  if (!enabled)                 return res.status(403).json({ error: 'account is disabled' });

  try {
    const token = await new jose.SignJWT({ userId, role, source, enabled })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('12h')
      .sign(COOKIE_SECRET);
    const segs = [
      `local_session=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${Math.floor((12 * 60 * 60 * 1000) / 1000)}`,
      'HttpOnly',
      'SameSite=Lax'
    ];
    if (cookieSecure(req)) segs.push('Secure');
    res.append('Set-Cookie', segs.join('; '));
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

/** Issue a `local_admin` cookie for a LOCAL/DEMO privileged user so they
 *  can reach the admin API without an SSO cookie. Token claims:
 *    userId, role, source, enabled, iat, exp.
 *  Signed with the same COOKIE_SECRET as sso_session — verification is
 *  symmetric and constant-time.
 *
 *  Roles: ADMIN (full admin API) and AUDITOR (audit trail + system log
 *  only — see requireAuditor). The FE mints one for a LOCAL/DEMO session
 *  whose role is one of those two.
 *
 *  NOTE: this is a demonstration affordance, not an authentication
 *  control — the browser picks a seeded user and the server mints a
 *  session for it, because the local sign-in path has no password. The
 *  authoritative path for a customer deployment is Entra ID SSO. */
app.post('/api/sso/local-admin-session', async (req, res) => {
  const b = req.body ?? {};
  const userId = Number(b.userId);
  const role = String(b.role || '');
  const source = String(b.source || '');
  const enabled = b.enabled !== false;
  if (!Number.isFinite(userId)) return res.status(400).json({ error: 'valid userId required' });
  if (role !== 'ADMIN' && role !== 'AUDITOR') {
    return res.status(403).json({ error: 'ADMIN or AUDITOR role required' });
  }
  if (source !== 'LOCAL' && source !== 'DEMO') return res.status(400).json({ error: 'source must be LOCAL or DEMO' });
  if (!enabled)                 return res.status(403).json({ error: 'account is disabled' });

  try {
    const token = await new jose.SignJWT({ userId, role, source, enabled })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('12h')
      .sign(COOKIE_SECRET);
    const segs = [
      `local_admin=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${Math.floor((12 * 60 * 60 * 1000) / 1000)}`,
      'HttpOnly',
      'SameSite=Lax'
    ];
    if (cookieSecure(req)) segs.push('Secure');
    res.append('Set-Cookie', segs.join('; '));
    await logAudit({
      actorUsername: `local:${userId}`,
      actorUserId: userId,
      actionType: 'LOCAL_ADMIN_LOGIN',
      resourceType: 'local_admin',
      summary: `local_admin cookie minted for userId=${userId} (${source})`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/sso/local-admin-logout', (req, res) => {
  res.append('Set-Cookie', 'local_admin=; Path=/; Max-Age=0');
  res.append('Set-Cookie', 'local_session=; Path=/; Max-Age=0');
  logAudit({
    actorUsername: 'local',
    actorUserId: null,
    actionType: 'LOGOUT',
    resourceType: 'local_admin',
    summary: 'local_admin cookie cleared',
    ipAddress: clientIp(req)
  }).catch(() => { /* no-op */ });
  res.json({ ok: true });
});

// Public read — used by SsoFinish + AuthContext bootstrap.
app.get('/api/sso/users/lookup', async (req, res) => {
  const email = String(req.query.email || '').trim();
  if (!email) return res.status(400).json({ error: 'email required' });
  try {
    const u = await findSsoUserByEmail(email);
    res.json({ user: u });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Admin CRUD. Returns 409 on duplicate email so the FE can surface it as a
// friendly toast; 404 for missing update/delete targets.
const isSsoRole = (r: any): r is 'USER' | 'TASK_MANAGER' | 'ADMIN' | 'AUDITOR' =>
  ['USER', 'TASK_MANAGER', 'ADMIN', 'AUDITOR'].includes(r);

app.get('/api/sso/users', requireAdmin, async (_req, res) => {
  try {
    res.json({ users: await listSsoUsers() });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Read-only directory of all SSO users. Public (no auth required) — the
// FE uses this to populate Assignee / Person / Booker dropdowns in Tasks
// / Leave / Bookings on every page, and gating it behind a session cookie
// was unreliable: a `Secure` cookie set on an HTTPS callback is not sent
// on HTTP-origin FE fetches, and the sso_session can be missing on the
// very first render of /login or /sso-finish before bootstrap completes.
// The directory is a read-only list of names/emails/roles; the same data
// is otherwise accessible via /api/sso/users/lookup (which has always
// been public). Admin CRUD stays gated on /api/sso/users.
app.get('/api/sso/users/directory', async (req, res) => {
  try {
    const users = await listSsoUsers();
    // eslint-disable-next-line no-console
    console.info(`[sso/directory] cookies=${req.headers.cookie ? req.headers.cookie.slice(0, 60) + '...' : 'none'} -> ${users.length} rows`);
    res.json({ users });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/sso/users', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const email = String(b.email || '').trim();
  const displayName = String(b.displayName || '').trim();
  const role = b.role;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'valid email required' });
  if (!displayName) return res.status(400).json({ error: 'displayName required' });
  if (!isSsoRole(role)) return res.status(400).json({ error: 'role must be USER | TASK_MANAGER | ADMIN | AUDITOR' });
  try {
    const u = await createSsoUser(
      {
        email,
        displayName,
        username: b.username || undefined,
        role,
        team: b.team || undefined,
        title: b.title || undefined,
        enabled: b.enabled === false ? false : true
      },
      (req as any).adminUserId
    );
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'SSO_USER_CREATE',
      resourceType: 'sso_user',
      resourceId: u.id,
      summary: `created SSO user ${u.email} (role=${u.role}, team=${u.team}, enabled=${u.enabled})`,
      ipAddress: clientIp(req)
    });
    res.status(201).json({ user: u });
  } catch (e: any) {
    if (e instanceof SsoUserEmailTakenError) return res.status(409).json({ error: e.message });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.put('/api/sso/users/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  const b = req.body ?? {};
  const patch: any = {};
  if (b.email !== undefined) {
    const e = String(b.email).trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: 'valid email required' });
    patch.email = e;
  }
  if (b.displayName !== undefined) patch.displayName = String(b.displayName).trim();
  if (b.username !== undefined)    patch.username    = String(b.username).trim();
  if (b.team !== undefined)        patch.team        = String(b.team).trim();
  if (b.title !== undefined)       patch.title       = String(b.title).trim();
  if (b.role !== undefined) {
    if (!isSsoRole(b.role)) return res.status(400).json({ error: 'role must be USER | TASK_MANAGER | ADMIN | AUDITOR' });
    patch.role = b.role;
  }
  if (b.enabled !== undefined)     patch.enabled     = b.enabled === true;
  try {
    const u = await updateSsoUser(id, patch, (req as any).adminUserId);
    if (!u) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'SSO_USER_UPDATE',
      resourceType: 'sso_user',
      resourceId: u.id,
      summary: `updated SSO user ${u.email} (fields=${Object.keys(patch).filter(k => k !== 'updated_at').join(',') || 'none'})`,
      ipAddress: clientIp(req)
    });
    res.json({ user: u });
  } catch (e: any) {
    if (e instanceof SsoUserEmailTakenError) return res.status(409).json({ error: e.message });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.delete('/api/sso/users/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  try {
    // Capture identifying info BEFORE the row is gone so the audit
    // record survives the delete. Failure here shouldn't block the
    // user-facing action, so swallow + log.
    const before = await getSsoUserById(id);
    const ok = await deleteSsoUser(id);
    if (!ok) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'SSO_USER_DELETE',
      resourceType: 'sso_user',
      resourceId: id,
      summary: `deleted SSO user ${before?.email ?? id} (role=${before?.role ?? 'unknown'})`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Self-service profile update (RFQ §2(d) — users manage their own profile
// settings, including email). Unlike `/api/sso/users/:id` (admin-only),
// this is open to the row's owner: any signed-in SSO user can update
// their own displayName / title / team / email. role, enabled, and
// username stay admin-only because they're trust/audit concerns, not
// user preferences.
//
// Identity check: the cookie must be `sso_session` (not `local_admin`)
// because local-admin only exists for ADMIN-role LOCAL/DEMO seed users —
// they don't have an `sso_users` row to update. LOCAL/DEMO non-admin
// users fall through to 403 with a hint to ask an admin.
app.put('/api/sso/users/me', async (req, res) => {
  const ssoToken = await readSsoSessionToken(req);
  if (!ssoToken) {
    return res.status(401).json({ error: 'SSO sign-in required to update your own profile' });
  }
  let email = '';
  try {
    const v = await jose.jwtVerify(ssoToken, COOKIE_SECRET, { algorithms: ['HS256'] });
    email = String((v.payload as any)?.email || '').toLowerCase();
  } catch {
    return res.status(401).json({ error: 'invalid SSO session' });
  }
  if (!email) return res.status(401).json({ error: 'invalid SSO session' });

  let me: SsoDbUser | null = null;
  try {
    me = await findSsoUserByEmail(email);
  } catch (e: any) {
    return res.status(500).json({ error: (e as Error).message });
  }
  if (!me || !me.enabled) return res.status(403).json({ error: 'SSO account not active' });

  const b = req.body ?? {};
  const patch: any = {};
  if (b.email !== undefined) {
    const e = String(b.email).trim();
    if (!e) return res.status(400).json({ error: 'email cannot be empty' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: 'valid email required' });
    patch.email = e;
  }
  if (b.displayName !== undefined) {
    const n = String(b.displayName).trim();
    if (!n) return res.status(400).json({ error: 'displayName cannot be empty' });
    patch.displayName = n;
  }
  if (b.team !== undefined)  patch.team  = String(b.team).trim();
  if (b.title !== undefined) patch.title = String(b.title).trim();

  // Reject role/enabled/username — those are admin-only.
  for (const adminOnly of ['role', 'enabled', 'username']) {
    if (b[adminOnly] !== undefined) {
      return res.status(403).json({ error: `${adminOnly} is admin-only; cannot be changed via /me` });
    }
  }
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no fields to update' });

  try {
    const updated = await updateSsoUser(me.id, patch, me.id);
    if (!updated) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: updated.email,
      actorUserId: updated.id,
      actionType: 'SSO_USER_SELF_UPDATE',
      resourceType: 'sso_user',
      resourceId: updated.id,
      summary: `self-update SSO user ${updated.email} (fields=${Object.keys(patch).join(',')})`,
      ipAddress: clientIp(req)
    });
    res.json({ user: updated });
  } catch (e: any) {
    if (e instanceof SsoUserEmailTakenError) return res.status(409).json({ error: e.message });
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- LOCAL/DEMO account directory (app_users) -----
//
// The admin-managed accounts that are NOT Entra identities. They used to
// exist only in one browser's localStorage, which is why an account
// created on the admin's laptop never showed up on the /login picker of
// a colleague's fresh browser. They live in the database now, so they
// are shared.
//
// SSO accounts are a separate table (sso_users) with a separate endpoint
// family — this one only carries the LOCAL/DEMO accounts the /login
// picker signs in with.
const isAppRole = (r: any): r is 'USER' | 'TASK_MANAGER' | 'ADMIN' | 'AUDITOR' =>
  ['USER', 'TASK_MANAGER', 'ADMIN', 'AUDITOR'].includes(r);

// Read-only directory of the LOCAL/DEMO accounts. Public (no auth) for
// the same reason /api/sso/users/directory is: the /login picker has to
// list the accounts BEFORE anybody is signed in, and a session cookie
// does not exist yet at that point. The payload is the same set of names
// the picker already shows (display name, username, team, title, role).
app.get('/api/users', async (_req, res) => {
  try {
    const users = await listAppUsers();
    res.json({ users });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/users', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const displayName = String(b.displayName || '').trim();
  const username = String(b.username || '').trim();
  if (!displayName) return res.status(400).json({ error: 'displayName required' });
  if (!isAppRole(b.role)) return res.status(400).json({ error: 'role must be USER | TASK_MANAGER | ADMIN | AUDITOR' });
  const email = String(b.email || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'valid email required' });
  }
  try {
    const u = await createAppUser({
      displayName,
      username: username || undefined,
      email: email || undefined,
      role: b.role,
      team: b.team || undefined,
      title: b.title || undefined,
      enabled: b.enabled === false ? false : true,
      source: b.source === 'DEMO' ? 'DEMO' : 'LOCAL'
    });
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'USER_CREATE',
      resourceType: 'app_user',
      resourceId: u.id,
      summary: `created local user ${u.username} (role=${u.role}, team=${u.team}, enabled=${u.enabled})`,
      ipAddress: clientIp(req)
    });
    res.status(201).json({ user: u });
  } catch (e: any) {
    if (e instanceof AppUsernameTakenError) return res.status(409).json({ error: e.message });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.put('/api/users/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  const b = req.body ?? {};
  const patch: any = {};
  if (b.displayName !== undefined) {
    const v = String(b.displayName).trim();
    if (!v) return res.status(400).json({ error: 'displayName cannot be empty' });
    patch.displayName = v;
  }
  if (b.username !== undefined) {
    const v = String(b.username).trim();
    if (!v) return res.status(400).json({ error: 'username cannot be empty' });
    patch.username = v;
  }
  if (b.email !== undefined) {
    const v = String(b.email).trim();
    if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return res.status(400).json({ error: 'valid email required' });
    patch.email = v;
  }
  if (b.team !== undefined)  patch.team  = String(b.team).trim();
  if (b.title !== undefined) patch.title = String(b.title).trim();
  if (b.role !== undefined) {
    if (!isAppRole(b.role)) return res.status(400).json({ error: 'role must be USER | TASK_MANAGER | ADMIN | AUDITOR' });
    patch.role = b.role;
  }
  if (b.enabled !== undefined) patch.enabled = b.enabled === true;
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no fields to update' });
  try {
    const u = await updateAppUser(id, patch, (req as any).adminUserId);
    if (!u) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'USER_UPDATE',
      resourceType: 'app_user',
      resourceId: u.id,
      summary: `updated local user ${u.username} (fields=${Object.keys(patch).join(',')})`,
      ipAddress: clientIp(req)
    });
    res.json({ user: u });
  } catch (e: any) {
    if (e instanceof AppUsernameTakenError) return res.status(409).json({ error: e.message });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.delete('/api/users/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  try {
    // A seed account is part of the shipped dataset, so it is disabled
    // rather than deleted. The browser's Delete button offers the same
    // distinction.
    if (await isSeedAppUser(id)) {
      const u = await updateAppUser(id, { enabled: false }, (req as any).adminUserId);
      await logAudit({
        actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
        actorUserId: (req as any).adminUserId,
        actionType: 'USER_DISABLE',
        resourceType: 'app_user',
        resourceId: id,
        summary: `disabled seed account ${u?.username ?? id} (seed accounts are not deleted)`,
        ipAddress: clientIp(req)
      });
      return res.json({ ok: true, disabled: true, user: u });
    }
    const before = await getAppUserById(id);
    const ok = await deleteAppUser(id);
    if (!ok) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'USER_DELETE',
      resourceType: 'app_user',
      resourceId: id,
      summary: `deleted local user ${before?.username ?? id} (role=${before?.role ?? 'unknown'})`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Health -----
// Two endpoints, deliberately separated:
//   /health        — LIVENESS. "Is the process up?" Always 200 while the
//                    server is running. It must NOT depend on PostgreSQL:
//                    the container healthcheck polls it, and a DB outage
//                    would otherwise turn into a restart loop in which the
//                    app never gets a chance to reconnect.
//   /health/ready  — READINESS. "Can the server actually serve a request?"
//                    Runs a real `SELECT 1` against the configured
//                    database and returns 503 when it cannot.
//
// The old /health reported `db: 'ok'` unconditionally, which meant an
// unreachable database still looked healthy in the admin console and to
// any external monitor.
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'hk-engg-intranet',
    uptimeSeconds: Math.round(process.uptime())
  });
});

app.get('/health/ready', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'ok', database: databaseName() });
  } catch (e) {
    res.status(503).json({
      status: 'degraded',
      db: 'error',
      database: databaseName(),
      error: (e as Error).message
    });
  }
});

// ----- Audit events -----
app.get('/api/audit-events', requireAuditor, async (_req, res) => {
  const r = await pool.query(
    `SELECT id, created_at, actor_username, actor_user_id, action_type,
            resource_type, resource_id, summary, ip_address, success
     FROM audit_events
     ORDER BY created_at DESC, id ASC`
  );
  res.json(r.rows.map(rowToAudit));
});

/** Browser-side audit write.
 *
 *  This is the only path by which localStorage-resident changes (rooms,
 *  tasks, announcements) reach the server-side trail. It is deliberately
 *  open — any signed-in user can trigger one — but two things are owned by
 *  the server, not the request body:
 *
 *    - ip_address  comes from the socket / X-Forwarded-For, so a crafted
 *      body cannot forge the source address.
 *    - the actor is resolved from the signed session cookie when one is
 *      present; the body's actorUsername is only a fallback for requests
 *      that carry no session at all.
 *
 *  The free-text `summary` is still client-supplied — it is a description
 *  of the change, not an identity claim. */
app.post('/api/audit-events', requireSignedIn, async (req, res) => {
  const b = req.body ?? {};
  const actor = await resolveActor(req);
  const r = await pool.query(
    `INSERT INTO audit_events (actor_username, actor_user_id, action_type, resource_type, resource_id, summary, ip_address, success)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id, created_at, actor_username, actor_user_id, action_type,
               resource_type, resource_id, summary, ip_address, success`,
    [actor?.actorUsername ?? b.actorUsername ?? 'unknown',
     actor?.actorUserId ?? b.actorUserId ?? null,
     b.actionType ?? 'UNKNOWN',
     b.resourceType ?? '', b.resourceId ?? '', b.summary ?? '',
     clientIp(req), b.success !== false]
  );
  res.status(201).json(rowToAudit(r.rows[0]));
});

function rowToAudit(r: any) {
  return {
    id: r.id,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    actorUsername: r.actor_username,
    actorUserId: r.actor_user_id,
    actionType: r.action_type,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    summary: r.summary,
    ipAddress: r.ip_address,
    success: r.success
  };
}

// ----- System logs -----
app.get('/api/system-logs', requireAuditor, async (_req, res) => {
  const r = await pool.query(
    `SELECT id, created_at, level, category, message, detail, resolved
     FROM system_logs
     ORDER BY created_at DESC, id ASC`
  );
  res.json(r.rows.map(rowToLog));
});

app.post('/api/system-logs', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const r = await pool.query(
    `INSERT INTO system_logs (level, category, message, detail, resolved)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, created_at, level, category, message, detail, resolved`,
    [b.level ?? 'INFO', b.category ?? 'GENERAL', b.message ?? '',
     b.detail ?? '', b.resolved === true]
  );
  res.status(201).json(rowToLog(r.rows[0]));
});

app.patch('/api/system-logs/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body ?? {};
  const r = await pool.query(
    `UPDATE system_logs SET resolved = $2 WHERE id = $1
     RETURNING id, created_at, level, category, message, detail, resolved`,
    [id, b.resolved !== false]
  );
  if (r.rowCount === 0) return res.status(404).json({ error: 'not found' });
  res.json(rowToLog(r.rows[0]));
});

function rowToLog(r: any) {
  return {
    id: r.id,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    level: r.level,
    category: r.category,
    message: r.message,
    detail: r.detail,
    resolved: r.resolved
  };
}

// ----- Holidays -----
// Demo: no auth at the API layer. The frontend gates the UI on
// ROLE.isAdmin() (see src/contexts/HolidayContext.tsx). Production would
// enforce ADMIN from a server-side user table or a signed token.
app.get('/api/holidays', async (_req, res) => {
  try {
    const list = await getMergedHolidays();
    res.json(list);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/holidays', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const userId = Number.isFinite(b.userId) ? Number(b.userId) : null;
  try {
    const r = await addHoliday(String(b.date || ''), String(b.name || ''), userId);
    if (!r.ok) return res.status(409).json({ error: r.error });
    await logAudit({
      actorUsername: b.userId ? `user:${b.userId}` : 'unknown',
      actorUserId: userId,
      actionType: 'HOLIDAY_ADD',
      resourceType: 'holiday',
      resourceId: r.holiday?.date ?? String(b.date || ''),
      summary: `added holiday ${r.holiday?.date ?? b.date} "${r.holiday?.name ?? b.name}"`,
      ipAddress: clientIp(req)
    });
    res.status(201).json(r.holiday);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.delete('/api/holidays/:date', requireAdmin, async (req, res) => {
  const body = req.body ?? {};
  const userId = Number.isFinite(body.userId) ? Number(body.userId) : null;
  try {
    const r = await removeHoliday(String(req.params.date), userId);
    await logAudit({
      actorUsername: body.userId ? `user:${body.userId}` : 'unknown',
      actorUserId: userId,
      actionType: 'HOLIDAY_REMOVE',
      resourceType: 'holiday',
      resourceId: String(req.params.date),
      summary: `removed holiday ${req.params.date} (source=${r.source})`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true, source: r.source });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/holidays/reset', requireAdmin, async (req, res) => {
  const body = req.body ?? {};
  const userId = Number.isFinite(body.userId) ? Number(body.userId) : null;
  try {
    await resetHolidays();
    await logAudit({
      actorUsername: body.userId ? `user:${body.userId}` : 'unknown',
      actorUserId: userId,
      actionType: 'HOLIDAY_RESET',
      resourceType: 'holiday',
      summary: 'reset holidays to seed (cleared user-added + import rows)',
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Holiday imports -----
app.get('/api/holiday-imports', async (_req, res) => {
  try {
    res.json(await listImports());
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/holiday-imports', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const userId = Number.isFinite(b.userId) ? Number(b.userId) : null;
  const items = Array.isArray(b.items) ? b.items : [];
  const filename = String(b.filename || 'unknown');
  const format = String(b.format || 'json') as HolidayFormat;
  const importId = String(b.importId || '');
  if (!importId) return res.status(400).json({ error: 'importId is required' });
  if (items.length === 0) return res.status(400).json({ error: 'items is required' });
  try {
    const r = await importHolidays(items, { filename, format, importId }, userId);
    await logAudit({
      actorUsername: b.userId ? `user:${b.userId}` : 'unknown',
      actorUserId: userId,
      actionType: 'HOLIDAY_IMPORT',
      resourceType: 'holiday_import',
      resourceId: importId,
      summary: `imported ${r.added?.length ?? items.length} holiday(s) from "${filename}" (format=${format}, id=${importId}, replaced=${r.replaced ?? 0}, skipped=${r.skipped?.length ?? 0})`,
      ipAddress: clientIp(req)
    });
    res.status(201).json(r);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.delete('/api/holiday-imports/:importId', requireAdmin, async (req, res) => {
  const body = req.body ?? {};
  const userId = Number.isFinite(body.userId) ? Number(body.userId) : null;
  try {
    const n = await removeImport(String(req.params.importId));
    await logAudit({
      actorUsername: body.userId ? `user:${body.userId}` : 'unknown',
      actorUserId: userId,
      actionType: 'HOLIDAY_IMPORT_REMOVE',
      resourceType: 'holiday_import',
      resourceId: String(req.params.importId),
      summary: `removed holiday import ${req.params.importId} (cleared ${n} row(s))`,
      ipAddress: clientIp(req)
    });
    res.json({ removed: n });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Email (SMTP via local Postfix on 127.0.0.1:25) -----
// Transactional email channel. Today: only the IT-support notification
// for bookings that tick "IT support" is wired up. Tomorrow: the daily
// leave report, Teams notifications, etc.
//
// All endpoints are public — the FE books/leave/tasks pages are
// already inside the SSO-or-local-picker session, and a hardened
// version of this would re-verify auth here. For the demo the goal
// is "sends an email when the box is ticked" not "rate-limit
// spammers", so the gate stays simple. The audit row is the record
// of who triggered the email.

import { sendMail, sendItSupportEmail, smtpConfig } from './email.ts';

// Public config — used by the FE to show "emails will go to X" on the
// booking form. Returns the resolved IT team address (so FE doesn't
// need to know about env defaults) and the SMTP host (so the FE can
// show a "smtp not configured" warning if it's pointed at localhost
// but Postfix isn't actually running). `source` is 'db' when the
// admin has overridden the value, 'env' when falling back to the
// container's -e flag, or 'default' when neither is set.
app.get('/api/email/config', async (_req, res) => {
  try {
    const cfg = await smtpConfig();
    const dbIt = await getConfigValue('IT_TEAM_EMAIL').catch(() => null);
    res.json({
      itTeamEmail: cfg.itTeamEmail,
      smtpHost: cfg.host,
      smtpPort: cfg.port,
      from: cfg.from,
      source: dbIt && dbIt.trim() ? 'db' : (process.env.IT_TEAM_EMAIL ? 'env' : 'default')
    });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// IT-support email for a booking. Called by BookingForm after a
// successful save when the form has itSupport=true. The server is
// the source of truth for "did the email actually leave" — the FE
// just shows the toast based on the response.
app.post('/api/email/it-support', async (req, res) => {
  const b = req.body ?? {};
  // Minimal validation — anything missing means the booker forgot
  // to fill in a field. The booking itself is already saved locally
  // by the FE; this endpoint just relays the email.
  const missing: string[] = [];
  if (!b.ref)             missing.push('ref');
  if (!b.date)            missing.push('date');
  if (!b.startTime)       missing.push('startTime');
  if (!b.endTime)         missing.push('endTime');
  if (!b.room)            missing.push('room');
  if (!b.booker?.name)    missing.push('booker.name');
  if (!b.booker?.email)   missing.push('booker.email');
  if (missing.length) return res.status(400).json({ error: `missing required fields: ${missing.join(', ')}` });
  try {
    const r = await sendItSupportEmail({
      ref: String(b.ref),
      date: String(b.date),
      startTime: String(b.startTime),
      endTime: String(b.endTime),
      room: String(b.room),
      purpose: String(b.purpose || ''),
      supportRequests: String(b.supportRequests || ''),
      booker: {
        name: String(b.booker.name),
        email: String(b.booker.email),
        team: String(b.booker.team || '')
      }
    });
    await logAudit({
      actorUsername: String(b.booker.email),
      actorUserId: null,
      actionType: 'EMAIL_IT_SUPPORT_SENT',
      resourceType: 'booking',
      resourceId: String(b.ref),
      summary: `IT support email sent for ${b.ref} (${b.date} ${b.startTime}-${b.endTime} ${b.room}) -> ${(await smtpConfig()).itTeamEmail}`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true, messageId: r.messageId });
  } catch (e: any) {
    await logAudit({
      actorUsername: String(b.booker?.email || 'unknown'),
      actorUserId: null,
      actionType: 'EMAIL_IT_SUPPORT_FAILED',
      resourceType: 'booking',
      resourceId: String(b.ref || ''),
      summary: `IT support email FAILED for ${b.ref || '?'}: ${(e as Error).message}`,
      ipAddress: clientIp(req),
      success: false
    });
    await logSystem('ERROR', 'email', `IT support send failed for ${b.ref || '?'}`,
      (e as Error).message).catch(() => {});
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

// "Can the SMTP path actually send right now?" — sends a tiny email to
// an arbitrary address. Useful for /admin/email (next phase) and for
// ops to confirm Postfix is up after a deploy.
app.post('/api/email/test', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const to = String(b.to || '').trim();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'valid "to" email required' });
  try {
    const r = await sendMail({
      to,
      subject: '[ENGG Intranet] SMTP test',
      text: `This is a test email from the ENGG Intranet server (${new Date().toISOString()}). If you got this, the SMTP path is working.`
    });
    await logAudit({
      actorUsername: to,
      actorUserId: null,
      actionType: 'EMAIL_TEST_SENT',
      resourceType: 'email',
      summary: `SMTP test email sent to ${to}`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true, messageId: r.messageId });
  } catch (e: any) {
    await logAudit({
      actorUsername: to,
      actorUserId: null,
      actionType: 'EMAIL_TEST_FAILED',
      resourceType: 'email',
      summary: `SMTP test FAILED to ${to}: ${(e as Error).message}`,
      ipAddress: clientIp(req),
      success: false
    });
    await logSystem('ERROR', 'email', `SMTP test failed to ${to}`,
      (e as Error).message).catch(() => {});
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

// ----- Email templates (admin-editable) -----
// /admin/email CRUDs these. PUT replaces subject + body; description is
// optional (used as the editor placeholder). The /preview endpoint renders
// the template with sample data so the admin can see the result without
// saving. Rendering is non-destructive — the DB row is not touched.

import {
  listEmailTemplates,
  getEmailTemplate,
  updateEmailTemplate,
  TEMPLATE_VARIABLES
} from './emailTemplates.ts';
import { renderItSupportTemplate, type ItSupportBooking } from './email.ts';

app.get('/api/email/templates', requireAdmin, async (_req, res) => {
  try {
    const list = await listEmailTemplates();
    res.json({ templates: list, variables: TEMPLATE_VARIABLES });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get('/api/email/templates/:code', requireAdmin, async (req, res) => {
  try {
    const t = await getEmailTemplate(String(req.params.code));
    if (!t) return res.status(404).json({ error: 'template not found' });
    res.json({ template: t });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.put('/api/email/templates/:code', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const subject = String(b.subject || '').trim();
  const bodyText = String(b.bodyText || '');
  const bodyHtml = b.bodyHtml == null ? null : String(b.bodyHtml);
  const description = b.description == null ? undefined : String(b.description);
  if (!subject) return res.status(400).json({ error: 'subject is required' });
  if (!bodyText) return res.status(400).json({ error: 'bodyText is required' });
  try {
    const t = await updateEmailTemplate(
      String(req.params.code),
      { subject, bodyText, bodyHtml, description },
      (req as any).adminUserId
    );
    if (!t) return res.status(404).json({ error: 'template not found' });
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'EMAIL_TEMPLATE_UPDATE',
      resourceType: 'email_template',
      resourceId: t.code,
      summary: `updated email template ${t.code} (subject="${t.subject.slice(0, 80)}", bodyTextLength=${t.bodyText.length}, bodyHtmlLength=${t.bodyHtml?.length ?? 0})`,
      ipAddress: clientIp(req)
    });
    res.json({ template: t });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

/** Render-only endpoint. Used by the admin preview pane. Body mirrors the
 *  IT-support payload (itSupport bookings are the only consumer today, so
 *  this is purpose-built — extending to other template types just means
 *  switching on req.params.code). */
app.post('/api/email/templates/:code/preview', requireAdmin, async (req, res) => {
  const code = req.params.code;
  if (code !== 'IT_SUPPORT') return res.status(400).json({ error: `preview not implemented for template '${code}'` });
  const b = req.body ?? {};
  const booking: ItSupportBooking = {
    ref: String(b.ref || 'RB-0000'),
    date: String(b.date || new Date().toISOString().slice(0, 10)),
    startTime: String(b.startTime || '10:00'),
    endTime: String(b.endTime || '11:00'),
    room: String(b.room || 'Meeting Room 1'),
    purpose: String(b.purpose || 'Sample purpose'),
    supportRequests: String(b.supportRequests || ''),
    booker: {
      name: String(b.booker?.name || 'Sample Booker'),
      email: String(b.booker?.email || 'sample.booker@example.com'),
      team: String(b.booker?.team || 'SSO')
    }
  };
  try {
    const r = await renderItSupportTemplate(booking);
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'EMAIL_TEMPLATE_RENDER',
      resourceType: 'email_template',
      resourceId: code,
      summary: `previewed ${code} template (ref=${booking.ref})`,
      ipAddress: clientIp(req)
    });
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

/**
 * Editable email config — today just IT_TEAM_EMAIL (the address the
 * /api/email/it-support endpoint sends to). The row lives in PostgreSQL so
 * admins can change it without restarting the container; smtpConfig()
 * reads from this row at send time and falls back to the env-baked value
 * if the row is empty. Write requires requireAdmin + the change is
 * audited as EMAIL_CONFIG_UPDATE.
 */
app.put('/api/email/config', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const itTeamEmail = String(b.itTeamEmail || '').trim();
  // Lightweight email format check — reject obvious junk without being
  // dogmatic about RFC 5322. The IT team is expected to type a real
  // address; if they want to clear it they should pass `null`.
  const okEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  if (!itTeamEmail) {
    return res.status(400).json({ error: 'itTeamEmail is required (pass null to clear)' });
  }
  if (!okEmail(itTeamEmail)) {
    return res.status(400).json({ error: `"${itTeamEmail}" does not look like an email address` });
  }
  const previous = await getConfigValue('IT_TEAM_EMAIL').catch(() => '');
  try {
    await setConfigValue('IT_TEAM_EMAIL', itTeamEmail, (req as any).adminUserId);
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'EMAIL_CONFIG_UPDATE',
      resourceType: 'app_config',
      resourceId: 'IT_TEAM_EMAIL',
      summary: `IT_TEAM_EMAIL: "${previous}" -> "${itTeamEmail}"`,
      ipAddress: clientIp(req)
    });
    res.json({ itTeamEmail, source: 'db' });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Leave digest (RFQ §2(c)) -----
// Schedule is owned by server/src/scheduler.ts. These endpoints let the
// admin UI inspect the most-recent run and trigger an immediate run for
// "today" / "this week" — useful for QA + for catching up after a
// server outage. Idempotency inside runLeaveDigest/runWeeklyLeaveReport
// means a manual trigger that lands on the same (job, run_date) as an
// already-fired run returns `skipped: 'already-ran'` rather than
// double-sending.

// Schedule config — exposed so /admin/email can edit the hours.
app.get('/api/email/digest-config', requireAdmin, async (_req, res) => {
  try {
    const enabled = await getConfigValue('LEAVE_DIGEST_ENABLED').catch(() => 'true');
    const dailyHour = await getConfigValue('LEAVE_DIGEST_HOUR').catch(() => '8');
    const weeklyHour = await getConfigValue('WEEKLY_LEAVE_REPORT_HOUR').catch(() => '8');
    const defaultRecipient = await getConfigValue('LEAVE_DIGEST_DEFAULT_RECIPIENT').catch(() => '');
    res.json({
      enabled: enabled !== 'false',
      dailyHour: clamp(parseInt(String(dailyHour ?? '8'), 10), 0, 23, 8),
      weeklyHour: clamp(parseInt(String(weeklyHour ?? '8'), 10), 0, 23, 8),
      timezone: await resolveDeploymentTimezone(),
      defaultRecipient: defaultRecipient || ''
    });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.put('/api/email/digest-config', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const enabled = b.enabled === false ? 'false' : 'true';
  const dailyHour = String(clamp(Number(b.dailyHour), 0, 23, 8));
  const weeklyHour = String(clamp(Number(b.weeklyHour), 0, 23, 8));
  const defaultRecipient = String(b.defaultRecipient || '').trim();
  if (defaultRecipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(defaultRecipient)) {
    return res.status(400).json({ error: 'defaultRecipient must be a valid email or empty' });
  }
  // The digest hours are LOCAL hours in this zone — an unknown zone name
  // would silently fall back to the default and make the saved hours mean
  // something different from what the admin typed.
  const timezone = String(b.timezone ?? '').trim();
  if (timezone && !isValidTimezone(timezone)) {
    return res.status(400).json({ error: `unknown timezone "${timezone}" — use an IANA name such as Asia/Hong_Kong` });
  }
  try {
    await setConfigValue('LEAVE_DIGEST_ENABLED', enabled, (req as any).adminUserId);
    await setConfigValue('LEAVE_DIGEST_HOUR', dailyHour, (req as any).adminUserId);
    await setConfigValue('WEEKLY_LEAVE_REPORT_HOUR', weeklyHour, (req as any).adminUserId);
    await setConfigValue('LEAVE_DIGEST_DEFAULT_RECIPIENT', defaultRecipient, (req as any).adminUserId);
    if (timezone) {
      await setConfigValue('LEAVE_DIGEST_TIMEZONE', timezone, (req as any).adminUserId);
    }
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: 'EMAIL_DIGEST_CONFIG_UPDATE',
      resourceType: 'app_config',
      resourceId: 'LEAVE_DIGEST_*',
      summary: `digest-config enabled=${enabled} dailyHour=${dailyHour} weeklyHour=${weeklyHour} timezone="${timezone || 'unchanged'}" defaultRecipient="${defaultRecipient}"`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Last-run introspection — used by /admin/email to show the "last
// sent at" row without querying digest_runs directly.
app.get('/api/email/digest-last-run', requireAdmin, async (_req, res) => {
  try {
    const [daily, weekly] = await Promise.all([
      lastRun('DAILY_LEAVE_DIGEST'),
      lastRun('WEEKLY_LEAVE_REPORT')
    ]);
    res.json({ daily, weekly });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Manual-trigger endpoints. The schedule also fires these on a timer,
// but admins can run them ad-hoc for QA / outage recovery. The body is
// optional `{ "now": "ISO8601" }` — defaults to the server's current
// time. The result includes `skipped: 'already-ran'` when the
// idempotency PK already exists for that (job, run_date).
app.post('/api/email/run-digest', requireAdmin, async (req, res) => {
  const now = parseNow(req.body);
  try {
    const r = await runLeaveDigest(now);
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: r.skipped ? 'EMAIL_DIGEST_MANUAL_SKIPPED' : (r.ok ? 'EMAIL_DIGEST_MANUAL_OK' : 'EMAIL_DIGEST_MANUAL_FAILED'),
      resourceType: 'digest_runs',
      resourceId: r.runDate,
      summary: `manual daily digest run: recipients=${r.recipients}${r.skipped ? ` skipped=${r.skipped}` : ''}${r.error ? ` error="${r.error}"` : ''}`,
      ipAddress: clientIp(req),
      success: r.ok
    });
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

app.post('/api/email/run-weekly', requireAdmin, async (req, res) => {
  const now = parseNow(req.body);
  try {
    const r = await runWeeklyLeaveReport(now);
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId,
      actionType: r.skipped ? 'EMAIL_DIGEST_MANUAL_SKIPPED' : (r.ok ? 'EMAIL_DIGEST_MANUAL_OK' : 'EMAIL_DIGEST_MANUAL_FAILED'),
      resourceType: 'digest_runs',
      resourceId: r.runDate,
      summary: `manual weekly digest run: recipients=${r.recipients}${r.skipped ? ` skipped=${r.skipped}` : ''}${r.error ? ` error="${r.error}"` : ''}`,
      ipAddress: clientIp(req),
      success: r.ok
    });
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

// ----- Leave mirror (FE → DB) -----
// Best-effort: the FE writes to LS first, then POSTs here so the
// scheduler has fresh data for the digest. Requires a signed-in session
// (sso_session, local_session or local_admin) so an unauthenticated caller
// cannot write rows into the customer's database. The FE treats a failure
// here as non-fatal — the browser-side record is already saved and the
// server logs the mirror drift to system_logs separately.
app.post('/api/leave', requireSignedIn, async (req, res) => {
  const b = req.body ?? {};
  const user_source = String(b.user_source || '');
  const user_id = Number(b.user_id);
  if (!Number.isFinite(user_id) || !['LOCAL','DEMO','SSO'].includes(user_source)) {
    return res.status(400).json({ error: 'user_source must be LOCAL|DEMO|SSO and user_id required' });
  }
  const type = String(b.type || '');
  if (!['ANNUAL','SICK','UNPAID','MATERNITY','PATERNITY','COMPASSIONATE','STUDY'].includes(type)) {
    return res.status(400).json({ error: 'unknown leave type' });
  }
  const start = String(b.start_date || '');
  const end   = String(b.end_date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return res.status(400).json({ error: 'start_date and end_date must be YYYY-MM-DD' });
  }
  const status = String(b.status || 'APPROVED');
  try {
    // Audit: read the prior row BEFORE the upsert so a create is not
    // logged as an update. (The upsert used to run first, which made
    // LEAVE_CREATE unreachable.)
    const prior = await getPool().query(
      `SELECT end_date::text, note, status FROM leave_records
        WHERE user_source = $1 AND user_id = $2 AND start_date = $3 AND type = $4`,
      [user_source, user_id, start, type]
    ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    const existed = (prior.rowCount ?? 0) > 0;

    // The id comes from leave_records_id_seq (starts at 1000) so every
    // browser addresses the same leave record by the same number. On a
    // conflict the existing id is kept — the natural key is the identity.
    const ins = await getPool().query(
      `INSERT INTO leave_records (id, user_source, user_id, type, start_date, end_date, note, status, team, display_name, updated_at)
       VALUES (nextval('leave_records_id_seq'::regclass), $1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (user_source, user_id, start_date, type)
       DO UPDATE SET end_date = EXCLUDED.end_date,
                     note     = EXCLUDED.note,
                     status   = EXCLUDED.status,
                     team     = EXCLUDED.team,
                     display_name = EXCLUDED.display_name,
                     updated_at = NOW()
       RETURNING id`,
      [
        user_source, user_id, type, start, end,
        String(b.note || ''),
        ['APPROVED','CANCELLED'].includes(status) ? status : 'APPROVED',
        String(b.team || ''),
        String(b.display_name || '')
      ]
    );
    const leaveId = Number(ins.rows[0]?.id);
    await logAudit({
      actorUsername: String(b.display_name || b.team || `user:${user_id}`),
      actorUserId: user_id,
      actionType: existed ? 'LEAVE_UPDATE' : 'LEAVE_CREATE',
      resourceType: 'leave',
      resourceId: `${user_source}:${user_id}:${start}:${type}`,
      summary: `${existed ? 'updated' : 'created'} leave ${type} ${start}→${end} for ${user_source}:${user_id}` +
        (existed ? ` (was end=${prior.rows[0].end_date}, status=${prior.rows[0].status})` : ''),
      ipAddress: clientIp(req)
    });
    res.json({ ok: true, id: leaveId });
  } catch (e: any) {
    logSystem('WARN', 'mirror', `leave mirror insert failed for user_id=${user_id}`,
      (e as Error).message).catch(() => {});
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

// Cancel a leave record. Uses the same composite key as POST so the FE
// doesn't have to remember a separate server id.
app.delete('/api/leave', requireSignedIn, async (req, res) => {
  const b = req.body ?? {};
  const user_source = String(b.user_source || '');
  const user_id = Number(b.user_id);
  const start = String(b.start_date || '');
  const type = String(b.type || '');
  if (!Number.isFinite(user_id) || !start || !type) {
    return res.status(400).json({ error: 'user_source, user_id, start_date, type required' });
  }
  try {
    // `purge` removes the row outright. It is used when an edit moved
    // the leave to a different start date: the old natural key would
    // otherwise leave a second, stale row behind. A plain cancel keeps
    // the row (status → CANCELLED) for the audit trail.
    if (b.purge === true) {
      await getPool().query(
        `DELETE FROM leave_records
          WHERE user_source = $1 AND user_id = $2 AND start_date = $3 AND type = $4`,
        [user_source, user_id, start, type]
      );
    } else {
      await getPool().query(
        `UPDATE leave_records SET status = 'CANCELLED', updated_at = NOW()
          WHERE user_source = $1 AND user_id = $2 AND start_date = $3 AND type = $4`,
        [user_source, user_id, start, type]
      );
    }
    await logAudit({
      actorUsername: `user:${user_id}`,
      actorUserId: user_id,
      actionType: 'LEAVE_CANCEL',
      resourceType: 'leave',
      resourceId: `${user_source}:${user_id}:${start}:${type}`,
      summary: `${b.purge === true ? 'removed' : 'cancelled'} leave ${type} from ${start} for ${user_source}:${user_id}`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

// Read the leave records back. `?include=all` also returns the
// CANCELLED rows — the browser needs them so a cancelled leave still
// shows as "cancelled" after a cache clear instead of silently coming
// back as approved. The default (approved only) is kept for the older
// static client.
app.get('/api/leave', async (req, res) => {
  try {
    const includeAll = String(req.query.include || '') === 'all';
    const r = await getPool().query(
      `SELECT id, user_source, user_id, type, start_date::text, end_date::text,
              note, status, team, display_name, source,
              created_at::text, updated_at::text
         FROM leave_records
         ${includeAll ? '' : "WHERE status = 'APPROVED'"}
         ORDER BY start_date ASC`
    );
    res.json({ records: r.rows });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Booking mirror -----
//
// `intent` tells the server who owns the ref:
//   'create' — a brand new booking. The SERVER hands out the ref from
//              booking_ref_seq, so two people filing at the same moment
//              can no longer pick the same number and overwrite each
//              other (the browser used to count up from the fixtures).
//   'upsert' — an edit of a booking that already has a ref, or the
//              "rescue" push of a row the server has never seen. The
//              client's ref is kept, but the row is only updated when it
//              belongs to the same person, so a stray push can never
//              clobber somebody else's booking.
app.post('/api/bookings', requireSignedIn, async (req, res) => {
  const b = req.body ?? {};
  const intent = String(b.intent || 'upsert') === 'create' ? 'create' : 'upsert';
  const ref = String(b.ref || '').trim();
  if (intent === 'upsert' && !ref) return res.status(400).json({ error: 'ref required' });
  const booked_by_source = String(b.booked_by_source || '');
  if (!['LOCAL','DEMO','SSO'].includes(booked_by_source)) {
    return res.status(400).json({ error: 'booked_by_source must be LOCAL|DEMO|SSO' });
  }
  const date = String(b.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  const cols = `room_id, room_name, booked_by_id, booked_by_source,
          booked_by_name, booked_by_email, booked_by_team,
          date, start_time, end_time, purpose, status, support_requests,
          it_support, team, cups_of_tea, warm_water, cool_water, ipads,
          updated_at`;
  const vals = [
    Number(b.room_id || 0),
    String(b.room_name || ''),
    Number(b.booked_by_id || 0),
    booked_by_source,
    String(b.booked_by_name || ''),
    String(b.booked_by_email || ''),
    String(b.booked_by_team || ''),
    date,
    String(b.start_time || ''),
    String(b.end_time || ''),
    String(b.purpose || ''),
    ['CONFIRMED','CANCELLED'].includes(String(b.status || '')) ? String(b.status) : 'CONFIRMED',
    String(b.support_requests || ''),
    Boolean(b.it_support),
    String(b.team || ''),
    clamp(b.cups_of_tea, 0, 50, 0),
    clamp(b.warm_water, 0, 50, 0),
    clamp(b.cool_water, 0, 50, 0),
    clamp(b.ipads, 0, 20, 0)
  ];
  // $1..$19 for the columns above; `updated_at` is always NOW().
  const placeholders = (offset: number) => vals.map((_, i) => `$${i + 1 + offset}`).join(',');
  try {
    // Audit: read the prior row BEFORE the write so a create is logged as
    // a create. (Reading it afterwards always found the row we had just
    // written, so every new booking was logged as an update.)
    const prior = intent === 'create'
      ? { rowCount: 0, rows: [] as any[] }
      : await getPool().query(
          `SELECT date::text, start_time, end_time, status FROM booking_records WHERE ref = $1`,
          [ref]
        ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    const existed = (prior.rowCount ?? 0) > 0;
    let effectiveRef = ref;
    if (intent === 'create') {
      // The server owns the ref of a new booking.
      const ins = await getPool().query(
        `INSERT INTO booking_records (ref, ${cols})
         VALUES ('RB-' || lpad(nextval('booking_ref_seq')::text, 4, '0'), ${placeholders(0)}, NOW())
         RETURNING ref`,
        vals
      );
      effectiveRef = String(ins.rows[0]?.ref || ref);
    } else {
      await getPool().query(
        `INSERT INTO booking_records (ref, ${cols})
         VALUES ($1, ${placeholders(1)}, NOW())
         ON CONFLICT (ref) DO UPDATE
           SET room_id      = EXCLUDED.room_id,
               room_name    = EXCLUDED.room_name,
               date         = EXCLUDED.date,
               start_time   = EXCLUDED.start_time,
               end_time     = EXCLUDED.end_time,
               purpose      = EXCLUDED.purpose,
               status       = EXCLUDED.status,
               support_requests = EXCLUDED.support_requests,
               it_support   = EXCLUDED.it_support,
               team         = EXCLUDED.team,
               cups_of_tea  = EXCLUDED.cups_of_tea,
               warm_water   = EXCLUDED.warm_water,
               cool_water   = EXCLUDED.cool_water,
               ipads        = EXCLUDED.ipads,
               updated_at   = NOW()
         WHERE booking_records.booked_by_source = EXCLUDED.booked_by_source
           AND booking_records.booked_by_id    = EXCLUDED.booked_by_id`,
        [ref, ...vals]
      );
    }
    const nowStatus = ['CONFIRMED','CANCELLED'].includes(String(b.status || '')) ? String(b.status) : 'CONFIRMED';
    await logAudit({
      actorUsername: String(b.booked_by_name || b.booked_by_email || `user:${b.booked_by_id}`),
      actorUserId: Number.isFinite(Number(b.booked_by_id)) ? Number(b.booked_by_id) : null,
      actionType: nowStatus === 'CANCELLED' ? 'BOOKING_CANCEL' : (existed ? 'BOOKING_UPDATE' : 'BOOKING_CREATE'),
      resourceType: 'booking',
      resourceId: effectiveRef,
      summary: `${nowStatus === 'CANCELLED' ? 'cancelled' : (existed ? 'updated' : 'created')} booking ${effectiveRef} — ` +
        `${date} ${b.start_time}-${b.end_time} ${b.room_name || ''}` +
        (existed ? ` (was ${prior.rows[0].date} ${prior.rows[0].start_time}-${prior.rows[0].end_time})` : ''),
      ipAddress: clientIp(req)
    });
    res.json({ ok: true, ref: effectiveRef });
  } catch (e: any) {
    logSystem('WARN', 'mirror', `booking mirror upsert failed for ref=${ref || '(new)'}`,
      (e as Error).message).catch(() => {});
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

app.delete('/api/bookings/:ref', requireSignedIn, async (req, res) => {
  const ref = String(req.params.ref || '');
  if (!ref) return res.status(400).json({ error: 'ref required' });
  // `purge` removes the row outright — used by the end-to-end scripts so a
  // re-run does not leave a trail of probe bookings behind. A plain
  // cancel keeps the row (status → CANCELLED) for the audit trail.
  const purge = String(req.query.purge || '') === 'true' || req.body?.purge === true;
  try {
    const prior = await getPool().query(
      `SELECT date::text, start_time, end_time, room_name, booked_by_name FROM booking_records WHERE ref = $1`,
      [ref]
    ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    if (purge) {
      await getPool().query(`DELETE FROM booking_records WHERE ref = $1`, [ref]);
    } else {
      await getPool().query(
        `UPDATE booking_records SET status = 'CANCELLED', updated_at = NOW() WHERE ref = $1`,
        [ref]
      );
    }
    await logAudit({
      actorUsername: prior.rows[0]?.booked_by_name || `booking:${ref}`,
      actorUserId: null,
      actionType: 'BOOKING_CANCEL',
      resourceType: 'booking',
      resourceId: ref,
      summary: prior.rowCount
        ? `${purge ? 'removed' : 'cancelled'} booking ${ref} — ${prior.rows[0].date} ${prior.rows[0].start_time}-${prior.rows[0].end_time} ${prior.rows[0].room_name || ''}`
        : `${purge ? 'removed' : 'cancelled'} booking ${ref} (record not found)`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

// Read the bookings back. `?include=all` also returns the CANCELLED rows
// so a cancelled booking still shows as cancelled after the browser's
// cache is cleared. Default (confirmed only) is kept for the older
// static client.
app.get('/api/bookings', async (req, res) => {
  try {
    const includeAll = String(req.query.include || '') === 'all';
    const r = await getPool().query(
      `SELECT ref, room_id, room_name, booked_by_id, booked_by_source,
              booked_by_name, booked_by_email, booked_by_team,
              date::text, start_time, end_time, purpose, status, support_requests,
              it_support, team, cups_of_tea, warm_water, cool_water, ipads,
              created_at::text, updated_at::text
         FROM booking_records
         ${includeAll ? '' : "WHERE status = 'CONFIRMED'"}
         ORDER BY date ASC, start_time ASC`
    );
    res.json({ records: r.rows });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Task records (FE → DB) -----
//
// Same contract as the leave / booking mirrors: the browser keeps a
// localStorage cache, the database holds the durable copy, and the id is
// assigned by the server so every browser addresses the same task by the
// same number. The read is public (like GET /api/leave and
// GET /api/bookings) so a fresh browser can hydrate its task list before
// anybody signs in.
const isTaskStatus = (s: any): s is 'OPEN' | 'IN_PROGRESS' | 'DONE' =>
  ['OPEN', 'IN_PROGRESS', 'DONE'].includes(s);
const isTaskPriority = (p: any): p is 'HIGH' | 'NORMAL' | 'LOW' =>
  ['HIGH', 'NORMAL', 'LOW'].includes(p);

app.get('/api/tasks', async (_req, res) => {
  try {
    res.json({ records: await listTaskRecords() });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/tasks', requireSignedIn, async (req, res) => {
  const b = req.body ?? {};
  const title = String(b.title || '').trim();
  if (!title) return res.status(400).json({ error: 'title required' });
  const dueDate = String(b.dueDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return res.status(400).json({ error: 'dueDate must be YYYY-MM-DD' });
  const assigneeId = Number(b.assigneeId);
  const assignedById = Number(b.assignedById);
  if (!Number.isFinite(assigneeId) || assigneeId <= 0) return res.status(400).json({ error: 'assigneeId required' });
  if (!Number.isFinite(assignedById) || assignedById <= 0) return res.status(400).json({ error: 'assignedById required' });
  const status = b.status === undefined ? 'OPEN' : b.status;
  if (!isTaskStatus(status)) return res.status(400).json({ error: 'status must be OPEN | IN_PROGRESS | DONE' });
  const priority = b.priority === undefined ? 'NORMAL' : b.priority;
  if (!isTaskPriority(priority)) return res.status(400).json({ error: 'priority must be HIGH | NORMAL | LOW' });
  const progress = clamp(Number(b.progressPercent ?? 0), 0, 100, 0);
  try {
    const t = await createTaskRecord({
      title,
      description: String(b.description || ''),
      status,
      priority,
      dueDate,
      assignedById,
      assigneeId,
      progressPercent: progress,
      completionNote: String(b.completionNote || ''),
      completedAt: b.completedAt ?? null
    });
    await logAudit({
      actorUsername: String((req as any).display_name || `user:${assignedById}`),
      actorUserId: assignedById,
      actionType: 'TASK_CREATE',
      resourceType: 'task',
      resourceId: t.id,
      summary: `created task "${t.title}" (status=${t.status}, assignee=${t.assigneeId})`,
      ipAddress: clientIp(req)
    });
    res.status(201).json({ ok: true, id: t.id, task: t });
  } catch (e: any) {
    logSystem('WARN', 'mirror', `task insert failed for assignee=${assigneeId}`,
      (e as Error).message).catch(() => {});
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

app.put('/api/tasks/:id', requireSignedIn, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  const b = req.body ?? {};
  const patch: any = {};
  if (b.title !== undefined) {
    const v = String(b.title).trim();
    if (!v) return res.status(400).json({ error: 'title cannot be empty' });
    patch.title = v;
  }
  if (b.description !== undefined)    patch.description    = String(b.description);
  if (b.status !== undefined) {
    if (!isTaskStatus(b.status)) return res.status(400).json({ error: 'status must be OPEN | IN_PROGRESS | DONE' });
    patch.status = b.status;
  }
  if (b.priority !== undefined) {
    if (!isTaskPriority(b.priority)) return res.status(400).json({ error: 'priority must be HIGH | NORMAL | LOW' });
    patch.priority = b.priority;
  }
  if (b.dueDate !== undefined) {
    const v = String(b.dueDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ error: 'dueDate must be YYYY-MM-DD' });
    patch.dueDate = v;
  }
  if (b.assignedById !== undefined) patch.assignedById = Number(b.assignedById);
  if (b.assigneeId !== undefined)   patch.assigneeId   = Number(b.assigneeId);
  if (b.progressPercent !== undefined) patch.progressPercent = clamp(Number(b.progressPercent), 0, 100, 0);
  if (b.completionNote !== undefined) patch.completionNote = String(b.completionNote);
  if (b.completedAt !== undefined)    patch.completedAt   = b.completedAt ?? null;
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no fields to update' });
  try {
    const before = await getTaskRecord(id);
    const t = await updateTaskRecord(id, patch);
    if (!t) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: `user:${t.assignedById}`,
      actorUserId: t.assignedById,
      actionType: 'TASK_UPDATE',
      resourceType: 'task',
      resourceId: t.id,
      summary: `updated task "${t.title}" (fields=${Object.keys(patch).join(',') || 'none'}` +
        (before ? `, was status=${before.status}, progress=${before.progressPercent}%` : '') + ')',
      ipAddress: clientIp(req)
    });
    res.json({ ok: true, id: t.id, task: t });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
});

app.delete('/api/tasks/:id', requireSignedIn, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  try {
    const before = await getTaskRecord(id);
    const ok = await deleteTaskRecord(id);
    if (!ok) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: `user:${before?.assignedById ?? 'unknown'}`,
      actorUserId: before?.assignedById ?? null,
      actionType: 'TASK_DELETE',
      resourceType: 'task',
      resourceId: id,
      summary: `deleted task "${before?.title ?? id}"`,
      ipAddress: clientIp(req)
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- helpers -----
function clamp(n: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

function parseNow(body: any): Date {
  const s = String((body ?? {}).now || '').trim();
  if (!s) return new Date();
  const d = new Date(s);
  return isNaN(d.getTime()) ? new Date() : d;
}

// ----- DB inspector (read-only) -----
// Demo: no auth at the API layer. The frontend gates /admin/database on
// ROLE.isAdmin() via <RequireRole>. Production would enforce ADMIN from a
// server-side user table. SQL-injection safety comes from the allow-list
// cache: every /api/db/tables/:table/* request must hit a name that was
// returned by the most recent /api/db/overview.
app.get('/api/db/overview', requireAdmin, async (_req, res) => {
  try {
    await refreshAllowList();
    const [tables, fkEdges] = await Promise.all([
      listAllTablesWithColumns('public'),
      listForeignKeys('public')
    ]);
    res.json({ tables, fkEdges, schema: 'public', allowListSize: tables.length });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get('/api/db/tables/:table/sample', requireAdmin, async (req, res) => {
  const table = String(req.params.table);
  if (!isAllowedTable(table)) {
    return res.status(400).json({ error: `unknown table: ${table}` });
  }
  const limit = Number(req.query.limit ?? 10);
  const offset = Number(req.query.offset ?? 0);
  try {
    const r = await sampleRows(table, limit, offset);
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get('/api/db/tables/:table/count', requireAdmin, async (req, res) => {
  const table = String(req.params.table);
  if (!isAllowedTable(table)) {
    return res.status(400).json({ error: `unknown table: ${table}` });
  }
  try {
    const n = await countRows(table);
    res.json({ count: n });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Active DB connection (live, from env) -----
// Returns the env-derived config the server is actually using + a SELECT 1
// reachability probe. Never returns the password — even masked — because the
// old form's passwordMasked field could be mistaken for the live credential.
// Returns 200 with isReachable:false on probe failure so the FE can still
// show "tried to reach X, here's why" instead of a generic error page.
// PG connect errors include host/port but never the password string (auth
// errors read "password authentication failed for user X" — no leak).
const SERVER_STARTED_AT = new Date().toISOString();
app.get('/api/db/connection', requireAdmin, async (_req, res) => {
  const host = process.env.DB_HOST || '192.168.147.103';
  const port = Number(process.env.DB_PORT || 5432);
  const databaseName = process.env.DB_NAME || 'engg_intranet';
  const username = process.env.DB_USER || 'postgres';
  let isReachable = false;
  let error: string | null = null;
  try {
    await pool.query('SELECT 1');
    isReachable = true;
  } catch (e: any) {
    error = (e as Error)?.message || 'unknown error';
  }
  res.json({
    dbType: 'POSTGRES',
    host, port, databaseName, username,
    sslMode: 'prefer',
    passwordSet: Boolean(process.env.DB_PASSWORD),
    isReachable,
    error,
    startedAt: SERVER_STARTED_AT
  });
});

// ----- Backups -----
// The localStorage snapshot below is captured by the browser and pushed
// here. The SCHEDULE below is different: it is owned by the server and
// drives the PostgreSQL dump job in server/src/scheduler.ts, so it can
// run unattended with no browser open.
app.get('/api/backup-config', requireAdmin, async (_req, res) => {
  try {
    res.json(await readSchedule());
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.put('/api/backup-config', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const candidate = {
    enabled: b.enabled !== false,
    frequency: String(b.frequency ?? 'DAILY').toUpperCase(),
    hourOfDay: Number(b.hourOfDay),
    dayOfWeek: Number(b.dayOfWeek),
    dayOfMonth: Number(b.dayOfMonth ?? 1),
    customCron: String(b.customCron ?? '').trim(),
    retentionCount: Number(b.retentionCount)
  };
  const problems = validateSchedule(candidate);
  if (problems.length > 0) {
    return res.status(400).json({ error: problems.join('; ') });
  }
  const timezone = String(b.timezone ?? '').trim();
  if (timezone && !isValidTimezone(timezone)) {
    return res.status(400).json({
      error: `unknown timezone "${timezone}" — use an IANA name such as Asia/Hong_Kong`
    });
  }
  try {
    const schedule: BackupSchedule = {
      ...candidate,
      frequency: candidate.frequency as BackupFrequency,
      timezone: timezone || (await resolveDeploymentTimezone()),
      lastRunAt: null,
      lastRunResult: null,
      nextRunAt: null
    };
    await writeSchedule(schedule, (req as any).adminUserId ?? null);
    await logAudit({
      actorUsername: String((req as any).adminUsername || `admin:${(req as any).adminUserId}`),
      actorUserId: (req as any).adminUserId ?? null,
      actionType: 'BACKUP_SCHEDULE_UPDATE',
      resourceType: 'app_config',
      resourceId: 'BACKUP_SCHEDULE_*',
      summary:
        `backup schedule: enabled=${schedule.enabled} frequency=${schedule.frequency} ` +
        `hour=${schedule.hourOfDay} dow=${schedule.dayOfWeek} dom=${schedule.dayOfMonth} ` +
        `cron="${schedule.customCron}" retention=${schedule.retentionCount} timezone="${schedule.timezone}"`,
      ipAddress: clientIp(req)
    });
    res.json(await readSchedule());
  } catch (e: any) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get('/api/backups', requireAdmin, async (_req, res) => {
  try {
    const list = await listBackups();
    res.json(list);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/backups', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const label = typeof b.label === 'string' && b.label.trim() ? b.label : '';
  const keys = b.keys && typeof b.keys === 'object' ? b.keys : null;
  const retention = Number.isFinite(b.retention) && b.retention > 0 ? b.retention : 30;
  if (!keys) return res.status(400).json({ error: 'body.keys (object) is required' });
  try {
    const meta = await saveBackup(label, keys);
    const pruned = await pruneOldBackups(retention);
    if (pruned > 0) console.log(`[api] pruned ${pruned} old backup(s) to enforce retention=${retention}`);
    res.status(201).json(meta);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get('/api/backups/:id', requireAdmin, async (req, res) => {
  try {
    const snap = await loadBackup(String(req.params.id));
    res.json(snap);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return res.status(404).json({ error: 'not found' });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.delete('/api/backups/:id', requireAdmin, async (req, res) => {
  try {
    const ok = await deleteBackup(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Server-side PostgreSQL backup / restore -----
// Distinct from /api/backups above, which snapshots the FE's localStorage
// override keys. These endpoints dump and restore the PostgreSQL tables the
// server owns. The two are complementary: a full handover needs both.

app.get('/api/db-backups', requireAdmin, async (_req, res) => {
  try {
    res.json(await listDbBackups());
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/db-backups', requireAdmin, async (req, res) => {
  try {
    // Same code path as the scheduled job, so the retention count and
    // the "last run" bookkeeping are identical either way.
    const schedule = await readSchedule();
    const r = await runBackupNow(schedule.retentionCount, {
      username: String((req as any).adminUsername || 'admin'),
      userId: (req as any).adminUserId ?? null,
      ipAddress: clientIp(req)
    });
    if (!r.ok) return res.status(500).json({ error: r.error });
    res.status(201).json({
      id: r.id,
      createdAt: r.createdAt,
      sizeBytes: r.sizeBytes,
      counts: r.counts ?? {}
    });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get('/api/db-backups/:id', requireAdmin, async (req, res) => {
  try {
    const dump = await loadDbBackup(String(req.params.id));
    res.json(dump);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return res.status(404).json({ error: 'not found' });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post('/api/db-backups/:id/restore', requireAdmin, async (req, res) => {
  const id = String(req.params.id);
  try {
    const dump = await loadDbBackup(id);
    const result = await restoreDatabase(dump);
    await logAudit({
      actorUsername: 'admin',
      actorUserId: null,
      actionType: 'DB_BACKUP_RESTORE',
      resourceType: 'db_backup',
      resourceId: id,
      summary: `Restored ${result.totalRows} rows from ${id} into ${databaseName()} (sso_config untouched)`,
      ipAddress: clientIp(req)
    });
    await logSystem('WARN', 'database',
      `PostgreSQL restore applied from ${id}`,
      `${result.totalRows} rows across ${Object.keys(result.restored).length} tables`);
    res.json({ ok: true, ...result });
  } catch (e: any) {
    if (e?.code === 'ENOENT') return res.status(404).json({ error: 'not found' });
    res.status(500).json({ error: (e as Error).message });
  }
});

app.delete('/api/db-backups/:id', requireAdmin, async (req, res) => {
  const id = String(req.params.id);
  try {
    const ok = await deleteDbBackup(id);
    if (!ok) return res.status(404).json({ error: 'not found' });
    await logAudit({
      actorUsername: 'admin',
      actorUserId: null,
      actionType: 'DB_BACKUP_DELETE',
      resourceType: 'db_backup',
      resourceId: id,
      summary: `Deleted PostgreSQL logical dump ${id}`,
      ipAddress: clientIp(req)
    });
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ----- Static + SPA fallback (only when a Vite `dist/` is present) -----
const distExists = await fs.stat(DIST_DIR).then(s => s.isDirectory()).catch(() => false);
if (distExists) {
  // 1) Serve real files in dist/ (assets, favicon, etc.)
  //    The hashed assets are content-addressed, so they may be cached.
  //    index.html may NOT: it is the SPA shell that points at those hashed
  //    filenames, so a cached shell keeps a browser on the PREVIOUS bundle
  //    after a deploy (it keeps seeing the old login page, the old feature
  //    set, the old account list). It must always be revalidated.
  app.use(express.static(DIST_DIR, {
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      }
    }
  }));
  // 2) Catch-all for any other GET — serves the React app so client-side
  //    routes (/bookings, /leave/3, /tasks/5/edit, etc.) work after refresh.
  //    path-to-regexp v8 (Express 5) requires a named param for wildcards.
  app.get('{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/health')) return next();
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(join(DIST_DIR, 'index.html'));
  });
  console.log(`[api] serving React bundle from ${DIST_DIR}`);
}

// JSON manifest only when running API-only (no dist).
// We can't use app.get('/', ...) here because '*' already covers it.

const server = app.listen(PORT, HOST, () => {
  console.log(`[api] listening on http://${HOST === '0.0.0.0' ? '*' : HOST}:${PORT}`);
  if (!distExists) {
    console.log(`[api] (dev mode — no dist/ found, only API + health served)`);
  }
  // Boot event — fires once at startup. Surfaces in /admin/system-logs so
  // operators can correlate "I see an error" with "did the API even boot
  // in the last hour?". Best-effort: if the table isn't there yet, this
  // throws and we log to console only.
  logSystem('INFO', 'api', `server started on ${HOST}:${PORT}`,
    `distExists=${distExists} db=${process.env.DB_HOST || '192.168.147.103'} node=${process.version}`
  ).catch(e => console.error('[syslog] boot event failed', e));

  // Start the leave-digest scheduler (RFQ §2(c)). It owns its own
  // SIGTERM/SIGINT handlers; no further setup needed here.
  startScheduler();
});

// Graceful shutdown.
//
// Registering a SIGTERM handler replaces the runtime's default "terminate"
// behaviour, so a process that installs one has to exit explicitly. The
// scheduler installs one (it clears its timers) but deliberately does not
// exit, because it does not own the HTTP server. Without the handler below
// the container would ignore SIGTERM entirely and podman/docker would have
// to SIGKILL it after the stop timeout — a 10-second hang on every restart
// and every upgrade.
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] ${signal} received — shutting down`);
  // Stop accepting new connections, let in-flight requests finish.
  server.close(() => process.exit(0));
  // A keep-alive connection would otherwise hold the server open; don't
  // let that turn into an unbounded wait.
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
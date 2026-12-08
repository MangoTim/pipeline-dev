// End-to-end check for Michael's three QA findings:
//
//  1. Admin > Users > Edit user  — no Edit action, no way to change a
//     user's location (team).
//  2. Admin > Users > Add User   — the new account never reaches the
//     /login picker of another browser; the modal also closes itself.
//  3. Tasks                       — assigned tasks never show up in the
//     assignee's list, and no success message is shown.
//
// Browser A = a fresh Chrome profile signed in as Michael (ADMIN).
// Browser B = a second Chrome, a different profile entirely — what a
// colleague on another machine sees.
//
// Drives Chrome over raw CDP (Playwright's own CDP handshake does not
// complete against Chrome 157 on this host).
//
// Usage: node scripts/verify-users-tasks.mjs [baseUrl]
//
// No dependencies: it talks to Chrome over the DevTools Protocol with
// Node's built-in WebSocket.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] || 'https://kitten-daisy-parted.ngrok-free.dev';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const errors = [];
let failures = 0;

function check(label, ok, extra = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  — ' + extra : ''}`);
}

/** Launch a real Chrome with its own profile and a CDP port. */
async function launchChrome(port) {
  const profile = mkdtempSync(join(tmpdir(), `hkuchrome-${port}-`));
  const proc = spawn(CHROME, [
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1500,950',
    'about:blank',
  ], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return { proc, profile, port };
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500));
  }
  proc.kill();
  throw new Error(`Chrome did not expose CDP on port ${port}`);
}

/** A minimal CDP client: one websocket, message ids, session routing. */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.sessions = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
        }
      } else if (msg.sessionId) {
        const cbs = this.sessions.get(msg.sessionId);
        if (cbs) for (const cb of cbs) cb(msg);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }
  on(sessionId, cb) {
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, new Set());
    this.sessions.get(sessionId).add(cb);
  }
}

async function openCdp(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/version`);
  const { webSocketDebuggerUrl } = await r.json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
    setTimeout(() => rej(new Error('ws open timeout')), 15000);
  });
  return new CDP(ws);
}

/** A page with helpers: goto, wait, eval, click, fill, select. */
async function newPage(cdp, sessionId) {
  const p = {
    sessionId,
    async goto(url) {
      await cdp.send('Page.navigate', { url }, sessionId);
      await new Promise(r => setTimeout(r, 3000));
    },
    async eval(expression) {
      const r = await cdp.send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      }, sessionId);
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(d.exception?.description || d.exception?.value || d.text || 'eval failed');
      }
      return r.result?.value;
    },
    async wait(ms) { await new Promise(r => setTimeout(r, ms)); },
    /** Click the first element matching `sel` whose text contains `text`. */
    async clickText(sel, text) {
      const done = await p.eval(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(sel)})]
          .find(e => (e.textContent || '').includes(${JSON.stringify(text)}));
        if (!el) return false;
        el.click();
        return true;
      })()`);
      if (!done) throw new Error(`no ${sel} containing "${text}"`);
      await p.wait(700);
      return done;
    },
    /** Set a field value the way a user would (React listens for input). */
    async set(id, value) {
      await p.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(id)});
        if (!el) throw new Error('missing field ' + ${JSON.stringify(id)});
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype
          : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await p.wait(200);
    },
  };
  cdp.on(sessionId, (msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params?.exceptionDetails?.exception?.description
        || msg.params?.exceptionDetails?.text || 'page exception');
    }
  });
  return p;
}

async function makePage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Network.setExtraHTTPHeaders', {
    headers: { 'ngrok-skip-browser-warning': 'true' }
  }, sessionId);
  return newPage(cdp, sessionId);
}

/** Seed the session into localStorage before the app's first script runs. */
const SEED = (id, name, role = 'USER') => `localStorage.setItem('engg_intranet_session', JSON.stringify({
  userId: ${id}, username: ${JSON.stringify(name)}, displayName: ${JSON.stringify(name)},
  role: ${JSON.stringify(role)}, team: 'Unassigned', title: 'Staff', source: 'LOCAL',
  loggedInAt: new Date().toISOString() }));`;

const STAMP = Date.now();
const NEW_NAME = `QA Tester ${STAMP}`;
const NEW_USERNAME = `qa.tester.${STAMP}`;
const TASK_TITLE = `QA task ${STAMP}`;
const NEW_TEAM = 'Facilities';

// ───────────────────────── Browser A: Michael (admin) ─────────────────────────
const A = await launchChrome(9224);
const cdpA = await openCdp(A.port);
const pageA = await makePage(cdpA);
await pageA.goto(`${BASE}/login`);
await pageA.eval(SEED(23, 'michael.chow', 'ADMIN'));
// An account that was created in this browser BEFORE the server knew about
// users: it exists in this browser's localStorage only. The app must push
// it up on boot, so every other browser can pick it on the login page.
await pageA.eval(`localStorage.setItem('engg_user_created', JSON.stringify([{
  id: 900777, username: 'legacy.local', displayName: 'Legacy Local',
  team: 'Facilities', title: 'Staff', role: 'ADMIN', source: 'LOCAL',
  email: 'legacy.local@example.com.hk', enabled: true,
  morningTeamDigestEnabled: true, mondayTwoWeekLeaveReportEnabled: false
}]))`);
await pageA.goto(`${BASE}/admin/users`);
await pageA.wait(3500);

console.log('── Browser A (Michael, ADMIN — fresh profile) ──');

// (1a) The browser-local account reached the database.
const legacyOnServer = await pageA.eval(`fetch('/api/users').then(r => r.json())
  .then(d => d.users.some(u => u.username === 'legacy.local'))`);
check('a browser-local account is pushed up to the database', legacyOnServer === true);

// (1) An Edit action on every row.
const editButtons = await pageA.eval(`[...document.querySelectorAll('button')]
  .filter(b => (b.textContent || '').trim() === 'Edit').length`);
check('every user row has an Edit action', editButtons > 0, `${editButtons} Edit buttons`);

// (2) The Add User modal stays open and keeps what was typed.
await pageA.clickText('button', '+ Add user');
await pageA.wait(600);
const modalOpen = await pageA.eval(`!!document.querySelector('[role=dialog]')`);
check('Add User modal opens', modalOpen);
await pageA.set('#localDisplayName', NEW_NAME);
await pageA.set('#localUsername', NEW_USERNAME);
// A click on the backdrop must NOT throw the form away.
await pageA.eval(`(() => {
  const dlg = document.querySelector('[role=dialog]');
  const overlay = dlg && dlg.parentElement;
  if (overlay) overlay.click();
})()`);
await pageA.wait(500);
const stillOpen = await pageA.eval(`!!document.querySelector('[role=dialog]')`);
const kept = await pageA.eval(`(document.querySelector('#localDisplayName') || {}).value || ''`);
check('modal survives a stray backdrop click', stillOpen);
check('typed data is preserved', kept === NEW_NAME, kept);

// Save — the required fields are complete.
await pageA.clickText('[role=dialog] button', 'Save');
await pageA.wait(2500);
const afterSave = await pageA.eval('document.body.innerText');
check('new user appears on the overview', afterSave.includes(NEW_NAME));

// The row must be editable — change the location (team).
const editBtnIdx = await pageA.eval(`(() => {
  const rows = [...document.querySelectorAll('tbody tr')];
  const row = rows.find(r => (r.textContent || '').includes(${JSON.stringify(NEW_NAME)}));
  if (!row) return -1;
  const btn = [...row.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'Edit');
  if (!btn) return -2;
  btn.click();
  return 1;
})()`);
check('the new row has an Edit button', editBtnIdx === 1, `result=${editBtnIdx}`);
await pageA.wait(800);
await pageA.set('#editTeam', NEW_TEAM);
await pageA.clickText('[role=dialog] button', 'Save changes');
await pageA.wait(2000);
const afterEdit = await pageA.eval('document.body.innerText');
check('the location change is reflected in the overview',
  afterEdit.includes(NEW_TEAM));

// (3) Create a task for the new user.
await pageA.goto(`${BASE}/tasks/new`);
await pageA.wait(2000);
await pageA.set('#title', TASK_TITLE);
await pageA.set('#description', 'assigned by the QA script');
const newUserId = await pageA.eval(`(() => {
  const sel = document.querySelector('#assigneeId');
  const opt = [...sel.options].find(o => (o.textContent || '').includes(${JSON.stringify(NEW_NAME)}));
  if (!opt) return -1;
  const proto = HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(sel, opt.value);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return Number(opt.value);
})()`);
check('the new user is selectable as an assignee', newUserId > 0, `id=${newUserId}`);
await pageA.wait(400);
await pageA.eval(`document.querySelector('button[type=submit]').click()`);
await pageA.wait(3500);
const taskPath = await pageA.eval('location.pathname');
const taskBanner = await pageA.eval('document.body.innerText');
check('the task is created and opens its detail page', /^\/tasks\/\d+/.test(taskPath), taskPath);
check('a success confirmation is shown', /Task assigned to/i.test(taskBanner));

// And it shows up in the admin's own task list.
await pageA.goto(`${BASE}/tasks`);
await pageA.wait(2500);
const listText = await pageA.eval('document.body.innerText');
check('the task appears in the task list', listText.includes(TASK_TITLE));

A.proc.kill();
try { rmSync(A.profile, { recursive: true, force: true }); } catch {}

// ──────────── Browser B: a completely different browser ────────────
const B = await launchChrome(9225);
const cdpB = await openCdp(B.port);
const pageB = await makePage(cdpB);
await pageB.goto(`${BASE}/login`);
await pageB.wait(2500);

console.log('\n── Browser B (a different Chrome — what a colleague sees) ──');
const loginText = await pageB.eval('document.body.innerText');
check('the new user is on the login picker', loginText.includes(NEW_NAME));
check('the browser-local account is on the login picker', loginText.includes('Legacy Local'));

// Sign in AS the new user.
const picked = await pageB.eval(`(() => {
  const row = [...document.querySelectorAll('[role=option]')]
    .find(r => (r.textContent || '').includes(${JSON.stringify(NEW_NAME)}));
  if (!row) return false;
  row.click();
  return true;
})()`);
check('the new user can be picked on the login page', picked);
await pageB.wait(600);
// The picker submits with its own button — "Sign in with HKU SSO" is a
// different one and would leave the app.
await pageB.eval(`(() => {
  const b = document.querySelector('.login-submit');
  if (!b) throw new Error('no login-submit button');
  b.click();
})()`);
await pageB.wait(3500);
const signedIn = await pageB.eval('document.body.innerText');
const signedPath = await pageB.eval('location.pathname');
check('the new user is signed in', /\/dashboard/.test(signedPath) && signedIn.includes(NEW_NAME),
  `${signedPath}`);

// The task assigned to them must be in their list.
await pageB.goto(`${BASE}/tasks`);
await pageB.wait(3000);
const bList = await pageB.eval('document.body.innerText');
check('the assigned task is in the assignee\'s list', bList.includes(TASK_TITLE));

B.proc.kill();
try { rmSync(B.profile, { recursive: true, force: true }); } catch {}

console.log('\npage errors:', errors.length ? errors : 'none');
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

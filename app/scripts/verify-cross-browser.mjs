// End-to-end check: leave + booking records survive a browser change.
//
//  Browser A = a real Chrome profile (user-data-dir A) with an EMPTY
//               localStorage — i.e. "a different browser" / "cache cleared".
//               Signs in as Calvin, files a leave through the UI.
//  Browser B = a second Chrome, a different user-data-dir entirely —
//               what a colleague on another machine sees. Signs in as
//               Michael and must see Calvin's leave plus the fixtures.
//
// Drives Chrome over raw CDP (Playwright's own CDP handshake does not
// complete against Chrome 157 on this host).
//
// Usage: node scripts/verify-cross-browser.mjs [baseUrl]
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
    this.sessions = new Map();   // sessionId -> Set of callbacks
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
      await new Promise(r => setTimeout(r, 3500));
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
  // Surface page errors.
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
  // ngrok serves an abuse interstitial to browsers; this header skips it.
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Network.setExtraHTTPHeaders', {
    headers: { 'ngrok-skip-browser-warning': 'true' }
  }, sessionId);
  return newPage(cdp, sessionId);
}

/** Seed the session into localStorage before the app's first script runs. */
const SEED = (id, name) => `localStorage.setItem('engg_intranet_session', JSON.stringify({
  userId: ${id}, username: ${JSON.stringify(name)}, displayName: ${JSON.stringify(name)},
  role: 'USER', team: 'Unassigned', title: 'Staff', source: 'LOCAL',
  loggedInAt: new Date().toISOString() }));`;

const NG = { headers: { 'ngrok-skip-browser-warning': 'true' } };

/** Pick a date at least a week out that the booking form will accept for
 *  `roomId` at `startTime`–`endTime`: not in the past, not a Hong Kong
 *  public holiday, and no booking already in that room at that time.
 *  The form refuses all three, so a probe has to avoid them or the
 *  script fails on its own leftovers. */
async function freeSlot(roomId, startTime, endTime) {
  const [hol, bk] = await Promise.all([
    fetch(`${BASE}/api/holidays`, NG).then(r => r.json()),
    fetch(`${BASE}/api/bookings?include=all`, NG).then(r => r.json())
  ]);
  const holidays = new Set((Array.isArray(hol) ? hol : []).map(h => h.date));
  const rows = (bk.records || []).filter(
    b => b.status !== 'CANCELLED' && Number(b.room_id) === Number(roomId)
  );
  for (let i = 7; i < 400; i++) {
    const d = new Date(Date.now() + i * 86400000).toISOString().slice(0, 10);
    if (holidays.has(d)) continue;
    const clash = rows.some(b =>
      b.date === d && !(endTime <= b.start_time || startTime >= b.end_time));
    if (!clash) return d;
  }
  throw new Error(`no free slot found for room ${roomId}`);
}

// ───────────────────────── Browser A: Calvin ─────────────────────────
const A = await launchChrome(9222);
const cdpA = await openCdp(A.port);
const pageA = await makePage(cdpA);
await pageA.goto(`${BASE}/login`);
await pageA.eval(SEED(22, 'Calvin.hung'));
await pageA.goto(`${BASE}/leave?scope=ALL`);
await pageA.wait(4000);
const aText = await pageA.eval('document.body.innerText');
console.log('── Browser A (Calvin — fresh profile, empty storage) ──');
console.log('url             :', await pageA.eval('location.pathname'));
console.log('renders rows    :', aText.length > 200);
console.log('shows fixtures  :', /Peter Lo|Grace Ng|Joanna Tsang/.test(aText));
console.log('shows Calvin    :', /Calvin/i.test(aText));


await pageA.goto(`${BASE}/leave/new`);
await pageA.wait(2000);
const MARK = 'probe-' + Date.now();
// The form refuses a leave that overlaps one the person already has, so
// the probe needs a date nobody is using. Read the records back and pick
// the first free day — otherwise a second run of this script fails on the
// duplicate it filed the first time.
const CALVIN_ID = 22;
const busy = await (await fetch(`${BASE}/api/leave`, {
  headers: { 'ngrok-skip-browser-warning': 'true' }
})).json().then(d => (d.records || [])
  .filter(r => Number(r.user_id) === CALVIN_ID && r.status !== 'CANCELLED')
  .map(r => [r.start_date, r.end_date]));
let future = '', future2 = '';
for (let i = 30; i < 900; i++) {
  const s = new Date(Date.now() + i * 86400000).toISOString().slice(0, 10);
  const e = new Date(Date.now() + (i + 1) * 86400000).toISOString().slice(0, 10);
  if (!busy.some(([bs, be]) => bs <= e && s <= be)) { future = s; future2 = e; break; }
}
if (!future) throw new Error('no free date found for the probe leave');
console.log('probe dates     :', future, '→', future2);
await pageA.eval(`(() => {
  const set = (id, v) => {
    const el = document.querySelector(id);
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype
      : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  set('#startDate', ${JSON.stringify(future)});
  set('#endDate', ${JSON.stringify(future2)});
  set('#type', 'STUDY');
  set('#note', ${JSON.stringify('cross-browser ' + MARK)});
})()`);
await pageA.wait(600);
await pageA.eval(`document.querySelector('button[type=submit]').click()`);
await pageA.wait(4500);
console.log('after submit    :', await pageA.eval('location.pathname'));
const aAfter = await pageA.eval('document.body.innerText');
const leavePath = await pageA.eval('location.pathname');
const leaveId = leavePath.startsWith('/leave/') ? leavePath.split('/').pop() : '';
console.log('record visible  :', aAfter.includes(MARK));
console.log('server id       :', leaveId);

// ── The same test for a BOOKING ────────────────────────────────────
// A booking is the second kind of record the user asked about: it used
// to be counted up by the browser, so two people filing at the same
// moment picked the same RB-XXXX and the second write overwrote the
// first. The server owns the ref now, so this probe also proves the
// ref is unique.
const BOOK_MARK = 'booking-probe-' + Date.now();
const BOOK_ROOM = 3;               // Conference Room
const BOOK_START = '09:00';        // inside the day grid's 08:00–19:00 window
const BOOK_END = '10:00';
const bookDate = await freeSlot(BOOK_ROOM, BOOK_START, BOOK_END);
console.log('\nprobe booking   :', BOOK_ROOM, bookDate, BOOK_START + '-' + BOOK_END);

await pageA.goto(`${BASE}/bookings/new`);
await pageA.wait(2000);
await pageA.set('#roomId', String(BOOK_ROOM));
await pageA.set('#date', bookDate);
await pageA.set('#startTime', BOOK_START);
await pageA.set('#endTime', BOOK_END);
await pageA.set('#purpose', BOOK_MARK);
await pageA.wait(400);
await pageA.eval(`document.querySelector('button[type=submit]').click()`);
await pageA.wait(4500);
const bookPath = await pageA.eval('location.pathname');
const bookBody = await pageA.eval('document.body.innerText');
const bookId = bookPath.startsWith('/bookings/') ? bookPath.split('/').pop() : '';
console.log('booking page    :', bookPath);
console.log('booking visible :', bookBody.includes(BOOK_MARK));
// The ref is what the server handed out (RB-1xxx), not a browser count.
const bookRef = (bookBody.match(/RB-\d{4}/) || [''])[0];
console.log('server ref      :', bookRef);
if (!bookId) throw new Error('Browser A did not reach a booking detail page');

// The "clear the cache" case: wipe this browser's storage entirely.
await pageA.eval('localStorage.clear()');
console.log('localStorage    : cleared');
A.proc.kill();
try { rmSync(A.profile, { recursive: true, force: true }); } catch {}

// ──────────── Browser B: a completely different browser ────────────
const B = await launchChrome(9223);
const cdpB = await openCdp(B.port);
const pageB = await makePage(cdpB);
await pageB.goto(`${BASE}/login`);
await pageB.eval(SEED(23, 'Michael.chow'));
await pageB.goto(`${BASE}/leave?scope=ALL`);
await pageB.wait(4000);
const bText = await pageB.eval('document.body.innerText');
console.log('\n── Browser B (Michael — separate Chrome, separate machine) ──');
console.log('url             :', await pageB.eval('location.pathname'));
console.log('sees Calvin rec :', /Calvin/i.test(bText));
if (!leaveId) throw new Error('Browser A did not reach a leave detail page');
await pageB.goto(`${BASE}/leave/${leaveId}`);
await pageB.wait(4000);
const bDetail = await pageB.eval('document.body.innerText');
console.log('opens Calvin rec:', bDetail.includes(MARK));
console.log('sees fixtures   :', /Peter Lo|Grace Ng|Joanna Tsang/.test(bText));

await pageB.goto(`${BASE}/bookings`);
await pageB.wait(4000);
const bBook = await pageB.eval('document.body.innerText');
console.log('bookings render :', bBook.length > 200);
console.log('sees bookings   :', /RB-00|Meeting Room/.test(bBook));

// The booking browser A filed before wiping its storage — it is only in
// the database now, so this is the "it survives a browser change" test.
// The list is opened on that day with team=ALL: the calendar filters by
// team, and the probe session carries a placeholder team.
await pageB.goto(`${BASE}/bookings?view=day&date=${bookDate}&team=ALL`);
await pageB.wait(3500);
const bBookDay = await pageB.eval('document.body.innerText');
console.log('sees A booking  :', bBookDay.includes(BOOK_MARK));
await pageB.goto(`${BASE}/bookings/${bookId}`);
await pageB.wait(3500);
const bBookDetail = await pageB.eval('document.body.innerText');
console.log('opens A booking :', bBookDetail.includes(BOOK_MARK));

// ── A second browser files a booking too ────────────────────────────
// The ref must come out different from the one browser A got, and both
// records must still be there. That is the collision case: the old code
// counted the ref up in the browser, so both browsers picked the same
// RB-XXXX and the second write silently replaced the first.
const BOOK2_MARK = 'booking-probe-2-' + Date.now();
const BOOK2_ROOM = 2;              // Meeting Room 2
const book2Date = await freeSlot(BOOK2_ROOM, '11:00', '12:00');
await pageB.goto(`${BASE}/bookings/new`);
await pageB.wait(2000);
await pageB.set('#roomId', String(BOOK2_ROOM));
await pageB.set('#date', book2Date);
await pageB.set('#startTime', '11:00');
await pageB.set('#endTime', '12:00');
await pageB.set('#purpose', BOOK2_MARK);
await pageB.wait(400);
await pageB.eval(`document.querySelector('button[type=submit]').click()`);
await pageB.wait(4500);
const book2Path = await pageB.eval('location.pathname');
const book2Body = await pageB.eval('document.body.innerText');
const book2Ref = (book2Body.match(/RB-\d{4}/) || [''])[0];
console.log('\nB booking page  :', book2Path);
console.log('B booking ref   :', book2Ref, '(A got', bookRef + ')');
console.log('refs differ     :', !!book2Ref && !!bookRef && book2Ref !== bookRef);

// Both records are still there — read them back through the API, which
// is what every browser does on boot.
const bothRows = await (await fetch(`${BASE}/api/bookings?include=all`, NG)).json()
  .then(d => (d.records || [])
    .filter(r => r.purpose === BOOK_MARK || r.purpose === BOOK2_MARK)
    .map(r => `${r.ref} ${r.purpose}`));
console.log('rows in the db  :', bothRows.length, bothRows.join(' | '));

// The probe rows are removed last — browser B has to open them first,
// which is the whole point of the check. Removing them here keeps a
// re-run from piling up records in the demo database.
const purgeStatus = await pageB.eval(`fetch('/api/leave', {
  method: 'DELETE', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    user_source: 'LOCAL', user_id: ${CALVIN_ID},
    start_date: ${JSON.stringify(future)}, type: 'STUDY', purge: true
  })
}).then(r => r.status)`);
console.log('leave cleaned   :', purgeStatus === 200 ? 'yes' : 'status ' + purgeStatus);
for (const ref of [bookRef, book2Ref]) {
  if (!ref) continue;
  const st = await pageB.eval(`fetch('/api/bookings/${ref}?purge=true', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purge: true })
  }).then(r => r.status)`);
  console.log('booking cleaned :', ref, st === 200 ? 'yes' : 'status ' + st);
}

B.proc.kill();
try { rmSync(B.profile, { recursive: true, force: true }); } catch {}
console.log('\nerrors:', errors.length ? errors : 'none');

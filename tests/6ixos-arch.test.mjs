// 6ixOS architectural-completion test suite (Phase 9 of the arch brief).
//
// Run from the repo root:
//     node tests/6ixos-arch.test.mjs
//
// Boots ../server.js itself on a test port (default 8979) with dummy Upstash
// env, then drives it with puppeteer-core + the locally cached Chrome.
// The OS script is IIFE-wrapped (no internals leak to the page), so every
// interaction goes through the real DOM — launcher clicks, taskbar buttons,
// window controls, dock, switcher — exactly as a user would drive it.
// ALL results are HEADLESS / SIMULATED — real-device verdicts (touch, iOS
// keyboard, safe areas on hardware) still belong to the site owner.
// Mobile batches use domcontentloaded + explicit waits (the networkidle2
// mobile-emulation pattern aborts in this sandbox — see 6ixos.test.mjs).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8979);
const BASE = 'http://localhost:' + PORT;

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  const dirs = fs.readdirSync(base).sort().reverse();
  for (const d of dirs) {
    const p = path.join(base, d, 'chrome-linux64', 'chrome');
    if (fs.existsSync(p)) return p;
  }
  throw new Error('cached Chrome not found under ' + base);
}

const areas = new Map();
let curArea = 'boot';
function area(name) { curArea = name; if (!areas.has(name)) areas.set(name, { pass: 0, fail: 0, fails: [] }); }
function ok(cond, label) {
  const a = areas.get(curArea);
  if (cond) { a.pass++; console.log('ok   [' + curArea + '] ' + label); }
  else { a.fail++; a.fails.push(label); console.log('FAIL [' + curArea + '] ' + label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitServer(tries = 180) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(BASE + '/auth/me'); if (r.status) return true; } catch (e) {}
    await sleep(500);
  }
  return false;
}

function powBits(hex) {
  let n = 0;
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const b = parseInt(hex.substr(i, 2), 16);
    if (b === 0) { n += 8; continue; }
    let m = 128; while (m && !(b & m)) { n++; m >>= 1; }
    break;
  }
  return n;
}
async function powSignup(user, pass) {
  const ch = await (await fetch(BASE + '/auth/challenge')).json();
  let n = 0;
  while (true) {
    const h = createHash('sha256').update(ch.c + ':' + n).digest('hex');
    if (powBits(h) >= ch.d) break;
    n++;
  }
  const r = await fetch(BASE + '/auth/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user, pass, pow: { c: ch.c, n }, hp: '' }),
  });
  const setCookie = r.headers.get('set-cookie') || '';
  const body = await r.json();
  const m = /six_sess=([a-f0-9]+)/.exec(setCookie);
  return { status: r.status, body, token: m ? m[1] : '' };
}

const env = {
  ...process.env,
  PORT: String(PORT),
  UPSTASH_REDIS_REST_URL: 'https://dummy.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'dummy',
  UPSTASH_CHAT_REST_URL: 'https://dummy.upstash.io',
  UPSTASH_CHAT_REST_TOKEN: 'dummy',
};
const srv = spawn('node', ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let srvLog = '';
srv.stdout.on('data', (d) => { srvLog += d; });
srv.stderr.on('data', (d) => { srvLog += d; });

let browser = null;
let exitCode = 0;
const IPHONE = { viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' };

async function desktopPage() {
  const p = await browser.newPage();
  await p.setViewport({ width: 1440, height: 900 });
  await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await p.waitForSelector('#osIcons .os-icon', { timeout: 40000 });
  await sleep(400);
  return p;
}
async function desktopPageWithCookie(token) {
  const p = await browser.newPage();
  await p.setViewport({ width: 1440, height: 900 });
  await p.setCookie({ name: 'six_sess', value: token, url: BASE + '/' });
  await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await p.waitForSelector('#osIcons .os-icon', { timeout: 40000 });
  await sleep(1000);
  return p;
}
async function mobilePage() {
  const p = await browser.newPage();
  await p.emulate(IPHONE);
  await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await p.waitForSelector('#osMGrid .os-mapp', { timeout: 40000 });
  await sleep(400);
  return p;
}
async function frameByUrl(page, frag, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const f = page.frames().find((fr) => fr !== page.mainFrame() && fr.url().includes(frag));
    if (f) {
      try { const t = await f.evaluate(() => document.title); if (t) return f; } catch (e) {}
    }
    await sleep(300);
  }
  return null;
}
/* ---- DOM drivers (the only way in: the OS exposes no globals) ---- */
async function uiOpenDesk(page, id) {
  await page.evaluate(() => {
    const l = document.getElementById('osLauncher');
    if (l.hidden) document.getElementById('osLaunchBtn').click();
  });
  await sleep(280);
  return page.evaluate((appId) => {
    const b = document.querySelector('#osLBody [data-app="' + appId + '"]');
    if (!b) return false;
    b.click();
    return true;
  }, id);
}
async function uiCloseDesk(page, id) {
  await page.evaluate((appId) => {
    const w = document.querySelector('.os-win[data-win="' + appId + '"] [data-wact="close"]');
    if (w) { w.click(); return; }
    const f = document.querySelector('.os-fs[data-fs="' + appId + '"] [data-fact="close"]');
    if (f) f.click();
  }, id);
  await sleep(120);
}
async function uiOpenMob(page, id) {
  return page.evaluate((appId) => {
    const b = document.querySelector('#osMGrid [data-app="' + appId + '"]');
    if (!b) return false;
    b.click();
    return true;
  }, id);
}
async function uiHomeMob(page) {
  await page.evaluate(() => {
    const sheet = document.getElementById('osSheet');
    if (sheet.classList.contains('open')) { document.getElementById('osSheetX').click(); return; }
    document.getElementById('osMHomeBtn').click();
  });
  await sleep(200);
}

try {
  area('boot');
  ok(await waitServer(), 'stage server boots on port ' + PORT);
  await sleep(5000);
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1440,900'],
    defaultViewport: { width: 1440, height: 900 },
  });

  /* registry from the served HTML (same extraction as the fix suite) */
  const osHtml = await (await fetch(BASE + '/')).text();
  const regMatch = /var OS_APPS = (\[[\s\S]*?\]);/.exec(osHtml);
  const PStub = new Proxy({}, { get: (t, k) => String(k) });
  const OS_APPS = regMatch ? Function('P', 'return (' + regMatch[1] + ')')(PStub) : [];
  ok(OS_APPS.length === 69, 'registry has 69 apps (got ' + OS_APPS.length + ')');

  /* ================= desktop: open EVERY registered app ================= */
  area('desk-open-all');
  const page = await desktopPage();
  for (const a of OS_APPS) {
    if (a.perm) {
      await page.evaluate(() => { const l = document.getElementById('osLauncher'); if (l.hidden) document.getElementById('osLaunchBtn').click(); });
      await sleep(250);
      const absent = await page.evaluate((id) => !document.querySelector('#osLBody [data-app="' + id + '"]'), a.id);
      ok(absent, 'signed-out visitor does not see role-gated app ' + a.id + ' in the launcher');
      await page.evaluate(() => { const l = document.getElementById('osLauncher'); if (!l.hidden) document.getElementById('osLaunchBtn').click(); });
      await sleep(150);
      continue;
    }
    const clicked = await uiOpenDesk(page, a.id);
    ok(clicked, a.id + ' is reachable from the launcher');
    await sleep(200);
    const probe = await page.evaluate((id) => {
      const fs = document.querySelector('.os-fs[data-fs="' + id + '"]');
      const win = document.querySelector('.os-win[data-win="' + id + '"]');
      if (fs) return { kind: 'fs', open: fs.classList.contains('open'), src: (fs.querySelector('iframe') || {}).src || '' };
      if (win) return { kind: 'win', open: true, src: win.querySelector('iframe') ? win.querySelector('iframe').src : 'native' };
      return { kind: 'none', open: false, src: '' };
    }, a.id);
    const wantKind = a.win === 'full' ? 'fs' : 'win';
    ok(probe.kind === wantKind && probe.open, a.id + ' opens as ' + wantKind + ' inside the OS (got ' + probe.kind + ')');
    if (a.route) ok(probe.src.includes(a.route), a.id + ' frame loads its real route ' + a.route);
    ok(page.url() === (a.win === 'full' && a.route ? BASE + a.route : BASE + '/'), a.id + ' stays inside the OS (URL reflects the open app: ' + page.url() + ')');
    await uiCloseDesk(page, a.id);
  }

  /* ================= desktop: multitasking ================= */
  area('desk-multitask');
  await uiOpenDesk(page, 'games');
  await sleep(250);
  let st = await page.evaluate(() => ({ fsOpen: document.querySelector('.os-fs[data-fs="games"]').classList.contains('open') }));
  ok(st.fsOpen, 'games full-screen app opens in the OS frame');
  await uiOpenDesk(page, 'tools');
  await uiOpenDesk(page, 'calculator');
  await sleep(250);
  st = await page.evaluate(() => ({
    tools: !!document.querySelector('.os-win[data-win="tools"]'),
    calc: !!document.querySelector('.os-win[data-win="calculator"]'),
    fsStillThere: !!document.querySelector('.os-fs[data-fs="games"]'),
    fsHidden: !document.querySelector('.os-fs[data-fs="games"]').classList.contains('open'),
    pinnedMarked: document.querySelector('[data-taskapp="games"]').classList.contains('open'),
  }));
  ok(st.tools && st.calc, 'two windowed apps run alongside the full-screen app');
  ok(st.fsStillThere && st.fsHidden, 'opening a window returns to the desktop; the full-screen app keeps running');
  ok(st.pinnedMarked, 'taskbar marks the running full-screen app on its pinned button');
  await page.evaluate(() => { document.querySelector('.os-win[data-win="tools"] [data-wact="min"]').click(); });
  await sleep(180);
  st = await page.evaluate(() => { const w = document.querySelector('.os-win[data-win="tools"]'); return { min: w.classList.contains('min') || w.style.display === 'none' }; });
  ok(st.min, 'windowed app minimizes');
  await page.evaluate(() => { const b = document.querySelector('[data-taskapp="tools"], [data-taskopen="tools"]'); if (b) b.click(); });
  await sleep(180);
  st = await page.evaluate(() => { const w = document.querySelector('.os-win[data-win="tools"]'); return { restored: !(w.classList.contains('min') || w.style.display === 'none') }; });
  ok(st.restored, 'taskbar tap restores the minimized app');
  await page.evaluate(() => { document.querySelector('[data-taskapp="games"]').click(); });
  await sleep(200);
  st = await page.evaluate(() => ({ fsOpen: document.querySelector('.os-fs[data-fs="games"]').classList.contains('open') }));
  ok(st.fsOpen, 'taskbar tap switches back to the running full-screen app');
  await page.evaluate(() => { document.querySelector('.os-fs[data-fs="games"] [data-fact="desk"]').click(); });
  await sleep(250);
  st = await page.evaluate(() => ({
    fsHidden: !document.querySelector('.os-fs[data-fs="games"]').classList.contains('open'),
    stillThere: !!document.querySelector('.os-fs[data-fs="games"]'),
  }));
  ok(st.fsHidden && st.stillThere, 'return-to-desktop hides the full-screen app without closing it');
  await uiCloseDesk(page, 'games');
  await uiCloseDesk(page, 'tools');
  await uiCloseDesk(page, 'calculator');
  st = await page.evaluate(() => ({
    gone: !document.querySelector('.os-fs[data-fs="games"]') && !document.querySelector('.os-win[data-win="tools"]'),
    pinnedClean: !document.querySelector('[data-taskapp="games"]').classList.contains('open'),
  }));
  ok(st.gone && st.pinnedClean, 'closing apps removes them and clears taskbar running marks');

  /* ================= desktop: navigation model ================= */
  area('desk-nav');
  const pageNav = await desktopPage();
  await pageNav.evaluate(() => { const l = document.getElementById('osLauncher'); if (l.hidden) document.getElementById('osLaunchBtn').click(); });
  await sleep(300);
  const histBefore = await pageNav.evaluate(() => history.length);
  await pageNav.evaluate(() => { const b = document.querySelector('#osLBody [data-app="chat"]'); if (b) b.click(); });
  await sleep(250);
  const histAfter = await pageNav.evaluate(() => history.length);
  ok(histAfter - histBefore === 1, 'opening a hosted app adds exactly one history entry (+' + (histAfter - histBefore) + ')');
  ok(pageNav.url() === BASE + '/chat', 'URL reflects the open app while it is hosted in the shell');
  await pageNav.goBack();
  await sleep(450);
  st = await pageNav.evaluate(() => ({ launcherOpen: !document.getElementById('osLauncher').hidden }));
  ok(st.launcherOpen, 'first Back unwinds to the open panel (the launcher it was opened from)');
  await pageNav.goBack();
  await sleep(450);
  st = await pageNav.evaluate(() => { const f = document.querySelector('.os-fs[data-fs="chat"]'); return { fsOpen: !!f && f.classList.contains('open'), launcherOpen: !document.getElementById('osLauncher').hidden }; });
  ok(!st.fsOpen && !st.launcherOpen, 'second Back exits the hosted app to the desktop');
  await uiOpenDesk(pageNav, 'movies');
  await sleep(250);
  // the URL now carries the app, so the reload re-serves the shell booted
  // at /movies with the app frame loading alongside; slow app subresources
  // can hold the lifecycle wait in this sandbox, so poll for the restored
  // state (the thing actually being asserted) instead of the load event.
  await pageNav.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await pageNav.waitForSelector('#osIcons .os-icon', { timeout: 40000 });
  for (let ri = 0; ri < 24; ri++) {
    const rr = await pageNav.evaluate(() => { const f = document.querySelector('.os-fs[data-fs="movies"]'); return !!f && f.classList.contains('open'); }).catch(() => false);
    if (rr) break;
    await sleep(500);
  }
  await sleep(300);
  st = await pageNav.evaluate(() => { const f = document.querySelector('.os-fs[data-fs="movies"]'); return { restored: !!f && f.classList.contains('open') }; });
  ok(st.restored, 'refresh inside an app restores the shell with that app reopened');
  await uiCloseDesk(pageNav, 'movies');
  st = await pageNav.evaluate(() => localStorage.getItem('sixos_open'));
  ok(st === null, 'closing the app clears the persisted open-app record');
  const direct = await pageNav.goto(BASE + '/gs', { waitUntil: 'domcontentloaded' });
  ok(direct.status() === 200, 'direct app route loads (200)');
  await sleep(900);
  const directOs = await pageNav.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="games"]');
    const ifr = f ? f.querySelector('iframe') : null;
    return {
      shell: !!document.getElementById('osFsHost'),
      boot: String(window.__OS_BOOT || ''),
      fsOpen: !!f && f.classList.contains('open'),
      frameSrc: ifr ? ifr.getAttribute('src') : '',
      homeMarkup: !!document.querySelector('.dash-welcome'),
    };
  });
  ok(directOs.shell && directOs.boot === '/gs', 'direct /gs serves the OS shell with boot state for /gs');
  ok(directOs.fsOpen && directOs.frameSrc === '/gs', 'direct /gs opens the Games app full-screen with the real route in its frame');
  ok(pageNav.url() === BASE + '/gs', 'direct /gs keeps the real URL in the address bar');
  ok(!directOs.homeMarkup, 'direct /gs renders no old-homepage markup');
  await pageNav.close();
  await page.close();

  /* ================= desktop: launcher keyboard navigation ================= */
  area('desk-search-kb');
  const page2 = await desktopPage();
  await page2.evaluate(() => document.getElementById('osLaunchBtn').click());
  await sleep(450);
  await page2.keyboard.press('ArrowDown');
  await sleep(150);
  const focus1 = await page2.evaluate(() => { const el = document.activeElement; return el ? el.getAttribute('data-app') : null; });
  ok(!!focus1, 'arrow key moves focus into launcher results (focused ' + focus1 + ')');
  await page2.keyboard.press('Enter');
  await sleep(400);
  const opened = await page2.evaluate((id) => !!document.querySelector('[data-win="' + id + '"],[data-fs="' + id + '"]'), focus1);
  ok(opened, 'Enter opens the focused app (' + focus1 + ')');
  if (focus1) await uiCloseDesk(page2, focus1);

  /* ================= desktop: App Manager ================= */
  area('desk-appmgr');
  await uiOpenDesk(page2, 'tools');
  await uiOpenDesk(page2, 'appmgr');
  await sleep(500);
  const am = await page2.evaluate(() => {
    const w = document.querySelector('.os-win[data-win="appmgr"]');
    if (!w) return null;
    return { rows: w.querySelectorAll('.os-amrow').length, hasAll: w.textContent.includes('All apps'), hasRunning: w.textContent.includes('Running'), hasPinned: w.textContent.includes('Pinned') };
  });
  ok(!!am, 'App Manager opens as a native OS window');
  ok(!!am && am.rows >= 50, 'App Manager lists the registry with descriptions (' + (am ? am.rows : 0) + ' rows)');
  ok(!!am && am.hasAll && am.hasRunning && am.hasPinned, 'App Manager has Running / Pinned / All apps sections');
  const pinRes = await page2.evaluate(() => {
    const w = document.querySelector('.os-win[data-win="appmgr"]');
    const rows = Array.from(w.querySelectorAll('.os-amrow'));
    const row = rows.find((r) => r.querySelector('b') && r.querySelector('b').textContent === 'Timer');
    if (!row) return 'no-row';
    const btn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === 'Pin');
    if (!btn) return 'no-pin-btn';
    btn.click();
    return 'clicked';
  });
  ok(pinRes === 'clicked', 'App Manager offers Pin on an unpinned app');
  await sleep(300);
  st = await page2.evaluate(() => ({
    taskBtn: !!document.querySelector('[data-taskapp="timer"]'),
    prefs: (JSON.parse(localStorage.getItem('sixos_prefs') || '{}').pins || []).includes('timer'),
  }));
  ok(st.taskBtn && st.prefs, 'pinning persists to sixos_prefs and adds the taskbar button');
  await uiCloseDesk(page2, 'appmgr');
  await uiCloseDesk(page2, 'tools');

  /* ================= desktop: Files ================= */
  area('desk-files');
  await uiOpenDesk(page2, 'files');
  // the Files panel paints its account state after its fetch resolves;
  // poll for the painted window instead of racing a fixed wait.
  let fx = null;
  for (let fi = 0; fi < 20; fi++) {
    fx = await page2.evaluate(() => {
      const w = document.querySelector('.os-win[data-win="files"]');
      return w ? { text: w.textContent } : null;
    });
    if (fx && fx.text.includes('Sign in')) break;
    await sleep(500);
  }
  ok(!!fx, 'Files opens as a native OS window');
  ok(!!fx && fx.text.includes('Sign in to see the sites'), 'signed-out Files shows the honest sign-in state (no fake files)');
  ok(!!fx && fx.text.includes('Browser storage') && fx.text.includes('NOT files on the server'), 'browser storage is shown separately and labeled as device-local');
  ok(!!fx && fx.text.includes('sixos_prefs'), 'browser storage inventory lists real localStorage keys');
  await uiCloseDesk(page2, 'files');
  await page2.close();

  /* ================= framed chat: anonymous ================= */
  area('chat-auth');
  const pageAnon = await desktopPage();
  await uiOpenDesk(pageAnon, 'chat');
  const fAnon = await frameByUrl(pageAnon, '/chat');
  ok(!!fAnon, 'chat frame loads for a signed-out visitor');
  if (fAnon) {
    const t = await fAnon.evaluate(() => document.title);
    ok(t === 'account — 6ix', 'signed-out framed chat shows the account wall (got "' + t + '")');
  }
  await pageAnon.close();

  /* ================= security: role gating ================= */
  area('security');
  const userSu = await powSignup('arch_user', 'test-pass-123');
  ok(userSu.body && userSu.body.ok === true, 'plain user signup succeeds');
  const ownerSu = await powSignup('deion', 'test-pass-123');
  ok(ownerSu.body && ownerSu.body.ok === true, 'owner-named signup succeeds on the test server');
  const anonState = await (await fetch(BASE + '/api/admin/state')).json();
  ok(anonState && anonState.role !== 'owner' && !anonState.admin, 'anonymous /api/admin/state is not admin');
  const userState = await (await fetch(BASE + '/api/admin/state', { headers: { cookie: 'six_sess=' + userSu.token } })).json();
  ok(userState && userState.role === 'user', 'plain user role is "user" (got ' + (userState && userState.role) + ')');
  const ownerState = await (await fetch(BASE + '/api/admin/state', { headers: { cookie: 'six_sess=' + ownerSu.token } })).json();
  ok(ownerState && ownerState.role === 'owner', 'deion role is "owner" (code-anchored)');
  const forgeAttempt = await (await fetch(BASE + '/api/admin/role/set', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: 'six_sess=' + userSu.token },
    body: JSON.stringify({ user: 'arch_user', role: 'moderator' }),
  })).json();
  ok(forgeAttempt && forgeAttempt.ok === false, 'plain user cannot promote themselves (server gate holds)');

  const pageUser = await desktopPageWithCookie(userSu.token);
  await pageUser.evaluate(() => { const l = document.getElementById('osLauncher'); if (l.hidden) document.getElementById('osLaunchBtn').click(); });
  await sleep(400);
  let vis = await pageUser.evaluate(() => ({
    admin: !!document.querySelector('#osLBody [data-app="admin"]'),
    mod: !!document.querySelector('#osLBody [data-app="mod"]'),
  }));
  ok(!vis.admin && !vis.mod, 'plain user sees neither Owner nor Mod dashboard in the OS');
  await uiOpenDesk(pageUser, 'chat');
  const fUser = await frameByUrl(pageUser, '/chat');
  ok(!!fUser, 'chat frame loads for the signed-in user');
  if (fUser) {
    const t = await fUser.evaluate(() => document.title);
    ok(t !== 'account — 6ix', 'signed-in framed chat shows the real chat UI, not the account wall (got "' + t + '")');
  }
  await pageUser.close();

  const pageOwner = await desktopPageWithCookie(ownerSu.token);
  await pageOwner.evaluate(() => { const l = document.getElementById('osLauncher'); if (l.hidden) document.getElementById('osLaunchBtn').click(); });
  await sleep(400);
  vis = await pageOwner.evaluate(() => ({
    admin: !!document.querySelector('#osLBody [data-app="admin"]'),
    mod: !!document.querySelector('#osLBody [data-app="mod"]'),
  }));
  ok(vis.admin && vis.mod, 'owner sees both Owner and Mod dashboards in the OS');
  await uiOpenDesk(pageOwner, 'admin');
  await sleep(300);
  st = await pageOwner.evaluate(() => { const f = document.querySelector('.os-fs[data-fs="admin"]'); return { hosted: !!f && f.classList.contains('open') }; });
  ok(st.hosted, 'Owner dashboard opens inside the OS full-screen frame');
  const fAdmin = await frameByUrl(pageOwner, '/admin');
  ok(!!fAdmin, 'admin frame loads');
  if (fAdmin) {
    const t = await fAdmin.evaluate(() => document.title);
    ok(t !== 'account — 6ix', 'owner framed /admin is the real dashboard, not the account wall (got "' + t + '")');
  }
  await pageOwner.close();

  const promote = await (await fetch(BASE + '/api/admin/role/set', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: 'six_sess=' + ownerSu.token },
    body: JSON.stringify({ user: 'arch_user', role: 'moderator' }),
  })).json();
  ok(promote && promote.ok === true, 'owner promotes the user to moderator');
  const pageMod = await desktopPageWithCookie(userSu.token);
  await pageMod.evaluate(() => { const l = document.getElementById('osLauncher'); if (l.hidden) document.getElementById('osLaunchBtn').click(); });
  await sleep(400);
  vis = await pageMod.evaluate(() => ({
    admin: !!document.querySelector('#osLBody [data-app="admin"]'),
    mod: !!document.querySelector('#osLBody [data-app="mod"]'),
  }));
  ok(vis.mod && !vis.admin, 'moderator sees the Mod dashboard but not the Owner dashboard');
  await pageMod.close();

  /* ================= mobile batch 1: open every app in-shell ================= */
  area('mob-open-all');
  const mp = await mobilePage();
  const mreg = OS_APPS.filter((a) => a.mob && !a.perm);
  ok(mreg.length >= 40, 'mobile home lists the mobile app set (' + mreg.length + ' apps)');
  for (const a of mreg) {
    const clicked = await uiOpenMob(mp, a.id);
    ok(clicked, a.id + ' is on the mobile home screen');
    await sleep(190);
    const probe = await mp.evaluate((id) => {
      const host = document.getElementById('osMHost');
      const view = document.querySelector('.os-mview[data-mview="' + id + '"]');
      const sheet = document.getElementById('osSheet');
      return {
        hostOpen: host.classList.contains('open'),
        viewOn: !!view && view.classList.contains('on'),
        sheetOpen: sheet.classList.contains('open'),
        url: location.pathname,
      };
    }, a.id);
    if (a.win === 'panel') ok(probe.sheetOpen, a.id + ' opens as a native sheet on mobile');
    else {
      ok(probe.hostOpen && probe.viewOn, a.id + ' opens inside the mobile shell');
      ok(probe.url === a.route, a.id + ' keeps the OS in control (URL reflects the open app: ' + probe.url + ')');
    }
    await uiHomeMob(mp);
    const closed = await mp.evaluate(() => !document.getElementById('osMHost').classList.contains('open') && !document.getElementById('osSheet').classList.contains('open'));
    ok(closed, a.id + ' returns home cleanly');
  }
  await mp.close();

  /* ================= mobile batch 2: state preservation + switcher ================= */
  area('mob-state');
  const mp2 = await mobilePage();
  await uiOpenMob(mp2, 'notes');
  await sleep(300);
  const fNotes = await frameByUrl(mp2, '/notes');
  ok(!!fNotes, 'notes app frame loads on mobile');
  let typed = false;
  if (fNotes) {
    typed = await fNotes.evaluate(() => {
      const ta = document.querySelector('textarea') || document.querySelector('input[type="text"]');
      if (!ta) return false;
      ta.focus();
      ta.value = 'hello-os-state';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    });
  }
  ok(typed, 'typed into the hosted notes app');
  await mp2.evaluate(() => {
    const ifr = document.querySelector('.os-mview[data-mview="notes"] iframe');
    if (ifr) ifr.setAttribute('data-tag', 'same-frame');
  });
  await uiOpenMob(mp2, 'timer');
  await sleep(300);
  let sw = await mp2.evaluate(() => ({
    notesAlive: !!document.querySelector('.os-mview[data-mview="notes"]'),
    notesOff: !document.querySelector('.os-mview[data-mview="notes"]').classList.contains('on'),
    timerOn: (document.querySelector('.os-mview[data-mview="timer"]') || { classList: { contains: () => false } }).classList.contains('on'),
  }));
  ok(sw.notesAlive && sw.notesOff && sw.timerOn, 'switching apps keeps the first app alive in the background');
  await mp2.evaluate(() => document.getElementById('osMSwitchBtn').click());
  await sleep(300);
  sw = await mp2.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.os-mcard'));
    return { open: document.getElementById('osMSwitch').classList.contains('open'), running: cards.filter((c) => c.textContent.includes('Running')).length };
  });
  ok(sw.open && sw.running >= 2, 'app switcher lists the running apps (' + sw.running + ' running)');
  await mp2.evaluate(() => { const c = document.querySelector('.os-mcard[data-app="notes"]'); if (c) c.click(); });
  await sleep(300);
  const fNotes2 = await frameByUrl(mp2, '/notes');
  let preserved = false;
  if (fNotes2) {
    preserved = await fNotes2.evaluate(() => {
      const ta = document.querySelector('textarea') || document.querySelector('input[type="text"]');
      return !!ta && ta.value === 'hello-os-state';
    });
  }
  const sameFrame = await mp2.evaluate(() => { const ifr = document.querySelector('.os-mview[data-mview="notes"] iframe'); return !!ifr && ifr.getAttribute('data-tag') === 'same-frame'; });
  ok(preserved && sameFrame, 'switching back restores the same hosted view with its state intact');
  await mp2.evaluate(() => document.getElementById('osMSwitchBtn').click());
  await sleep(250);
  await mp2.evaluate(() => {
    const card = document.querySelector('.os-mcard[data-app="timer"]');
    const x = card ? card.querySelector('.cx') : null;
    if (x) x.click();
  });
  await sleep(250);
  sw = await mp2.evaluate(() => ({ timerGone: !document.querySelector('.os-mview[data-mview="timer"]') }));
  ok(sw.timerGone, 'switcher close button unloads a running app');
  await mp2.close();

  /* ================= mobile batch 3: dock, back, layout ================= */
  area('mob-nav-layout');
  const mp3 = await mobilePage();
  await mp3.evaluate(() => { const b = document.querySelector('#osMDock [data-dock="chat"]'); if (b) b.click(); });
  await sleep(300);
  let lay = await mp3.evaluate(() => ({
    hostOpen: document.getElementById('osMHost').classList.contains('open'),
    url: location.pathname,
    barName: document.getElementById('osMBarName').textContent,
  }));
  ok(lay.hostOpen && lay.url === '/chat', 'dock tap opens the app inside the shell (URL reflects it)');
  ok(lay.barName === 'Chat', 'host bar names the running app');
  await mp3.goBack();
  await sleep(450);
  lay = await mp3.evaluate(() => ({ hostOpen: document.getElementById('osMHost').classList.contains('open') }));
  ok(!lay.hostOpen, 'browser Back exits the hosted app to the home screen');
  await uiOpenMob(mp3, 'calculator');
  await sleep(300);
  lay = await mp3.evaluate(() => {
    const r = document.getElementById('osMHomeBtn').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      btnH: r.height,
      hostOpen: document.getElementById('osMHost').classList.contains('open'),
    };
  });
  ok(lay.hostOpen && lay.overflow, 'no horizontal overflow with an app hosted');
  ok(lay.btnH >= 40, 'host controls meet touch-target size (' + Math.round(lay.btnH) + 'px)');
  await mp3.evaluate(() => { document.getElementById('osMHomeBtn').click(); });
  await sleep(250);
  lay = await mp3.evaluate(() => ({ hostOpen: document.getElementById('osMHost').classList.contains('open'), gridThere: !!document.querySelector('#osMGrid .os-mapp') }));
  ok(!lay.hostOpen && lay.gridThere, 'home control returns to the home screen (which stayed mounted)');
  await mp3.close();
} catch (e) {
  exitCode = 1;
  console.log('SUITE ERROR ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n') : e));
} finally {
  let totalPass = 0, totalFail = 0;
  console.log('\n================ 6ixOS ARCH SUITE ================');
  for (const [name, a] of areas) {
    console.log(name.padEnd(18) + ' ' + a.pass + ' pass ' + a.fail + ' fail');
    totalPass += a.pass; totalFail += a.fail;
  }
  console.log('TOTAL ' + totalPass + ' pass ' + totalFail + ' fail');
  if (totalFail) exitCode = 1;
  try { if (browser) await browser.close(); } catch (e) {}
  try { srv.kill('SIGKILL'); } catch (e) {}
  process.exit(exitCode);
}

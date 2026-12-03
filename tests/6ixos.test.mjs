// 6ixOS corrective-fix test suite (v606 audit follow-up).
//
// Run from the repo root:
//     node tests/6ixos.test.mjs
//
// Boots ../server.js itself on a test port with dummy Upstash env, then drives
// it with puppeteer-core + the locally cached Chrome (no new dependencies).
// All browser results are HEADLESS / SIMULATED — real-device verdicts (touch,
// iOS keyboard, real two-finger drags) still belong to the site owner.
//
// Env overrides: PORT (default 8977), CHROME_PATH.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8977);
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

/* ---------------- tiny harness ---------------- */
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

/* ---------------- PoW signup (same scheme as /signup page) ---------------- */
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
  return { status: r.status, body, setCookie };
}

/* ---------------- boot ---------------- */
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
try {
  area('boot');
  ok(await waitServer(), 'stage server boots on port ' + PORT);
  await sleep(6000); // let store-hydrate retries settle so page loads are not starved
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1440,900'],
    defaultViewport: { width: 1440, height: 900 },
  });

  /* ================= routes spot regression ================= */
  area('routes');
  for (const route of ['/', '/gs', '/chat', '/login', '/explore', '/privacy', '/api/games']) {
    const r = await fetch(BASE + route, { redirect: 'manual' });
    ok(r.status === 200, route + ' -> 200 (got ' + r.status + ')');
    await r.arrayBuffer();
  }
  const homeR = await fetch(BASE + '/home', { redirect: 'manual' });
  ok(homeR.status === 302 && homeR.headers.get('location') === '/', '/home resolves to the OS home (302 -> /), got ' + homeR.status);
  await homeR.arrayBuffer();

  /* ================= /auth/me verification ================= */
  area('auth-me');
  const anon = await (await fetch(BASE + '/auth/me')).json();
  ok(anon && anon.user === null, 'anonymous /auth/me -> {user:null}');
  const bogus = await (await fetch(BASE + '/auth/me', { headers: { cookie: 'six_sess=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' } })).json();
  ok(bogus && bogus.user === null, 'invalid session cookie /auth/me -> {user:null}');
  const su = await powSignup('osfix_tester', 'test-pass-123');
  ok(su.body && su.body.ok === true && su.body.user === 'osfix_tester', 'real PoW signup succeeds (' + JSON.stringify(su.body).slice(0, 80) + ')');
  const m = /six_sess=([a-f0-9]+)/.exec(su.setCookie);
  ok(!!m, 'signup sets a six_sess cookie');
  const sessToken = m ? m[1] : '';
  const authed = await (await fetch(BASE + '/auth/me', { headers: { cookie: 'six_sess=' + sessToken } })).json();
  ok(authed && authed.user === 'osfix_tester', 'authenticated /auth/me -> {user:"osfix_tester"}');

  /* ================= registry integrity ================= */
  area('registry');
  const osHtml = await (await fetch(BASE + '/')).text();
  const regMatch = /var OS_APPS = (\[[\s\S]*?\]);/.exec(osHtml);
  ok(!!regMatch, 'OS_APPS registry present in served /');
  const PStub = new Proxy({}, { get: (t, k) => String(k) });
  const OS_APPS = regMatch ? Function('P', 'return (' + regMatch[1] + ')')(PStub) : [];
  ok(OS_APPS.length === 69, 'registry has 69 apps (got ' + OS_APPS.length + ')');
  const ids = new Set();
  let dup = false, badFlags = [];
  for (const a of OS_APPS) {
    if (ids.has(a.id)) dup = true;
    ids.add(a.id);
    if (!a.name || !a.icon || (a.win !== 'panel' && !a.route)) badFlags.push(a.id + ':missing-field');
    if (a.win !== 'win' && a.win !== 'full' && a.win !== 'panel') badFlags.push(a.id + ':win');
  }
  ok(!dup, 'registry ids unique');
  ok(badFlags.length === 0, 'placement flags sane' + (badFlags.length ? ' (' + badFlags.join(', ') + ')' : ''));
  const frameBlocked = [];
  for (const a of OS_APPS) {
    if (!a.route) continue;
    const r = await fetch(BASE + a.route, { redirect: 'manual' });
    const xfo = r.headers.get('x-frame-options');
    const csp = r.headers.get('content-security-policy') || '';
    if (r.status === 404) frameBlocked.push(a.id + ':404');
    if (xfo) frameBlocked.push(a.id + ':xfo=' + xfo);
    if (/frame-ancestors[^;]*'none'/i.test(csp) || /frame-ancestors[^;]*'self'/i.test(csp)) frameBlocked.push(a.id + ':csp-frame-ancestors');
    await r.arrayBuffer();
  }
  ok(frameBlocked.length === 0, 'all routed apps non-404 with no frame-blocking headers' + (frameBlocked.length ? ' (' + frameBlocked.join(', ') + ')' : ''));

  /* ================= desktop page: registry render + framed loads ================= */
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 160)));
  await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 45000 });
  await page.waitForSelector('#osIcons .os-icon', { timeout: 40000 });
  area('registry');
  await page.click('#osLaunchBtn');
  await sleep(500);
  const launcherCount = await page.evaluate(() => new Set(Array.from(document.querySelectorAll('#osLBody .os-lapp')).map((b) => b.getAttribute('data-app'))).size);
  ok(launcherCount === 67, 'launcher renders all 67 apps visible to a signed-out visitor (owner/mod dashboards are role-gated; got ' + launcherCount + ' unique)');
  const noSvg = await page.evaluate(() => {
    let bad = 0;
    document.querySelectorAll('#osLBody .os-lapp').forEach((b) => { if (!b.querySelector('svg')) bad++; });
    return bad;
  });
  await page.click('#osLaunchBtn');
  await sleep(300);
  ok(noSvg === 0, 'every launcher icon renders an SVG');
  area('framed-load');
  const winApps = OS_APPS.filter((a) => a.win === 'win');
  for (const a of winApps) {
    const loaded = await page.evaluate(async (route) => {
      const f = document.createElement('iframe');
      f.setAttribute('data-frametest', '1');
      f.style.cssText = 'width:400px;height:300px;position:fixed;left:0;top:0;opacity:0.01';
      document.body.appendChild(f);
      const done = new Promise((res) => { f.onload = () => res(true); setTimeout(() => res(false), 20000); });
      f.src = route;
      const fired = await done;
      let pathname = '';
      try { pathname = f.contentWindow.location.pathname; } catch (e) {}
      f.remove();
      return fired && pathname === new URL(route, location.origin).pathname;
    }, a.route);
    ok(loaded, 'window app ' + a.id + ' (' + a.route + ') loads inside an iframe');
  }


  /* ================= prefs adversarial ================= */
  area('prefs');
  const prefsCases = [
    ['garbage JSON', 'sixos_prefs', '{{{not json'],
    ['wrong type: number', 'sixos_prefs', '42'],
    ['wrong type: array', 'sixos_prefs', '[1,2,3]'],
    ['unknown values everywhere', 'sixos_prefs', JSON.stringify({ theme: 'bogus', wallpaper: 'nope', accent: 'red', motion: 'yes', welcome: [], showIcons: 'x', clock24: 'banana', taskAlign: 'right', dock: ['bogus', 'chat', 'chat', 'games', 'music', 'proxy', 'ai', 'tools'], notifBanner: {}, notifFeed: 'x' })],
    ['legacy: only theme', 'sixos_prefs', JSON.stringify({ theme: 'light' })],
    ['legacy: clockFormat 24', 'sixos_prefs', JSON.stringify({ clockFormat: 24 })],
    ['corrupt notif lists', 'sixos_notif_read', '{"x":1}'],
  ];
  for (const [label, key, val] of prefsCases) {
    const p2 = await browser.newPage();
    const errs = [];
    p2.on('pageerror', (e) => errs.push(String(e).slice(0, 120)));
    await p2.evaluateOnNewDocument((k, v) => { try { localStorage.setItem(k, v); } catch (e) {} }, key, val);
    await p2.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 45000 });
    const state = await p2.evaluate(() => ({
      shell: !!document.querySelector('#osIcons .os-icon'),
      dockIds: Array.from(document.querySelectorAll('#osMDock [data-dock]')).map((d) => d.getAttribute('data-dock')),
      theme: (document.querySelector('#osRoot') || {}).getAttribute ? document.querySelector('#osRoot').getAttribute('data-theme') : null,
    })).catch(() => ({ shell: false, dockIds: [], theme: null }));
    ok(state.shell && errs.length === 0, 'prefs case "' + label + '" boots the shell with no page errors' + (errs.length ? ' (' + errs[0] + ')' : ''));
    const dockOkSet = new Set(OS_APPS.filter((a) => a.dockOk).map((a) => a.id));
    ok(state.dockIds.length >= 1 && state.dockIds.length <= 4 && new Set(state.dockIds).size === state.dockIds.length && state.dockIds.every((id) => dockOkSet.has(id)), 'prefs case "' + label + '" dock sanitized (' + state.dockIds.join(',') + ')');
    if (label === 'unknown values everywhere') ok(state.theme === 'dark', 'unknown theme falls back to dark');
    if (label === 'legacy: only theme') ok(state.theme === 'light', 'legacy valid theme preserved');
    await p2.close();
  }

  /* ================= shortcut accessibility ================= */
  area('shortcuts');
  await page.bringToFront();
  const iconInfo = await page.evaluate(() => {
    const b = document.querySelector('#osIcons .os-icon');
    return b ? { tabindex: b.getAttribute('tabindex'), ariaLabel: b.getAttribute('aria-label'), focusRule: Array.from(document.styleSheets).some((s) => { try { return Array.from(s.cssRules).some((r) => r.selectorText && r.selectorText.indexOf('.os-icon:focus-visible') >= 0); } catch (e) { return false; } }) } : null;
  });
  ok(!!iconInfo, 'desktop shortcuts render');
  ok(iconInfo && iconInfo.tabindex !== null && Number(iconInfo.tabindex) >= -1, 'shortcut is focusable (native button, tabindex ' + (iconInfo && iconInfo.tabindex) + ')');
  ok(iconInfo && /application$/.test(iconInfo.ariaLabel || ''), 'shortcut has aria-label with app name ("' + (iconInfo && iconInfo.ariaLabel) + '")');
  ok(iconInfo && iconInfo.focusRule, 'visible :focus-visible outline rule exists for shortcuts');
  await page.evaluate(() => { const b = document.querySelector('#osIcons .os-icon'); b.click(); });
  const selState = await page.evaluate(() => { const b = document.querySelector('#osIcons .os-icon'); return { cls: b.classList.contains('sel'), aria: b.getAttribute('aria-selected') }; });
  ok(selState.cls && selState.aria === 'true', 'single-click selects: .sel class + aria-selected=true');
  await page.evaluate(() => { const b = document.querySelector('#osIcons .os-icon[data-app="tools"]'); if (b) b.focus(); });
  await page.keyboard.press('Enter');
  await sleep(700);
  const enterOpened = await page.evaluate(() => document.querySelectorAll('.os-win').length);
  ok(enterOpened >= 1, 'Enter opens the focused shortcut');
  await page.evaluate(() => { Object.keys(window).length; document.querySelectorAll('.os-win [data-wact="close"]').forEach((b) => b.click()); });
  await sleep(300);
  await page.evaluate(() => { const b = document.querySelector('#osIcons .os-icon[data-app="study"]'); if (b) b.focus(); });
  await page.keyboard.press('Space');
  await sleep(700);
  const spaceOpened = await page.evaluate(() => document.querySelectorAll('.os-win').length);
  ok(spaceOpened >= 1, 'Space opens the focused shortcut');
  await page.evaluate(() => document.querySelectorAll('.os-win [data-wact="close"]').forEach((b) => b.click()));
  await sleep(300);

  /* ================= launcher + mobile search ================= */
  area('search');
  await page.click('#osLaunchBtn');
  await sleep(400);
  await page.type('#osLSearch', 'calc');
  await sleep(300);
  const launchHits = await page.evaluate(() => Array.from(document.querySelectorAll('#osLBody [data-app]')).map((b) => b.getAttribute('data-app')));
  ok(launchHits.includes('calculator') && launchHits.length < 54, 'launcher search filters to calculator (' + launchHits.join(',') + ')');
  await page.click('#osLaunchBtn');
  await sleep(300);

  /* ================= window geometry at 3 resolutions ================= */
  const openTools = async () => {
    await page.evaluate(() => document.querySelectorAll('.os-win [data-wact="close"]').forEach((b) => b.click()));
    await sleep(200);
    await page.click('#osLaunchBtn');
    await sleep(350);
    await page.evaluate(() => { const i = document.querySelector('#osLSearch'); if (i && i.value) { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); } });
    await sleep(250);
    await page.click('#osLBody [data-app="tools"]');
    await sleep(900);
  };
  const winRect = () => page.evaluate(() => {
    const el = document.querySelector('.os-win');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), vw: window.innerWidth, vh: window.innerHeight };
  });
  for (const [w, h] of [[1920, 1080], [1366, 768], [1024, 768]]) {
    area('geometry-' + w + 'x' + h);
    await page.setViewport({ width: w, height: h });
    await sleep(300);
    await openTools();
    let r = await winRect();
    ok(!!r, 'window opens');
    ok(r && r.t >= 44 && r.t + r.h <= h - 54 + 1 && r.l >= 0 && r.l + r.w <= w + 1, 'initial geometry inside usable rect (' + JSON.stringify(r) + ')');
    await page.evaluate(() => document.querySelector('.os-win [data-wact="max"]').click());
    await sleep(250);
    r = await winRect();
    ok(r && r.l === 0 && r.t === 44 && r.w === w && r.h === h - 98, 'maximized == usable rect exactly (' + JSON.stringify(r) + ')');
    await page.setViewport({ width: w === 1920 ? 1366 : 1920, height: h === 1080 ? 768 : 1080 });
    await sleep(350);
    r = await winRect();
    ok(r && r.l === 0 && r.t === 44 && r.w === r.vw && r.h === r.vh - 98, 'maximized recalcs on viewport resize (' + JSON.stringify(r) + ')');
    await page.setViewport({ width: w, height: h });
    await sleep(300);
    await page.evaluate(() => document.querySelector('.os-win [data-wact="max"]').click());
    await sleep(250);
    r = await winRect();
    ok(r && r.w < w && r.t >= 44 && r.t + r.h <= h - 54 + 1, 'restore returns to a normal in-bounds window (' + JSON.stringify(r) + ')');
    // snap via drag to the left edge
    const bar = await page.evaluate(() => { const el = document.querySelector('.os-win .os-win-bar'); const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + 10 }; });
    await page.mouse.move(bar.x, bar.y);
    await page.mouse.down();
    await page.mouse.move(2, 300, { steps: 12 });
    await page.mouse.up();
    await sleep(300);
    r = await winRect();
    ok(r && r.l === 0 && r.t === 44 && r.w === Math.floor(w / 2) && r.h === h - 98, 'snap-left == left half of usable rect (' + JSON.stringify(r) + ')');
    await page.setViewport({ width: 1024, height: 768 });
    await sleep(350);
    r = await winRect();
    ok(r && r.l === 0 && r.w === 512 && r.h === 768 - 98, 'snapped window recalcs on viewport resize (' + JSON.stringify(r) + ')');
    await page.setViewport({ width: w, height: h });
    await sleep(300);
  }

  /* ================= drag / resize / pointer lifecycle ================= */
  area('pointer');
  await page.setViewport({ width: 1440, height: 900 });
  await sleep(300);
  await openTools();
  await sleep(600);
  let r = await winRect();
  const barC = await page.evaluate(() => { const el = document.querySelector('.os-win .os-win-bar'); const b = el.getBoundingClientRect(); return { x: b.left + 120, y: b.top + 10 }; });
  await page.mouse.move(barC.x, barC.y);
  await page.mouse.down();
  await page.mouse.move(barC.x - 100, barC.y - 50, { steps: 10 });
  await page.mouse.up();
  await sleep(250);
  const r2 = await winRect();
  ok(r2 && Math.abs(r2.l - (r.l - 100)) <= 2 && Math.abs(r2.t - (r.t - 50)) <= 2, 'mouse drag moves window by the pointer delta (from ' + JSON.stringify(r) + ' to ' + JSON.stringify(r2) + ')');
  // drag far beyond the usable area: must clamp, never strand
  const barC2 = await page.evaluate(() => { const el = document.querySelector('.os-win .os-win-bar'); const b = el.getBoundingClientRect(); return { x: b.left + 120, y: b.top + 10 }; });
  await page.mouse.move(barC2.x, barC2.y);
  await page.mouse.down();
  await page.mouse.move(1430, 890, { steps: 10 });
  await page.mouse.up();
  await sleep(250);
  const r3 = await winRect();
  ok(r3 && r3.l + r3.w <= 1440 + 1 && r3.t + r3.h <= 900 - 54 + 1, 'drag clamps inside usable rect (' + JSON.stringify(r3) + ')');
  // resize beyond the usable area: max clamp; then below min: min clamp
  const sePos = await page.evaluate(() => { const el = document.querySelector('.os-win'); const b = el.getBoundingClientRect(); return { x: b.right - 7, y: b.bottom - 7 }; });
  await page.mouse.move(sePos.x, sePos.y);
  await page.mouse.down();
  await page.mouse.move(1439, 899, { steps: 10 });
  await page.mouse.up();
  await sleep(250);
  const r4 = await winRect();
  ok(r4 && r4.l + r4.w <= 1440 + 1 && r4.t + r4.h <= 900 - 54 + 1, 'resize clamps at usable-rect max (' + JSON.stringify(r4) + ')');
  const sePos2 = await page.evaluate(() => { const el = document.querySelector('.os-win'); const b = el.getBoundingClientRect(); return { x: b.right - 7, y: b.bottom - 7 }; });
  await page.mouse.move(sePos2.x, sePos2.y);
  await page.mouse.down();
  await page.mouse.move(sePos2.x - 2000, sePos2.y - 2000, { steps: 10 });
  await page.mouse.up();
  await sleep(250);
  const r5 = await winRect();
  ok(r5 && r5.w === 320 && r5.h === 220, 'resize enforces min size 320x220 (' + JSON.stringify(r5) + ')');
  // pointercancel mid-drag: shield must clear and a later drag must work
  const barC3 = await page.evaluate(() => { const el = document.querySelector('.os-win .os-win-bar'); const b = el.getBoundingClientRect(); return { x: b.left + 120, y: b.top + 10 }; });
  await page.mouse.move(barC3.x, barC3.y);
  await page.mouse.down();
  await page.mouse.move(barC3.x + 60, barC3.y + 40, { steps: 5 });
  await page.evaluate(() => document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })));
  await page.mouse.up();
  await sleep(250);
  const shieldAfterCancel = await page.evaluate(() => document.querySelector('#osShield').style.display);
  ok(shieldAfterCancel === 'none', 'pointercancel hides the drag shield (no stuck interaction)');
  const before = await winRect();
  const barC4 = await page.evaluate(() => { const el = document.querySelector('.os-win .os-win-bar'); const b = el.getBoundingClientRect(); return { x: b.left + 120, y: b.top + 10 }; });
  await page.mouse.move(barC4.x, barC4.y);
  await page.mouse.down();
  await page.mouse.move(barC4.x - 50, barC4.y - 20, { steps: 5 });
  await page.mouse.up();
  await sleep(250);
  const after = await winRect();
  ok(after && Math.abs(after.l - (before.l - 50)) <= 2, 'a fresh drag works after a cancelled drag (no leaked listeners)');
  // close the window mid-drag: session must clean up
  const barC5 = await page.evaluate(() => { const el = document.querySelector('.os-win .os-win-bar'); const b = el.getBoundingClientRect(); return { x: b.left + 120, y: b.top + 10 }; });
  await page.mouse.move(barC5.x, barC5.y);
  await page.mouse.down();
  await page.mouse.move(barC5.x + 30, barC5.y + 20, { steps: 4 });
  await page.evaluate(() => document.querySelector('.os-win [data-wact="close"]').click());
  await page.mouse.up();
  await sleep(300);
  const closedState = await page.evaluate(() => ({ wins: document.querySelectorAll('.os-win').length, shield: document.querySelector('#osShield').style.display }));
  ok(closedState.wins === 0 && closedState.shield === 'none', 'closing a window mid-drag cleans up the pointer session');
  // no drag from window control buttons
  await openTools();
  const closeBtnPos = await page.evaluate(() => { const b = document.querySelector('.os-win [data-wact="close"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  const preBtn = await winRect();
  await page.mouse.move(closeBtnPos.x, closeBtnPos.y);
  await page.mouse.down();
  await page.mouse.move(closeBtnPos.x - 200, closeBtnPos.y + 100, { steps: 6 });
  const heldRect = await winRect();
  await page.mouse.up();
  await sleep(250);
  const afterBtn = await page.evaluate(() => document.querySelectorAll('.os-win').length);
  ok(heldRect && preBtn && heldRect.l === preBtn.l && heldRect.t === preBtn.t, 'holding the close button and moving never drags the window');
  ok(afterBtn === 1, 'press-drag-off-release on a window button does not activate it (native button semantics, count ' + afterBtn + ')');
  await page.evaluate(() => document.querySelector('.os-win [data-wact="close"]').click());
  await sleep(250);
  const afterBtn2 = await page.evaluate(() => document.querySelectorAll('.os-win').length);
  ok(afterBtn2 === 0, 'a clean click on the close button closes the window');

  /* ================= taskbar indicators ================= */
  area('taskbar');
  await openTools();
  const tb = await page.evaluate(() => { const b = document.querySelector('#osTaskPin [data-taskapp="tools"]'); return b ? b.className : ''; });
  ok(/\bopen\b/.test(tb), 'taskbar pinned button shows the running indicator (.open) for the open window');
  await page.evaluate(() => document.querySelector('.os-win [data-wact="min"]').click());
  await sleep(250);
  const tbMin = await page.evaluate(() => { const b = document.querySelector('#osTaskPin [data-taskapp="tools"]'); return b ? /\bopen\b/.test(b.className) : false; });
  ok(tbMin, 'minimized window keeps its running indicator');
  await page.evaluate(() => document.querySelector('#osTaskPin [data-taskapp="tools"]').click());
  await sleep(300);
  const restored = await page.evaluate(() => { const el = document.querySelector('.os-win'); return el && el.style.display !== 'none'; });
  ok(!!restored, 'taskbar tap restores the minimized window');
  await page.evaluate(() => document.querySelector('.os-win [data-wact="close"]').click());
  await sleep(250);
  const tbGone = await page.evaluate(() => { const b = document.querySelector('#osTaskPin [data-taskapp="tools"]'); return b ? /\bopen\b/.test(b.className) : true; });
  ok(!tbGone, 'closing clears the running indicator');

  /* ================= dock customization ================= */
  area('dock-custom');
  await page.evaluate(() => document.querySelector('#osSetD').click());
  await sleep(600);
  const dockOkCount = OS_APPS.filter((a) => a.dockOk).length;
  const dockBoxes = await page.evaluate(() => document.querySelectorAll('.os-dockpick input[type="checkbox"]').length);
  ok(dockBoxes === dockOkCount, 'settings personalize lists exactly the dock-eligible apps (' + dockBoxes + ' of ' + dockOkCount + ')');
  const swap = await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('.os-dockpick input[type="checkbox"]'));
    const on = boxes.find((b) => b.checked);
    const off = boxes.find((b) => !b.checked);
    if (!on || !off) return null;
    const removed = on.getAttribute('data-dockpick');
    const added = off.getAttribute('data-dockpick');
    on.click();
    off.click();
    return { removed, added };
  });
  await sleep(300);
  const savedDock = await page.evaluate(() => JSON.parse(localStorage.getItem('sixos_prefs')).dock);
  ok(!!swap && Array.isArray(savedDock) && savedDock.length === 4 && savedDock.includes(swap.added) && !savedDock.includes(swap.removed), 'dock swap persists to prefs (' + JSON.stringify(savedDock) + ')');
  await page.reload({ waitUntil: 'networkidle2' });
  await sleep(400);
  const afterDock = await page.evaluate(() => Array.from(document.querySelectorAll('#osMDock [data-dock]')).map((d) => d.getAttribute('data-dock')));
  ok(JSON.stringify(afterDock) === JSON.stringify(savedDock), 'dock survives reload exactly as saved');
  await page.evaluate(() => document.querySelectorAll('.os-win [data-wact="close"]').forEach((b) => b.click()));

  /* ================= account states in Settings ================= */
  area('account');
  const acctText = async () => {
    await page.evaluate(() => { const d = document.querySelector('#osSetD'); if (d) d.click(); });
    await sleep(900);
    const t = await page.evaluate(() => { const el = document.querySelector('#osSetAccount'); return el ? el.textContent : ''; });
    await page.evaluate(() => document.querySelectorAll('.os-win [data-wact="close"]').forEach((b) => b.click()));
    return t;
  };
  const anonText = await acctText();
  ok(/not signed in/i.test(anonText), 'anonymous: settings shows signed-out state');
  await page.setCookie({ name: 'six_sess', value: sessToken, domain: 'localhost', path: '/' });
  await page.reload({ waitUntil: 'networkidle2' });
  const inText = await acctText();
  ok(/osfix_tester/.test(inText), 'authenticated: settings shows the signed-in username');
  await page.deleteCookie({ name: 'six_sess', domain: 'localhost', path: '/' });
  await page.setRequestInterception(true);
  const intercept = (req) => { if (req.url().includes('/auth/me')) req.abort(); else req.continue(); };
  page.on('request', intercept);
  await page.reload({ waitUntil: 'networkidle2' });
  const errText = await acctText();
  ok(/Could not check/i.test(errText) && !/not signed in/i.test(errText), 'failed /auth/me: settings shows unknown/retry, NOT fake signed-out');
  page.off('request', intercept);
  await page.setRequestInterception(false);

  /* ================= history + direct routes ================= */
  area('history');
  await page.goto(BASE + '/', { waitUntil: 'networkidle2' });
  await sleep(400);
  await page.evaluate(() => { const b = document.querySelector('#osMDock [data-dock="chat"]'); if (b) b.click(); });
  await sleep(1200);
  ok(page.url() === BASE + '/chat', 'full-mode app opens inside the OS shell and the URL reflects the app route (got ' + page.url() + ')');
  const fsHosted = await page.evaluate(() => { const f = document.querySelector('.os-fs[data-fs="chat"]'); return !!f && f.classList.contains('open') && !!f.querySelector('iframe'); });
  ok(fsHosted, 'chat is hosted in the full-screen OS frame');
  await page.goBack();
  await sleep(600);
  const fsExited = await page.evaluate(() => { const f = document.querySelector('.os-fs[data-fs="chat"]'); return !f || !f.classList.contains('open'); });
  ok(fsExited && page.url() === BASE + '/' && (await page.$('#osIcons')) !== null, 'browser back exits the hosted app to the desktop');
  const direct = await page.goto(BASE + '/explore', { waitUntil: 'domcontentloaded' });
  ok(direct.status() === 200, 'direct /explore loads (200)');
  await sleep(900);
  const directOs = await page.evaluate(() => ({
    shell: !!document.getElementById('osFsHost') || !!document.getElementById('osMHost'),
    boot: String(window.__OS_BOOT || ''),
    homeMarkup: !!document.querySelector('.dash-welcome'),
  }));
  ok(directOs.shell && directOs.boot === '/explore' && !directOs.homeMarkup, 'direct /explore serves the OS shell booted at Explore (no standalone page, no old homepage)');

  /* ============ mobile direct routes resolve through the OS (conversion) ============ */
  area('mobile-home');
  const mob = await browser.newPage();
  await mob.emulate({ viewport: { width: 390, height: 844, isMobile: true, hasTouch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
  await mob.goto(BASE + '/gs', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1200);
  const gsOs = await mob.evaluate(() => {
    const v = document.querySelector('.os-mview[data-mview="games"]');
    return { shell: !!document.getElementById('osMHost'), hostOpen: !!document.querySelector('#osMHost.open'), view: !!v, homeMounted: !!document.getElementById('osMHome'), tabbar: !!document.getElementById('tabbar') };
  });
  ok(gsOs.shell && gsOs.hostOpen && gsOs.view && !gsOs.tabbar, 'mobile /gs boots the OS with Games hosted (no standalone page, no legacy tabbar on the shell)');
  ok(mob.url() === BASE + '/gs', 'mobile /gs keeps the real URL');
  await mob.goto(BASE + '/chat', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1200);
  const chatOs = await mob.evaluate(() => { const v = document.querySelector('.os-mview[data-mview="chat"]'); return { view: !!v, hostOpen: !!document.querySelector('#osMHost.open') }; });
  ok(chatOs.view && chatOs.hostOpen, 'mobile /chat boots the OS with Chat hosted');
  await mob.close();

  /* ================= mobile search ================= */
  area('search');
  const mp = await browser.newPage();
  await mp.emulate({ viewport: { width: 390, height: 844, isMobile: true, hasTouch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
  await mp.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 45000 });
  await mp.waitForSelector('#osMGrid .os-mapp', { timeout: 40000 });
  // a previously used OS may restore the last open app over the home
  // screen; the user path to search starts from Home.
  await mp.evaluate(() => { if (document.getElementById('osMHost').classList.contains('open')) document.getElementById('osMHomeBtn').click(); });
  await sleep(400);
  await mp.tap('#osMSearchBtn');
  await sleep(400);
  await mp.type('#osMSInput', 'news');
  await sleep(300);
  const mHits = await mp.evaluate(() => Array.from(document.querySelectorAll('#osMSResults [data-app]')).map((b) => b.getAttribute('data-app')));
  ok(mHits.includes('news'), 'mobile search finds the news app (' + mHits.join(',') + ')');
  await mp.close();

  /* ================= viewport matrix ================= */
  area('matrix');
  const viewports = [
    ['1920x1080', 1920, 1080, false], ['1366x768', 1366, 768, false], ['1024x768', 1024, 768, false],
    ['tablet-portrait 768x1024', 768, 1024, true], ['tablet-landscape 1024x768', 1024, 768, true],
    ['iphone 390x844', 390, 844, true], ['small-mobile 360x640', 360, 640, true],
  ];
  for (const [label, w, h, touch] of viewports) {
    const vp = await browser.newPage();
    const errs = [], failed = [];
    vp.on('pageerror', (e) => errs.push(String(e).slice(0, 100)));
    vp.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('favicon')) failed.push(r.status() + ' ' + r.url().replace(BASE, '')); });
    await vp.emulate({ viewport: { width: w, height: h, isMobile: touch, hasTouch: touch }, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' });
    await vp.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 45000 });
    await sleep(600);
    const m = await vp.evaluate(() => {
      const desk = document.querySelector('#osDesk');
      const mob2 = document.querySelector('#osMob');
      const deskVis = desk && getComputedStyle(desk).display !== 'none';
      const mobVis = mob2 && getComputedStyle(mob2).display !== 'none';
      const task = document.querySelector('.os-taskbar');
      const taskR = task ? task.getBoundingClientRect() : null;
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        deskVis, mobVis,
        taskBottom: taskR ? Math.round(taskR.bottom) : null,
        vh: window.innerHeight,
        dockKids: mob2 ? mob2.querySelectorAll('#osMDock [data-dock]').length : 0,
      };
    });
    ok(!m.overflow, label + ': no horizontal overflow');
    ok(m.deskVis !== m.mobVis, label + ': exactly one shell visible (desktop=' + m.deskVis + ' mobile=' + m.mobVis + ')');
    if (m.deskVis) ok(m.taskBottom === m.vh, label + ': taskbar sits at the viewport bottom, no overlap gap (' + m.taskBottom + '/' + m.vh + ')');
    if (m.mobVis) ok(m.dockKids >= 1 && m.dockKids <= 4, label + ': mobile dock renders ' + m.dockKids + ' apps');
    ok(errs.length === 0, label + ': no page errors' + (errs.length ? ' (' + errs[0] + ')' : ''));
    ok(failed.length === 0, label + ': no failed requests' + (failed.length ? ' (' + failed.slice(0, 3).join('; ') + ')' : ''));
    await vp.close();
  }

  area('page-errors');
  ok(pageErrors.length === 0, 'main desktop page produced no page errors across the run' + (pageErrors.length ? ' (' + pageErrors[0] + ')' : ''));
} catch (e) {
  console.error('SUITE ERROR', e);
  exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch (e) {}
  srv.kill('SIGKILL');
  let totalPass = 0, totalFail = 0;
  console.log('\n================ 6ixOS FIX SUITE ================');
  for (const [name, a] of areas) {
    totalPass += a.pass; totalFail += a.fail;
    console.log(name.padEnd(22), a.pass + ' pass', a.fail + ' fail');
    for (const f of a.fails) console.log('   FAIL:', f);
  }
  console.log('TOTAL', totalPass + ' pass', totalFail + ' fail');
  if (totalFail > 0) exitCode = 1;
  process.exit(exitCode);
}

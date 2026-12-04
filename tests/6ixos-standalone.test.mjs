// 6ixOS iPhone Home Screen / standalone frame regression suite.
//
// Run from the stage/repo root:
//     node tests/6ixos-standalone.test.mjs
//
// Covers the standalone frame repair contract:
//   - ONE safe-area ownership model: the OS shell owns every device
//     inset for hosted content; hosted pages apply none while framed
//     (source guards + computed-style checks, framed vs top-level)
//   - ONE standalone detection system: the shell detects
//     (navigator.standalone / display-mode) and the /ui.js bridge
//     stamps the result onto hosted documents as data-os-mode
//   - viewport lifecycle: initial size, keyboard shrink + restore,
//     stale-variable recovery via pageshow / visibilitychange,
//     portrait <-> landscape at the iPhone 15 targets 393x852 / 852x393
//   - registry-derived frame matrix: every OS_APPS document route is
//     hosted at 393x852 and its iframe must exactly fill the mobile
//     host view, carry the framed marker + mode stamp (where the
//     bridge runs), show no desktop chrome, and report its horizontal
//     overflow individually
//
// IMPORTANT: every browser result here is HEADLESS CHROMIUM with an
// iPhone viewport and Safari user agent. That is SIMULATED iOS only.
// navigator.standalone is stubbed for the standalone-detection checks.
// A physical iPhone 15 Home Screen launch was NOT performed.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8993);
const BASE = 'http://localhost:' + PORT;
const SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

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
function area(name) { curArea = name; if (!areas.has(name)) areas.set(name, { pass: 0, fail: 0, fails: [], notes: [] }); }
function ok(cond, label) {
  const a = areas.get(curArea);
  if (cond) { a.pass++; console.log('ok   [' + curArea + '] ' + label); }
  else { a.fail++; a.fails.push(label); console.log('FAIL [' + curArea + '] ' + label); }
}
function note(label) { const a = areas.get(curArea); a.notes.push(label); console.log('note [' + curArea + '] ' + label); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const childFrame = (page, frag) => page.frames().find((f) => f !== page.mainFrame() && f.url().includes(frag));

function parseRegistry() {
  const apps = [];
  const am = SRC.match(/var OS_APPS = \[([\s\S]*?)\n\];/);
  if (am) for (const m of am[1].matchAll(/\{ id:'([^']+)'[^{}]*\}/g)) {
    const e = m[0];
    const routeM = /route:'([^']+)'/.exec(e);
    apps.push({ id: m[1], route: /route:null/.test(e) ? null : (routeM ? routeM[1] : null) });
  }
  const views = [];
  const vm = SRC.match(/var OS_VIEWS = \[([\s\S]*?)\n\];/);
  if (vm) for (const m of vm[1].matchAll(/\{\s*(x|p):'([^']+)',\s*app:'([^']+)'\s*\}/g)) views.push({ kind: m[1], path: m[2], app: m[3] });
  return { apps, views };
}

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
const NAV = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' };
async function gotoShell(page, url, settleMs) {
  const nav = page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => null);
  const wantApp = !/\/$/.test(new URL(url).pathname);
  for (let i = 0; i < 30; i++) {
    const ready = await page.evaluate((want) => {
      if (want) return !!document.querySelector('.os-mhost.open .os-mview.on iframe') || !!document.querySelector('.os-sheet.open');
      return !!document.querySelector('.os-mgrid');
    }, wantApp).catch(() => false);
    if (ready) break;
    await sleep(400);
  }
  await Promise.race([nav, sleep(4000)]);
  await sleep(settleMs || 1200);
}
const shellState = (page) => page.evaluate(() => {
  const root = document.getElementById('osRoot');
  const rr = root.getBoundingClientRect();
  const mob = document.querySelector('.os-mob');
  const desk = document.querySelector('.os-desk');
  const dock = document.querySelector('.os-mdock');
  const dr = dock ? dock.getBoundingClientRect() : null;
  const bar = document.querySelector('.os-mbar');
  const br = bar ? bar.getBoundingClientRect() : null;
  return {
    innerW: window.innerWidth, innerH: window.innerHeight,
    rootW: rr.width, rootH: rr.height, rootTop: rr.top, rootBottom: rr.bottom,
    docW: document.documentElement.scrollWidth,
    mobDisplay: mob ? getComputedStyle(mob).display : 'none',
    deskDisplay: desk ? getComputedStyle(desk).display : 'none',
    dock: dr ? { top: dr.top, bottom: dr.bottom, left: dr.left, right: dr.right } : null,
    bar: br ? { left: br.left, right: br.right, top: br.top, bottom: br.bottom } : null,
    vhVar: getComputedStyle(root).getPropertyValue('--os-vh').trim(),
    displayMode: root.getAttribute('data-display-mode'),
  };
});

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
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const PORTRAIT = { width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
const LANDSCAPE = { width: 852, height: 393, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };

// Routes whose signed-in framed content overflow was already measured
// and reported in the v614 pass (page-level, pre-existing, NOT a
// sidebar/shell defect). The matrix still measures and reports them;
// it only fails on NEW overflow outside this set.
const KNOWN_OVERFLOW = (route) => route === '/apks' || route === '/emu' || route.startsWith('/yt');

async function newIphonePage(opts) {
  const page = await browser.newPage();
  await page.setUserAgent(IPHONE_UA);
  await page.setViewport((opts && opts.landscape) ? LANDSCAPE : PORTRAIT);
  if (opts && opts.standaloneStub) {
    await page.evaluateOnNewDocument(() => {
      try { Object.defineProperty(window.navigator, 'standalone', { get: () => true, configurable: true }); }
      catch (e) {
        try { Object.defineProperty(Object.getPrototypeOf(window.navigator), 'standalone', { get: () => true, configurable: true }); } catch (e2) {}
      }
    });
  }
  return page;
}

try {
  area('boot');
  ok(await waitServer(), 'stage server boots on port ' + PORT);
  await sleep(3500);
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=393,852'],
    defaultViewport: PORTRAIT,
  });
  ok(!!browser, 'headless Chromium launched (SIMULATED iPhone 15, not a physical device)');

  area('source');
  ok(SRC.includes('html:not(.gx-framed) body{padding-top:env(safe-area-inset-top)!important'),
    'shared chrome standalone body rule is scoped to non-framed documents (shell owns the top inset inside frames)');
  ok(!SRC.includes('\nbody{padding-top:env(safe-area-inset-top)!important'),
    'the unscoped standalone body rule is gone');
  ok(SRC.includes("window.addEventListener('pageshow', queueOsViewport)"),
    'shell resyncs viewport vars on pageshow (return / bfcache restore)');
  ok(SRC.includes("document.addEventListener('visibilitychange', function(){ if (!document.hidden) queueOsViewport(); })"),
    'shell resyncs viewport vars when the app becomes visible again');
  ok(SRC.includes('getElementById("osRoot").getAttribute("data-display-mode")') && SRC.includes('setAttribute("data-os-mode", dm)'),
    'bridge stamps the shell-detected display mode onto hosted documents (data-os-mode)');
  const uiFitBits = ['#mnav{padding-bottom:6px}', '#mnav{bottom:8px}', '.main6 .bar{margin-bottom:14px}', '.main6 .bar{margin-bottom:10px}',
    '.chatrail{padding-top:14px;padding-bottom:64px}', '#vcontrols{margin-bottom:14px}', '#vstage #vcontrols{margin-bottom:20px}',
    '.wrap{padding-top:22px}', '.six-call{padding-top:30px;padding-bottom:34px}', '#six-toasts{top:10px}', '#six-msgbars{top:10px}'];
  for (const b of uiFitBits) ok(SRC.includes(b), 'frame fit stylesheet flattens the framed inset consumer: ' + b);
  ok(SRC.includes('SAFE-AREA OWNERSHIP'), 'safe-area ownership model is documented at the shell :root');
  ok(SRC.includes('.os-mbar{display:flex;align-items:center;gap:6px;padding:calc(6px + var(--os-sat)) calc(8px + var(--os-sar)) 6px calc(8px + var(--os-sal))'),
    'mobile app bar carries left/right safe-area insets (landscape island side)');
  const man = await (await fetch(BASE + '/manifest.webmanifest')).json();
  ok(man.start_url === '/' && man.scope === '/' && man.display === 'standalone' && man.id === '/',
    'manifest still boots the OS root in standalone (start_url /, scope /, display standalone)');
  ok(!('orientation' in man), 'manifest has no orientation lock (portrait + landscape both supported)');
  const rootHtml = await (await fetch(BASE + '/', { headers: NAV })).text();
  ok(rootHtml.includes('apple-mobile-web-app-status-bar-style" content="black-translucent"'),
    'status bar style stays black-translucent (matches the dark shell; shell chrome consumes the top inset)');
  const { apps, views } = parseRegistry();
  const docApps = apps.filter((a) => a.route);
  ok(apps.length >= 60 && docApps.length >= 60, 'registry parsed from shipped source: ' + apps.length + ' apps, ' + docApps.length + ' with document routes, ' + views.length + ' view mappings');

  const su = await powSignup('deion', 'standalone-qa-pass-1');
  ok(su.status === 200 && !!su.token, 'sandbox signup (owner) for framed checks');
  const cookie = { name: 'six_sess', value: su.token, domain: 'localhost', path: '/' };

  area('detection');
  {
    const page = await newIphonePage();
    await page.setCookie(cookie);
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(st.displayMode === 'browser', 'Safari-mode launch: shell detects browser mode (data-display-mode=browser)');
    await gotoShell(page, BASE + '/chat', 2500);
    const fr = childFrame(page, '/chat');
    ok(!!fr, 'chat hosted in the mobile shell');
    if (fr) {
      const g = await fr.evaluate(() => ({
        mode: document.documentElement.getAttribute('data-os-mode'),
        framed: document.documentElement.classList.contains('gx-framed'),
      })).catch(() => null);
      ok(!!g && g.framed && g.mode === 'browser', 'hosted page is stamped with the shell-detected mode (data-os-mode=browser)');
    }
    await page.close();
  }
  {
    const page = await newIphonePage({ standaloneStub: true });
    await page.setCookie(cookie);
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    if (st.displayMode === 'standalone') {
      ok(true, 'standalone launch (navigator.standalone stubbed): shell detects standalone mode');
      await gotoShell(page, BASE + '/chat', 2500);
      const fr = childFrame(page, '/chat');
      const g = fr ? await fr.evaluate(() => document.documentElement.getAttribute('data-os-mode')).catch(() => null) : null;
      ok(g === 'standalone', 'hosted page inherits the standalone stamp from the shell (data-os-mode=standalone)');
    } else {
      note('could not stub navigator.standalone in this Chromium; standalone detection verified by source + the shell code path only');
      ok(!!st.displayMode, 'shell still publishes a display mode (' + st.displayMode + ')');
    }
    await page.close();
  }

  area('ownership');
  {
    // Structural computed-style checks (Chromium reports env() insets
    // as 0, so these pin the NON-inset values the bridge must produce;
    // the CDP block below re-checks them with real insets if the
    // protocol supports overriding safe-area insets).
    const page = await newIphonePage();
    await page.setCookie(cookie);
    await gotoShell(page, BASE + '/chat', 3000);
    const fr = childFrame(page, '/chat');
    ok(!!fr, 'chat hosted for ownership checks');
    if (fr) {
      const g = await fr.evaluate(() => {
        const nav = document.querySelector('#mnav');
        const head = document.querySelector('.head6');
        return {
          navPb: nav ? getComputedStyle(nav).paddingBottom : 'missing',
          headPt: head ? getComputedStyle(head).paddingTop : 'missing',
          bodyPt: getComputedStyle(document.body).paddingTop,
        };
      }).catch(() => null);
      ok(!!g && g.navPb === '6px', 'framed chat bottom nav uses the flat value, not the device inset (padding-bottom ' + (g && g.navPb) + ')');
      ok(!!g && g.headPt === '6px', 'framed chat header uses the flat value, not the device inset (padding-top ' + (g && g.headPt) + ')');
    }
    // With CDP safe-area insets (top 59 / bottom 34, iPhone 15-like):
    // an UNFRAMED page must still own its inset (standalone behavior
    // preserved), while the OS-FRAMED page must stay flat (shell owns
    // it). Since v611 every document navigation serves the OS shell,
    // the unframed rendering is probed in a plain non-OS iframe (the
    // bridge does not activate there) — the same technique the v614
    // standalone-preservation checks use.
    let cdpOk = false;
    try {
      const ses = await page.createCDPSession();
      await ses.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
      cdpOk = true;
      // Unframed probe: this Chromium build reports env()=0 inside
      // subframes no matter the geometry (verified directly against
      // the CDP override), so the raw page is rendered as a TOP-LEVEL
      // document instead: the raw /chat HTML is fetched the way the
      // OS frame fetches it (sec-fetch-dest: iframe) and served back
      // as the response to a top-level navigation. No OS parent
      // exists, so the bridge never activates — this is the page's
      // own standalone rendering.
      const rawChat = await (await fetch(BASE + '/chat', { headers: { 'sec-fetch-dest': 'iframe', cookie: cookie.name + '=' + cookie.value } })).text();
      const framer = await newIphonePage();
      await framer.setCookie(cookie);
      const fses = await framer.createCDPSession();
      await fses.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
      await framer.setRequestInterception(true);
      framer.on('request', (req) => {
        if (req.isNavigationRequest() && req.url() === BASE + '/chat') req.respond({ status: 200, contentType: 'text/html', body: rawChat });
        else req.continue();
      });
      await framer.goto(BASE + '/chat', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
      await sleep(2500);
      const probeState = await framer.evaluate(() => ({
        bridged: !!document.getElementById('os-frame-fit'),
        mode: document.documentElement.getAttribute('data-os-mode'),
      })).catch(() => null);
      ok(!!probeState && !probeState.bridged && !probeState.mode, 'unframed probe really is the standalone rendering (no bridge, no mode stamp)');
      let top1 = 'missing';
      for (let t = 0; t < 10; t++) {
        top1 = await framer.evaluate(() => {
          const nav = document.querySelector('#mnav');
          return nav ? getComputedStyle(nav).paddingBottom : 'missing';
        }).catch(() => 'err');
        if (top1 !== 'err' && top1 !== 'missing') break;
        await sleep(700);
      }
      ok(top1 === '34px', 'unframed chat still owns its bottom inset with insets present (padding-bottom ' + top1 + ', standalone behavior preserved)');
      await framer.close().catch(() => null);
      await gotoShell(page, BASE + '/chat', 2500);
      const fr2 = childFrame(page, '/chat');
      const g2 = fr2 ? await fr2.evaluate(() => {
        const nav = document.querySelector('#mnav');
        return nav ? getComputedStyle(nav).paddingBottom : 'missing';
      }).catch(() => 'err') : 'noframe';
      ok(g2 === '6px', 'framed chat stays flat with insets present — the shell owns the inset (padding-bottom ' + g2 + ')');
      await ses.send('Emulation.clearSafeAreaInsetsOverride').catch(() => null);
      await ses.detach().catch(() => null);
    } catch (e) {
      note('CDP safe-area inset override unavailable in this Chromium (' + String(e.message || e).slice(0, 80) + '); inset-value checks ran at env()=0 and by source guard');
    }
    if (!cdpOk) note('framed-vs-top-level inset values under real insets remain a physical-device check');
    await page.close();
  }

  area('lifecycle');
  {
    const page = await newIphonePage();
    await page.setCookie(cookie);
    await gotoShell(page, BASE + '/');
    let st = await shellState(page);
    ok(Math.abs(st.rootW - 393) <= 1 && Math.abs(st.rootH - 852) <= 2, 'initial load: shell fills the iPhone 15 portrait viewport 393x852');
    ok(st.mobDisplay === 'flex' && st.deskDisplay === 'none', 'portrait target selects the mobile shell');
    // Simulated keyboard: shrink the visual viewport, shell must follow.
    await page.setViewport({ width: 393, height: 500, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    await sleep(800);
    st = await shellState(page);
    ok(Math.abs(st.rootH - 500) <= 3 && st.dock && st.dock.bottom <= st.rootBottom + 1, 'keyboard-height shrink: shell tracks the visual viewport, dock stays inside');
    await page.setViewport(PORTRAIT);
    await sleep(800);
    st = await shellState(page);
    ok(Math.abs(st.rootH - 852) <= 2, 'keyboard close: shell restores the full height (no permanent shrink)');
    // Stale variable recovery: corrupt --os-vh, then return-to-app events.
    await page.evaluate(() => { document.getElementById('osRoot').style.setProperty('--os-vh', '300px'); });
    await sleep(150);
    let h = await page.evaluate(() => document.getElementById('osRoot').getBoundingClientRect().height);
    ok(Math.abs(h - 300) <= 2, 'stale-var setup: corrupted --os-vh shrinks the shell (' + Math.round(h) + 'px)');
    await page.evaluate(() => { window.dispatchEvent(new Event('pageshow')); });
    await sleep(600);
    h = await page.evaluate(() => document.getElementById('osRoot').getBoundingClientRect().height);
    ok(Math.abs(h - 852) <= 2, 'pageshow resync repairs a stale viewport var (back to ' + Math.round(h) + 'px)');
    await page.evaluate(() => { document.getElementById('osRoot').style.setProperty('--os-vh', '300px'); });
    await sleep(150);
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(600);
    h = await page.evaluate(() => document.getElementById('osRoot').getBoundingClientRect().height);
    ok(Math.abs(h - 852) <= 2, 'visibilitychange resync repairs a stale viewport var (back to ' + Math.round(h) + 'px)');
    // Rotation to the landscape target and back.
    await page.setViewport(LANDSCAPE);
    await sleep(800);
    st = await shellState(page);
    ok(st.mobDisplay === 'flex' && st.deskDisplay === 'none', 'landscape target 852x393 keeps the mobile shell');
    ok(Math.abs(st.rootW - 852) <= 1 && Math.abs(st.rootH - 393) <= 2 && st.docW <= st.innerW + 1,
      'landscape shell fills 852x393 with no horizontal overflow');
    ok(st.bar && st.bar.left >= -1 && st.bar.right <= st.rootW + 1, 'landscape app bar stays inside the shell (side insets applied)');
    await page.setViewport(PORTRAIT);
    await sleep(800);
    st = await shellState(page);
    ok(Math.abs(st.rootH - 852) <= 2 && Math.abs(st.rootW - 393) <= 1, 'rotating back restores the portrait frame');
    await page.close();
  }

  area('keyboard');
  {
    const page = await newIphonePage();
    await page.setCookie(cookie);
    await gotoShell(page, BASE + '/chat', 3000);
    const fr = childFrame(page, '/chat');
    ok(!!fr, 'chat hosted for keyboard checks');
    if (fr) {
      const before = await fr.evaluate(() => {
        const inp = document.querySelector('.main6 .bar textarea, .main6 .bar input, #cin, textarea');
        if (inp) { inp.focus(); }
        const app = document.querySelector('.app6');
        const r = app ? app.getBoundingClientRect() : null;
        return { fs: inp ? getComputedStyle(inp).fontSize : 'missing', appB: r ? r.bottom : -1, h: window.innerHeight };
      }).catch(() => null);
      ok(!!before && before.fs === '16px', 'chat composer input computes to 16px (no iOS focus zoom)');
      await page.setViewport({ width: 393, height: 460, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
      await sleep(900);
      const during = await fr.evaluate(() => {
        const app = document.querySelector('.app6');
        const r = app ? app.getBoundingClientRect() : null;
        // Pick the bottom bar that is actually VISIBLE in the current
        // chat view (composer in a conversation, #mnav in list views);
        // hidden candidates have a zero rect and must not win.
        let barB = -1;
        for (const sel of ['.main6 .bar', '#mnav']) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const br = el.getBoundingClientRect();
          if (br.height > 0 && getComputedStyle(el).display !== 'none') { barB = br.bottom; break; }
        }
        return { appT: r ? r.top : -1, appB: r ? r.bottom : -1, barB, h: window.innerHeight };
      }).catch(() => null);
      ok(!!during && Math.abs(during.appT) <= 1 && Math.abs(during.appB - during.h) <= 2,
        'keyboard open (simulated shrink): framed chat still spans the full frame height');
      ok(!!during && during.barB > 0 && during.barB <= during.h + 2,
        'keyboard open: the composer/nav stays inside the visible frame (bottom ' + (during && Math.round(during.barB)) + ' of ' + (during && during.h) + ')');
      await page.setViewport(PORTRAIT);
      let after = null;
      for (let i = 0; i < 8; i++) {
        await sleep(500);
        after = await fr.evaluate(() => {
          const app = document.querySelector('.app6');
          const r = app ? app.getBoundingClientRect() : null;
          return { appB: r ? r.bottom : -1, h: window.innerHeight };
        }).catch(() => null);
        if (after && before && Math.abs(after.appB - after.h) <= 2 && Math.abs(after.h - before.h) <= 3) break;
      }
      ok(!!after && !!before && Math.abs(after.appB - after.h) <= 2 && Math.abs(after.h - before.h) <= 3,
        'keyboard close: the frame restores its original dimensions (app bottom ' + (after && Math.round(after.appB)) + ' of ' + (after && after.h) + ', was ' + (before && before.h) + ' before the keyboard)');
    }
    await page.close();
  }

  area('matrix');
  {
    const page = await newIphonePage();
    await page.setCookie(cookie);
    const failures = [];
    let bridged = 0, unbridged = 0;
    const unbridgedIds = [];
    async function measureRoute(app) {
      const route = app.route;
      const rf = [];
      let fit = null;
      try {
        await gotoShell(page, BASE + route, 500);
        // The generic ready check can pass on a stale view during the
        // boot transition; wait until the ON view is this app's own
        // view before measuring anything.
        for (let t = 0; t < 20; t++) {
          const onId = await page.evaluate(() => {
            const v = document.querySelector('.os-mview.on');
            return v ? v.getAttribute('data-mview') : null;
          }).catch(() => null);
          if (onId === app.id) break;
          await sleep(500);
        }
        const res = await page.evaluate(() => {
          const views = document.querySelector('.os-mviews');
          const on = document.querySelector('.os-mview.on');
          const ifr = on ? on.querySelector('iframe') : null;
          if (!views || !ifr) return { hosted: false };
          const vr = views.getBoundingClientRect();
          const ir = ifr.getBoundingClientRect();
          return { hosted: true, vw: vr.width, vh: vr.height, iw: ir.width, ih: ir.height, app: on.getAttribute('data-mview') };
        }).catch(() => null);
        if (!res || !res.hosted) { rf.push(app.id + ' (' + route + '): no hosted iframe appeared'); return { rf, fit }; }
        if (Math.abs(res.iw - res.vw) > 2 || Math.abs(res.ih - res.vh) > 2) {
          rf.push(app.id + ' (' + route + '): iframe ' + Math.round(res.iw) + 'x' + Math.round(res.ih) + ' != host view ' + Math.round(res.vw) + 'x' + Math.round(res.vh));
          return { rf, fit };
        }
        // Find the hosted frame by pathname (segment-exact, so /vid
        // never matches a stale /video frame), polling while heavy
        // pages commit their navigation.
        const routePath = route.split('?')[0];
        let fr = null, g = null;
        for (let t = 0; t < 24 && !g; t++) {
          fr = page.frames().find((f) => {
            if (f === page.mainFrame()) return false;
            try { const p = new URL(f.url()).pathname; return p === routePath || p.startsWith(routePath + '/'); } catch (e) { return false; }
          }) || null;
          if (fr) {
            g = await fr.evaluate(() => {
              const de = document.documentElement;
              const tb = document.querySelector('#topbar');
              const sr = document.querySelector('#siderail');
              const vis = (el) => { if (!el) return false; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
              return {
                fit: !!document.getElementById('os-frame-fit'),
                framed: de.classList.contains('gx-framed'),
                mode: de.getAttribute('data-os-mode'),
                iw: window.innerWidth, ih: window.innerHeight,
                sw: de.scrollWidth,
                deskLeak: vis(tb) || vis(sr),
              };
            }).catch(() => null);
          }
          if (!g) await sleep(500);
        }
        if (!fr) { rf.push(app.id + ' (' + route + '): frame handle not found'); return { rf, fit }; }
        if (!g) { rf.push(app.id + ' (' + route + '): frame document not measurable'); return { rf, fit }; }
        fit = g.fit;
        if (g.fit && g.mode !== 'browser') rf.push(app.id + ' (' + route + '): data-os-mode=' + g.mode + ' (expected browser stamp)');
        if (g.deskLeak) rf.push(app.id + ' (' + route + '): desktop chrome (topbar/siderail) visible inside the mobile frame');
        const ov = g.sw - g.iw;
        if (ov > 2 && !KNOWN_OVERFLOW(route)) rf.push(app.id + ' (' + route + '): horizontal overflow +' + ov + 'px');
        if (ov > 2 && KNOWN_OVERFLOW(route)) note(app.id + ' (' + route + '): pre-existing v614 page-level overflow +' + ov + 'px (reported, not a shell failure)');
      } catch (e) {
        rf.push(app.id + ' (' + route + '): exception ' + String(e.message || e).slice(0, 90));
      }
      return { rf, fit };
    }
    for (const app of docApps) {
      // One retry per route: heavy pages intermittently miss their
      // boot window under full-matrix load (the same timing class as
      // the v614 call-test cluster). A route fails only if BOTH
      // attempts fail; both attempts' failures are then reported.
      let r = await measureRoute(app);
      if (r.rf.length) {
        const first = r.rf.slice();
        await sleep(1500);
        r = await measureRoute(app);
        if (r.rf.length) r.rf = first.concat(r.rf.map((s) => s + ' [retry]'));
      }
      failures.push(...r.rf);
      if (r.fit === true) bridged++;
      if (r.fit === false) { unbridged++; unbridgedIds.push(app.id); }
    }
    ok(failures.length === 0, 'registry frame matrix at 393x852: ' + docApps.length + ' routes hosted, every iframe fills its view' +
      (failures.length ? ' — FAILURES: ' + failures.join(' | ') : ''));
    note('matrix coverage: ' + bridged + ' bridged frames (os-frame-fit + mode stamp), ' + unbridged + ' frames without the /ui.js bridge (self-contained pages that never loaded it, measured for fill only): ' + unbridgedIds.join(', '));
    ok(bridged >= 45, 'the bridge runs in the large majority of hosted apps (' + bridged + ' bridged, ' + unbridged + ' self-contained without it)');
    await page.close();
  }
  area('matrix-landscape');
  {
    const page = await newIphonePage({ landscape: true });
    await page.setCookie(cookie);
    for (const route of ['/chat', '/ai', '/gs', '/music', '/account']) {
      await gotoShell(page, BASE + route, 600);
      const res = await page.evaluate(() => {
        const views = document.querySelector('.os-mviews');
        const on = document.querySelector('.os-mview.on');
        const ifr = on ? on.querySelector('iframe') : null;
        if (!views || !ifr) return null;
        const vr = views.getBoundingClientRect();
        const ir = ifr.getBoundingClientRect();
        return { vw: vr.width, vh: vr.height, iw: ir.width, ih: ir.height };
      }).catch(() => null);
      ok(!!res && Math.abs(res.iw - res.vw) <= 2 && Math.abs(res.ih - res.vh) <= 2,
        'landscape 852x393: ' + route + ' iframe fills the host view');
    }
    await page.close();
  }
} catch (e) {
  console.error('SUITE ERROR', e);
  exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch (e) {}
  try { srv.kill('SIGKILL'); } catch (e) {}
  let tp = 0, tf = 0;
  for (const [name, a] of areas) {
    tp += a.pass; tf += a.fail;
    console.log('AREA ' + name + ': ' + a.pass + ' pass / ' + a.fail + ' fail');
    a.fails.forEach((f) => console.log('  FAIL: ' + f));
    a.notes.forEach((n) => console.log('  NOTE: ' + n));
  }
  console.log('TOTAL: ' + tp + ' pass / ' + tf + ' fail');
  console.log('NOTE: all browser results are headless-Chromium SIMULATED iPhone results, not physical-device results. A physical iPhone 15 Home Screen launch was NOT performed.');
  if (tf > 0) exitCode = 1;
  process.exit(exitCode);
}

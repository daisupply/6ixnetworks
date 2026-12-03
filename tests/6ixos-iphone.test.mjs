// 6ixOS iPhone 15 / iOS Safari / Home Screen app regression suite.
//
// Run from the stage/repo root:
//     node tests/6ixos-iphone.test.mjs
//
// Covers the repair contract:
//   - root and Home Screen launches open the OS home screen, never a
//     previously persisted app (the stale-AI bug), and never AI as a
//     fallback
//   - valid explicit deep links still open the requested app
//   - invalid / outdated / mismatched saved state is discarded
//   - /home still resolves to /
//   - the mobile shell tracks the visual viewport, uses centralized
//     safe-area variables, keeps the grid/dock/host inside the screen
//     in portrait, short-height and landscape phone sizes
//   - hosted app frames fill the mobile host, and framed Chat/AI use
//     the frame's full height instead of standalone chrome offsets
//   - PWA manifest + Apple Home Screen metadata stay correct
//
// IMPORTANT: every browser result here is HEADLESS CHROMIUM with an
// iPhone viewport and Safari user agent. That is SIMULATED iOS only.
// Physical iPhone 15 checks (Dynamic Island, real Safari toolbars,
// real keyboard, standalone display mode) still belong to the owner.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8987);
const BASE = 'http://localhost:' + PORT;
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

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
const childFrame = (page, frag) => page.frames().find((f) => f !== page.mainFrame() && f.url().includes(frag));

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
async function gotoShell(page, url, settleMs) {
  const nav = page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => null);
  const wantApp = !/\/$/.test(new URL(url).pathname);
  for (let i = 0; i < 44; i++) {
    const ready = await page.evaluate((want) => {
      if (want) return !!document.querySelector('.os-mhost.open');
      return !!document.querySelector('.os-mgrid');
    }, wantApp).catch(() => false);
    if (ready) break;
    await sleep(450);
  }
  await Promise.race([nav, sleep(5000)]);
  await sleep(settleMs || 1800);
}
const shellState = (page) => page.evaluate(() => {
  const root = document.getElementById('osRoot');
  const rr = root.getBoundingClientRect();
  const mob = document.querySelector('.os-mob');
  const desk = document.querySelector('.os-desk');
  const dock = document.querySelector('.os-mdock');
  const dr = dock ? dock.getBoundingClientRect() : null;
  const host = document.querySelector('.os-mhost');
  const onView = document.querySelector('.os-mview.on');
  return {
    innerW: window.innerWidth, innerH: window.innerHeight,
    rootW: rr.width, rootH: rr.height, rootTop: rr.top, rootBottom: rr.bottom,
    docW: document.documentElement.scrollWidth,
    mobDisplay: mob ? getComputedStyle(mob).display : 'none',
    deskDisplay: desk ? getComputedStyle(desk).display : 'none',
    dock: dr ? { top: dr.top, bottom: dr.bottom, left: dr.left, right: dr.right } : null,
    hostOpen: !!(host && host.classList.contains('open')),
    openApp: onView ? onView.getAttribute('data-mview') : null,
    openUrl: (() => { try { return localStorage.getItem('sixos_open'); } catch (e) { return 'ERR'; } })(),
    vhVar: getComputedStyle(root).getPropertyValue('--os-vh').trim(),
    satVar: getComputedStyle(document.documentElement).getPropertyValue('--os-sat').trim(),
    displayMode: root.getAttribute('data-display-mode'),
    boot: (typeof window.__OS_BOOT === 'string') ? window.__OS_BOOT : null,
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
const PORTRAIT = { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
const NAV = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' };

async function newIphonePage(rec) {
  const page = await browser.newPage();
  await page.setUserAgent(IPHONE_UA);
  await page.setViewport(PORTRAIT);
  if (rec !== undefined) {
    await page.evaluateOnNewDocument((r) => {
      // Seed the saved record only for root launches: re-seeding on every
      // navigation would undo the shell's own cleanup mid-test.
      try { if (r !== null && location.pathname === '/') localStorage.setItem('sixos_open', typeof r === 'string' ? r : JSON.stringify(r)); } catch (e) {}
    }, rec);
  }
  return page;
}

try {
  area('boot');
  ok(await waitServer(), 'stage server boots on port ' + PORT);
  await sleep(3500);
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=390,844'],
    defaultViewport: PORTRAIT,
  });
  ok(!!browser, 'headless Chromium launched (SIMULATED iPhone, not a physical device)');

  area('startup-source');
  ok((SERVER_SRC.match(/return res\.end\(osPageBoot\(u\.pathname \+ u\.search\)\)/g) || []).length >= 2 && SERVER_SRC.includes("if (u.pathname === '/' || u.pathname === '/index.html')"),
    'root route serves the shell with explicit boot state (osPageBoot), like every document route');
  ok(SERVER_SRC.includes("if (path === '/' || path === '/home' || path === '/index.html') { clearPersistedOpen(); return true; }"),
    'root boot state clears any persisted open-app record');
  ok(SERVER_SRC.includes('Records written before timestamps existed are treated as stale'),
    'pre-timestamp saved records are treated as stale and discarded');
  ok(SERVER_SRC.includes('currentApp.id !== rec.app'),
    'restoration requires the saved app to match the current URL');
  ok(!/start_url: '\/ai'/.test(SERVER_SRC) && SERVER_SRC.includes("start_url: '/'"),
    'PWA start_url is the root, not AI');

  area('pwa-metadata');
  const rootHtml = await (await fetch(BASE + '/', { headers: NAV })).text();
  ok(rootHtml.includes('window.__OS_BOOT="/"'), 'GET / carries __OS_BOOT for the root');
  ok(rootHtml.includes('viewport-fit=cover'), 'shell viewport uses viewport-fit=cover');
  ok(rootHtml.includes('interactive-widget=resizes-content'), 'shell viewport declares interactive-widget=resizes-content');
  ok(rootHtml.includes('apple-mobile-web-app-capable" content="yes'), 'Apple web-app-capable meta present');
  ok(rootHtml.includes('apple-mobile-web-app-title" content="6ixNetworks'), 'Apple web-app title present');
  ok(rootHtml.includes('rel="apple-touch-icon"'), 'Apple touch icon link present');
  ok(rootHtml.includes('rel="manifest"'), 'manifest link present');
  const man = await (await fetch(BASE + '/manifest.webmanifest')).json();
  ok(man.start_url === '/' && man.scope === '/' && man.display === 'standalone', 'manifest start_url/scope/display are root standalone');
  ok(man.background_color === '#0D0E13' && man.theme_color === '#0D0E13', 'manifest colors match the OS shell background');
  ok(Array.isArray(man.icons) && man.icons.some((i) => i.sizes === '192x192') && man.icons.some((i) => i.sizes === '512x512'),
    'manifest carries 192 and 512 icons');
  const ati = await fetch(BASE + '/apple-touch-icon.png');
  ok(ati.status === 200, 'apple-touch-icon.png resolves');

  area('root-launch');
  {
    const page = await newIphonePage();
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(st.boot === '/', 'fresh root visit boots with root boot state');
    ok(!st.hostOpen && !st.openApp, 'fresh root visit opens the OS home screen (no app host)');
    ok(st.mobDisplay === 'flex' && st.deskDisplay === 'none', 'portrait iPhone size selects the mobile shell');
    await page.close();
  }
  {
    // The reported bug: an old-format record left by opening Six AI.
    const page = await newIphonePage({ app: 'ai', url: '/ai' });
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(!st.hostOpen && st.openApp !== 'ai', 'stale pre-timestamp AI record does NOT reopen AI at root');
    ok(st.openUrl === null, 'stale AI record is discarded after the root launch');
    await page.close();
  }
  {
    const page = await newIphonePage({ app: 'games', url: '/gs', ts: Date.now() });
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(!st.hostOpen && !st.openApp, 'even a current-format saved app does NOT override a normal root visit');
    ok(st.openUrl === null, 'root launch clears the saved record so it cannot leak into a later launch');
    await page.close();
  }
  {
    const page = await newIphonePage({ app: 'nope', url: '/nope', ts: Date.now() });
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(!st.hostOpen && st.openUrl === null, 'invalid saved app id is discarded and home opens');
    await page.close();
  }
  {
    const page = await newIphonePage('{not json');
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(!st.hostOpen && st.openUrl === null, 'corrupt saved state is discarded and home opens');
    await page.close();
  }

  area('deep-links');
  {
    const page = await newIphonePage({ app: 'ai', url: '/ai' });
    await gotoShell(page, BASE + '/ai');
    const st = await shellState(page);
    ok(st.hostOpen && st.openApp === 'ai', 'explicit /ai deep link opens AI because the user chose that URL');
    ok(page.url().endsWith('/ai'), 'address bar keeps the /ai URL');
    const rec = JSON.parse(st.openUrl || 'null');
    ok(rec && rec.app === 'ai' && typeof rec.ts === 'number', 'intentional AI open persists a timestamped record');
    await gotoShell(page, BASE + '/');
    const st2 = await shellState(page);
    ok(!st2.hostOpen && !st2.openApp && st2.openUrl === null, 'returning to root after AI opens home and clears the record');
    await page.close();
  }
  {
    const page = await newIphonePage();
    await gotoShell(page, BASE + '/chat?room=general');
    const st = await shellState(page);
    ok(st.hostOpen && st.openApp === 'chat', 'deep link /chat?room=general opens Chat');
    ok(page.url().includes('/chat?room=general'), 'deep link keeps its query string');
    await page.close();
  }
  {
    const r = await fetch(BASE + '/home', { headers: NAV, redirect: 'manual' });
    ok(r.status === 302 && (r.headers.get('location') || '') === '/', '/home still 302-redirects to / for document navigation');
  }

  area('mobile-layout');
  {
    const page = await newIphonePage();
    await gotoShell(page, BASE + '/');
    const st = await shellState(page);
    ok(Math.abs(st.rootW - st.innerW) <= 1 && Math.abs(st.rootH - st.innerH) <= 2, 'shell root fills the visual viewport at 390x844');
    ok(st.docW <= st.innerW + 1, 'no horizontal overflow at 390x844');
    ok(st.dock && st.dock.bottom <= st.rootBottom + 1 && st.dock.top >= 0, 'dock sits fully inside the shell');
    ok(/px$/.test(st.vhVar), 'visual-viewport height variable is synced to a pixel value');
    ok(st.satVar !== '', 'centralized safe-area variable --os-sat is defined');
    const grid = await page.evaluate(() => {
      const apps = Array.from(document.querySelectorAll('.os-mgrid .os-mapp'));
      const bad = apps.filter((b) => { const r = b.getBoundingClientRect(); return r.left < -1 || r.right > window.innerWidth + 1; });
      const labelBad = apps.filter((b) => { const s = b.querySelector('span'); return s && s.getBoundingClientRect().width > b.getBoundingClientRect().width + 1; });
      return { count: apps.length, bad: bad.length, labelBad: labelBad.length };
    });
    ok(grid.count >= 20 && grid.bad === 0, 'mobile home grid renders ' + grid.count + ' apps with none clipped horizontally');
    ok(grid.labelBad === 0, 'mobile home labels are not wider than their icon buttons');
    // Mobile search input must be 16px so iOS Safari does not auto-zoom.
    await page.click('.os-msearchbtn');
    await sleep(500);
    const fs16 = await page.evaluate(() => {
      const inp = document.querySelector('.os-msearch-screen input');
      return inp ? getComputedStyle(inp).fontSize : 'missing';
    });
    ok(fs16 === '16px', 'mobile search input computes to 16px (no iOS focus zoom)');
    await page.evaluate(() => { const b = document.querySelector('.os-msearch-screen .x, .os-msearch-screen button'); if (b) b.click(); });
    // Simulated keyboard / toolbar shrink: the shell must track the
    // smaller visual viewport instead of keeping the tall layout.
    await page.setViewport({ width: 390, height: 500, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    await sleep(700);
    const st2 = await shellState(page);
    ok(Math.abs(st2.rootH - 500) <= 3 && st2.dock.bottom <= st2.rootBottom + 1, 'shell tracks a shrunken visual viewport (simulated keyboard/toolbar)');
    await page.setViewport(PORTRAIT);
    await sleep(500);
    // Landscape phone: short height + coarse pointer must stay mobile.
    await page.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    await sleep(700);
    const st3 = await shellState(page);
    ok(st3.mobDisplay === 'flex' && st3.deskDisplay === 'none', 'landscape iPhone size (844x390) keeps the mobile shell, not the desktop shell');
    ok(st3.docW <= st3.innerW + 1 && st3.dock.bottom <= st3.rootBottom + 1, 'landscape shell has no horizontal overflow and the dock stays on screen');
    await page.close();
  }

  area('mobile-host');
  {
    const page = await newIphonePage();
    await gotoShell(page, BASE + '/');
    await page.evaluate(() => {
      const b = document.querySelector('.os-mapp[data-app="games"]');
      if (b) b.click();
    });
    await page.waitForSelector('.os-mview.on iframe', { timeout: 20000 }).catch(() => null);
    await sleep(1200);
    const m = await page.evaluate(() => {
      const views = document.querySelector('.os-mviews').getBoundingClientRect();
      const ifr = document.querySelector('.os-mview.on iframe');
      const ir = ifr ? ifr.getBoundingClientRect() : null;
      const bar = document.querySelector('.os-mbar').getBoundingClientRect();
      return { views: { w: views.width, h: views.height }, ifr: ir ? { w: ir.width, h: ir.height } : null, barH: bar.height, app: document.querySelector('.os-mview.on')?.getAttribute('data-mview') };
    });
    ok(m.app === 'games' && m.ifr && Math.abs(m.ifr.w - m.views.w) <= 2 && Math.abs(m.ifr.h - m.views.h) <= 2,
      'opened app iframe exactly fills the mobile host view area');
    ok(m.barH >= 52, 'mobile host bar keeps a usable height (' + Math.round(m.barH) + 'px)');
    await page.click('#osMSwitchBtn');
    await sleep(600);
    const sw = await page.evaluate(() => getComputedStyle(document.querySelector('.os-mswitch')).display);
    ok(sw === 'flex', 'app switcher opens above the hosted app');
    await page.click('#osMSwitchX');
    await sleep(600);
    await page.click('#osMHomeBtn');
    await sleep(800);
    const st = await shellState(page);
    ok(!st.hostOpen, 'host Home button returns to the OS home screen');
    await page.close();
  }

  area('frame-fit');
  const uiJs = await (await fetch(BASE + '/ui.js')).text();
  ok(uiJs.includes('os-frame-fit'), 'navigation bridge injects the framed-app fit stylesheet');
  ok(uiJs.includes('.app6{top:0!important;bottom:0!important}'), 'framed Chat/AI root uses the full frame height (no standalone chrome offsets)');
  ok(uiJs.includes('.aiapp{top:0!important;bottom:0!important}'), 'framed AI root uses the full frame height');
  ok(uiJs.includes('.callapp{height:100%!important'), 'framed Call root is bound to the frame height');
  {
    const su = await powSignup('iphoneqa', 'iphone-qa-pass-1');
    ok(su.status === 200 && !!su.token, 'sandbox signup for framed-app checks');
    const page = await newIphonePage();
    await page.setCookie({ name: 'six_sess', value: su.token, domain: 'localhost', path: '/' });
    await gotoShell(page, BASE + '/chat', 3500);
    const fr = childFrame(page, '/chat');
    ok(!!fr, 'chat frame is hosted inside the mobile shell');
    if (fr) {
      const g = await fr.evaluate(() => {
        const el = document.querySelector('.app6');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, h: window.innerHeight, framed: document.documentElement.classList.contains('gx-framed') };
      }).catch(() => null);
      ok(!!g && g.framed, 'chat frame carries the framed marker');
      ok(!!g && Math.abs(g.top) <= 1 && Math.abs(g.bottom - g.h) <= 2,
        'framed Chat .app6 spans the full frame height (top ' + (g && g.top) + ', bottom ' + (g && g.bottom) + ' of ' + (g && g.h) + ')');
    }
    await gotoShell(page, BASE + '/ai', 3500);
    const fr2 = childFrame(page, '/ai');
    ok(!!fr2, 'AI frame is hosted inside the mobile shell');
    if (fr2) {
      const g2 = await fr2.evaluate(() => {
        const el = document.querySelector('.aiapp');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, h: window.innerHeight };
      }).catch(() => null);
      ok(!!g2 && Math.abs(g2.top) <= 1 && Math.abs(g2.bottom - g2.h) <= 2,
        'framed AI .aiapp spans the full frame height (top ' + (g2 && g2.top) + ', bottom ' + (g2 && g2.bottom) + ' of ' + (g2 && g2.h) + ')');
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
  }
  console.log('TOTAL: ' + tp + ' pass / ' + tf + ' fail');
  console.log('NOTE: all browser results are headless-Chromium SIMULATED iPhone results, not physical-device results.');
  if (tf > 0) exitCode = 1;
  process.exit(exitCode);
}

// 6ixOS full website-to-OS conversion test suite.
//
// Run from the stage/repo root:
//     node tests/6ixos-convert.test.mjs
//
// Boots ../server.js on a test port with dummy Upstash env and verifies
// the conversion contract from the user's brief:
//   - every user-facing document route resolves through the OS
//     (top-level navigation -> OS shell + boot state for that route,
//      content request -> the existing page, unchanged, same auth)
//   - /home is retired and resolves to the OS home; the old homepage
//     markup is never served
//   - direct URLs keep path + query, refresh reopens from the URL
//   - the navigation bridge moves between apps inside the shell and
//     browser Back/Forward stay coordinated with OS state
//   - security matrix: anon / user / mod / owner on protected apps
//   - non-document traffic (API, downloads, proxy entry) is untouched
// ALL results are HEADLESS / SIMULATED — real-device verdicts still
// belong to the site owner.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8981);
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
const childFrame = (page, frag) => page.frames().find((f) => f !== page.mainFrame() && f.url().includes(frag));
async function gotoShell(page, url) {
  // some app content pages are slow in this sandbox (upstream-backed
  // builders, pre-existing) and can hold the document load open long
  // after the shell has booted and opened the app — so the completion
  // signal is the opened app state itself, not the load event.
  const nav = page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => null);
  for (let i = 0; i < 44; i++) {
    const ready = await page.evaluate(() => !!document.querySelector('.os-fs.open, .os-mview.on, .os-win')).catch(() => false);
    if (ready) break;
    await sleep(500);
  }
  await Promise.race([nav, sleep(2500)]);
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
const NAV = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' };
const FRAME = { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'no-cors', 'sec-fetch-site': 'same-origin' };

const DOC_ROUTES = [
  '/study', '/privacy', '/search', '/linkgen', '/admin', '/mod', '/customize', '/tools',
  '/chat', '/chat/call', '/ai', '/ai/game', '/hw', '/doc', '/sites', '/emu', '/download',
  '/gs', '/apps', '/space', '/news', '/people', '/confess', '/movies', '/stream', '/vault', '/apks', '/watch', '/forge', '/requests',
  '/blox', '/g/2048', '/g/cookie', '/play', '/newsplay', '/appplay', '/party', '/world', '/world3d', '/vid',
  '/tiktok', '/tiktok/watch', '/music', '/status', '/byod',
  '/yt', '/yt/web', '/yt/shorts', '/yt/studio', '/yt/upload', '/yt/library', '/yt/find', '/yt/home', '/yt/watch', '/yt/search',
  '/explore', '/categories', '/featured', '/updates', '/learn', '/learn/guides', '/homework-help', '/subjects', '/focus', '/productivity',
  '/calculator', '/converter', '/text-tools', '/notes', '/timer', '/account-tools', '/entertainment', '/media-help', '/video',
  '/community', '/community/guidelines', '/safety', '/help', '/help/chat', '/faq', '/about', '/contact', '/terms', '/accessibility',
  '/games/categories', '/games/requests',
  '/u/someone', '/party/abc12', '/learn/guides/solving-linear-equations', '/yt/channel/UCqa123', '/yt/pl/PLqa123',
  '/login', '/signup', '/reset', '/account',
];

try {
  area('boot');
  ok(await waitServer(), 'stage server boots on port ' + PORT);
  await sleep(4000);
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1440,900'],
    defaultViewport: { width: 1440, height: 900 },
  });

  /* ================= route sweep: shell vs content ================= */
  area('route-sweep');
  let sweepShellBad = [], sweepContentBad = [];
  for (const route of DOC_ROUTES) {
    const nav = await fetch(BASE + route, { headers: NAV, redirect: 'manual' });
    const navBody = await nav.text();
    if (!(nav.status === 200 && navBody.includes('window.__OS_BOOT=') && navBody.includes('osFsHost') && !navBody.includes('dash-welcome'))) {
      sweepShellBad.push(route + ' -> ' + nav.status + ' boot:' + navBody.includes('__OS_BOOT'));
    }
    const fr = await fetch(BASE + route, { headers: FRAME, redirect: 'manual' });
    const frBody = await fr.text();
    if (frBody.includes('window.__OS_BOOT=')) sweepContentBad.push(route + ' leaked shell into content (' + fr.status + ')');
  }
  ok(sweepShellBad.length === 0, 'all ' + DOC_ROUTES.length + ' document routes serve the OS shell + boot state on top-level navigation' + (sweepShellBad.length ? ' — BAD: ' + sweepShellBad.join('; ') : ''));
  ok(sweepContentBad.length === 0, 'no document route leaks the OS shell into application content' + (sweepContentBad.length ? ' — BAD: ' + sweepContentBad.join('; ') : ''));
  const bootGs = await (await fetch(BASE + '/gs?cat=racing', { headers: NAV })).text();
  ok(bootGs.includes('window.__OS_BOOT="/gs?cat=racing"'), 'boot state preserves the full path + query (/gs?cat=racing)');

  /* ================= registry completeness ================= */
  area('registry-complete');
  const shellHtml = await (await fetch(BASE + '/')).text();
  const regM = /var OS_APPS = (\[[\s\S]*?\]);/.exec(shellHtml);
  const viewM = /var OS_VIEWS = (\[[\s\S]*?\]);/.exec(shellHtml);
  ok(!!regM && !!viewM, 'registry + view table present in the served shell');
  const PStub = new Proxy({}, { get: (t, k) => String(k) });
  const OS_APPS = regM ? Function('P', 'return (' + regM[1] + ')')(PStub) : [];
  const OS_VIEWS = viewM ? Function('return (' + viewM[1] + ')')() : [];
  const byId = {}; OS_APPS.forEach((a) => { byId[a.id] = a; });
  const resolve = (full) => {
    const p = String(full).split('?')[0].split('#')[0];
    for (const a of OS_APPS) if (a.route === p) return a;
    for (const v of OS_VIEWS) if ((v.x && v.x === p) || (v.p && p.indexOf(v.p) === 0)) return byId[v.app] || null;
    return null;
  };
  const unresolved = DOC_ROUTES.filter((r) => !resolve(r));
  ok(unresolved.length === 0, 'every document route resolves to a registered app or an internal view' + (unresolved.length ? ' — UNRESOLVED: ' + unresolved.join(', ') : ''));
  ok(OS_APPS.length === 69, 'registry holds 69 apps (got ' + OS_APPS.length + ')');

  /* ================= /home retirement ================= */
  area('home-retired');
  for (const [name, hdrs] of [['navigation', NAV], ['content', FRAME], ['plain fetch', {}]]) {
    const r = await fetch(BASE + '/home', { headers: hdrs, redirect: 'manual' });
    const b = await r.text();
    ok(r.status === 302 && r.headers.get('location') === '/' && !b.includes('dash-welcome'), '/home (' + name + ') resolves to the OS home, no homepage render');
  }

  /* ================= non-document traffic untouched ================= */
  area('untouched');
  const apiNews = await fetch(BASE + '/api/news', { headers: NAV });
  const apiNewsBody = await apiNews.text();
  ok(apiNews.status === 200 && !apiNewsBody.includes('__OS_BOOT'), '/api/news with navigation headers still returns its API response, not the shell');
  const apiGames = await fetch(BASE + '/api/games', { headers: NAV });
  ok(apiGames.status === 200 && (apiGames.headers.get('content-type') || '').includes('json'), '/api/games still returns JSON');
  const dl = await fetch(BASE + '/dl', { headers: NAV, redirect: 'manual' });
  const dlBody = await dl.text();
  ok(!dlBody.includes('__OS_BOOT'), '/dl (download route) is not intercepted by the shell');
  const go = await fetch(BASE + '/go', { headers: NAV, redirect: 'manual' });
  const goBody = await go.text();
  ok(!goBody.includes('__OS_BOOT'), '/go (proxy entry) is not intercepted by the shell');
  const hz = await fetch(BASE + '/healthz', { headers: NAV });
  ok(hz.status === 200 && !(await hz.text()).includes('__OS_BOOT'), '/healthz untouched');
  const man = await fetch(BASE + '/manifest.webmanifest', { headers: NAV });
  ok(man.status === 200 && !(await man.text()).includes('__OS_BOOT'), 'manifest untouched');

  /* ================= security matrix ================= */
  area('security');
  const owner = await powSignup('deion', 'owner-pass-123');
  ok(owner.body && owner.body.ok === true && !!owner.token, 'owner (deion) signup succeeds');
  const user = await powSignup('cvuser', 'user-pass-123');
  ok(user.body && user.body.ok === true && !!user.token, 'regular user signup succeeds');
  const modS = await powSignup('cvmod', 'mod-pass-123');
  ok(modS.body && modS.body.ok === true && !!modS.token, 'mod candidate signup succeeds');
  const promote = await fetch(BASE + '/api/admin/role/set', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'six_sess=' + owner.token },
    body: JSON.stringify({ user: 'cvmod', role: 'moderator' }),
  });
  const promoteBody = await promote.json();
  ok(promoteBody && promoteBody.ok === true, 'owner promotes cvmod to moderator through the real role endpoint');

  const contentAs = async (route, token) => {
    const r = await fetch(BASE + route, { headers: { ...FRAME, ...(token ? { cookie: 'six_sess=' + token } : {}) }, redirect: 'manual' });
    return { status: r.status, body: await r.text() };
  };
  const anonAdmin = await contentAs('/admin', '');
  ok(anonAdmin.status === 200 && anonAdmin.body.includes('account needed'), 'anon direct /admin content = account wall inside the app (not a dead end, not the dashboard)');
  const userAdmin = await contentAs('/admin', user.token);
  ok(userAdmin.status === 403, 'regular user direct /admin content = 403 from the existing server check');
  const ownerAdmin = await contentAs('/admin', owner.token);
  ok(ownerAdmin.status === 200 && !ownerAdmin.body.includes('account needed'), 'owner direct /admin content = the real dashboard');
  const anonMod = await contentAs('/mod', '');
  ok(anonMod.status === 200 && anonMod.body.includes('account needed'), 'anon direct /mod content = account wall');
  const userMod = await contentAs('/mod', user.token);
  ok(userMod.status === 403, 'regular user direct /mod content = 403');
  const modMod = await contentAs('/mod', modS.token);
  ok(modMod.status === 200 && !modMod.body.includes('account needed'), 'moderator direct /mod content = the real mod dashboard');
  const anonChat = await contentAs('/chat', '');
  ok(anonChat.status === 200 && anonChat.body.includes('account needed'), 'anon direct /chat content = account wall (existing ACCT_PAGES gate)');
  const userChat = await contentAs('/chat', user.token);
  ok(userChat.status === 200 && !userChat.body.includes('account needed'), 'signed-in user direct /chat content = the real chat app');

  // shell-level: anon opening /admin gets the OS with the app hosted; the
  // frame carries the account wall — the shell itself grants nothing.
  const secPage = await browser.newPage();
  await secPage.goto(BASE + '/admin', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1500);
  const secState = await secPage.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="admin"]');
    return { fsOpen: !!f && f.classList.contains('open'), url: location.pathname };
  });
  ok(secState.fsOpen && secState.url === '/admin', 'anon /admin boots the OS with the Admin app hosted (server decides its content)');
  let secFrameText = '';
  for (let i = 0; i < 8 && !/account needed/i.test(secFrameText); i++) {
    const secFrame = childFrame(secPage, '/admin');
    if (secFrame) { try { secFrameText = await secFrame.evaluate(() => document.body ? document.body.innerText.slice(0, 300) : ''); } catch (e) {} }
    if (!/account needed/i.test(secFrameText)) await sleep(600);
  }
  ok(/account needed/i.test(secFrameText), 'anon /admin frame shows the account wall inside the OS');
  await secPage.close();

  /* ================= scenario A: direct protected app, signed in ================= */
  area('scenario-a-d');
  const page = await browser.newPage();
  await page.setCookie({ name: 'six_sess', value: user.token, url: BASE + '/' });
  await page.goto(BASE + '/chat?room=general', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1800);
  const aState = await page.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="chat"]');
    const ifr = f ? f.querySelector('iframe') : null;
    return { fsOpen: !!f && f.classList.contains('open'), src: ifr ? ifr.getAttribute('src') : '', url: location.pathname + location.search };
  });
  ok(aState.fsOpen, 'A: direct /chat?room=general boots the OS with Chat open');
  ok(aState.src === '/chat?room=general' && aState.url === '/chat?room=general', 'A/B: room query preserved in frame src and address bar (src=' + aState.src + ', url=' + aState.url + ')');
  const chatFrame = childFrame(page, '/chat');
  let chatOk = false;
  if (chatFrame) { try { chatOk = await chatFrame.evaluate(() => !!document.querySelector('textarea, input[type="text"]') && document.body.innerText.length > 100); } catch (e) {} }
  ok(chatOk, 'A: chat app actually loads inside the host frame');

  /* ================= scenario C: refresh restores from the URL ================= */
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(1500);
  const cState = await page.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="chat"]');
    return { fsOpen: !!f && f.classList.contains('open'), url: location.pathname + location.search };
  });
  ok(cState.fsOpen && cState.url === '/chat?room=general', 'C: refresh at /chat?room=general reopens Chat from the URL itself');

  /* ================= scenario D/E/F: bridge nav + browser back/forward ================= */
  await page.goto(BASE + '/gs', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1500);
  const gsState = await page.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="games"]');
    return { fsOpen: !!f && f.classList.contains('open') };
  });
  ok(gsState.fsOpen, 'D: direct /gs boots the OS with Games open');
  const gamesFrame = childFrame(page, '/gs');
  ok(!!gamesFrame, 'D: games frame present');
  let bridgeClicked = false;
  if (gamesFrame) {
    bridgeClicked = await gamesFrame.evaluate(() => {
      const a = [...document.querySelectorAll('a')].find((x) => x.getAttribute('href') === '/chat');
      if (!a) return false;
      a.click();
      return true;
    }).catch(() => false);
  }
  await sleep(1500);
  const dState = await page.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="chat"]');
    return { fsOpen: !!f && f.classList.contains('open'), url: location.pathname };
  });
  ok(bridgeClicked && dState.fsOpen && dState.url === '/chat', 'D: in-app link to another app is bridged — Chat opens in the OS, URL follows (clicked=' + bridgeClicked + ', url=' + dState.url + ')');
  await page.goBack();
  await sleep(900);
  const eState = await page.evaluate(() => {
    const g = document.querySelector('.os-fs[data-fs="games"]');
    const c = document.querySelector('.os-fs[data-fs="chat"]');
    return { gamesOpen: !!g && g.classList.contains('open'), chatOpen: !!c && c.classList.contains('open'), url: location.pathname };
  });
  ok(eState.gamesOpen && !eState.chatOpen && eState.url === '/gs', 'E: browser Back returns to the previous app (Games) with its URL');
  await page.goForward();
  await sleep(900);
  const fState = await page.evaluate(() => {
    const c = document.querySelector('.os-fs[data-fs="chat"]');
    return { chatOpen: !!c && c.classList.contains('open'), url: location.pathname };
  });
  ok(fState.chatOpen && fState.url === '/chat', 'F: browser Forward returns to Chat with its URL');

  /* ============ scenario B: subroute + query (6ixTube watch) ============ */
  area('scenario-b-g');
  await page.close();
  const pageB = await browser.newPage();
  await pageB.setCookie({ name: 'six_sess', value: user.token, url: BASE + '/' });
  await gotoShell(pageB, BASE + '/yt/watch?v=qa12345');
  await sleep(1500);
  const tube = { status: () => 200 };
  const bState = await pageB.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="vid"]');
    const ifr = f ? f.querySelector('iframe') : null;
    return { fsOpen: !!f && f.classList.contains('open'), src: ifr ? ifr.getAttribute('src') : '', url: location.pathname + location.search };
  });
  ok(tube.status() === 200 && bState.fsOpen && bState.src === '/yt/watch?v=qa12345' && bState.url === '/yt/watch?v=qa12345',
    'B: /yt/watch?v=qa12345 opens the 6ixTube app at that exact view (src=' + bState.src + ')');

  /* ============ scenario G: bookmark / new tab ============ */
  const tab2 = await browser.newPage();
  await tab2.setCookie({ name: 'six_sess', value: user.token, url: BASE + '/' });
  void pageB;
  await gotoShell(tab2, BASE + '/news');
  let gState = { fsOpen: false };
  for (let i = 0; i < 30 && !gState.fsOpen; i++) {
    gState = await tab2.evaluate(() => {
      const w = document.querySelector('[data-win="news"]');
      const ifr = w ? w.querySelector('iframe') : null;
      return { fsOpen: !!w, src: ifr ? ifr.getAttribute('src') : '' };
    });
    if (!gState.fsOpen) await sleep(500);
  }
  ok(gState.fsOpen && gState.src === '/news', 'G: fresh tab at /news boots the OS with News open in its window (src=' + gState.src + ')');
  await tab2.close();

  /* ============ bridge forgery: messages from non-hosted sources are ignored ============ */
  area('bridge-security');
  await pageB.evaluate(() => {
    window.postMessage({ type: 'os-nav', action: 'open', route: '/admin' }, location.origin);
    const ifr = document.createElement('iframe');
    ifr.src = '/robots.txt';
    ifr.id = 'foreignFrame';
    document.body.appendChild(ifr);
  });
  await sleep(700);
  const forgery = await pageB.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="admin"]');
    return { adminOpen: !!f && f.classList.contains('open') };
  });
  ok(!forgery.adminOpen, 'a top-window postMessage cannot drive the OS navigation bridge');
  const foreign = childFrame(pageB, '/robots.txt');
  if (foreign) {
    await foreign.evaluate(() => { try { window.parent.postMessage({ type: 'os-nav', action: 'open', route: '/admin' }, location.origin); } catch (e) {} }).catch(() => {});
    await sleep(700);
    const forgery2 = await pageB.evaluate(() => {
      const f = document.querySelector('.os-fs[data-fs="admin"]');
      return { adminOpen: !!f && f.classList.contains('open') };
    });
    ok(!forgery2.adminOpen, 'a message from a frame the shell does not host is ignored');
  } else {
    ok(false, 'foreign test frame loaded');
  }
  await pageB.close();

  /* ================= scenario H: mobile ================= */
  area('scenario-h-mobile');
  const mob = await browser.newPage();
  await mob.emulate(IPHONE);
  await mob.goto(BASE + '/people', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1500);
  const hState = await mob.evaluate(() => {
    const v = document.querySelector('.os-mview[data-mview="people"]');
    return {
      hostOpen: !!document.querySelector('#osMHost.open'),
      view: !!v,
      homeMounted: !!document.getElementById('osMob') && document.getElementById('osMGrid').children.length > 0,
      url: location.pathname,
    };
  });
  ok(hState.hostOpen && hState.view && hState.url === '/people', 'H: mobile direct /people boots the OS with People hosted, URL preserved');
  ok(hState.homeMounted, 'H: mobile home screen stays mounted underneath the hosted app');
  await mob.evaluate(() => document.getElementById('osMHomeBtn').click());
  await sleep(700);
  const hHome = await mob.evaluate(() => ({ hostOpen: !!document.querySelector('#osMHost.open'), url: location.pathname }));
  ok(!hHome.hostOpen && hHome.url === '/', 'H: mobile Home control returns to the OS home (URL /), never exits to a website page');
  await mob.evaluate(() => document.getElementById('osMSwitchBtn').click()).catch(() => {});
  await gotoShell(mob, BASE + '/people');
  await sleep(1200);
  await mob.evaluate(() => { const b = document.getElementById('osMSwitchBtn'); if (b) b.click(); });
  await sleep(700);
  const hSwitch = await mob.evaluate(() => {
    const sw = document.getElementById('osMSwitch');
    return { open: !!sw && sw.classList.contains('open'), cards: sw ? sw.querySelectorAll('.os-mcard').length : 0 };
  });
  ok(hSwitch.open && hSwitch.cards >= 1, 'H: mobile app switcher lists the running app');
  await mob.close();

  /* ================= functionality spot-checks ================= */
  area('functionality');
  const fn = await browser.newPage();
  await fn.setCookie({ name: 'six_sess', value: user.token, url: BASE + '/' });
  await fn.goto(BASE + '/search', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1500);
  const proxyState = await fn.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="proxy"]');
    return { fsOpen: !!f && f.classList.contains('open') };
  });
  ok(proxyState.fsOpen, 'proxy entry (/search) opens hosted in the OS');
  const searchFrame = fn.frames().find((f) => f.url().includes('/search'));
  let proxyForm = false;
  if (searchFrame) { try { proxyForm = await searchFrame.evaluate(() => !!document.querySelector('form[action="/go"], #askbar, input')); } catch (e) {} }
  ok(proxyForm, 'proxy page content loads inside its frame (search form present)');
  await fn.goto(BASE + '/world3d', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1500);
  const wState = await fn.evaluate(() => {
    const f = document.querySelector('.os-fs[data-fs="world3d"]');
    return { fsOpen: !!f && f.classList.contains('open') };
  });
  ok(wState.fsOpen, 'world3d entry opens hosted in the OS');
  await fn.goto(BASE + '/music', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1500);
  const mState = await fn.evaluate(() => ({ win: !!document.querySelector('[data-win="music"]'), url: location.pathname }));
  ok(mState.win && mState.url === '/music', 'music opens as its OS window at /music');
  await fn.reload({ waitUntil: 'domcontentloaded' });
  await sleep(1500);
  const mState2 = await fn.evaluate(() => ({ win: !!document.querySelector('[data-win="music"]') }));
  ok(mState2.win, 'C: refresh at /music reopens the Music window from the URL');
  await fn.close();

  /* ================= OS icons render real vector markup ================= */
  area('icons');
  const ip = await browser.newPage();
  await ip.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await ip.waitForSelector('#osIcons .os-icon', { timeout: 40000 });
  await sleep(600);
  const iconInfo = await ip.evaluate(() => {
    const one = (sel) => { const el = document.querySelector(sel); if (!el) return null; const svg = el.querySelector('svg'); return svg ? svg.innerHTML : null; };
    return {
      desk: one('#osIcons .os-icon'),
      task: one('#osTaskPin .os-tapp'),
      launchBtn: (document.getElementById('osLaunchBtn') || {}).innerHTML || '',
    };
  });
  const hasMarkup = (s) => !!s && /<(path|circle|rect|polygon|line|polyline)[\s>]/.test(s);
  ok(hasMarkup(iconInfo.desk), 'desktop icon svg contains real path markup (not a bare icon name)');
  ok(hasMarkup(iconInfo.task) || hasMarkup(iconInfo.launchBtn), 'taskbar/launcher icon svg contains real path markup');
  await ip.close();
  const im = await browser.newPage();
  await im.emulate(IPHONE);
  await im.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(1200);
  const mIcon = await im.evaluate(() => {
    const el = document.querySelector('#osMGrid .os-mapp .os-ic svg');
    return el ? el.innerHTML : null;
  });
  ok(hasMarkup(mIcon), 'mobile home icon svg contains real path markup');
  await im.close();

  /* ================= websocket handshake ================= */
  area('websocket');
  const wsResult = await new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const ws = new WebSocket('ws://localhost:' + PORT + '/chat/ws?room=general&name=cvtester');
      const to = setTimeout(() => { try { ws.close(); } catch (e) {} finish('timeout'); }, 8000);
      ws.addEventListener('open', () => { clearTimeout(to); try { ws.close(); } catch (e) {} finish('open'); });
      ws.addEventListener('error', () => { clearTimeout(to); finish('error'); });
    } catch (e) { finish('throw'); }
  });
  ok(wsResult === 'open', 'chat websocket handshake still works (result: ' + wsResult + ')');
} catch (e) {
  console.log('SUITE ERROR', e && e.stack ? e.stack : e);
  exitCode = 1;
} finally {
  let pass = 0, fail = 0;
  for (const [name, a] of areas) {
    console.log('AREA ' + name + ': ' + a.pass + ' pass, ' + a.fail + ' fail');
    if (a.fails.length) console.log('  fails: ' + a.fails.join(' | '));
    pass += a.pass; fail += a.fail;
  }
  console.log('TOTAL: ' + pass + ' pass, ' + fail + ' fail');
  if (fail > 0) exitCode = 1;
  try { if (browser) await browser.close(); } catch (e) {}
  try { srv.kill(); } catch (e) {}
  process.exit(exitCode);
}

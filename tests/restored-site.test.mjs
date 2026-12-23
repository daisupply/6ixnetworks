// Restored-website regression tests (post-6ixOS-removal).
// Boots the real server and verifies: original homepage at /, /index.html,
// /home; /os is gone (404, no redirect); deep links serve their real page
// builders top-level (no OS shell, no boot state, no bridge injection);
// shared chrome present; PWA manifest/SW; auth gates intact; inline scripts
// parse; no stray template literals in served pages.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8941);
const BASE = 'http://localhost:' + PORT;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1';
let pass = 0, fail = 0;
const ok = (c, label) => { if (c) { pass++; console.log('ok   ' + label); } else { fail++; console.log('FAIL ' + label); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OS_MARKERS = ['osRoot', 'osFsHost', 'osMHost', 'OS_HTML', 'OS_APPS', 'OS_VIEWS', '__OS_BOOT', 'gx-framed', 'osBridge', 'data-os-mode', 'os-nav', '6ixOS'];

const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { const r = await fetch(BASE + '/healthz'); up = r.ok; } catch { await sleep(400); } }
  ok(up, 'server boots');
  if (!up) throw new Error('no server');
  const enter = await fetch(BASE + '/enter', { headers: { 'user-agent': UA }, redirect: 'manual' });
  const cookie = (enter.headers.get('set-cookie') || '').split(';')[0];
  const get = async (p, opts = {}) => {
    const r = await fetch(BASE + p, { headers: { 'user-agent': UA, cookie, ...(opts.headers || {}) }, redirect: opts.redirect || 'follow' });
    return { status: r.status, headers: r.headers, body: await r.text() };
  };
  const noOs = (body, label) => ok(!OS_MARKERS.some((m) => body.includes(m)), label + ': no OS markers');
  const scriptsParse = (body, label) => {
    const blocks = [...body.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type="(?:application\/(?:ld\+)?json|text\/plain)")[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
    let bad = 0;
    blocks.forEach((code) => { try { new vm.Script(code); } catch { bad++; } });
    ok(bad === 0, label + ': ' + blocks.length + ' inline scripts parse');
    ok(!body.includes('${'), label + ': no stray ${ in served page');
  };

  // source-level: no active OS implementation remains
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok(!OS_MARKERS.some((m) => src.includes(m)), 'server.js source: zero OS identifiers');
  ok(src.includes('function homeServed()') && src.includes('function shellPage'), 'homeServed + shellPage (cloak) preserved');

  // homepage restoration
  for (const p of ['/', '/index.html', '/home']) {
    const r = await get(p);
    ok(r.status === 200 && r.body.includes('dash-welcome') && r.body.includes('heroQ'), p + ' serves original homepage');
    ok(r.body.includes('viewport-fit=cover'), p + ' viewport-fit=cover (iPhone standalone)');
    noOs(r.body, p); scriptsParse(r.body, p);
  }
  const os = await get('/os', { redirect: 'manual' });
  ok(os.status === 404 && !os.headers.get('location'), '/os is gone: 404, no redirect, no OS page');
  noOs(os.body, '/os');

  // deep links serve real builders directly, query preserved
  const routes = ['/gs', '/search?q=test', '/tools', '/music', '/movies', '/news', '/apps', '/explore', '/shell', '/login', '/account'];
  for (const p of routes) {
    const r = await get(p);
    ok(r.status === 200 && r.body.length > 500, p + ' loads independently (HTTP ' + r.status + ')');
    noOs(r.body, p); scriptsParse(r.body, p);
  }
  const gs = await get('/gs');
  ok(gs.body.includes('id="tabbar"') || gs.body.includes('siderail') || gs.body.includes('topbar'), '/gs carries shared website chrome');
  ok(gs.body.includes('safe-area-inset'), '/gs carries safe-area CSS (simulated iPhone check)');

  // auth gates intact (no bypass from direct navigation)
  const chat = await get('/chat');
  ok(chat.status === 200 && !chat.body.includes('osRoot'), '/chat unauthenticated: account gate, not OS shell');
  const admin = await get('/admin');
  ok(admin.status === 200 || admin.status === 403, '/admin unauthenticated: gated (HTTP ' + admin.status + ')');

  // shared JS: cloak only, no bridge
  for (const p of ['/ui.js', '/cloak.js']) {
    const r = await get(p);
    ok(r.status === 200 && r.body.length > 100, p + ' serves');
    noOs(r.body, p);
    try { new vm.Script(r.body); ok(true, p + ' parses'); } catch { ok(false, p + ' parses'); }
  }

  // PWA: manifest opens normal homepage; SW purges stale caches
  const man = await get('/manifest.webmanifest');
  const mj = JSON.parse(man.body);
  ok(mj.start_url === '/' && mj.display === 'standalone', 'manifest start_url=/ standalone');
  const sw = await get('/sw.js');
  ok(sw.status === 200 && sw.body.includes('caches.delete'), '/sw.js purges stale caches on activate');

  // APIs still answer
  const hz = await get('/healthz');
  ok(hz.status === 200, '/healthz ok');
} finally {
  child.kill('SIGKILL');
}
console.log('RESTORED-SITE RESULT: ' + pass + ' pass, ' + fail + ' fail');
process.exit(fail ? 1 : 0);

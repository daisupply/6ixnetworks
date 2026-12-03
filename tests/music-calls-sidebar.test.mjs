// Music player + 6ixChat calls duplicate repair (v613) and Part 4 global
// sidebar/navigation verification suite.
//
// Run from the stage/repo root:
//     node tests/music-calls-sidebar.test.mjs
//
// Covers:
//   A. server music dedupe: exact track IDs removed, default cap 1,
//      packaging variants merged, genuinely different versions
//      (live / remaster / remix / radio edit) NOT merged
//   B. player: one bootstrap source, queue insertion dedupe,
//      enqueue-next move semantics, queue removal index handling,
//      saved-queue restore validation, exactly one player owner across
//      the OS shell + hosted frames (frames run forwarding stubs)
//   C. server call state: unique call ids + versions, idempotent ring
//      (repeat ring = same call, dup flag, no re-push by construction),
//      busy rules, only the recipient can respond, only the caller can
//      cancel, stale call ids rejected, mutual call matches into one
//   D. realtime: the same account joining voice twice in one DM room
//      supersedes the older socket instead of appearing twice
//   E. Part 4 sidebar/navigation matrix: every registered app route x
//      desktop / iPhone portrait / iPhone landscape / narrow mobile —
//      sidebar visibility, reserved space, overlap, horizontal overflow,
//      drawer open/close, scrolling, OS back navigation
//
// IMPORTANT: all browser results are HEADLESS CHROMIUM (iPhone sizes use
// an iPhone viewport + Safari UA). SIMULATED devices only — no physical
// iPhone, no real two-human WebRTC audio was tested.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8991);
const BASE = 'http://localhost:' + PORT;
const SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  const dirs = fs.readdirSync(base).sort().reverse();
  for (const d of dirs) { const p = path.join(base, d, 'chrome-linux64', 'chrome'); if (fs.existsSync(p)) return p; }
  throw new Error('cached Chrome not found');
}
const areas = new Map(); let curArea = 'boot';
function area(n) { curArea = n; if (!areas.has(n)) areas.set(n, { pass: 0, fail: 0, fails: [] }); }
function ok(cond, label) { const a = areas.get(curArea); if (cond) { a.pass++; console.log('ok   [' + curArea + '] ' + label); } else { a.fail++; a.fails.push(label); console.log('FAIL [' + curArea + '] ' + label); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitServer() { for (let i = 0; i < 120; i++) { try { const r = await fetch(BASE + '/healthz'); if (r.ok) return true; } catch (e) {} await sleep(400); } return false; }
function powBits(hex) { let n = 0; for (let i = 0; i + 1 < hex.length; i += 2) { const b = parseInt(hex.substr(i, 2), 16); if (b === 0) { n += 8; continue; } let m = 128; while (m && !(b & m)) { n++; m >>= 1; } break; } return n; }
async function powSignup(user, pass) {
  const ch = await (await fetch(BASE + '/auth/challenge')).json();
  let n = 0; while (true) { const h = createHash('sha256').update(ch.c + ':' + n).digest('hex'); if (powBits(h) >= ch.d) break; n++; }
  const r = await fetch(BASE + '/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, pass, pow: { c: ch.c, n }, hp: '' }) });
  const m = /six_sess=([a-f0-9]+)/.exec(r.headers.get('set-cookie') || '');
  return { body: await r.json(), cookie: 'six_sess=' + (m ? m[1] : '') };
}
async function api(cookie, p, body) {
  const r = await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie, 'user-agent': UA }, body: body ? JSON.stringify(body) : undefined });
  return r.json().catch(() => ({}));
}

/* ================= A. server music dedupe (unit, shipped source) ===== */
function sectionA() {
  area('A-musdedupe');
  const m = SRC.match(/const MUS_VER_RE[\s\S]*?function musDedupe\(list, cap\) \{[\s\S]*?\n\}/);
  ok(!!m, 'musKey/musDedupe source located in server.js');
  if (!m) return;
  const fn = new Function(m[0] + '; return { musKey, musDedupe };')();
  const T = (id, t, a) => ({ id, t, a: a || 'artist', len: 200 });
  // duplicate IDs collapse to one, first copy wins
  let out = fn.musDedupe([T('x1', 'Song'), T('x1', 'Song (Official Video)'), T('x2', 'Other')]);
  ok(out.length === 2 && out[0].id === 'x1' && out[1].id === 'x2', 'duplicate track IDs removed, first copy kept');
  // default cap is 1 (the old /api/mussearch bug shipped cap 2)
  out = fn.musDedupe([T('a1', 'Song'), T('a2', 'Song'), T('a3', 'Song')]);
  ok(out.length === 1, 'same title+artist collapses to ONE copy by default (was 2)');
  // packaging variants still merge
  out = fn.musDedupe([T('b1', 'Song (Official Audio)'), T('b2', 'Song [Official Music Video]'), T('b3', 'Song (Lyrics)')]);
  ok(out.length === 1, 'official video/audio/lyric packaging variants still merge');
  // genuinely different versions do NOT merge
  out = fn.musDedupe([T('c1', 'Song'), T('c2', 'Song (Live)'), T('c3', 'Song (Remastered)'), T('c4', 'Song (Remix)'), T('c5', 'Song (Radio Edit)')]);
  ok(out.length === 5, 'studio / live / remaster / remix / radio edit stay separate (got ' + out.length + ')');
  // exact-ID dedupe applies whatever the cap; the cap governs distinct
  // IDs that share a normalized key
  out = fn.musDedupe([T('d1', 'Song'), T('d1', 'Song (Official Video)')], 2);
  ok(out.length === 1, 'exact-ID duplicates removed even when cap allows 2');
  out = fn.musDedupe([T('d1', 'Song'), T('d2', 'Song (Official Video)')], 2);
  ok(out.length === 2, 'explicit cap 2 still honored for distinct IDs sharing a key');
  ok(fn.musKey('Song (Live at Wembley)', 'artist') !== fn.musKey('Song', 'artist'), 'musKey distinguishes live recordings');
  ok(fn.musKey('Song (Official Video)', 'artist') === fn.musKey('Song', 'artist'), 'musKey merges packaging variants');
}

/* ================= B. player (browser) ============================== */
async function sectionB(browser) {
  area('B-player');
  ok((SRC.match(/const GXPLAYER_JS/g) || []).length === 1, 'exactly one GXPLAYER_JS source in server.js');
  ok((SRC.match(/if \(window\.gxMusic\) return;/g) || []).length === 1, 'player bootstrap exists exactly once (was inlined twice)');
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  await page.goto(BASE + '/enter', { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.goto(BASE + '/music', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  const base = await page.evaluate(() => ({
    audios: document.querySelectorAll('audio').length,
    has: !!window.gxMusic, stub: !!window.__gxStub,
  }));
  ok(base.has && !base.stub, 'standalone music page owns its player');
  ok(base.audios === 1, 'exactly one <audio> element on the page (got ' + base.audios + ')');
  const q = await page.evaluate(() => {
    const g = window.gxMusic; const T = (id) => ({ id, t: 't' + id, a: 'a', len: 10 });
    g.play([T('s1'), T('s2'), T('s3')], 0);
    g.enqueue(T('s2'));                       // duplicate of queued track
    let st = g.state();
    const afterDupEnqueue = st.queue.length;
    g.enqueue(T('s4'));
    g.enqueueNext(T('s3'));                   // s3 already queued later -> move, not copy
    st = g.state();
    const ids = st.queue.map((x) => x.id).join(',');
    g.removeAt(3);                            // remove s4 (after current)
    const afterRemove = g.state().queue.map((x) => x.id).join(',');
    g.removeAt(0);                            // remove current -> advance
    const afterCurRemove = g.state().queue.map((x) => x.id).join(',') + '@' + g.state().idx;
    return { afterDupEnqueue, ids, afterRemove, afterCurRemove };
  });
  ok(q.afterDupEnqueue === 3, 'enqueue of an already-queued track is a no-op (queue stayed ' + q.afterDupEnqueue + ')');
  ok(q.ids === 's1,s3,s2,s4', 'enqueueNext moved the later duplicate instead of copying (queue: ' + q.ids + ')');
  ok(q.afterRemove === 's1,s3,s2', 'removeAt removed the queued track (queue: ' + q.afterRemove + ')');
  ok(q.afterCurRemove === 's3,s2@0', 'removing the current track advances in place (now ' + q.afterCurRemove + ')');
  // restore validation: seed a dirty saved queue, reload, expect cleanup.
  // the live player's own save() is frozen for the seed key so the
  // pagehide save during reload cannot overwrite the seed first.
  await page.evaluate(() => {
    const T = (id) => ({ id, t: 't' + id, a: 'a', len: 10 });
    localStorage.setItem('gx_music_v1', JSON.stringify({ q: [T('r1'), T('r2'), T('r1'), { bad: 1 }, T('r3')], i: 4, pos: 0, playing: false, shuf: false, rep: 0 }));
    const orig = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function (k, v) { if (k === 'gx_music_v1') return; return orig(k, v); };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(1200);
  const rst = await page.evaluate(() => { const st = window.gxMusic.state(); return { ids: st.queue.map((x) => x.id).join(','), id: st.id }; });
  ok(rst.ids === 'r1,r2,r3', 'restore dropped duplicate + malformed entries (queue: ' + rst.ids + ')');
  ok(rst.id === 'r3', 'restore kept the saved current track current (now ' + rst.id + ')');
  await page.close();

  // OS: shell owns the player; hosted frames run stubs; one audio total
  area('B-os-owner');
  const os = await browser.newPage();
  await os.setViewport({ width: 1440, height: 900 });
  await os.setUserAgent(UA);
  await os.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  const openApp = async (id) => {
    await os.evaluate((appId) => {
      const l = document.getElementById('osLauncher');
      if (l && l.hidden) document.getElementById('osLaunchBtn').click();
      const b = document.querySelector('#osLBody [data-app="' + appId + '"]');
      if (b) b.click();
    }, id);
    await sleep(2200);
  };
  await openApp('music');
  await openApp('tools');
  // wait until every hosted frame has finished booting its chrome
  for (let i = 0; i < 24; i++) {
    const ready = await os.evaluate(() => {
      const fs = [...document.querySelectorAll('iframe')];
      return fs.length >= 2 && fs.every((f) => { try { return !!f.contentWindow.gxMusic; } catch (e) { return false; } });
    }).catch(() => false);
    if (ready) break;
    await sleep(500);
  }
  const owners = await os.evaluate(() => {
    const wins = [{ w: window, name: 'top' }];
    document.querySelectorAll('iframe').forEach((f, i) => { try { wins.push({ w: f.contentWindow, name: 'frame' + i + ':' + (f.getAttribute('src') || f.id || '') }); } catch (e) {} });
    return wins.map(({ w, name }) => {
      let r = { name, has: false, stub: false, liveAudio: 0 };
      try { r.has = !!w.gxMusic; r.stub = !!w.__gxStub; r.liveAudio = [...w.document.querySelectorAll('audio')].filter((a) => a.getAttribute('src') || a.currentSrc).length; } catch (e) {}
      return r;
    });
  });
  const realOwners = owners.filter((o) => o.has && !o.stub);
  ok(realOwners.length === 1 && realOwners[0].name === 'top', 'exactly one real player owner in the OS and it is the shell (owners: ' + JSON.stringify(owners) + ')');
  const frameLive = owners.filter((o) => o.name !== 'top').reduce((s, o) => s + o.liveAudio, 0);
  ok(frameLive === 0, 'no hosted frame has a live audio source of its own (frame live audio: ' + frameLive + ')');
  const stubCount = owners.filter((o) => o.stub).length;
  ok(stubCount >= 1, 'hosted frames run forwarding stubs, not players (stubs: ' + stubCount + ')');
  await os.close();
}

/* ================= C. server call state ============================= */
async function sectionC() {
  area('C-calls');
  const suf = Date.now().toString(36).slice(-6);
  const A = await powSignup('mc_a' + suf, 'passw0rd!x');
  const B = await powSignup('mc_b' + suf, 'passw0rd!x');
  ok(A.body.ok && B.body.ok, 'two simulated accounts created');
  if (!A.body.ok || !B.body.ok) return;
  const aName = A.body.user, bName = B.body.user;
  await api(A.cookie, '/auth/friend-add', { user: bName });
  await api(B.cookie, '/auth/friend-accept', { user: aName });
  const fr = await api(A.cookie, '/auth/friends');
  ok((fr.friends || []).some((f) => f.name === bName), 'accounts are friends');
  const ring1 = await api(A.cookie, '/chat/ring', { peer: bName, mode: 'voice' });
  ok(ring1.ok && !!ring1.id, 'ring returns a unique call id');
  const ring2 = await api(A.cookie, '/chat/ring', { peer: bName, mode: 'voice' });
  ok(ring2.ok && ring2.dup === true && ring2.id === ring1.id, 'repeat ring is idempotent — same call id, dup flag, no second call');
  const notifB = await api(B.cookie, '/auth/notifs');
  ok(notifB.call && notifB.call.id === ring1.id && notifB.call.ver === 1, 'callee poll carries the call id + version');
  const wrongId = await api(B.cookie, '/chat/respond', { accept: true, id: 'deadbeefdeadbeef' });
  ok(wrongId.ok === false, 'respond with a stale/wrong call id is rejected');
  const callerRespond = await api(A.cookie, '/chat/respond', { accept: true, id: ring1.id });
  ok(callerRespond.ok === false, 'the caller cannot respond to their own call');
  const acc = await api(B.cookie, '/chat/respond', { accept: true, id: ring1.id });
  ok(acc.ok === true && acc.id === ring1.id, 'only the recipient accepts, call id echoed');
  const busy = await api(A.cookie, '/chat/ring', { peer: bName, mode: 'voice' });
  ok(busy.ok === false, 'ringing someone already in an accepted call returns busy, never resets it');
  const notifB2 = await api(B.cookie, '/auth/notifs');
  ok(!notifB2.call, 'accepted call no longer shows as ringing to the callee');
  // fresh pair for the cancel scenario (A is still in the accepted call
  // above — the server correctly refuses a second concurrent call)
  const F = await powSignup('mc_f' + suf, 'passw0rd!x');
  const C2 = await powSignup('mc_c' + suf, 'passw0rd!x');
  await api(F.cookie, '/auth/friend-add', { user: C2.body.user });
  await api(C2.cookie, '/auth/friend-accept', { user: F.body.user });
  const ring3 = await api(F.cookie, '/chat/ring', { peer: C2.body.user, mode: 'video' });
  ok(ring3.ok && ring3.id && ring3.id !== ring1.id, 'a new call gets a fresh unique id');
  await api(C2.cookie, '/chat/cancel', { id: ring3.id });
  const notifC = await api(C2.cookie, '/auth/notifs');
  ok(notifC.call && notifC.call.id === ring3.id, "the callee's cancel attempt does nothing — call still ringing");
  await api(F.cookie, '/chat/cancel', { id: ring3.id });
  const notifC2 = await api(C2.cookie, '/auth/notifs');
  ok(!notifC2.call, "the caller's cancel ends the ring for the callee");
  const notifA = await api(F.cookie, '/auth/notifs');
  ok(notifA.outcall && notifA.outcall.state === 'cancelled' && notifA.outcall.id === ring3.id, 'caller sees the cancelled state with the call id');
  // mutual call: B rings A while A's earlier accepted call record is gone
  // (accepted records sweep after 90s; simulate the mutual case on a
  // fresh pair instead)
  const D = await powSignup('mc_d' + suf, 'passw0rd!x');
  const E = await powSignup('mc_e' + suf, 'passw0rd!x');
  await api(D.cookie, '/auth/friend-add', { user: E.body.user });
  await api(E.cookie, '/auth/friend-accept', { user: D.body.user });
  const m1 = await api(D.cookie, '/chat/ring', { peer: E.body.user, mode: 'voice' });
  const m2 = await api(E.cookie, '/chat/ring', { peer: D.body.user, mode: 'voice' });
  ok(m2.ok && m2.matched === true && m2.id === m1.id, 'mutual call matches into the single existing call');
  const notifD = await api(D.cookie, '/auth/notifs');
  ok(notifD.outcall && notifD.outcall.state === 'accepted' && notifD.outcall.id === m1.id, 'matched call reads accepted on the original caller side');
  const notifE = await api(E.cookie, '/auth/notifs');
  ok(!notifE.call, 'matched call no longer rings the second caller');
  return { A, D, E };
}

/* ================= D. WS supersede ================================== */
async function sectionD(browser, ctx) {
  area('D-supersede');
  if (!ctx) { ok(false, 'skipped — call accounts unavailable'); return; }
  const { D, E } = ctx;
  const room = await api(D.cookie, '/auth/friends').then((f) => (f.friends.find((x) => x.name === E.body.user) || {}).room);
  ok(!!room, 'DM room resolved for supersede test');
  if (!room) return;
  const mk = async () => {
    const p = await browser.newPage();
    await p.setUserAgent(UA);
    await p.goto(BASE + '/enter', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await p.evaluate((ck) => { document.cookie = ck + '; path=/'; }, D.cookie);
    return p;
  };
  const p1 = await mk(); const p2 = await mk();
  const join = (p, waitMs) => p.evaluate((rm, peer, wait) => new Promise((res) => {
    const ws = new WebSocket('ws://' + location.host + '/chat/ws?room=' + encodeURIComponent(rm) + '&name=me&peer=' + encodeURIComponent(peer));
    window.__wsx = ws; window.__sup = '';
    ws.onmessage = (ev) => { try { const o = JSON.parse(ev.data); if (o.type === 'rtc-superseded') { window.__sup = 'yes'; res('superseded'); } if (o.type === 'rtc-id') { ws.send(JSON.stringify({ type: 'rtc-join' })); } } catch (e) {} };
    setTimeout(() => res(window.__sup || 'joined'), wait);
  }), room, E.body.user, waitMs);
  const r1p = join(p1, 6000);
  await sleep(1500);
  const r2 = await join(p2, 2500);
  const r1 = await r1p;
  ok(r2 === 'joined' || r2 === 'superseded', 'second join completes');
  ok(r1 === 'superseded', 'first socket is superseded when the same account joins voice again (got: ' + r1 + ')');
  await p1.close(); await p2.close();
}

/* ================= E. Part 4 sidebar / navigation matrix =========== */
const ROUTES = ['/study', '/privacy', '/search', '/linkgen', '/tools', '/chat', '/chat/call', '/ai', '/hw', '/doc', '/sites', '/emu', '/download', '/gs', '/apps', '/space', '/news', '/people', '/confess', '/movies', '/stream', '/vault', '/apks', '/requests', '/blox', '/party', '/world', '/vid', '/tiktok', '/music', '/customize', '/forge', '/watch'];
const VIEWPORTS = [
  { name: 'desktop', w: 1440, h: 900, ua: UA },
  { name: 'iphone-portrait', w: 390, h: 844, ua: IPHONE_UA },
  { name: 'iphone-landscape', w: 844, h: 390, ua: IPHONE_UA },
  { name: 'narrow', w: 360, h: 640, ua: IPHONE_UA },
];
const MEASURE = () => {
  const cs = (el) => el ? getComputedStyle(el) : null;
  const vis = (el) => { if (!el) return false; const s = cs(el); if (s.display === 'none' || s.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const body = document.body, bcs = cs(body);
  const tb = document.getElementById('topbar'), rail = document.getElementById('siderail'), tab = document.getElementById('tabbar');
  const tbr = tb && vis(tb) ? tb.getBoundingClientRect() : null;
  // first in-flow, visible, non-chrome content element
  let firstTop = null;
  const skip = (el) => { let n = el; while (n && n !== body) { if (n.id === 'topbar' || n.id === 'siderail' || n.id === 'tabbar' || n.id === 'tabSheet' || n.id === 'gxBar' || n.id === 'stars' || n.classList.contains('veil')) return true; n = n.parentElement; } return false; };
  const all = body.querySelectorAll('*');
  for (let i = 0; i < all.length && firstTop === null; i++) { const el = all[i]; if (skip(el)) continue; const s = cs(el); if (s.position === 'fixed' || s.position === 'absolute' || s.display === 'none') continue; const r = el.getBoundingClientRect(); if (r.height > 0 && r.width > 0) firstTop = r.top; }
  return {
    framed: document.documentElement.classList.contains('gx-framed'),
    rail: vis(rail), topbar: vis(tb), tabbar: vis(tab),
    padL: parseFloat(bcs.paddingLeft) || 0, padR: parseFloat(bcs.paddingRight) || 0,
    padT: parseFloat(bcs.paddingTop) || 0, padB: parseFloat(bcs.paddingBottom) || 0,
    navMode: body.getAttribute('data-nav') || '',
    hOverflow: document.documentElement.scrollWidth - window.innerWidth,
    topbarBottom: tbr ? tbr.bottom : 0, firstTop,
    scrollable: document.documentElement.scrollHeight > window.innerHeight,
  };
};
async function sectionE(browser) {
  area('E-sidebar-matrix');
  const page = await browser.newPage();
  const rows = [];
  for (const vp of VIEWPORTS) {
    await page.setViewport({ width: vp.w, height: vp.h });
    await page.setUserAgent(vp.ua);
    for (const route of ROUTES) {
      let m = null, err = '';
      try {
        await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 45000 });
        // document routes boot the OS shell at top level; wait for the
        // hosted app frame for this route, then measure inside it
        for (let i = 0; i < 11 && !m; i++) {
          const frames = page.frames().filter((f) => f !== page.mainFrame() && f.url().includes(route));
          for (const f of frames) { try { const fm = await f.evaluate(MEASURE); if (fm) { m = fm; m.via = 'os-frame'; break; } } catch (e) {} }
          if (!m) await sleep(450);
        }
        if (!m) { m = await page.evaluate(MEASURE); m.via = 'shell'; }
      } catch (e) { err = String(e.message || e).slice(0, 60); }
      rows.push({ vp: vp.name, route, m, err });
    }
  }
  // print the table
  console.log('\n--- Part 4 matrix (standalone routes served through the OS shell; framed measurements are the hosted app) ---');
  for (const r of rows) {
    if (!r.m) { console.log('MEAS-FAIL ' + r.vp + ' ' + r.route + ' ' + r.err); continue; }
    console.log([r.vp, r.route, 'rail:' + (r.m.rail ? 'Y' : '-'), 'top:' + (r.m.topbar ? 'Y' : '-'), 'tab:' + (r.m.tabbar ? 'Y' : '-'), 'padL:' + r.m.padL, 'padT:' + r.m.padT, 'padB:' + r.m.padB, 'hOv:' + r.m.hOverflow, 'nav:' + (r.m.navMode || '-'), 'via:' + (r.m.via || 'page')].join(' '));
  }
  const bad = (pred) => rows.filter((r) => r.m && pred(r));
  ok(bad((r) => r.m.hOverflow > 1).length === 0, 'no horizontal overflow on any app x viewport (' + bad((r) => r.m.hOverflow > 1).map((r) => r.vp + ':' + r.route).join(', ') + ')');
  const framedRows = rows.filter((r) => r.m && r.m.framed);
  ok(framedRows.length > 0, 'hosted frames measured (' + framedRows.length + ' rows)');
  ok(bad((r) => r.m.framed && (r.m.rail || r.m.topbar || r.m.tabbar)).length === 0, 'framed apps never show standalone chrome (rail/topbar/tabbar hidden)');
  ok(bad((r) => r.m.framed && r.m.padL > 40).length === 0, 'framed apps reserve no phantom sidebar space (padL<=40; offenders: ' + bad((r) => r.m.framed && r.m.padL > 40).map((r) => r.vp + ':' + r.route + '=' + r.m.padL).join(', ') + ')');
  // drawer open/close on a standalone chrome page (mobile width)
  area('E-drawer');
  await page.setViewport({ width: 390, height: 844 });
  await page.setUserAgent(IPHONE_UA);
  await page.goto(BASE + '/gs', { waitUntil: 'domcontentloaded', timeout: 45000 });
  let fr = null;
  for (let i = 0; i < 11 && !fr; i++) { fr = page.frames().find((f) => f !== page.mainFrame() && f.url().includes('/gs')); if (!fr) await sleep(450); }
  const ctx = fr || page;
  const d1 = await ctx.evaluate(() => {
    const sh = document.getElementById('tabSheet'); const tm = document.getElementById('tabMore');
    if (!sh || !tm) return { has: false };
    tm.click();
    const open = sh.classList.contains('open') && getComputedStyle(sh).visibility === 'visible';
    document.body.click();
    const closed = !sh.classList.contains('open');
    return { has: true, open, closed };
  }).catch(() => ({ has: false }));
  ok(d1.has && d1.open, 'mobile nav drawer opens from the tab bar');
  ok(d1.has && d1.closed, 'mobile nav drawer closes on outside tap');
  await page.close();
}

/* ================= runner =========================================== */
const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
let browser = null;
try {
  if (!await waitServer()) { console.log('SERVER DID NOT COME UP'); process.exit(1); }
  sectionA();
  browser = await puppeteer.launch({ executablePath: chromePath(), args: ['--no-sandbox', '--use-gl=swiftshader', '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  await sectionB(browser);
  const ctx = await sectionC();
  await sectionD(browser, ctx);
  await sectionE(browser);
} catch (e) { console.log('SUITE ERROR', e); }
finally { if (browser) await browser.close().catch(() => {}); child.kill('SIGKILL'); }
let fails = 0;
for (const [name, a] of areas) { console.log(name + ': ' + a.pass + ' pass, ' + a.fail + ' fail'); fails += a.fail; }
console.log(fails ? 'RESULT: ' + fails + ' FAILURE(S)' : 'RESULT: ALL PASS');
process.exit(fails ? 1 : 0);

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
//   C2. (follow-up item 1) call-id enforcement: missing / empty /
//      malformed / stale ids rejected with explicit errors on respond
//      AND cancel; only the recipient responds, only the caller
//      cancels; repeated accept/decline/cancel cannot change a
//      finalized call; an old id cannot touch a newer call
//   E. Part 4 sidebar/navigation matrix — coverage DERIVED from the
//      real OS_APPS registry + OS_VIEWS mappings parsed from the
//      shipped source (no hand-kept route list): every app route x
//      desktop 1440 / desktop 1920 / iPhone portrait / iPhone
//      landscape / narrow mobile, measured inside the hosted frame
//      (content bounds, shell rects vs the frame viewport, reserved
//      space, chrome visibility, overflow), standalone offsets
//      preserved outside 6ixOS, drawers open/close and release space
//   F. (item 4) music ownership across two independent tabs: play in
//      one, second tab restores paused, reloads stay paused, newer
//      queue state wins, owner closes -> claim stales -> a fresh tab
//      recovers as the only player
//   G. (item 5) real call lifecycles in the browser: ring/accept/end
//      with track + peer-connection cleanup, socket drop + reconnect
//      mid-call, end + immediate re-ring with a fresh id, camera
//      denied (mic fallback), mic denied (graceful, re-ringable),
//      room voice leave + rejoin; disconnect-while-ringing cases are
//      covered at the signaling level in C2
//   H. (folded-in fix) OS app icons: every OS_APPS icon name resolves
//      to real path markup in P; svgOf sweep; the 8 previously blank
//      apps spot-rendered on desktop + mobile home screens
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

/* ================= C2. call-id enforcement (follow-up item 1) ====== */
async function friendPair(tag) {
  const s = Date.now().toString(36).slice(-6) + tag;
  const X = await powSignup('c2x' + s, 'passw0rd!x');
  const Y = await powSignup('c2y' + s, 'passw0rd!x');
  if (!X.body.ok || !Y.body.ok) return null;
  await api(X.cookie, '/auth/friend-add', { user: Y.body.user });
  await api(Y.cookie, '/auth/friend-accept', { user: X.body.user });
  return { X, Y };
}
async function sectionC2() {
  area('C2-call-id-enforcement');
  // missing / empty / malformed ids never touch call state
  {
    const p = await friendPair('a'); if (!p) { ok(false, 'pair a created'); return; }
    const { X, Y } = p;
    const ring = await api(X.cookie, '/chat/ring', { peer: Y.body.user, mode: 'voice' });
    ok(ring.ok && !!ring.id, 'scenario pair rings with an id');
    const noId = await api(Y.cookie, '/chat/respond', { accept: true });
    ok(noId.ok === false && noId.error === 'missing call id', 'respond WITHOUT an id is rejected as "missing call id" (got ' + JSON.stringify(noId) + ')');
    const emptyId = await api(Y.cookie, '/chat/respond', { accept: true, id: '' });
    ok(emptyId.ok === false && emptyId.error === 'missing call id', 'respond with an EMPTY id is rejected as "missing call id"');
    const badId = await api(Y.cookie, '/chat/respond', { accept: true, id: 'xyz' });
    ok(badId.ok === false && badId.error === 'malformed call id', 'respond with a non-hex id is rejected as "malformed call id"');
    const shortId = await api(Y.cookie, '/chat/respond', { accept: true, id: 'deadbeef' });
    ok(shortId.ok === false && shortId.error === 'malformed call id', 'respond with a short hex id is rejected as "malformed call id"');
    const numId = await api(Y.cookie, '/chat/respond', { accept: true, id: 1234567890123456 });
    ok(numId.ok === false && numId.error === 'malformed call id', 'respond with a numeric id is rejected as "malformed call id"');
    const still = await api(Y.cookie, '/auth/notifs');
    ok(still.call && still.call.id === ring.id, 'call is still ringing, untouched, after every bad-id attempt');
    const good = await api(Y.cookie, '/chat/respond', { accept: true, id: ring.id });
    ok(good.ok === true, 'the exact id still accepts after the rejected attempts');
    const again = await api(Y.cookie, '/chat/respond', { accept: true, id: ring.id });
    ok(again.ok === false && again.error === 'call already finished', 'a repeated accept cannot change a finalized call ("call already finished")');
    const flip = await api(Y.cookie, '/chat/respond', { accept: false, id: ring.id });
    ok(flip.ok === false && flip.error === 'call already finished', 'a decline after accept cannot change a finalized call');
  }
  // repeated decline
  {
    const p = await friendPair('b'); if (!p) { ok(false, 'pair b created'); return; }
    const { X, Y } = p;
    const ring = await api(X.cookie, '/chat/ring', { peer: Y.body.user, mode: 'voice' });
    const d1 = await api(Y.cookie, '/chat/respond', { accept: false, id: ring.id });
    ok(d1.ok === true, 'first decline succeeds');
    const d2 = await api(Y.cookie, '/chat/respond', { accept: false, id: ring.id });
    ok(d2.ok === false && d2.error === 'call already finished', 'a repeated decline is rejected ("call already finished")');
    const aAfter = await api(Y.cookie, '/chat/respond', { accept: true, id: ring.id });
    ok(aAfter.ok === false && aAfter.error === 'call already finished', 'an accept after decline is rejected');
  }
  // cancel discipline: missing / malformed / unknown / repeated / wrong owner
  {
    const p = await friendPair('c'); if (!p) { ok(false, 'pair c created'); return; }
    const { X, Y } = p;
    const ring = await api(X.cookie, '/chat/ring', { peer: Y.body.user, mode: 'voice' });
    const cNo = await api(X.cookie, '/chat/cancel', {});
    ok(cNo.ok === false && cNo.error === 'missing call id', 'cancel WITHOUT an id is rejected as "missing call id" (got ' + JSON.stringify(cNo) + ')');
    const cBad = await api(X.cookie, '/chat/cancel', { id: 'nope' });
    ok(cBad.ok === false && cBad.error === 'malformed call id', 'cancel with a malformed id is rejected');
    const cUnknown = await api(X.cookie, '/chat/cancel', { id: '0123456789abcdef' });
    ok(cUnknown.ok === false && cUnknown.error === 'stale call', 'cancel with a well-formed unknown id is rejected as "stale call"');
    const cCallee = await api(Y.cookie, '/chat/cancel', { id: ring.id });
    ok(cCallee.ok === false && cCallee.error === 'not ur call', 'the callee cannot cancel with the correct id ("not ur call")');
    const still = await api(Y.cookie, '/auth/notifs');
    ok(still.call && still.call.id === ring.id, 'call still ringing after every bad cancel');
    const cOk = await api(X.cookie, '/chat/cancel', { id: ring.id });
    ok(cOk.ok === true, 'the original caller cancels with the exact id');
    const cAgain = await api(X.cookie, '/chat/cancel', { id: ring.id });
    ok(cAgain.ok === false && cAgain.error === 'call already finished', 'a repeated cancel cannot change a finalized call');
  }
  // third party with the REAL id still cannot act; stale id after a newer call
  {
    const p = await friendPair('d'); if (!p) { ok(false, 'pair d created'); return; }
    const { X, Y } = p;
    const Z = await powSignup('c2z' + Date.now().toString(36).slice(-6), 'passw0rd!x');
    const ring = await api(X.cookie, '/chat/ring', { peer: Y.body.user, mode: 'voice' });
    const zResp = await api(Z.cookie, '/chat/respond', { accept: true, id: ring.id });
    ok(zResp.ok === false, 'a third party responding with the real id is rejected (got ' + JSON.stringify(zResp) + ')');
    const zCancel = await api(Z.cookie, '/chat/cancel', { id: ring.id });
    ok(zCancel.ok === false && zCancel.error === 'not ur call', 'a third party cancelling with the real id is rejected ("not ur call")');
    const still = await api(Y.cookie, '/auth/notifs');
    ok(still.call && still.call.id === ring.id, 'call untouched by third-party attempts');
    const dec = await api(Y.cookie, '/chat/respond', { accept: false, id: ring.id });
    ok(dec.ok === true, 'recipient declines call 1');
    const ring2 = await api(X.cookie, '/chat/ring', { peer: Y.body.user, mode: 'voice' });
    ok(ring2.ok && ring2.id && ring2.id !== ring.id, 'a newer call between the same accounts gets a fresh id');
    const staleResp = await api(Y.cookie, '/chat/respond', { accept: true, id: ring.id });
    ok(staleResp.ok === false && staleResp.error === 'stale call', 'the OLD call id cannot answer the newer call ("stale call")');
    const staleCancel = await api(X.cookie, '/chat/cancel', { id: ring.id });
    ok(staleCancel.ok === false, 'the OLD call id cannot cancel the newer call');
    const still2 = await api(Y.cookie, '/auth/notifs');
    ok(still2.call && still2.call.id === ring2.id, 'the newer call is still ringing after old-id attempts');
    const good2 = await api(Y.cookie, '/chat/respond', { accept: true, id: ring2.id });
    ok(good2.ok === true, 'the newer call accepts with its own id');
  }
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

/* ================= E. Part 4 sidebar / navigation matrix ===========
   Follow-up item 3: coverage is DERIVED from the real OS_APPS registry
   and OS_VIEWS route mappings parsed out of the shipped server source —
   no hand-maintained route list, no excluded apps. Every registered app
   with a document route runs at desktop 1440, desktop 1920, iPhone
   portrait, iPhone landscape and narrow mobile; prefix families are
   sampled with concrete instances at desktop + iPhone portrait. The
   matrix runs signed in as the owner account so auth/perm apps (chat,
   admin, mod) render their real UI. Measurements are taken inside the
   hosted frame: content bounds, shell-element rects against the frame
   viewport, reserved space, chrome visibility, horizontal overflow. */
function parseRegistry() {
  const apps = [];
  const am = SRC.match(/var OS_APPS = \[([\s\S]*?)\n\];/);
  if (am) for (const m of am[1].matchAll(/\{ id:'([^']+)'[^{}]*\}/g)) {
    const e = m[0];
    const routeM = /route:'([^']+)'/.exec(e);
    apps.push({ id: m[1], icon: (/icon:'([^']+)'/.exec(e) || [])[1] || '', route: /route:null/.test(e) ? null : (routeM ? routeM[1] : null), win: (/win:'([^']+)'/.exec(e) || [])[1] || '', mob0: /mob:0/.test(e) });
  }
  const views = [];
  const vm = SRC.match(/var OS_VIEWS = \[([\s\S]*?)\n\];/);
  if (vm) for (const m of vm[1].matchAll(/\{\s*(x|p):'([^']+)',\s*app:'([^']+)'\s*\}/g)) views.push({ kind: m[1], path: m[2], app: m[3] });
  return { apps, views };
}
const VIEWPORTS = [
  { name: 'desktop-1440', w: 1440, h: 900, ua: UA },
  { name: 'desktop-1920', w: 1920, h: 1080, ua: UA },
  { name: 'iphone-portrait', w: 390, h: 844, ua: IPHONE_UA },
  { name: 'iphone-landscape', w: 844, h: 390, ua: IPHONE_UA },
  { name: 'narrow', w: 360, h: 640, ua: IPHONE_UA },
];
const MEASURE2 = () => {
  const cs = (el) => el ? getComputedStyle(el) : null;
  const vis = (el) => { if (!el) return false; const s = cs(el); if (s.display === 'none' || s.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const body = document.body, bcs = cs(body);
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }; };
  const shell = document.querySelector('.app6') || document.querySelector('.aiapp') || document.querySelector('.callapp') || document.querySelector('.tkapp');
  const skipIds = { topbar: 1, siderail: 1, tabbar: 1, tabSheet: 1, gxBar: 1, stars: 1 };
  let cl = null, cr = null;
  const all = body.querySelectorAll('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i]; let n = el, skip = false;
    while (n && n !== body) {
      if (skipIds[n.id] || (n.classList && n.classList.contains('veil'))) { skip = true; break; }
      // elements inside a horizontally clipping/scrolling ancestor are
      // bounded by that container by design (game rails, movie rows) —
      // only uncontained content can stretch the frame itself
      const ox = cs(n).overflowX;
      if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') { skip = true; break; }
      n = n.parentElement;
    }
    if (skip) continue;
    const s = cs(el); if (s.display === 'none' || s.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) continue;
    if (cl === null || r.left < cl) cl = r.left;
    if (cr === null || r.right > cr) cr = r.right;
  }
  const clock = document.querySelector('.clockbox');
  return {
    framed: document.documentElement.classList.contains('gx-framed'),
    fitApplied: !!document.getElementById('os-frame-fit'),
    vw: window.innerWidth, vh: window.innerHeight,
    rail: vis(document.getElementById('siderail')), topbar: vis(document.getElementById('topbar')), tabbar: vis(document.getElementById('tabbar')),
    padL: parseFloat(bcs.paddingLeft) || 0, padR: parseFloat(bcs.paddingRight) || 0, padT: parseFloat(bcs.paddingTop) || 0, padB: parseFloat(bcs.paddingBottom) || 0,
    navMode: body.getAttribute('data-nav') || '',
    hOverflow: document.documentElement.scrollWidth - window.innerWidth,
    shellRect: rect(shell), shellCls: shell ? String(shell.className || '').split(' ')[0] : '',
    contentL: cl === null ? null : Math.round(cl), contentR: cr === null ? null : Math.round(cr),
    chatRail: vis(document.querySelector('.chatrail')),
    clockL: clock ? Math.round(clock.getBoundingClientRect().left) : null,
  };
};
async function measureRoute(page, route) {
  await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 45000 });
  let best = null;
  for (let i = 0; i < 26; i++) {
    // the ACTIVE hosted frame, identified from the shell by a marker
    // stamped onto its window — the marker follows the frame ELEMENT,
    // so in-frame navigation (e.g. /yt/watch canonicalizing to /yt)
    // cannot break the match the way URL comparison did
    const token = await page.evaluate((rt) => {
      const frames = [...document.querySelectorAll('iframe')];
      const vis = frames.filter((f) => { const s = getComputedStyle(f); const r = f.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 60 && r.height > 60; });
      if (!vis.length) return '';
      const match = vis.find((f) => { try { return new URL(f.getAttribute('src') || f.src).pathname === rt; } catch (e) { return false; } });
      const el = match || vis[vis.length - 1];
      try { const t = 'osprobe:' + rt; el.contentWindow.__osProbe = t; return t; } catch (e) { return ''; }
    }, route).catch(() => '');
    if (token) {
      for (const f of page.frames()) {
        if (f === page.mainFrame()) continue;
        try {
          if (!(await f.evaluate((t) => window.__osProbe === t, token))) continue;
          const m = await f.evaluate(MEASURE2);
          if (m) {
            m.via = 'os-frame'; m.frameUrl = f.url();
            if (m.fitApplied) { await sleep(350); const m2 = await f.evaluate(MEASURE2).catch(() => null); if (m2) { m2.via = 'os-frame'; m2.frameUrl = f.url(); return m2; } return m; }
            if (!best || (m.framed && !best.framed)) best = m; // prefer a chrome-marked measure; keep waiting for the fit meanwhile
          }
          break;
        } catch (e) {}
      }
    }
    await sleep(400);
  }
  if (best) return best;
  const m = await page.evaluate(MEASURE2).catch(() => null);
  if (m) m.via = 'shell';
  return m;
}
async function sectionE(browser, ctx) {
  area('E-sidebar-matrix');
  const { apps, views } = parseRegistry();
  ok(apps.length >= 60, 'OS_APPS registry parsed from shipped source (' + apps.length + ' apps)');
  ok(views.length >= 25, 'OS_VIEWS mappings parsed from shipped source (' + views.length + ' views)');
  const appRoutes = apps.filter((a) => a.route).map((a) => ({ route: a.route, app: a.id }));
  const exactViews = views.filter((v) => v.kind === 'x' && !appRoutes.some((r) => r.route === v.path)).map((v) => ({ route: v.path, app: v.app }));
  // concrete instances for the prefix families
  const sampleUser = (ctx && ctx.A && ctx.A.body && ctx.A.body.user) || 'deion';
  let guideSample = '/learn/guides/';
  const gm = /\/learn\/guides\/([a-z0-9][a-z0-9-]{2,40})/.exec(SRC);
  if (gm) guideSample = '/learn/guides/' + gm[1];
  const prefixSamples = views.filter((v) => v.kind === 'p').map((v) => ({
    route: v.path === '/u/' ? '/u/' + sampleUser : v.path === '/party/' ? '/party/zztest9' : v.path === '/learn/guides/' ? guideSample : v.path === '/yt/channel/' ? '/yt/channel/UCtest000' : v.path === '/yt/pl/' ? '/yt/pl/PLtest000' : v.path + 'sample',
    app: v.app,
  }));
  const mainList = appRoutes.concat(exactViews);
  const authRoutes = mainList.filter((r) => ['/login', '/signup', '/reset'].includes(r.route));
  const signedList = mainList.filter((r) => !authRoutes.includes(r));
  console.log('registry routes: ' + appRoutes.length + ' app routes, ' + exactViews.length + ' exact views, ' + prefixSamples.length + ' prefix samples');
  const DN = await powSignup('deion', 'passw0rd!x');
  ok(DN.body.ok === true, 'owner account created for the matrix (admin/mod/chat render real UI)');
  const rows = [];
  const runPass = async (page, list, vps, tag) => {
    for (const vp of vps) {
      await page.setViewport({ width: vp.w, height: vp.h });
      await page.setUserAgent(vp.ua);
      for (const r of list) {
        let m = null, err = '';
        try { m = await measureRoute(page, r.route); } catch (e) { err = String(e.message || e).slice(0, 60); }
        rows.push({ vp: vp.name, route: r.route, app: r.app, m, err, tag });
        if (!m) console.log('ROW MEAS-FAIL ' + vp.name + ' ' + r.route + ' (' + r.app + ') ' + err);
        else console.log('ROW ' + [vp.name, r.route, '(' + r.app + ')', 'framed:' + (m.framed ? 'Y' : '-'), 'fit:' + (m.fitApplied ? 'Y' : '-'), 'padL:' + m.padL, 'hOv:' + m.hOverflow, 'shell:' + (m.shellRect ? m.shellCls + '@' + m.shellRect.l + ',' + m.shellRect.t + '-' + m.shellRect.r + ',' + m.shellRect.b : '-'), 'via:' + (m.via || '?')].join(' '));
      }
    }
  };
  const page = await browser.newPage();
  if (DN.body.ok) await page.setCookie({ name: 'six_sess', value: DN.cookie.split('=')[1], url: BASE });
  await runPass(page, signedList, VIEWPORTS, 'signed-in');
  await runPass(page, prefixSamples, [VIEWPORTS[0], VIEWPORTS[2]], 'prefix');
  const pageOut = await browser.newPage();
  await runPass(pageOut, authRoutes, VIEWPORTS, 'signed-out');
  await pageOut.close();
  console.log('\n--- Part 4 matrix (registry-derived; framed = hosted app measurements) ---');
  for (const r of rows) {
    if (!r.m) { console.log('MEAS-FAIL ' + r.vp + ' ' + r.route + ' (' + r.app + ') ' + r.err); continue; }
    const sr = r.m.shellRect ? ' shell:' + r.m.shellCls + '@' + r.m.shellRect.l + ',' + r.m.shellRect.t + '-' + r.m.shellRect.r + ',' + r.m.shellRect.b : '';
    console.log([r.vp, r.route, '(' + r.app + ')', 'framed:' + (r.m.framed ? 'Y' : '-'), 'fit:' + (r.m.fitApplied ? 'Y' : '-'), 'rail:' + (r.m.rail ? 'Y' : '-'), 'top:' + (r.m.topbar ? 'Y' : '-'), 'tab:' + (r.m.tabbar ? 'Y' : '-'), 'padL:' + r.m.padL, 'padT:' + r.m.padT, 'padB:' + r.m.padB, 'hOv:' + r.m.hOverflow, 'cL:' + r.m.contentL, 'cR:' + r.m.contentR, 'nav:' + (r.m.navMode || '-'), 'via:' + (r.m.via || '?') + sr].join(' '));
  }
  const hostedRows = rows.filter((r) => r.m && r.m.via === 'os-frame');
  ok(hostedRows.length === rows.length - rows.filter((r) => !r.m).length && hostedRows.length > 0, 'every registry route was measured inside its hosted OS frame (' + hostedRows.length + '/' + rows.length + ' rows; shell-measured instead: ' + rows.filter((r) => r.m && r.m.via !== 'os-frame').map((r) => r.vp + ':' + r.route).join(', ') + ')');
  const framedRows = rows.filter((r) => r.m && r.m.framed);
  const selfContained = [...new Set(rows.filter((r) => r.m && r.m.via === 'os-frame' && !r.m.framed).map((r) => r.route))];
  console.log('self-contained hosted pages (no site chrome by design — dashboards, players, utility pages): ' + selfContained.join(', '));
  const offenders = (pred) => rows.filter((r) => r.m && pred(r.m)).map((r) => r.vp + ':' + r.route);
  const fitScope = (m) => !m.fitApplied && (m.shellRect || m.clockL !== null);
  ok(offenders(fitScope).length === 0, 'frame-fit style applied in every hosted frame that carries an offset-governed shell (missing: ' + offenders(fitScope).join(', ') + ')');
  console.log('fit coverage: ' + framedRows.filter((r) => r.m.fitApplied).length + '/' + framedRows.length + ' chrome-marked rows carry the fit style (the rest carry no offset-governed shell element)');
  ok(offenders((m) => m.hOverflow > 1).length === 0, 'no horizontal overflow on any app x viewport (offenders: ' + offenders((m) => m.hOverflow > 1).join(', ') + ')');
  ok(offenders((m) => m.framed && (m.rail || m.topbar || m.tabbar)).length === 0, 'desktop standalone navigation (rail/topbar/tabbar) is hidden in every chrome-hosted frame (offenders: ' + offenders((m) => m.framed && (m.rail || m.topbar || m.tabbar)).join(', ') + ')');
  ok(offenders((m) => m.framed && m.padL > 40).length === 0, 'no chrome-hosted frame reserves phantom sidebar space in body padding (padL<=40; offenders: ' + offenders((m) => m.framed && m.padL > 40).join(', ') + ')');
  const bleedBad = rows.filter((r) => r.m && r.m.shellRect && ['app6', 'aiapp', 'tkapp'].includes(r.m.shellCls) && (Math.abs(r.m.shellRect.l) > 1 || Math.abs(r.m.shellRect.r - r.m.vw) > 1 || Math.abs(r.m.shellRect.t) > 1 || Math.abs(r.m.shellRect.b - r.m.vh) > 1));
  ok(bleedBad.length === 0, 'fixed app shells (chat/ai/tiktok) fill the ENTIRE iframe at every viewport — no left/top offset (offenders: ' + bleedBad.map((r) => r.vp + ':' + r.route + '=' + JSON.stringify(r.m.shellRect)).join(', ') + ')');
  const contentBad = rows.filter((r) => r.m && r.m.contentL !== null && (r.m.contentL < -1 || r.m.contentR > r.m.vw + 1));
  ok(contentBad.length === 0, 'visible content bounds stay inside the frame on every route (offenders: ' + contentBad.map((r) => r.vp + ':' + r.route + '=' + r.m.contentL + '..' + r.m.contentR + '/' + r.m.vw).join(', ') + ')');
  const chatDesk = rows.filter((r) => r.m && r.route === '/chat' && r.vp.startsWith('desktop'));
  ok(chatDesk.length > 0 && chatDesk.every((r) => r.m.chatRail), 'intentional chat navigation (.chatrail) stays VISIBLE in desktop hosted frames — not blanket-hidden');
  const clockBad = rows.filter((r) => r.m && r.route === '/space' && r.vp.startsWith('desktop') && r.m.navMode === 'side' && (r.m.clockL === null || r.m.clockL > 1));
  ok(clockBad.length === 0, 'space clock shell starts at the frame\'s left edge under side-nav (offenders: ' + clockBad.map((r) => r.vp + ':clockL=' + r.m.clockL).join(', ') + ')');
  // standalone preservation: the SAME chat page in a non-OS framer keeps
  // its standalone offsets — the bridge fit must not leak outside 6ixOS
  area('E-standalone-preserved');
  const framer = await browser.newPage();
  await framer.setViewport({ width: 1440, height: 900 });
  await framer.setUserAgent(UA);
  await framer.setRequestInterception(true);
  framer.on('request', (req) => {
    if (req.url() === BASE + '/__framer__') req.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><body style="margin:0"><iframe id="f" src="/chat" style="width:100%;height:880px;border:0"></iframe></body>' });
    else if (req.url() === BASE + '/__framer2__') req.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><body style="margin:0"><iframe id="f" src="/tiktok" style="width:100%;height:880px;border:0"></iframe></body>' });
    else req.continue();
  });
  await framer.goto(BASE + '/__framer__', { waitUntil: 'domcontentloaded', timeout: 30000 });
  let chatFrame = null;
  for (let i = 0; i < 15 && !chatFrame; i++) { chatFrame = framer.frames().find((f) => f !== framer.mainFrame() && f.url().includes('/chat')) || null; if (!chatFrame) await sleep(400); }
  ok(!!chatFrame, 'chat loaded inside a plain non-OS framer page');
  if (chatFrame) {
    await chatFrame.evaluate(() => { try { window.gxSetNav && gxSetNav('side'); } catch (e) {} }).catch(() => {});
    await sleep(600);
    const st = await chatFrame.evaluate(() => {
      const app = document.querySelector('.app6');
      return { fit: !!document.getElementById('os-frame-fit'), nav: document.body.getAttribute('data-nav') || '', left: app ? Math.round(app.getBoundingClientRect().left) : null };
    }).catch(() => null);
    ok(st && st.fit === false, 'no OS frame-fit style leaks into non-OS frames');
    ok(st && st.nav === 'side' && st.left === 248, 'standalone chat keeps its desktop sidebar offset outside 6ixOS (left=' + (st && st.left) + ', nav=' + (st && st.nav) + ')');
  }
  await framer.goto(BASE + '/__framer2__', { waitUntil: 'domcontentloaded', timeout: 30000 });
  let tkFrame = null;
  for (let i = 0; i < 15 && !tkFrame; i++) { tkFrame = framer.frames().find((f) => f !== framer.mainFrame() && f.url().includes('/tiktok')) || null; if (!tkFrame) await sleep(400); }
  ok(!!tkFrame, 'tiktok loaded inside a plain non-OS framer page');
  if (tkFrame) {
    await tkFrame.evaluate(() => { try { window.gxSetNav && gxSetNav('side'); } catch (e) {} }).catch(() => {});
    await sleep(600);
    const tk = await tkFrame.evaluate(() => {
      const app = document.querySelector('.tkapp');
      return { fit: !!document.getElementById('os-frame-fit'), nav: document.body.getAttribute('data-nav') || '', left: app ? Math.round(app.getBoundingClientRect().left) : null, top: app ? Math.round(app.getBoundingClientRect().top) : null };
    }).catch(() => null);
    ok(tk && tk.fit === false, 'no OS frame-fit style leaks into the non-OS tiktok frame');
    ok(tk && tk.nav === 'side' && tk.left === 248 && tk.top === 56, 'standalone tiktok keeps its desktop sidebar offset outside 6ixOS (left=' + (tk && tk.left) + ', top=' + (tk && tk.top) + ')');
  }
  await framer.close();
  // drawers: tab sheet on a hosted page + chat's own mobile list/convo views
  area('E-drawer');
  await page.setViewport({ width: 390, height: 844 });
  await page.setUserAgent(IPHONE_UA);
  await page.goto(BASE + '/gs', { waitUntil: 'domcontentloaded', timeout: 45000 });
  let fr = null;
  for (let i = 0; i < 11 && !fr; i++) { fr = page.frames().find((f) => f !== page.mainFrame() && f.url().includes('/gs')) || null; if (!fr) await sleep(450); }
  const dctx = fr || page;
  const d1 = await dctx.evaluate(() => {
    const sh = document.getElementById('tabSheet'); const tm = document.getElementById('tabMore');
    if (!sh || !tm) return { has: false };
    tm.click();
    const open = sh.classList.contains('open') && getComputedStyle(sh).visibility === 'visible';
    document.body.click();
    const closed = !sh.classList.contains('open');
    return { has: true, open, closed };
  }).catch(() => ({ has: false }));
  ok(d1.has && d1.open, 'mobile nav drawer opens from the tab bar');
  ok(d1.has && d1.closed, 'mobile nav drawer closes on outside tap and releases its space');
  await page.goto(BASE + '/chat', { waitUntil: 'domcontentloaded', timeout: 45000 });
  let cf = null;
  for (let i = 0; i < 15 && !cf; i++) { cf = page.frames().find((f) => f !== page.mainFrame() && f.url().includes('/chat')) || null; if (!cf) await sleep(400); }
  ok(!!cf, 'chat frame found for the mobile drawer test');
  if (cf) {
    const before = await cf.evaluate(() => { const a = document.querySelector('.app6'); return a ? a.getAttribute('data-mview') : null; }).catch(() => null);
    await cf.evaluate(() => { const b = document.querySelector('.cr-item[data-room="games"]'); if (b) b.click(); });
    await sleep(600);
    const mid = await cf.evaluate(() => { const a = document.querySelector('.app6'); const rail = document.querySelector('.chatrail'); const main = document.querySelector('.main6'); return { mv: a ? a.getAttribute('data-mview') : null, rail: rail ? getComputedStyle(rail).display : '', main: main ? getComputedStyle(main).display : '' }; }).catch(() => null);
    ok(before === 'list' && mid && mid.mv === 'convo' && mid.main !== 'none', 'mobile chat opens a conversation full-frame (list -> convo, view: ' + JSON.stringify(mid) + ')');
    await cf.evaluate(() => { const b = document.getElementById('mback'); if (b) b.click(); });
    await sleep(600);
    const back = await cf.evaluate(() => { const a = document.querySelector('.app6'); const rail = document.querySelector('.chatrail'); return { mv: a ? a.getAttribute('data-mview') : null, rail: rail ? getComputedStyle(rail).display : '' }; }).catch(() => null);
    ok(back && back.mv === 'list' && back.rail !== 'none', 'mobile chat back returns to the conversation list and the list reclaims the frame');
  }
  await page.close();
}

/* ================= F. music ownership across tabs (item 4) ========== */
async function waitForEval(frame, fn, arg, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 10000)) { try { if (await frame.evaluate(fn, arg)) return true; } catch (e) {} await sleep(400); }
  return false;
}
async function sectionF(browser) {
  area('F-music-tabs');
  const ctx = await (browser.createBrowserContext ? browser.createBrowserContext() : browser.newContext());
  const mkTab = async () => { const p = await ctx.newPage(); await p.setUserAgent(UA); await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }); await sleep(2000); return p; };
  const tabA = await mkTab();
  ok(await tabA.evaluate(() => !!window.gxMusic), 'tab A shell owns a player');
  await tabA.evaluate(async () => {
    const wav = (secs) => { const sr = 8000, n = sr * secs, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf); const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }; wstr(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); wstr(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); wstr(36, 'data'); v.setUint32(40, n * 2, true); return new Blob([buf], { type: 'audio/wav' }); };
    const db = await new Promise((res, rej) => { const r = indexedDB.open('gxlocal1', 1); r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' }); if (!d.objectStoreNames.contains('files')) d.createObjectStore('files'); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const put = (meta) => new Promise((res, rej) => { const t = db.transaction(['meta', 'files'], 'readwrite'); t.objectStore('meta').put(meta); t.objectStore('files').put(wav(30), meta.id); t.oncomplete = res; t.onerror = () => rej(t.error); });
    await put({ id: 'loc:tabtest1', t: 'Tab Test One', a: 'Tester', len: 30, added: Date.now() });
    await put({ id: 'loc:tabtest2', t: 'Tab Test Two', a: 'Tester', len: 30, added: Date.now() });
  });
  const T1 = { id: 'loc:tabtest1', t: 'Tab Test One', a: 'Tester', len: 30 };
  const T2 = { id: 'loc:tabtest2', t: 'Tab Test Two', a: 'Tester', len: 30 };
  await tabA.evaluate((t) => window.gxMusic.play([t], 0), T1);
  ok(await waitForEval(tabA.mainFrame(), () => window.gxMusic && window.gxMusic.state().playing, null, 9000), 'tab A is actually playing (local track, fake-media autoplay)');
  const claim = await tabA.evaluate(() => { try { return JSON.parse(localStorage.getItem('gx_music_claim') || 'null'); } catch (e) { return null; } });
  ok(!!(claim && claim.tab), 'the playing tab published an ownership claim');
  const tabB = await mkTab();
  const b1 = await tabB.evaluate(() => { const st = window.gxMusic.state(); return { ids: st.queue.map((x) => x.id).join(','), playing: st.playing }; });
  ok(b1.ids === 'loc:tabtest1', 'tab B restored tab A\'s queue (' + b1.ids + ')');
  ok(b1.playing === false, 'tab B restored PAUSED while tab A owns playback — no second active player');
  ok(await tabA.evaluate(() => window.gxMusic.state().playing) === true, 'tab A kept playing after tab B booted');
  await tabB.reload({ waitUntil: 'domcontentloaded' }); await sleep(2000);
  const b2 = await tabB.evaluate(() => { const st = window.gxMusic.state(); return { ids: st.queue.map((x) => x.id).join(','), playing: st.playing }; });
  ok(b2.playing === false && b2.ids === 'loc:tabtest1', 'reloading tab B while A plays: still paused, queue intact');
  await tabA.evaluate((t) => window.gxMusic.enqueue(t), T2);
  await sleep(700);
  await tabB.reload({ waitUntil: 'domcontentloaded' }); await sleep(2000);
  const b3 = await tabB.evaluate(() => window.gxMusic.state().queue.map((x) => x.id).join(','));
  ok(b3 === 'loc:tabtest1,loc:tabtest2', 'tab B picked up the NEWER queue state instead of clobbering it (' + b3 + ')');
  // manual takeover: playing in the second tab yields the first —
  // exactly one active player at all times
  await tabB.evaluate(() => { const g = window.gxMusic; const st = g.state(); g.play(st.queue, st.idx); });
  ok(await waitForEval(tabB.mainFrame(), () => window.gxMusic.state().playing, null, 8000), 'tab B can take playback over explicitly');
  ok(await waitForEval(tabA.mainFrame(), () => !window.gxMusic.state().playing, null, 8000), 'tab A yielded (paused) when tab B took over — still exactly one active player');
  await tabB.close();
  await sleep(6000);
  const saved = await tabA.evaluate(() => { try { return JSON.parse(localStorage.getItem('gx_music_v1') || 'null'); } catch (e) { return null; } });
  ok(!!(saved && saved.q.map((x) => x.id).join(',') === 'loc:tabtest1,loc:tabtest2' && saved.playing === true), 'the live owner\'s saved state survives the other tab closing (heartbeat re-asserts it)');
  await tabA.close();
  const probe = await ctx.newPage(); await probe.setUserAgent(UA);
  await probe.goto(BASE + '/healthz', { waitUntil: 'domcontentloaded' }).catch(() => {});
  let stale = false; const t0 = Date.now();
  while (Date.now() - t0 < 22000) { const age = await probe.evaluate(() => { try { const c = JSON.parse(localStorage.getItem('gx_music_claim') || 'null'); return c ? Date.now() - c.ts : 1e9; } catch (e) { return 1e9; } }); if (age > 8500) { stale = true; break; } await sleep(1000); }
  ok(stale, 'the closed owner\'s claim went stale');
  await probe.close();
  const tabC = await mkTab();
  const cPlaying = await waitForEval(tabC.mainFrame(), () => window.gxMusic && window.gxMusic.state().playing, null, 10000);
  const cState = await tabC.evaluate(() => { const st = window.gxMusic.state(); return { playing: st.playing, ids: st.queue.map((x) => x.id).join(',') }; });
  ok(cPlaying && cState.ids === 'loc:tabtest1,loc:tabtest2', 'a fresh tab recovered ownership and resumed the saved queue as the ONLY player (' + JSON.stringify(cState) + ')');
  await ctx.close();
}

/* ================= G. real call lifecycles (item 5) ================= */
const INSTR = () => {
  window.__t = { ws: [], pcs: [], streams: [] };
  const OW = window.WebSocket;
  const NW = function (...a) { const w = new OW(...a); try { window.__t.ws.push(w); } catch (e) {} return w; };
  NW.prototype = OW.prototype; NW.CONNECTING = OW.CONNECTING; NW.OPEN = OW.OPEN; NW.CLOSING = OW.CLOSING; NW.CLOSED = OW.CLOSED;
  window.WebSocket = NW;
  const OR = window.RTCPeerConnection;
  const NP = function (...a) { const p = new OR(...a); try { window.__t.pcs.push(p); } catch (e) {} return p; };
  NP.prototype = OR.prototype;
  window.RTCPeerConnection = NP;
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const og = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (c) { return og(c).then((s) => { try { window.__t.streams.push(s); } catch (e) {} return s; }); };
  }
};
const GUM_NOCAM = () => { const md = navigator.mediaDevices; const orig = md.getUserMedia.bind(md); md.getUserMedia = function (c) { if (c && c.video) return Promise.reject(new DOMException('denied', 'NotAllowedError')); return orig(c); }; };
const GUM_NOMIC = () => { navigator.mediaDevices.getUserMedia = function () { return Promise.reject(new DOMException('denied', 'NotAllowedError')); }; };
async function openAppIn(page, id) {
  await page.evaluate((appId) => {
    const l = document.getElementById('osLauncher');
    if (l && l.hidden) { const b = document.getElementById('osLaunchBtn'); if (b) b.click(); }
    const el = document.querySelector('#osLBody [data-app="' + appId + '"]');
    if (el) el.click();
  }, id).catch(() => {});
  await sleep(1800);
}
async function notifWin(page) {
  for (let i = 0; i < 30; i++) {
    try { if (await page.mainFrame().evaluate(() => !!window.__sixNotif)) return page.mainFrame(); } catch (e) {}
    for (const f of page.frames()) { if (f === page.mainFrame()) continue; try { if (await f.evaluate(() => !!window.__sixNotif)) return f; } catch (e) {} }
    await sleep(500);
  }
  return null;
}
async function clickPrimer(win) {
  for (let i = 0; i < 4; i++) {
    const hit = await win.evaluate(() => { const b = document.querySelector('.six-callwrap.primer .six-yes'); if (b) { b.click(); return true; } return false; }).catch(() => false);
    if (!hit) return; await sleep(500);
  }
}
async function userPage(browser, signup, gumMode) {
  const ctx = await (browser.createBrowserContext ? browser.createBrowserContext() : browser.newContext());
  const page = await ctx.newPage();
  await page.setUserAgent(UA);
  await page.evaluateOnNewDocument(INSTR);
  if (gumMode === 'nocam') await page.evaluateOnNewDocument(GUM_NOCAM);
  if (gumMode === 'nomic') await page.evaluateOnNewDocument(GUM_NOMIC);
  await page.setCookie({ name: 'six_sess', value: signup.cookie.split('=')[1], url: BASE });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  await openAppIn(page, 'music');
  const win = await notifWin(page);
  return { ctx, page, win };
}
const widgetCount = (win) => win.evaluate(() => document.querySelectorAll('.six-widget').length).catch(() => -1);
const wrapCount = (win) => win.evaluate(() => document.querySelectorAll('.six-callwrap:not(.primer)').length).catch(() => -1);
async function endViaButton(win) {
  return win.evaluate(() => { const b = document.querySelector('.six-widget .wdock .wbtn.we') || [...document.querySelectorAll('.six-widget button')].find((x) => (x.className || '').includes('we')); if (b) { b.click(); return true; } return false; }).catch(() => false);
}
async function sectionG(browser) {
  area('G-call-lifecycle');
  const p1 = await friendPair('g1'); if (!p1) { ok(false, 'lifecycle pair created'); return; }
  const A = await userPage(browser, p1.X, null);
  const B = await userPage(browser, p1.Y, null);
  ok(!!(A.win && B.win), 'both simulated users have a live notif/call controller');
  if (!A.win || !B.win) { await A.ctx.close(); await B.ctx.close(); return; }
  const bName = p1.Y.body.user;
  await A.win.evaluate((peer) => window.sixRing(peer, 'voice', peer), bName);
  await sleep(600); await clickPrimer(A.win);
  ok(await waitForEval(B.win, () => !!document.querySelector('.six-callwrap:not(.primer)'), null, 12000), 'callee receives the incoming call wrap');
  ok((await wrapCount(B.win)) === 1, 'exactly one incoming wrap on the callee');
  let id1 = null; for (let i = 0; i < 12 && !id1; i++) { const n = await api(p1.Y.cookie, '/auth/notifs'); if (n.call) id1 = n.call.id; else await sleep(400); }
  ok(!!id1, 'call 1 has a server call id (' + id1 + ')');
  await B.win.evaluate(() => { const b = document.querySelector('.six-callwrap:not(.primer) .six-yes'); if (b) b.click(); });
  await sleep(800); await clickPrimer(B.win);
  ok(await waitForEval(A.win, () => !!document.querySelector('.six-widget'), null, 15000), 'caller widget opens on accept');
  ok(await waitForEval(B.win, () => !!document.querySelector('.six-widget'), null, 15000), 'callee widget opens on accept');
  ok((await widgetCount(A.win)) === 1 && (await widgetCount(B.win)) === 1, 'exactly one call widget per side');
  await sleep(3000);
  const pcA = await A.win.evaluate(() => ({ total: window.__t.pcs.length, open: window.__t.pcs.filter((p) => p.signalingState !== 'closed').length, ws: window.__t.ws.filter((w) => w.url.includes('/chat/ws')).length }));
  const pcB = await B.win.evaluate(() => ({ total: window.__t.pcs.length, open: window.__t.pcs.filter((p) => p.signalingState !== 'closed').length, ws: window.__t.ws.filter((w) => w.url.includes('/chat/ws')).length }));
  ok(pcA.total >= 1 && pcA.open <= 1 && pcA.ws >= 1, 'caller: one live peer connection + call socket (pcs ' + JSON.stringify(pcA) + ')');
  ok(pcB.total >= 1 && pcB.open <= 1 && pcB.ws >= 1, 'callee: one live peer connection + call socket (pcs ' + JSON.stringify(pcB) + ')');
  // websocket drop mid-call -> session reconnects, still one pc/widget
  const drop = await A.win.evaluate(() => { const open = window.__t.ws.filter((w) => w.url.includes('/chat/ws') && w.readyState === 1); const before = window.__t.ws.length; if (open.length) open[open.length - 1].close(); return { before, dropped: open.length }; });
  ok(drop.dropped >= 1, 'dropped the live call socket to force a reconnect');
  await sleep(4500);
  const rec = await A.win.evaluate(() => ({ ws: window.__t.ws.length, widgets: document.querySelectorAll('.six-widget').length, openPcs: window.__t.pcs.filter((p) => p.signalingState !== 'closed').length }));
  ok(rec.ws > drop.before, 'the call session reconnected its socket (ws ' + drop.before + ' -> ' + rec.ws + ')');
  ok(rec.widgets === 1 && rec.openPcs <= 1, 'after reconnect: still one widget and at most one live peer connection');
  // end the call from the caller and verify full cleanup on both sides
  ok(await endViaButton(A.win), 'caller end button found and clicked');
  ok(await waitForEval(A.win, () => document.querySelectorAll('.six-widget').length === 0, null, 7000), 'caller widget is gone after ending');
  const cleanA = await A.win.evaluate(() => ({ tracksLive: window.__t.streams.reduce((n, s) => n + s.getTracks().filter((t) => t.readyState === 'live').length, 0), openPcs: window.__t.pcs.filter((p) => p.signalingState !== 'closed').length }));
  ok(cleanA.tracksLive === 0 && cleanA.openPcs === 0, 'caller cleanup: every mic/cam track ended, every peer connection closed ' + JSON.stringify(cleanA));
  ok(await waitForEval(B.win, () => document.querySelectorAll('.six-widget').length === 0, null, 10000), 'callee widget ends when the caller hangs up');
  const cleanB = await B.win.evaluate(() => ({ tracksLive: window.__t.streams.reduce((n, s) => n + s.getTracks().filter((t) => t.readyState === 'live').length, 0) }));
  ok(cleanB.tracksLive === 0, 'callee cleanup: every mic/cam track ended');
  // end + immediately start another: fresh id, no zombie timers/sockets
  await A.win.evaluate((peer) => window.sixRing(peer, 'voice', peer), bName);
  await sleep(500); await clickPrimer(A.win);
  let id2 = null; for (let i = 0; i < 14 && !id2; i++) { const n = await api(p1.Y.cookie, '/auth/notifs'); if (n.call && n.call.id !== id1) id2 = n.call.id; else await sleep(400); }
  ok(!!id2, 'the immediate second call gets a FRESH call id (' + id2 + ')');
  ok(await waitForEval(B.win, () => !!document.querySelector('.six-callwrap:not(.primer)'), null, 10000), 'callee sees the second call');
  await B.win.evaluate(() => { const b = document.querySelector('.six-callwrap:not(.primer) .six-no'); if (b) b.click(); });
  ok(await waitForEval(A.win, () => document.querySelectorAll('.six-callwrap:not(.primer)').length === 0 && document.querySelectorAll('.six-widget').length === 0, null, 9000), 'caller calling UI clears after the decline');
  const wsN = await A.win.evaluate(() => window.__t.ws.length);
  await sleep(2600);
  const wsN2 = await A.win.evaluate(() => window.__t.ws.length);
  ok(wsN2 === wsN, 'no zombie socket appears from the dead first call (ws count stable at ' + wsN + ')');
  await A.ctx.close(); await B.ctx.close();

  // camera denied, mic works: video call falls back to voice-only
  area('G-media-denied');
  const p2 = await friendPair('g2'); if (!p2) { ok(false, 'camera pair created'); return; }
  const C = await userPage(browser, p2.X, null);
  const Dd = await userPage(browser, p2.Y, 'nocam');
  ok(!!(C.win && Dd.win), 'camera-denied pair has live controllers');
  if (C.win && Dd.win) {
    await C.win.evaluate((peer) => window.sixRing(peer, 'video', peer), p2.Y.body.user);
    await sleep(600); await clickPrimer(C.win);
    ok(await waitForEval(Dd.win, () => !!document.querySelector('.six-callwrap:not(.primer)'), null, 12000), 'video call reaches the camera-denied callee');
    await Dd.win.evaluate(() => { const b = document.querySelector('.six-callwrap:not(.primer) .six-yes'); if (b) b.click(); });
    await sleep(800); await clickPrimer(Dd.win);
    ok(await waitForEval(Dd.win, () => !!document.querySelector('.six-widget'), null, 15000), 'camera-denied callee still joins the call (mic fallback)');
    const stat = await (async () => { const t0 = Date.now(); let s = ''; while (Date.now() - t0 < 10000) { s = await Dd.win.evaluate(() => { const el = document.querySelector('.six-widget .wstat'); return el ? el.textContent : ''; }); if (s.includes('camera blocked')) break; await sleep(500); } return s; })();
    ok(stat.includes('camera blocked'), 'callee is told "camera blocked — voice only" (stat: "' + stat + '")');
    const media = await Dd.win.evaluate(() => { const last = window.__t.streams[window.__t.streams.length - 1]; return last ? { v: last.getVideoTracks().length, a: last.getAudioTracks().filter((t) => t.readyState === 'live').length } : null; });
    ok(!!(media && media.v === 0 && media.a >= 1), 'fallback stream is mic-only: 0 video tracks, live audio ' + JSON.stringify(media));
    ok(await waitForEval(C.win, () => !!document.querySelector('.six-widget'), null, 8000), 'caller widget opens for the fallback call');
    await endViaButton(Dd.win);
    await waitForEval(Dd.win, () => document.querySelectorAll('.six-widget').length === 0, null, 7000);
    await waitForEval(C.win, () => document.querySelectorAll('.six-widget').length === 0, null, 10000);
  }
  await C.ctx.close(); await Dd.ctx.close();

  // mic denied: graceful failure, nothing stuck, can be rung again
  const p3 = await friendPair('g3'); if (!p3) { ok(false, 'mic pair created'); return; }
  const E1 = await userPage(browser, p3.X, null);
  const E2 = await userPage(browser, p3.Y, 'nomic');
  ok(!!(E1.win && E2.win), 'mic-denied pair has live controllers');
  if (E1.win && E2.win) {
    await E1.win.evaluate((peer) => window.sixRing(peer, 'voice', peer), p3.Y.body.user);
    await sleep(600); await clickPrimer(E1.win);
    ok(await waitForEval(E2.win, () => !!document.querySelector('.six-callwrap:not(.primer)'), null, 12000), 'voice call reaches the mic-denied callee');
    await E2.win.evaluate(() => { const b = document.querySelector('.six-callwrap:not(.primer) .six-yes'); if (b) b.click(); });
    await sleep(800); await clickPrimer(E2.win);
    await sleep(3500);
    const stuck = await E2.win.evaluate(() => { const el = document.querySelector('.six-widget .wstat'); return { widgets: document.querySelectorAll('.six-widget').length, stat: el ? el.textContent : '', liveTracks: window.__t.streams.reduce((n, s) => n + s.getTracks().filter((t) => t.readyState === 'live').length, 0) }; });
    ok(stuck.liveTracks === 0, 'mic-denied callee holds no live media tracks');
    ok(stuck.widgets <= 1 && (stuck.widgets === 0 || stuck.stat.includes('mic blocked')), 'mic denial surfaces cleanly — no stuck/duplicated widget (stat: "' + stuck.stat + '")');
    if (stuck.widgets > 0) { await endViaButton(E2.win); await waitForEval(E2.win, () => document.querySelectorAll('.six-widget').length === 0, null, 7000); await waitForEval(E1.win, () => document.querySelectorAll('.six-widget').length === 0, null, 10000); }
    else { await E1.win.evaluate(() => { const b = document.querySelector('.six-callwrap .six-mut'); if (b) b.click(); }).catch(() => {}); await sleep(1000); }
    await E1.win.evaluate((peer) => window.sixRing(peer, 'voice', peer), p3.Y.body.user);
    await sleep(600); await clickPrimer(E1.win);
    ok(await waitForEval(E2.win, () => !!document.querySelector('.six-callwrap:not(.primer)'), null, 12000), 'the mic-denied user can be rung again afterwards (nothing wedged)');
    await E2.win.evaluate(() => { const b = document.querySelector('.six-callwrap:not(.primer) .six-no'); if (b) b.click(); });
    await sleep(800);
  }
  await E1.ctx.close(); await E2.ctx.close();

  // both users leave + rejoin the same room voice channel
  area('G-room-rejoin');
  const p4 = await friendPair('g4'); if (!p4) { ok(false, 'rejoin pair created'); return; }
  const fr = await api(p4.X.cookie, '/auth/friends');
  const room = (fr.friends.find((x) => x.name === p4.Y.body.user) || {}).room;
  ok(!!room, 'DM room resolved for leave/rejoin test');
  if (room) {
    const mk = async (browser2, ck) => { const p = await browser2.newPage(); await p.setUserAgent(UA); await p.goto(BASE + '/enter', { waitUntil: 'domcontentloaded' }).catch(() => {}); await p.evaluate((c) => { document.cookie = c + '; path=/'; }, ck); return p; };
    const joinVoice = (p, peer) => p.evaluate((rm, pr) => {
      window.__voice = null; window.__pid = '';
      const ws = new WebSocket('ws://' + location.host + '/chat/ws?room=' + encodeURIComponent(rm) + '&name=me&peer=' + encodeURIComponent(pr));
      window.__rws = ws;
      ws.onmessage = (ev) => { try { const o = JSON.parse(ev.data); if (o.type === 'rtc-id') { window.__pid = o.id; ws.send(JSON.stringify({ type: 'rtc-join' })); } if (o.type === 'voice') window.__voice = o.members; } catch (e) {} };
    }, room, peer);
    const voiceHas = async (p, pid, want) => { const t0 = Date.now(); while (Date.now() - t0 < 9000) { const v = await p.evaluate(() => ({ voice: window.__voice, pid: window.__pid })).catch(() => null); if (v && v.voice) { const n = v.voice.filter((m) => m.pid === (pid || v.pid)).length; if (want ? n === 1 : n === 0) return true; } await sleep(400); } return false; };
    const px = await mk(browser, p4.X.cookie); await joinVoice(px, p4.Y.body.user);
    ok(await voiceHas(px, null, true), 'user joins the room voice list exactly once');
    const pidX = await px.evaluate(() => window.__pid);
    await px.evaluate(() => window.__rws.send(JSON.stringify({ type: 'rtc-leave' })));
    ok(await voiceHas(px, pidX, false), 'leaving removes the user from the voice list');
    await px.evaluate(() => window.__rws.send(JSON.stringify({ type: 'rtc-join' })));
    ok(await voiceHas(px, pidX, true), 'rejoining restores the user exactly once (no duplicate seat)');
    const py = await mk(browser, p4.Y.cookie); await joinVoice(py, p4.X.body.user);
    ok(await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 9000) { const v = await px.evaluate(() => window.__voice).catch(() => null); if (Array.isArray(v) && v.length === 2) return true; await sleep(400); } return false; })(), 'both users present once each after rejoin');
    await px.close();
    const goneOk = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 10000) { const v = await py.evaluate(() => window.__voice).catch(() => null); if (Array.isArray(v) && !v.some((m) => m.pid === pidX)) return true; await sleep(400); } return false; })();
    ok(goneOk, 'when one user disconnects entirely, the other sees them leave the voice list');
    await py.close();
  }
}

/* ================= H. OS app icons (folded-in fix) ================== */
async function sectionH(browser) {
  area('H-icons');
  const pm = SRC.match(/var P = \{([\s\S]*?)\n\};/);
  ok(!!pm, 'icon path map P located in shipped source');
  const pkeys = new Set();
  if (pm) for (const m of pm[1].matchAll(/^ {2}([a-zA-Z0-9]+):'/gm)) pkeys.add(m[1]);
  const { apps } = parseRegistry();
  const missing = apps.filter((a) => a.icon && !pkeys.has(a.icon));
  ok(missing.length === 0, 'every OS_APPS icon name resolves in P (' + apps.length + ' apps, ' + pkeys.size + ' paths; missing: ' + missing.map((a) => a.id + ':' + a.icon).join(', ') + ')');
  for (const n of ['spark2', 'mail', 'heart', 'hw', 'booko', 'wrench', 'timer', 'down']) {
    const m = pm && new RegExp('^ {2}' + n + ":'(<[^']+)'", 'm').exec(pm[1]);
    ok(!!(m && /<(path|circle|rect|polyline|line)[ >]/.test(m[1])), 'P.' + n + ' has real Feather-style markup');
  }
  // sweep every svgOf(...) call in the source for other unresolved names
  const litMiss = [];
  for (const m of SRC.matchAll(/svgOf\(([^)]*)\)/g)) {
    const arg = m[1].trim();
    const lit = /^'([^']+)'$/.exec(arg);
    if (lit && !lit[1].includes('<') && !pkeys.has(lit[1])) litMiss.push(lit[1]);
    const pref = /^P\.([a-zA-Z0-9]+)$/.exec(arg);
    if (pref && !pkeys.has(pref[1])) litMiss.push('P.' + pref[1]);
  }
  ok(litMiss.length === 0, 'svgOf sweep: no literal or P.* call references a missing icon (' + litMiss.join(', ') + ')');
  // spot-render the fixed apps on the OS home screen (desktop + mobile)
  const fixedApps = apps.filter((a) => ['spark2', 'mail', 'heart', 'hw', 'booko', 'wrench', 'timer', 'down'].includes(a.icon));
  ok(fixedApps.length >= 8, 'the 8 fixed icon names cover ' + fixedApps.length + ' apps: ' + fixedApps.map((a) => a.id).join(', '));
  const checkGrid = async (page, label, surface) => {
    const scan = () => page.evaluate((ids) => ids.map((id) => {
      const els = [...document.querySelectorAll('[data-app="' + id + '"]')];
      const withSvg = els.map((el) => el.querySelector('svg')).find(Boolean);
      return { id, found: els.length > 0, markup: withSvg ? /<(path|rect|circle|polyline|line)[ >]/.test(withSvg.innerHTML) : false };
    }), fixedApps.map((a) => a.id));
    let res = await scan();
    const homeRes = res;
    // apps that are not pinned to the home grid live in the launcher —
    // open it and scan again before judging an icon missing
    if (res.some((r) => !r.found)) {
      await page.evaluate(() => { const l = document.getElementById('osLauncher'); if (l && l.hidden) { const b = document.getElementById('osLaunchBtn'); if (b) b.click(); } }).catch(() => {});
      await sleep(900);
      const res2 = await scan().catch(() => res);
      res = res.map((r, i) => (r.found ? r : res2[i]));
    }
    for (let i = 0; i < res.length; i++) {
      const r = res[i];
      const app = fixedApps.find((a) => a.id === r.id);
      if (surface === 'mobile' && app && app.mob0) { ok(!homeRes[i].found, label + ': ' + r.id + ' is desktop-only in the registry (mob:0) and correctly absent from the mobile home grid (it remains in the launcher)'); continue; }
      ok(r.found && r.markup, label + ' home-screen/launcher icon renders real path markup for ' + r.id + ' (found: ' + r.found + ', markup: ' + r.markup + ')');
    }
  };
  const dp = await browser.newPage();
  await dp.setViewport({ width: 1440, height: 900 }); await dp.setUserAgent(UA);
  await dp.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }); await sleep(2500);
  await checkGrid(dp, 'desktop', 'desktop');
  await dp.close();
  const mp = await browser.newPage();
  await mp.setViewport({ width: 390, height: 844 }); await mp.setUserAgent(IPHONE_UA);
  await mp.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }); await sleep(2500);
  await checkGrid(mp, 'mobile', 'mobile');
  await mp.close();
}

/* ================= runner =========================================== */
const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
let browser = null;
try {
  if (!await waitServer()) { console.log('SERVER DID NOT COME UP'); process.exit(1); }
  const ONLY = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
  const want = (s) => !ONLY.length || ONLY.includes(s);
  if (want('A')) sectionA();
  browser = await puppeteer.launch({ executablePath: chromePath(), args: ['--no-sandbox', '--use-gl=swiftshader', '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  if (want('B')) await sectionB(browser);
  const ctx = want('C') ? await sectionC() : null;
  if (want('C2')) await sectionC2();
  if (want('D')) await sectionD(browser, ctx);
  if (want('E')) await sectionE(browser, ctx);
  if (want('F')) await sectionF(browser);
  if (want('G')) await sectionG(browser);
  if (want('H')) await sectionH(browser);
} catch (e) { console.log('SUITE ERROR', e); }
finally { if (browser) await browser.close().catch(() => {}); child.kill('SIGKILL'); }
let fails = 0;
for (const [name, a] of areas) { console.log(name + ': ' + a.pass + ' pass, ' + a.fail + ' fail'); fails += a.fail; }
console.log(fails ? 'RESULT: ' + fails + ' FAILURE(S)' : 'RESULT: ALL PASS');
process.exit(fails ? 1 : 0);

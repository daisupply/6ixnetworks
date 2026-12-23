import puppeteer from 'puppeteer-core';
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
const BASE = 'http://localhost:8943';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
if (!fs.existsSync('/tmp/yt-test.mp4') || fs.statSync('/tmp/yt-test.mp4').size < 1000000) execSync('ffmpeg -y -loglevel error -f lavfi -i testsrc=duration=180:size=640x360:rate=24 -f lavfi -i sine=frequency=440:duration=180 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest /tmp/yt-test.mp4');
const mp4 = fs.readFileSync('/tmp/yt-test.mp4');
const server = spawn('node', ['server.js'], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, PORT: '8943' }, stdio: 'ignore' });
for (let i = 0; i < 40; i++) { try { const r = await fetch(BASE + '/healthz'); if (r.ok) break; } catch {} await new Promise(r => setTimeout(r, 400)); }
const browser = await puppeteer.launch({ executablePath: '/home/hatch/.cache/puppeteer/chrome/linux-156.0.8078.47/chrome-linux64/chrome', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setUserAgent(UA);
await page.setViewport({ width: 1440, height: 900 });
const errors = [];
page.on('pageerror', e => errors.push(String(e.message || e).slice(0, 160)));
await page.setRequestInterception(true);
const REAL = ['dQw4w9WgXcQ','aqz-KE-bpKQ','e-ORhEE9VVg','LXb3EKWsInQ','9bZkp7q19f0','kJQP7kiw5Fk','RgKAFK5djSk','fJ9rUzIMcZQ','60ItHLz5WEA','hTWKbfoikeg'];
const vids = REAL.map((id, i) => ({ id, t: 'test video ' + i, a: 'chan', img: '', len: 65 }));
page.on('request', req => {
  const u = req.url();
  if (u.includes('/yt/stream')) {
    const range = req.headers().range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range); const s = +m[1]; const e = m[2] ? +m[2] : mp4.length - 1;
      req.respond({ status: 206, contentType: 'video/mp4', headers: { 'content-range': `bytes ${s}-${e}/${mp4.length}`, 'accept-ranges': 'bytes', 'content-length': String(e - s + 1) }, body: mp4.subarray(s, e + 1) });
    } else req.respond({ status: 200, contentType: 'video/mp4', headers: { 'accept-ranges': 'bytes', 'content-length': String(mp4.length) }, body: mp4 });
  } else if (u.includes('/api/ytfeed') || u.includes('/api/ytmore')) {
    req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, vids, cont: '' }) });
  } else if (u.includes('/api/ytdesc')) {
    req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, a: 'chan', views: 123, desc: '0:00 intro\n0:10 middle\nhello desc' }) });
  } else if (u.includes('/yt/warm')) req.respond({ status: 204, body: '' });
  else req.continue();
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = {};
await page.goto(BASE + '/enter', { waitUntil: 'domcontentloaded' }).catch(() => {});
await page.goto(BASE + '/yt', { waitUntil: 'domcontentloaded' });
await sleep(2500);
out.home = await page.evaluate(() => ({
  shell: !!document.getElementById('ytShell'),
  emptyVisible: !document.getElementById('ytEmpty').hidden,
  cards: document.querySelectorAll('#ytBrowse a[href*="/yt/watch?v="]').length,
  vidCount: document.querySelectorAll('#vid').length,
  shellTop: Math.round(document.getElementById('ytShell').getBoundingClientRect().top),
}));
await page.evaluate(() => { window.__vidEl = document.getElementById('vid'); });
// click first card
await page.evaluate(() => document.querySelector('#ytBrowse a[href*="/yt/watch?v="]').click());
await page.waitForFunction(() => location.pathname === '/yt/watch' && document.querySelector('#ytBrowse a.back'), { timeout: 30000 }).catch(() => {});
await sleep(3500);
out.watch = await page.evaluate(() => {
  const v = document.getElementById('vid');
  return { url: location.pathname + location.search, sameEl: v === window.__vidEl, paused: v.paused, t: +v.currentTime.toFixed(2), dur: v.duration, emptyHidden: document.getElementById('ytEmpty').hidden, now: document.getElementById('ytNowTitle').textContent, desc: !!document.getElementById('ydesc'), chaps: document.querySelectorAll('.gx-chaps button').length, soc: !!document.getElementById('gxSoc') };
});
const t1 = out.watch.t;
// scroll browse, shell must stick
await page.evaluate(() => window.scrollTo(0, 1200));
await sleep(400);
out.sticky = await page.evaluate(() => ({ top: Math.round(document.getElementById('ytShell').getBoundingClientRect().top), scrollY: Math.round(window.scrollY), elAtPlayer: (() => { const r = document.getElementById('gxpWrap').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, Math.min(innerHeight - 5, r.top + 20)); return el ? (el.id || el.className || el.tagName) : null; })() }));
// navigate back to browse via back link, playback must continue
await page.evaluate(() => document.querySelector('#ytBrowse a.back').click());
await sleep(2500);
out.backToBrowse = await page.evaluate(() => {
  const v = document.getElementById('vid');
  return { url: location.pathname, sameEl: v === window.__vidEl, paused: v.paused, t: +v.currentTime.toFixed(2), cards: document.querySelectorAll('#ytBrowse a[href*="/yt/watch?v="]').length, soc: !!document.getElementById('gxSoc') };
});
// search via form
await page.evaluate(() => { const i = document.querySelector('.ytsearch input[name=q]'); i.value = 'hello world'; i.form.requestSubmit(); });
await page.waitForFunction(() => location.pathname === '/yt/search', { timeout: 30000 }).catch(() => {});
await sleep(2500);
out.search = await page.evaluate(() => {
  const v = document.getElementById('vid');
  return { url: location.pathname + location.search, sameEl: v === window.__vidEl, paused: v.paused, t: +v.currentTime.toFixed(2), results: document.querySelectorAll('#ytBrowse a[href*="/yt/watch?v="]').length };
});
// select another video from search
await page.evaluate(() => { const a = [...document.querySelectorAll('#ytBrowse a[href*="/yt/watch?v="]')].find(x => !x.href.includes(window.__ytPlayer.state.id)); if (a) a.click(); });
await sleep(3000);
out.second = await page.evaluate(() => {
  const v = document.getElementById('vid');
  return { url: location.pathname + location.search, sameEl: v === window.__vidEl, paused: v.paused, t: +v.currentTime.toFixed(2), id: window.__ytPlayer.state.id, vidCount: document.querySelectorAll('#vid').length };
});
// mode switch embed -> stream (embed src is proxied youtube; just check visibility toggling, no dup)
await page.evaluate(() => document.getElementById('modeEmbed').click());
await sleep(600);
out.embedMode = await page.evaluate(() => ({ embedShown: document.getElementById('ytembed').style.display, wrapShown: document.getElementById('gxpWrap').style.display, mode: window.__ytPlayer.state.mode }));
await page.evaluate(() => document.getElementById('modeStream').click());
await sleep(1500);
out.streamBack = await page.evaluate(() => { const v = document.getElementById('vid'); return { mode: window.__ytPlayer.state.mode, paused: v.paused, sameEl: v === window.__vidEl }; });
// browser back/forward
await page.goBack(); await sleep(2500);
out.goBack = await page.evaluate(() => ({ url: location.pathname + location.search, sameEl: document.getElementById('vid') === window.__vidEl, paused: document.getElementById('vid').paused }));
await page.goForward(); await sleep(2500);
out.goForward = await page.evaluate(() => ({ url: location.pathname + location.search, sameEl: document.getElementById('vid') === window.__vidEl }));
// mobile viewport overflow
await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
await page.goto(BASE + '/yt', { waitUntil: 'domcontentloaded' });
await sleep(2000);
out.mobile = await page.evaluate(() => ({
  overflowX: document.documentElement.scrollWidth - innerWidth,
  shellW: Math.round(document.getElementById('ytShell').getBoundingClientRect().width),
  playerH: Math.round(document.getElementById('gxpWrap').getBoundingClientRect().height),
  emptyVisible: !document.getElementById('ytEmpty').hidden,
}));
await page.evaluate(() => window.scrollTo(0, 900));
await sleep(400);
out.mobileSticky = await page.evaluate(() => ({ top: Math.round(document.getElementById('ytShell').getBoundingClientRect().top), scrollY: Math.round(window.scrollY) }));
out.pageErrors = errors;
console.log(JSON.stringify(out, null, 1));
await browser.close(); server.kill('SIGKILL');
let fails = 0;
const chk = (name, cond) => { console.log((cond ? 'ok ' : 'FAIL ') + name); if (!cond) fails++; };
chk('home shell + empty state + cards', out.home.shell && out.home.emptyVisible && out.home.cards > 0 && out.home.vidCount === 1);
chk('watch same #vid, playing, chapters, social widget', out.watch.sameEl && !out.watch.paused && out.watch.t > 0 && out.watch.chaps >= 2 && out.watch.soc);
chk('sticky while scrolling', out.sticky.top <= 57 && out.sticky.scrollY > 0);
chk('back to browse keeps playing same element', out.backToBrowse.sameEl && !out.backToBrowse.paused && out.backToBrowse.t > out.watch.t && !out.backToBrowse.soc);
chk('search keeps playing', out.search.sameEl && !out.search.paused && out.search.results > 0);
chk('second video updates same player', out.second.sameEl && out.second.vidCount === 1 && !out.second.paused);
chk('embed/stream mode switch', out.embedMode.mode === 'embed' && out.streamBack.mode === 'stream' && out.streamBack.sameEl);
chk('browser back/forward same element', out.goBack.sameEl && out.goForward.sameEl);
chk('mobile no overflow + sticky', out.mobile.overflowX <= 1 && out.mobileSticky.top <= 120);
console.log(fails ? 'YT-SHELL RESULT: ' + fails + ' failure(s)' : 'YT-SHELL RESULT: ALL PASS');
process.exit(fails ? 1 : 0);

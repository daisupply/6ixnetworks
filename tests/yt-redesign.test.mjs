// 6ixTube youtube-style redesign gate (v619): chrome present, NO permanent
// player / SPA shell, watch player single instance, scripts parse, layout
// measured headlessly when puppeteer-core is available.
import { spawn } from 'node:child_process';
import vm from 'node:vm';
const DIR = new URL('..', import.meta.url).pathname;
const PORT = 8947, BASE = 'http://localhost:' + PORT;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
let pass = 0, fail = 0;
const ok = (c, name) => { if (c) { pass++; console.log('ok ' + name); } else { fail++; console.log('FAIL ' + name); } };
const child = spawn('node', ['server.js'], { cwd: DIR, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { const r = await fetch(BASE + '/healthz'); up = r.ok; } catch { await sleep(400); } }
  ok(up, 'server up');
  const enter = await fetch(BASE + '/enter', { headers: { 'user-agent': UA }, redirect: 'manual' });
  const cookie = (enter.headers.get('set-cookie') || '').split(';')[0];
  const get = async (p) => { const r = await fetch(BASE + p, { headers: { 'user-agent': UA, cookie } }); return { s: r.status, h: await r.text() }; };
  const scriptsOk = (h) => [...h.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).filter(s => s.trim()).every(c => { try { new vm.Script(c); return true; } catch { return false; } });

  const home = await get('/yt');
  ok(home.s === 200, '/yt 200');
  ok(home.h.includes('yt-top') && home.h.includes('yt-side') && home.h.includes('yt-chips'), '/yt masthead+left nav+chips');
  ok(home.h.includes('id="ytSearchQ"') && home.h.includes('id="ytSug"'), '/yt search + suggestions');
  ok(home.h.includes('id="mrail"') && home.h.includes('id="ygrid"') && home.h.includes('id="trail"'), '/yt sections (trending/recommended/music)');
  ok(!home.h.includes('YT_SHELL') && !home.h.includes('ytShell') && !home.h.includes('__ytPlayer'), '/yt NO permanent player shell');
  ok(!home.h.includes('id="vid"'), '/yt no player element on home');
  ok(scriptsOk(home.h) && !home.h.includes('${'), '/yt scripts parse, no stray ${');

  const watch = await get('/yt/watch?v=dQw4w9WgXcQ');
  ok(watch.s === 200, '/yt/watch 200');
  ok((watch.h.match(/id="vid"/g) || []).length === 1, 'watch exactly one #vid');
  ok(watch.h.includes('yt-watch-grid') && watch.h.includes('yt-recs') && watch.h.includes('up next'), 'watch grid + up-next rail');
  ok(watch.h.includes('yt-chanrow') && watch.h.includes('id="ytShare"'), 'watch channel row + share');
  ok(watch.h.includes('id="gxpWrap"') && watch.h.includes('id="gxUI"') && watch.h.includes('id="ytembed"') && watch.h.includes('id="ytuv"'), 'watch playback paths preserved');
  ok(scriptsOk(watch.h) && !watch.h.includes('${'), 'watch scripts parse, no stray ${');

  const lib = await get('/yt/library');
  ok(lib.s === 200, '/yt/library 200 (native, real stored data)');
  const native = await get('/yt/home');
  ok(native.s === 200 && !native.h.includes('>youtube</a><a href="/tiktok">youtube<'), '/yt/home 200, nav dup fixed');

  // layout measurement (simulated, headless Chromium)
  let pup = null;
  for (const p of ['puppeteer-core', process.env.HOME + '/workspace/.tests/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js']) {
    try { pup = (await import(p)).default; break; } catch { /* next */ }
  }
  if (pup) {
    const exe = process.env.HOME + '/.cache/puppeteer/chrome/linux-156.0.8078.47/chrome-linux64/chrome';
    const browser = await pup.launch({ executablePath: exe, args: ['--no-sandbox'] });
    for (const [name, w, hgt] of [['desktop', 1440, 900], ['iphone', 390, 844]]) {
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      await page.setViewport({ width: w, height: hgt });
      await page.setCookie({ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: BASE });
      const errs = [];
      page.on('pageerror', e => errs.push(String(e.message).slice(0, 80)));
      await page.goto(BASE + '/yt', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1200);
      const m = await page.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        side: !!document.querySelector('.yt-side') && getComputedStyle(document.querySelector('.yt-side')).display !== 'none',
        top: !!document.querySelector('.yt-top'),
        chips: document.querySelectorAll('.yt-chip').length,
      }));
      console.log('layout ' + name + ' ' + JSON.stringify(m) + ' pageerrors=' + JSON.stringify(errs.slice(0, 3)));
      ok(m.overflowX <= 1, name + ' no horizontal overflow');
      ok(m.top && m.chips >= 8, name + ' masthead + chips render');
      ok(name === 'desktop' ? m.side : !m.side, name + (name === 'desktop' ? ' left nav visible' : ' left nav hidden'));
      await page.goto(BASE + '/yt/watch?v=dQw4w9WgXcQ', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(800);
      const wm = await page.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        vid: document.querySelectorAll('#vid').length,
        recs: !!document.querySelector('.yt-recs'),
      }));
      console.log('watch layout ' + name + ' ' + JSON.stringify(wm));
      ok(wm.overflowX <= 1 && wm.vid === 1 && wm.recs, name + ' watch layout ok');
      await page.close();
    }
    await browser.close();
  } else console.log('skip layout: puppeteer-core unavailable');
} finally { child.kill('SIGKILL'); }
console.log('YT-REDESIGN RESULT: ' + pass + ' pass, ' + fail + ' fail');
process.exit(fail ? 1 : 0);

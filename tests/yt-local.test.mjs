// 6ixTube local-save playback gate (v622): complete-file cache with
// range serving, LRU eviction, partial cleanup, status endpoint, and
// player duration/ended guards. deterministic: seeds a fake cache dir
// (no upstream download needed); set YT_LOCAL_LIVE=1 to also exercise
// a real save of dQw4w9WgXcQ.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
const DIR = new URL('..', import.meta.url).pathname;
const PORT = 8953, BASE = 'http://localhost:' + PORT;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
let pass = 0, fail = 0;
const ok = (c, name) => { if (c) { pass++; console.log('ok ' + name); } else { fail++; console.log('FAIL ' + name); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'ytcache-'));
const mk = (name, mb, ageMs) => {
  const fp = path.join(CACHE, name);
  fs.writeFileSync(fp, Buffer.alloc(mb * 1024 * 1024, 7));
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(fp, t, t);
};
mk('aaaa111111.mp4', 10, 3600e3);   // oldest -> evicted (cap 16MB)
mk('bbbb222222.mp4', 10, 60e3);     // kept, served by range
mk('cccc333333.out.part', 1, 3600e3); // crash leftover -> cleaned
fs.writeFileSync(path.join(CACHE, 'bbbb222222.json'), JSON.stringify({ dur: 213, title: 'seeded', at: Date.now() }));

const child = spawn('node', ['server.js'], {
  cwd: DIR,
  env: { ...process.env, PORT: String(PORT), YT_CACHE_DIR: CACHE, YT_CACHE_MAX_MB: '16' },
  stdio: 'ignore',
});
try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { const r = await fetch(BASE + '/healthz'); up = r.ok; } catch { await sleep(400); } }
  ok(up, 'server up');
  const enter = await fetch(BASE + '/enter', { headers: { 'user-agent': UA }, redirect: 'manual' });
  const cookie = (enter.headers.get('set-cookie') || '').split(';')[0];
  const get = (p, headers) => fetch(BASE + p, { headers: { 'user-agent': UA, cookie, ...(headers || {}) } });

  const st = await (await get('/yt/stream?v=bbbb222222&kind=s')).json();
  ok(st.state === 'ready' && st.pct === 100 && st.dur === 213, 'status ready for cached file');
  ok(!fs.existsSync(path.join(CACHE, 'cccc333333.out.part')), 'partial .part cleaned on init');
  ok(!fs.existsSync(path.join(CACHE, 'aaaa111111.mp4')), 'LRU eviction over cap (oldest gone)');
  ok(fs.existsSync(path.join(CACHE, 'bbbb222222.mp4')), 'newer cache file kept');

  const r1 = await get('/yt/stream?v=bbbb222222&kind=p', { range: 'bytes=0-99' });
  const b1 = Buffer.from(await r1.arrayBuffer());
  ok(r1.status === 206 && b1.length === 100, 'range 206 with exact slice');
  ok(r1.headers.get('content-range') === 'bytes 0-99/' + (10 * 1024 * 1024), 'content-range correct');
  ok(r1.headers.get('accept-ranges') === 'bytes' && r1.headers.get('content-length') === '100', 'accept-ranges + content-length');
  ok(r1.headers.get('x-6ix-cache') === 'hit', 'cache hit header');

  const r2 = await get('/yt/stream?v=bbbb222222&kind=p', { range: 'bytes=-50' });
  ok(r2.status === 206 && Buffer.from(await r2.arrayBuffer()).length === 50, 'suffix range');
  const r3 = await get('/yt/stream?v=bbbb222222&kind=p', { range: 'bytes=99999999-' });
  ok(r3.status === 416, 'out-of-range 416');
  const r4 = await get('/yt/stream?v=bbbb222222&kind=p', { range: 'bytes=0-0' });
  ok(r4.status === 206, 'second play still cache hit');

  const watch = await (await get('/yt/watch?v=dQw4w9WgXcQ')).text();
  ok(watch.includes('window.__ytExpected'), 'watch injects expected duration');
  ok(watch.includes('__ytResume'), 'watch ended-resume guard present');
  ok(watch.includes("kind=s"), 'watch polls save status');
  ok(!watch.includes('${'), 'watch no stray ${');
  const scriptsOk = [...watch.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).filter(s => s.trim()).every(c => { try { new vm.Script(c); return true; } catch { return false; } });
  ok(scriptsOk, 'watch inline scripts parse');

  if (process.env.YT_LOCAL_LIVE === '1') {
    const t0 = Date.now();
    const rl = await get('/yt/stream?v=dQw4w9WgXcQ&kind=p', { range: 'bytes=0-1023' });
    await rl.arrayBuffer();
    ok(rl.status === 206, 'live save serves 206 (took ' + Math.round((Date.now() - t0) / 1000) + 's)');
    const sl = await (await get('/yt/stream?v=dQw4w9WgXcQ&kind=s')).json();
    ok(sl.state === 'ready' && sl.dur > 180, 'live saved duration real: ' + sl.dur);
  }
} finally {
  child.kill('SIGKILL');
  fs.rmSync(CACHE, { recursive: true, force: true });
}
console.log('YT-LOCAL RESULT: ' + pass + ' pass, ' + fail + ' fail');
process.exit(fail ? 1 : 0);

import { spawn } from 'child_process';
import crypto from 'crypto';
const PORT = 18799, B = `http://127.0.0.1:${PORT}`;
const srv = spawn('node', ['server.js'], { cwd: '/home/hatch/workspace/6ixnetworks', env: { ...process.env, PORT: String(PORT), NO_TUNNEL: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
const wait = ms => new Promise(r => setTimeout(r, ms));
async function pow() {
  const j = await (await fetch(B + '/auth/challenge')).json();
  for (let n = 0; ; n++) {
    const h = crypto.createHash('sha256').update(j.c + ':' + n).digest('hex');
    let bits = 0; for (let i = 0; i + 1 < h.length; i += 2) { const b = parseInt(h.substr(i, 2), 16); if (!b) { bits += 8; continue; } let m = 128; while (m && !(b & m)) { bits++; m >>= 1; } break; }
    if (bits >= j.d) return { c: j.c, n };
  }
}
async function post(path, body, headers = {}) {
  const r = await fetch(B + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  return { status: r.status, text: await r.text(), cookie: r.headers.get('set-cookie') || '' };
}
try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(B + '/healthz'); if (r.ok) break; } catch {} await wait(200); }
  console.log('healthz:', await (await fetch(B + '/healthz')).text());
  console.log('uv-test unauth status:', (await fetch(B + '/uv-test')).status);
  console.log('tube-file orphan status:', (await fetch(B + '/tube-file/t_nope123-th.jpg')).status);
  const t0 = Date.now();
  const nullBody = await post('/api/confess', 'null');
  console.log('confess null body:', nullBody.status, nullBody.text.slice(0, 80), (Date.now() - t0) + 'ms');
  // signup deion should be blocked
  let r = await post('/auth/signup', { user: 'deion', pass: 'password123', pow: await pow() });
  console.log('signup deion:', r.text.slice(0, 120));
  r = await post('/auth/signup', { user: '__proto__', pass: 'password123', pow: await pow() });
  console.log('signup __proto__:', r.text.slice(0, 120));
  r = await post('/auth/signup', { user: 'audittest', pass: 'password123', pow: await pow() });
  console.log('signup audittest:', r.text.slice(0, 120));
  const cookie = r.cookie.split(';')[0];
  // proto buy
  r = await post('/api/coins/buy', { kind: '__proto__', fx: 'toString' }, { cookie });
  console.log('coins buy __proto__:', r.status, r.text.slice(0, 120));
  r = await post('/api/coins/buy', { kind: 'fx', fx: '__proto__' }, { cookie });
  console.log('coins buy fx __proto__:', r.status, r.text.slice(0, 120));
  // origin block
  r = await post('/api/coins/buy', { kind: 'fx', fx: 'glow' }, { cookie, origin: 'https://evil.usareme.site' });
  console.log('cross-origin POST:', r.status, r.text.slice(0, 80));
  // party GET mutation
  const pg = await fetch(B + '/api/party/end?code=abcde', { headers: { cookie } });
  console.log('party GET end:', pg.status, (await pg.text()).slice(0, 80));
  // login wrong generic + right (scrypt)
  r = await post('/auth/login', { user: 'audittest', pass: 'wrongpass1', pow: await pow() });
  console.log('login wrong:', r.text.slice(0, 100));
  r = await post('/auth/login', { user: 'nosuchuser', pass: 'wrongpass1', pow: await pow() });
  console.log('login nouser:', r.text.slice(0, 100));
  r = await post('/auth/login', { user: 'audittest', pass: 'password123', pow: await pow() });
  console.log('login right:', r.text.slice(0, 100));
  // world3d proto buy
  r = await post('/api/world3d/buy', { item: '__proto__' }, { cookie });
  console.log('world3d buy __proto__:', r.status, r.text.slice(0, 100));
  r = await post('/api/world3d/shard', { id: '__proto__' }, { cookie });
  console.log('world3d shard __proto__:', r.status, r.text.slice(0, 100));
  // jfstream gate
  console.log('jfstream unauth:', (await fetch(B + '/api/jfstream?id=abc')).status);
  // doc gate
  const doc = await (await fetch(B + '/doc')).text();
  console.log('doc gated:', /need|log in|account/i.test(doc.slice(0, 4000)));
} finally { srv.kill('SIGKILL'); }

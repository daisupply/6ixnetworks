/* Voice reliability tests — the real voiceutil.js with mocked
 * candidate application (no real WebRTC in Node; the browser
 * two-session test is reported separately and never conflated
 * with these). Run: node world3d/tests/voice.test.mjs */
import { IceBuffer, nextRetryDelay, ESTABLISH_TIMEOUT_MS, GenGuard, DiagLog, peerShouldCreate, peerShouldKeep, micStateOf, peerStateOf, remoteAudioStateOf, overallVoiceState } from '../voiceutil.js';

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
}

/* IceBuffer: the signaling-order contract */
{
  const applied = [];
  const ib = new IceBuffer((c) => applied.push(c.id));
  ib.add({ id: 1 }); ib.add({ id: 2 });
  ok(applied.length === 0, 'ice: candidates before the remote description are buffered, not applied');
  ib.setReady();
  ok(applied.join() === '1,2', 'ice: buffered candidates flush IN ORDER once the remote description lands', { applied });
  ib.add({ id: 3 });
  ok(applied.join() === '1,2,3', 'ice: candidates after ready apply immediately');
  ib.add({ id: 2 });
  ok(applied.join() === '1,2,3', 'ice: a re-delivered duplicate candidate is dropped');
}
{
  const applied = [];
  const ib = new IceBuffer((c) => applied.push(c.id));
  ib.add({ id: 1 });
  ib.close();
  ib.setReady();
  ib.add({ id: 2 });
  ok(applied.length === 0, 'ice: nothing is applied after the peer closes (stale callbacks are inert)');
}
{
  const applied = [];
  const ib = new IceBuffer((c) => { if (c.id === 2) throw new Error('bad candidate'); applied.push(c.id); });
  ib.add({ id: 1 }); ib.add({ id: 2 }); ib.add({ id: 3 });
  ib.setReady();
  ok(applied.join() === '1,3', 'ice: one throwing candidate does not kill the rest of the queue', { applied });
}
{
  const applied = [];
  const ib = new IceBuffer((c) => applied.push(c.id));
  ib.setReady();
  ib.add({ id: 1 });
  ib.endOfCandidates();
  ok(ib.add({ id: 2 }) === false && applied.join() === '1', 'ice: candidates after end-of-candidates are dropped');
}

/* backoff + watchdog bound */
ok(nextRetryDelay(1) === 5000 && nextRetryDelay(2) === 10000 && nextRetryDelay(6) === 30000 && nextRetryDelay(99) === 30000,
  'backoff: 5s per failure, capped at 30s', { d1: nextRetryDelay(1), d6: nextRetryDelay(6) });
ok(ESTABLISH_TIMEOUT_MS >= 8000 && ESTABLISH_TIMEOUT_MS <= 20000, 'watchdog: establishment timeout is a sane bound', { ESTABLISH_TIMEOUT_MS });

/* generations: stale callbacks must be inert */
{
  const g = new GenGuard();
  const g1 = g.next();
  ok(g.isCurrent(g1), 'gen: a fresh generation is current');
  const g2 = g.next();
  ok(!g.isCurrent(g1) && g.isCurrent(g2), 'gen: creating a new peer invalidates the old generation');
  g.invalidate();
  ok(!g.isCurrent(g2), 'gen: closing invalidates the generation (late callbacks check and stop)');
}

/* diagnostics stay bounded */
{
  const d = new DiagLog(5);
  for (let i = 0; i < 12; i++) d.push('ev' + i);
  ok(d.items.length === 5 && d.last().ev === 'ev11' && d.items[0].ev === 'ev7', 'diag: history is bounded, newest kept', { n: d.items.length });
}

/* proximity hysteresis */
ok(peerShouldCreate(35.9) && !peerShouldCreate(36) && !peerShouldCreate(40), 'hysteresis: peers are created only inside 36u');
ok(peerShouldKeep(36) && peerShouldKeep(41.9) && !peerShouldKeep(42), 'hysteresis: existing peers are kept to 42u (gain is already 0 past 36)');

/* A. microphone state */
const M = (o) => micStateOf(Object.assign({ on: true, pending: false, hasStream: true, muted: false, errName: null, trackEnded: false }, o));
ok(M({ on: false }) === 'off', 'mic: off');
ok(M({ pending: true }) === 'requesting', 'mic: pending request is requesting, not ready');
ok(M({ hasStream: false, errName: 'NotAllowedError' }) === 'denied', 'mic: permission denial is denied (not generic listen-only)');
ok(M({ hasStream: false, errName: 'NotFoundError' }) === 'unavailable', 'mic: no device is unavailable');
ok(M({ hasStream: false, errName: 'NotReadableError' }) === 'device_error', 'mic: unreadable device is device_error');
ok(M({ hasStream: false }) === 'unavailable', 'mic: on with no stream and no cause reads unavailable');
ok(M({ trackEnded: true }) === 'device_error', 'mic: a track that ends mid-session is device_error');
ok(M({ muted: true }) === 'muted', 'mic: muted is its own state');
ok(M({}) === 'ready', 'mic: live stream unmuted is ready');

/* B. peer connection state */
ok(peerStateOf('connected', 'connected') === 'connected', 'peer: connected');
ok(peerStateOf('new', 'new') === 'negotiating', 'peer: new is negotiating');
ok(peerStateOf('connecting', 'checking') === 'ice_connecting', 'peer: ice checking is ice_connecting');
ok(peerStateOf('disconnected', 'disconnected') === 'reconnecting', 'peer: disconnected is reconnecting (grace, not instant failure)');
ok(peerStateOf('failed', 'failed') === 'failed' && peerStateOf('connecting', 'failed') === 'failed', 'peer: ice failed is failed');
ok(peerStateOf('closed', 'closed') === 'closed', 'peer: closed');

/* C. remote audio state — a track is not playback */
const A = (o) => remoteAudioStateOf(Object.assign({ hasTrack: true, trackMuted: false, trackEnded: false, active: false, gainVal: 0.5, ctxState: 'running' }, o));
ok(A({ hasTrack: false }) === 'no_track', 'audio: no track yet');
ok(A({ trackEnded: true }) === 'no_track', 'audio: an ended track is no_track');
ok(A({}) === 'track_received', 'audio: a received silent track is track_received, NOT playing');
ok(A({ active: true }) === 'playing', 'audio: measured activity is playing');
ok(A({ trackMuted: true, active: true }) === 'track_muted', 'audio: a muted remote track is track_muted even if it was active');
ok(A({ ctxState: 'suspended', active: true }) === 'playback_blocked', 'audio: suspended context is playback_blocked even with a live track');

/* D. overall UI state — the false-LIVE corrections */
const O = (mic, peers, anyFail) => overallVoiceState({ mic, peers: peers || [], anyFail: !!anyFail });
ok(O('off') === 'off', 'ui: off');
ok(O('requesting') === 'requesting', 'ui: requesting mic');
ok(O('denied') === 'mic_error' && O('unavailable') === 'mic_error' && O('device_error') === 'mic_error', 'ui: mic problems read mic_error');
ok(O('ready') === 'waiting', 'ui: THE FIX — mic ready + nobody nearby is WAITING, never live');
ok(O('muted') === 'muted', 'ui: muted + nobody nearby is muted');
ok(O('ready', [{ peer: 'negotiating', audio: 'no_track' }]) === 'connecting', 'ui: negotiating peer is connecting');
ok(O('ready', [{ peer: 'connected', audio: 'no_track' }]) === 'connected_waiting_audio', 'ui: THE FIX — connected peer with no track is connected-waiting-for-audio, not live');
ok(O('ready', [{ peer: 'connected', audio: 'track_received' }]) === 'connected_waiting_audio', 'ui: connected + silent track is still waiting for audio');
ok(O('ready', [{ peer: 'connected', audio: 'playing' }]) === 'live', 'ui: live requires measured remote audio activity');
ok(O('ready', [{ peer: 'connected', audio: 'playback_blocked' }]) === 'blocked', 'ui: blocked playback outranks connected');
ok(O('ready', [{ peer: 'reconnecting', audio: 'no_track' }]) === 'reconnecting', 'ui: a dropped peer reads reconnecting');
ok(O('ready', [], true) === 'failed', 'ui: failures with no peers read failed');
ok(O('muted', [{ peer: 'connected', audio: 'playing' }]) === 'live', 'ui: muted mic + audible remote is live (mute is not a disconnect)');
ok(O('ready', [{ peer: 'connected', audio: 'playing' }, { peer: 'negotiating', audio: 'no_track' }]) === 'live', 'ui: one playing peer makes it live even while another connects');

console.log(`VOICE RESULT: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);

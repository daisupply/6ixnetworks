/* Voice-chat reliability helpers — pure, no DOM/WebRTC
 * imports, unit-tested in tests/voice.test.mjs with mocked
 * candidate application. The client wires these into its vc*
 * functions. v2 (the reliability overhaul) adds the separated
 * state model — microphone state, per-peer connection state,
 * remote-audio state, and the overall UI state are DIFFERENT
 * conditions and are derived separately, so the UI can never
 * call the microphone being ready "live" again. */

/* ICE candidates that arrive before the remote description is
 * set must be buffered and applied IN ORDER once it is; a
 * candidate must never be applied twice (re-drained mailboxes
 * re-deliver), nothing may be applied after close, and after
 * end-of-candidates any further candidate for the pairing is
 * bogus and dropped. */
export class IceBuffer {
  constructor(apply) {
    this.apply = apply;   // (candidate) => void, may throw — contained
    this.q = [];
    this.ready = false;
    this.closed = false;
    this.ended = false;
    this.seen = new Set();
  }
  add(c) {
    if (this.closed || this.ended || !c) return false;
    const key = typeof c === 'string' ? c : JSON.stringify(c);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.ready) this.deliver(c);
    else this.q.push(c);
    return true;
  }
  deliver(c) {
    try { const r = this.apply(c); if (r && r.catch) r.catch(() => { }); } catch (e) { /* a bad candidate must not kill the queue */ }
  }
  setReady() {
    if (this.closed || this.ready) return;
    this.ready = true;
    const q = this.q; this.q = [];
    for (const c of q) this.deliver(c);
  }
  endOfCandidates() { this.ended = true; }
  close() { this.closed = true; this.q = []; }
}

/* failure backoff: 5s per consecutive failure, capped 30s. */
export function nextRetryDelay(fails) {
  return Math.min(30000, 5000 * Math.max(1, fails | 0));
}

/* a peer that has not reached 'connected' within this window
 * is treated as failed (signaling loss used to leave peers in
 * 'new' forever — no state ever fired to retry them). */
export const ESTABLISH_TIMEOUT_MS = 12000;

/* proximity hysteresis: peers are CREATED inside VOICE_R (36)
 * but only DROPPED outside VOICE_DROP_R, so hovering on the
 * boundary cannot thrash renegotiations. Gain still reaches
 * zero at 36 — nobody in the hysteresis band is audible. */
export const VOICE_DROP_R = 42;
export function peerShouldCreate(d) { return d < 36; }
export function peerShouldKeep(d) { return d < VOICE_DROP_R; }

/* Per-peer lifecycle generations. Every async callback
 * captures the generation it was created under and must check
 * isCurrent() before touching shared state; closing or
 * replacing a peer invalidates its generation, which makes
 * every stale callback inert in one check. */
export class GenGuard {
  constructor() { this.gen = 0; }
  next() { return ++this.gen; }
  isCurrent(g) { return g === this.gen; }
  invalidate() { this.gen++; }
}

/* Bounded per-peer diagnostic history — newest last, oldest
 * dropped past the cap. Entries are small {t, ev, d} records;
 * never audio data, never credentials, never device labels. */
export class DiagLog {
  constructor(cap = 10) { this.cap = cap; this.items = []; }
  push(ev, d) {
    this.items.push({ t: Date.now(), ev, d: d || '' });
    if (this.items.length > this.cap) this.items.splice(0, this.items.length - this.cap);
  }
  last() { return this.items[this.items.length - 1] || null; }
}

/* ---- A. LOCAL MICROPHONE STATE ----
 * s: { on, pending, hasStream, muted, errName, trackEnded }
 * errName is the DOMException name from the last getUserMedia
 * failure (or 'ended' when the live track died mid-session). */
export function micStateOf(s) {
  if (s.pending) return 'requesting';
  if (!s.on) return 'off';
  if (!s.hasStream) {
    if (s.errName === 'NotAllowedError' || s.errName === 'SecurityError') return 'denied';
    if (s.errName === 'NotFoundError' || s.errName === 'OverconstrainedError') return 'unavailable';
    if (s.errName) return 'device_error';
    return 'unavailable'; // on with no stream and no recorded cause: nothing to transmit with
  }
  if (s.trackEnded) return 'device_error';
  if (s.muted) return 'muted';
  return 'ready';
}

/* ---- B. PEER CONNECTION STATE ----
 * From the RTCPeerConnection's own state fields. */
export function peerStateOf(connectionState, iceConnectionState) {
  const cs = connectionState || 'new';
  if (cs === 'connected') return 'connected';
  if (cs === 'failed' || iceConnectionState === 'failed') return 'failed';
  if (cs === 'closed' || iceConnectionState === 'closed') return 'closed';
  if (cs === 'disconnected' || iceConnectionState === 'disconnected') return 'reconnecting';
  if (iceConnectionState === 'checking' || iceConnectionState === 'connected' || iceConnectionState === 'completed') return 'ice_connecting';
  return 'negotiating';
}

/* ---- C. REMOTE AUDIO STATE ----
 * s: { hasTrack, trackMuted, trackEnded, active (measurable
 * analyser activity recently), gainVal, ctxState }
 * 'playing' requires actual measured activity — a received
 * track alone is not playing, and a connected peer alone is
 * certainly not. */
export function remoteAudioStateOf(s) {
  if (!s.hasTrack || s.trackEnded) return 'no_track';
  if (s.ctxState && s.ctxState !== 'running') return 'playback_blocked';
  if (s.trackMuted) return 'track_muted';
  if (s.active) return 'playing';
  return 'track_received';
}

/* ---- D. OVERALL VOICE UI STATE ----
 * s: { mic (from micStateOf), peers: [{peer, audio}], anyFail }
 * Priority is by what the player most needs to know:
 * a blocked playback or a mic failure outranks everything;
 * 'live' requires a peer whose audio is measurably playing;
 * mic ready with nobody nearby is 'waiting', never 'live'. */
export function overallVoiceState(s) {
  const mic = s.mic;
  if (mic === 'off') return 'off';
  if (mic === 'requesting') return 'requesting';
  if (mic === 'denied' || mic === 'unavailable' || mic === 'device_error') return 'mic_error';
  const peers = s.peers || [];
  if (peers.some((p) => p.audio === 'playback_blocked')) return 'blocked';
  if (peers.some((p) => p.audio === 'playing')) return 'live';
  if (peers.some((p) => p.peer === 'reconnecting')) return 'reconnecting';
  if (peers.some((p) => p.peer === 'negotiating' || p.peer === 'ice_connecting')) return 'connecting';
  if (peers.some((p) => p.peer === 'connected')) return 'connected_waiting_audio';
  if (!peers.length && s.anyFail) return 'failed';
  if (mic === 'muted') return 'muted';
  return 'waiting';
}

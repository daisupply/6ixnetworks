# Moonfall Town — Proximity Voice Reliability Overhaul (v603, on the v600 baseline)

Scope: voice only. Water, terrain, trees, horizon, movement, and the
multiplayer position system are untouched. Server world3d.js needed NO
changes (audit below). Files: client3d.js, voiceutil.js, world3d.css,
tests/voice.test.mjs (rewritten), tests/server.test.mjs (+9 signal tests).

## Audit map (confirmed in code, not assumed)

Pipeline: mic button → vcToggle3 (getUserMedia, vcGen3 request token) →
ping loop carries vc:1 → server roster (vcEligible3: both vc-on, same
zone/surface, ≤36u — from server presence only) → vcTick3 creates peers
(lexicographic initiator) → offers/answers/ICE via POST
/api/world3d/signal → server mailbox (auth-bound sender, strict payload
shapes, 40/2s rate window, 24/sender + 60/mailbox caps, 20s TTL,
eligibility re-checked at drain) → ping response drains → vcHandleSignal
→ RTCPeerConnection → ontrack → WebAudio source → per-peer gain
(distance) → destination; analyser drives speaking tints.

Server audit verdict: already strong. Sender identity is the
authenticated session (body 'from' ignored), eligibility is checked at
queue AND drain, mailboxes are deleted on leave/prune/vc-off, payloads
are strictly shaped (which also means an empty-candidate end-of-
candidates message would be REJECTED — EOC is therefore handled
locally in IceBuffer only, never sent).

## Root causes found in the v600 client

1. **False LIVE** — voiceUiState returned 'live' when the mic was
   ready with zero peers, and when a peer was 'connected' with no
   remote track at all. Mic state, peer state, and audio state were
   conflated into one derivation.
2. **No peer generations** — identity checks existed in ontrack and
   the answer-send, but onconnectionstatechange had none: a closed
   peer's late 'failed' event called vcClosePeer(u), which deletes
   whatever peer is CURRENT for that user — an old peer could kill
   its own replacement. The getStats closure and onicecandidate were
   likewise unguarded.
3. **The swallowed offer error** — the initiator's negotiation chain
   ended in `.catch(() => { })`; offer/setLocal failures vanished.
   Most other WebRTC failures were unrecorded console warnings with
   no category, peer, or operation attached.
4. **No pairing identity in signaling** — a re-drained or retried
   offer was indistinguishable from a fresh one; ICE buffered for a
   dead pairing could be applied to its replacement.
5. **Unguarded signal retry** — vcSend3's single retry fired even
   after the peer closed, delivering stale offers.
6. **Mic failures collapsed** — denial, no-device, and dismissal all
   became stream=null → generic "listen only"; a track ending
   mid-session changed nothing anywhere.
7. **Boundary thrash** — peers were created AND dropped at exactly
   36u, so hovering on the radius meant full renegotiations.
8. **ICE diagnostics read the wrong pair** — vc.via took ANY
   succeeded candidate-pair's local type, not the selected pair,
   and never recorded the remote type or pair state.
9. **AudioContext resume spam** — vcTick3 called resume() on every
   tick while suspended; a genuinely blocked context still showed
   'live' (see 1).
10. **No remote-audio state** — track arrival/mute/end were not
    recorded; nothing could distinguish "connected" from "audible".

## What changed

**voiceutil.js v2** (pure, unit-tested):
- `micStateOf` → off / requesting / denied / unavailable / ready /
  muted / device_error (from the getUserMedia error NAME + track
  liveness).
- `peerStateOf(connectionState, iceConnectionState)` → negotiating /
  ice_connecting / connected / reconnecting / failed / closed.
- `remoteAudioStateOf` → no_track / track_received / track_muted /
  playing / playback_blocked — 'playing' requires measured analyser
  activity; a suspended context outranks a live track.
- `overallVoiceState` — priority: off > requesting > mic_error >
  blocked > live > reconnecting > connecting >
  connected_waiting_audio > failed > muted > waiting. Mic ready +
  nobody near = **waiting** (the headline correction).
- `GenGuard` (per-peer generations), `DiagLog` (bounded, cap 10),
  `peerShouldCreate` (<36) / `peerShouldKeep` (<42) hysteresis
  predicates, IceBuffer gains end-of-candidates handling. Backoff
  and the 12s establishment watchdog carried over.

**client3d.js wiring**:
- Every peer carries: gen (GenGuard), pair (pairing id minted by
  the initiator, carried in the offer, echoed in answer + ICE),
  diag (DiagLog), lastErr (classified), track state (hasTrack /
  trackMuted / trackEnded / lastActiveAt), route.
- All async callbacks capture the peer + generation and check
  `live()` before acting; onconnectionstatechange's first line is
  the guard, so a dead peer can never fail/close its replacement.
- vcFail() classifies failures (OFFER_CREATION_FAILED,
  LOCAL/REMOTE_DESCRIPTION_FAILED, ICE_CANDIDATE_FAILED,
  SIGNAL_SEND_FAILED, PEER_CONNECTION_FAILED,
  AUDIO_PLAYBACK_FAILED, MICROPHONE_FAILED) into diag + lastErr.
- vcSend3 retries once (600ms) only while the sender's guard
  holds; a server {ok:false} refusal is final and diag-only.
- vcHandleSignal: a new pairing id replaces our stale peer, a
  duplicate offer for an answered pairing is dropped, stale
  answers/candidates for a dead pairing are dropped; unpaired
  (older-client) messages still interop.
- Hysteresis: peers created <36u, kept to 42u; gain still reaches
  zero at 36 so the band is silent.
- Speaking: 350ms hold, gated on mic actually being 'ready' and
  the remote track being unmuted/un-ended (local + remote).
- AudioContext: resume only on gestures, peer/track events, and
  visibility return — never per tick. A suspended context with a
  received track reads 'blocked'; the pill ("Audio playback needs
  permission — tap here") IS the gesture that resumes it.
- Route diagnostics: the SELECTED candidate pair via the
  transport's selectedCandidatePairId (nominated-succeeded
  fallback), local + remote candidate types + pair state.
- Pill texts per the brief's examples; one new CSS class
  (.st-wait). Mic button title reflects denied/unavailable/error.
- __w3state.vc gains mic, per-peer diag {peer, audio, route, gen,
  pair, fails, lastErr, heardAgoMs, log} alongside the old fields.

## Tests (all run 2026-12-01, after the final changes)

- voice.test.mjs: **50/50** — state-model matrices for all four
  layers (incl. the false-LIVE corrections as named tests), ICE
  buffer order/dedupe/close/EOC, generations, bounded diag,
  hysteresis, backoff.
- server.test.mjs: **83/83** (74 + 9 new signal tests: eligible
  delivery, session-bound sender identity, drain-exactly-once,
  voice-off ineligible, malformed type/ICE/SDP-mismatch rejected,
  unauthenticated rejected, departed player unreachable).
- math 106/106, worldgen 86/86, roof 11/11, horizon 18/18,
  water 12/12. All generation pins bit-identical.

## Browser evidence (sandbox, SwiftShader, fake media devices)

- Solo client: pill reads **"Voice ready — waiting for nearby
  players"**, ui 'waiting', mic 'ready' — screenshot
  ~/.tests/shots-voice2/01-waiting-pill.png (read). Under v600
  this state claimed 'live'.
- API-peer cycle (browser + fetch-driven player through the real
  server): two full create → offer → watchdog → backoff → retry
  cycles; offers carried DISTINCT pairing ids (vjwtzu2f →
  ru9j60hd), 4 ICE per cycle, ui connecting → failed, fake-mic
  talk detection fired, exactly one expected watchdog warning.
- Two full clients: **NO-CONNECT — sandbox starvation, again.**
  With low-gfx planted, client A solo ran 43fps; once client B
  was also rendering, A's rAF-driven ping loop effectively froze
  (A never created its initiator peer; B's answerer peer waited
  correctly; zero errors and zero [vc] warnings on either side;
  B's boot alone took ~7 minutes under contention). The failure
  is frame starvation on 1.5 shared CPUs, not a code path —
  but per the brief's rule, **two-way browser audio is
  UNVERIFIED** until it happens on real hardware.

## Remaining limitations (his-screen verdicts)

- Real two-human audio, both directions; mute audibility at the
  far end; TURN relay selection on a restrictive network
  (vc.diag route now records it when it happens); real-device
  devicechange; proximity falloff feel; mobile Safari behavior.
- The establishment watchdog lives in vcTick3, which rides the
  ping loop; a fully backgrounded tab retries on return (the
  position system itself is out of scope for this phase).

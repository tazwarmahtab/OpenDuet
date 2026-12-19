# Loy HeyGen live avatar

Flag-gated HeyGen live avatar in the expanded voice call, with the
transparent character as fallback and the header centre character
mirroring live state. Built wait-free: everything below is inert until
Taz opens the gates at the end. This document itself authorises no
deploy, spend, or custom avatar upload.

## What is wired

- `app/src/lib/voice/heygen-presence.ts` — tiny external store
  (`idle/listening/thinking/speaking/interrupted/concerned` + mode
  `off/live/fallback` + disclosure flag, subscribe/emit/reset,
  `useHeyGenPresence`). No provider calls, no credential.
- `app/src/components/channels/voice-call-widget.tsx` — expanded call
  only: `HeyGenLiveAvatar` (from
  `@/components/channels/heygen-live-avatar`) behind the flag, with
  `AbstractAvatar` as its transparent `fallback`, the disclosure line
  under it, `interrupt()` when the person starts talking over the
  avatar, `setListening()` from real call state (muted is not
  listening), thinking from `taskRunning`, `stop()` on minimize/end/unmount.
  Session start is never auto-started: it is the person's explicit
  tap on the component's "Start live avatar" button. Minimized call stays the character.
  The call's real output audio (EN/BN as spoken) streams to the
  avatar as 24 kHz PCM16 audio-in (`speakPcmChunk`/`endSpeak`,
  ~0.25 s chunks) so its mouth follows the voice; the avatar's own
  audio is muted (`muteRemoteAudio`) so it never doubles the call.
  `speakText` (server TTS, EN/BN auto-detect) is for text-only
  surfaces, not this call.
- `app/src/components/shell/header.tsx` — centre character reflects
  heygen-presence state while a live session is active, else the
  existing `useChatOrb` state. Nav structure, destinations and sizes
  unchanged.

Component contract: props
`{size, fallback: ReactNode, state?, onStateChange?, onModeChange?}`,
ref `{speakText, speakPcmChunk, endSpeak, interrupt, setListening,
start, stop}`. `onModeChange(phase)` reports every phase change;
presence mode is `live` only while a real session is in phase `live`,
and `fallback` for idle/connecting/failed/stopped, so mounting the
component never publishes a phantom live session. Call-derived
thinking (task running) and concerned (call failed) are merged with
the session's reported state and are never overwritten by a stale
internal idle/listening report.

Client lifecycle guarantees (`app/src/lib/voice/heygen-avatar.ts`):

- Generation/cancellation token: stop during connecting cancels the
  in-flight start; once the session id is known the server session
  is stopped instead of resurrecting as live, and the final phase
  is `stopped`.
- LiveKit disconnect or control-WS close tears down locally, stops
  the server session, clears the start promise, and Retry mints a
  genuinely new session.
- The stop POST is issued before and independently of
  `room.disconnect` (disconnect bounded by a timeout), so a hung
  disconnect can never delay or swallow the billing stop. A non-2xx
  stop is surfaced, phase is `failed` (never `stopped`), the
  session id is retained, and stop/start retries the stop before
  anything new is minted.
- `interrupt()`/`setListening()` are no-ops unless live and never
  throw into effects that fire before start or after stop.
- Audio-in feed resumes its `AudioContext`, flushes the pending
  tail before `agent.speak_end`, and a sent PCM chunk dispatches
  the speaking state. Speak frames stay exactly
  `{type:"agent.speak", audio}` / `{type:"agent.speak_end"}`.

## Env gates

Client (the only gate this wiring reads):

- `VITE_HEYGEN_LIVEAVATAR=true` — exactly `"true"` mounts the live
  avatar in the expanded call. Anything else (unset included) renders
  exactly the current UI and makes zero provider calls.

Server (`server/src/voice/heygen-routes.ts`, mounted
`/api/voice/heygen`, auth + `x-openbot-voice: 1` on POSTs; client
bodies can never choose avatar/mode/duration; API key server-only,
browser gets LiveKit token + control WS URL only):

- `HEYGEN_LIVEAVATAR_ENABLED=true` + `HEYGEN_API_KEY`: master gate.
  Off: config reports missing env names, session/TTS 503, zero
  provider calls.
- `HEYGEN_LIVEAVATAR_MODE=sandbox` (default): Wayne stock avatar
  (`HEYGEN_SANDBOX_AVATAR_ID` override), `is_sandbox:true`,
  zero-credit; any credit delta = FAIL verdict + latch.
- `HEYGEN_LIVEAVATAR_MODE=production`: additionally requires
  `HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED=true`, explicit stock
  green-screen `HEYGEN_GREEN_AVATAR_ID` (portrait Pedro
  `9a5a4cb2-a32e-415f-8689-aa9d61acee1b` fits the square call;
  landscape `7001c332-8101-4e5a-b695-eac2a72d9568` is the measured
  one), and persistent ledger `LOY_HEYGEN_STATE_FILE`. Reserve =
  duration minutes at 1 credit/min LITE against
  `LOY_HEYGEN_DAILY_CREDIT_CAP` (default 5) /
  `LOY_HEYGEN_MONTHLY_CREDIT_CAP` (default 9); balance must cover
  reserve pre-mint, spent over reserve latches abort in the ledger.
- `HEYGEN_MAX_SESSION_DURATION` default 60s, capped 300, malformed
  fails closed. One concurrent session globally (any user, see
  Server spend gates), rate limits
  (`HEYGEN_SESSION_RATE_LIMIT`, `HEYGEN_TTS_RATE_LIMIT`), orphan
  expiry, owner-checked stop, credits read before/after.
- TTS: `LOY_TTS_ENABLED=true` + `LOY_TTS_API_KEY`
  (+ `LOY_TTS_BASE_URL` OpenAI-compatible, `LOY_TTS_MODEL`,
  `LOY_TTS_VOICE_EN`, `LOY_TTS_VOICE_BN`) returns 24 kHz PCM16 for
  `agent.speak`. Off: 503, zero calls, client falls back honestly.
- Client: `livekit-client` is a direct app dependency (2.26.3),
  dynamically imported only after the person taps Start with the
  flag on. Flags-off build ships no live session path in use.

## Disclosure

While the flag is on, the live component always shows a disclosure:
client default "Live mode uses an AI stock avatar. It is not Taz and
not a human.", replaced by the server disclosure once a session
starts ("I am Loy, an AI avatar using a stock avatar face. I am not
Taz and not a real person; this face and voice are generated.").
The widget does not duplicate the line. The presence store carries
`disclosure: true` for the same span. Removing or softening either
line is a Taz gate, not a styling choice. Loy never claims to be Taz
or human in any state.

## Fallback

- Flag off: the transparent `AbstractAvatar`, byte-for-byte the current
  expanded call; header on `useChatOrb`; zero provider calls.
- Session idle, connecting, failed, or stopped: the same
  `AbstractAvatar` (transparent, lip-synced to call audio) shows inside
  the live component's `fallback` slot, presence publishes
  `fallback`, and the header returns to its chat-orb state. Presence
  is `live` only with a real live session.
- Call error: character is `concerned`, never idle.
- Minimize/end/unmount: session `stop()`, presence reset to
  off/idle, disclosure cleared. A hidden session must never keep
  billing.

## Measured provider limits (2026-12-17, do not re-litigate as defects)

Source: `ui-audit/U/evidence/blocker-removal/BLOCKER-REMOVAL-REPORT.md`
(harness PASS WITH NOTES, explicitly not a provider quality pass).

- Lip-sync correlation 0.169 (production; landmark 0.081; corpus
  landmark EN 0.161 / BN 0.116, 0/23 vs the 0.85 bar).
- Bilabial closure 53% EN / 50% BN visual-aligned (vs 90% bar).
- Interrupt acknowledgement 153ms production (153–154ms vs 150ms
  threshold; audible stop ~270ms offline, variance 77–637ms across
  runs).
- Cold start 13.1s to first frame (LiveKit connect 7.5s dominates,
  start API 4.7s). The fallback character covers this window; do not
  promise instant appearance.
- Transparency: green-screen keying proven, 75.26% of frame keyed
  transparent (raw green fraction 0.7516, residual keyable green in
  opaque 0.0, no watermark observed that session; stock avatar, LITE).
- Expression proxy agreement 40% vs 70% always-neutral; proxy only,
  human judgement is Taz's eye.
- Bengali intelligibility unproven (local scorer fails its own
  known-good control); needs Taz's ear or a stronger model. BN
  audio-in structurally works.
- Real Safari capture unmeasured (mocked mime order only).

## Budget

- Credits: 9.3 left at 2026-12-17 (10.0 → 9.3; 0.7 spent of a
  Taz-authorised max 1 free credit; exactly one production mint).
  Re-check the balance before any new session; this figure goes stale.
- Sandbox sessions are zero-credit and are the default for every test.
- No purchase, overage, or paid plan without a named Taz approval.
  Each production session needs its own credit cap stated before it
  starts, with the balance read back after.

## Activation runbook (only after the Taz gates below)

1. Confirm the server gates above are in place and sandbox is default.
2. Re-check credit balance; state the session cap before starting.
3. Set `VITE_HEYGEN_LIVEAVATAR=true` for the target build only;
   rebuild. Flags-off build must remain the rollback.
4. Open a voice call, expand it, tap "Start live avatar".
   Expect: disclosure line visible,
   fallback character during the ~13s cold start, live avatar after,
   header centre character mirroring listening/thinking/speaking.
5. Speak over the avatar: speech stops (interrupt), character shows
   `interrupted`, then listening. Mute: listening pose clears.
6. Minimize: character only, session stopped, header back to chat-orb
   state. End call: same, presence off.
7. Read back credit balance; record spend against the cap.
8. Rollback at any point: unset the flag and rebuild. No data
   migration, nothing to unwind.

## Exact Taz gates (each is its own per-action approval)

1. Turning `VITE_HEYGEN_LIVEAVATAR` on anywhere beyond a local build.
2. Any production (credit-spending) session, with its cap named.
3. Any credit purchase, overage, or paid plan.
4. Custom avatar upload (face/voice likeness) — never implied by 1–3.
5. Deploy or publish of a build with the flag on.
6. Removing or rewording the disclosure line.
7. Judging expression/likeness acceptable: Taz's eye and ear only;
   internal PASS is REPORTED until then.

## Tests

From `openbot/`:
`bun test app/tests/heygen-avatar.test.tsx app/tests/heygen-wiring.test.tsx server/tests/heygen-routes.test.ts`
(client chroma/PCM/language/reducer/flags-off zero-fetch, lifecycle:
stop-during-connect, disconnect/WS-close then retry, stop-502 retry,
interrupt/setListening no-ops, presence fallback on failure; wiring
presence + flags-off source assertions; server gates/budget/TTS with
mocked provider, zero live calls). Screenshots:
`ui-audit/V/heygen-chroma-cream.png`, `heygen-chroma-dark.png`
(real recorded green frame keyed by production `chromaKeyPixels`,
75.07% transparent), `fallback-character.png`.

## Server spend gates (review fixes)

- One LiveAvatar session active globally, any user: credit
  settlement is a single account-wide balance delta, so a second
  start is 409 until the active session stops or expires.
- TTS requires the master `HEYGEN_LIVEAVATAR_ENABLED=true` as well
  as `LOY_TTS_ENABLED=true` + `LOY_TTS_API_KEY`; `LOY_TTS_*` alone
  never enables speech spend. The TTS rate window is kept in the
  HeyGen ledger (persistent with `LOY_HEYGEN_STATE_FILE`, in-memory
  otherwise) and fails closed if the ledger is unreadable.
- Stop needs neither the master flag nor `HEYGEN_API_KEY`: the
  ledger-held session bearer stops the session, and without a key
  the credits re-read is skipped (stopped, spend unmeasured, reserve
  stays charged).
- A malformed ledger (bad counters, sessions or rate buckets) fails
  closed with no mint; a minted token whose cleanup stop is
  unconfirmed keeps its reserve charged and its record retained for
  orphan expiry, never refunded.
- `/session` and `/session/stop` bodies are size-limited to
  8 KiB and `/tts` to 16 KiB (413 over, zero provider calls). The
  `/session` body is never read; the limit only bounds the
  envelope.
- The global slot is cross-instance when instances share one
  ledger: session start (load, reserve, provider calls, record),
  stop settle, and the TTS rate check run under the store lock,
  which for `LOY_HEYGEN_STATE_FILE` is an exclusive lock file
  (`<state>.lock`, O_EXCL create, 90s wait then fail-closed 503
  with no mint, locks older than 120s stolen as crashed-holder
  residue). Two processes sharing one state file on a local
  filesystem therefore cannot both mint: the second waits, then
  gets 409. Instances with different state files, on different
  hosts without a shared local filesystem, or on the in-memory
  store (single-process by construction) do not coordinate;
  production must share one state file or run a single instance.
- A provider `session_id` that fails the stop route's pattern, is
  `__proto__`/`constructor`/`prototype`, or duplicates an existing
  record is incomplete start data, never a ledger key: the minted
  token is cleaned up, or retained under a synthetic orphan id
  holding the reserve and the global slot when cleanup is
  unconfirmed. Ledger maps are null-prototype, and a ledger
  containing a reserved session key fails validation closed.
- Orphan expiry assumption, stated plainly: past
  `max_session_duration` + 60s grace an unstopped record expires,
  its reserve stays charged, its retained token gets a
  best-effort stop, and the slot frees even if that stop is
  unconfirmed, assuming the provider ends the session at
  `max_session_duration`. If the provider does not end it, an
  unconfirmed orphan could still be live (and billing) when the
  next session starts; the charged reserve is the bound on that
  exposure, not a guarantee it cannot happen.

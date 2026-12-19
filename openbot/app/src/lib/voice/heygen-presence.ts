import { useSyncExternalStore } from "react";

/**
 * HeyGen live-avatar presence: a tiny external store the expanded voice
 * call writes and the header character reads, so both surfaces show the
 * same live state without prop drilling through the shell.
 *
 * This module makes no provider calls and holds no credential. The only
 * writer is the voice call widget while a flag-gated live session is
 * mounted in the expanded call; with the flag off nothing ever emits,
 * the snapshot stays `off`/`idle`, and every surface renders exactly as
 * it did before this store existed. Presence mode is `live` only while
 * a real session reports phase `live`; idle/connecting/failed/stopped
 * all publish `fallback`, never a phantom live session. See
 * docs/loy-heygen-avatar.md.
 */

/** The live avatar's states; a subset of the character's AvatarState. */
export const HEYGEN_PRESENCE_STATES = [
  "idle",
  "listening",
  "thinking",
  "speaking",
  "interrupted",
  "concerned",
] as const;

export type HeyGenPresenceState = (typeof HEYGEN_PRESENCE_STATES)[number];

/**
 * `off`: no live session (flag off, call minimized/ended, or never
 * started). `live`: a real session is in phase `live` in the expanded
 * call. `fallback`: the live component is mounted but no session is
 * live (idle/connecting/failed/stopped); the transparent character
 * shows and the header returns to its own chat-orb state.
 */
export type HeyGenPresenceMode = "off" | "live" | "fallback";

export type HeyGenPresence = {
  state: HeyGenPresenceState;
  mode: HeyGenPresenceMode;
  /** True while the AI-avatar disclosure line must be shown. */
  disclosure: boolean;
};

/** Shown verbatim by the live component while the flag is on. */
export const HEYGEN_DISCLOSURE =
  "Live mode uses an AI stock avatar. It is not Taz and not a human.";

/**
 * The one client gate. Off unless exactly "true": no session mounts, no
 * provider call is made, and the current character renders unchanged.
 * Server-side gates (sandbox default, caps, balance) live server-side;
 * this flag alone never spends anything. See docs/loy-heygen-avatar.md.
 */
export const HEYGEN_AVATAR_ON =
  import.meta.env.VITE_HEYGEN_LIVEAVATAR === "true";

const INITIAL: HeyGenPresence = {
  state: "idle",
  mode: "off",
  disclosure: false,
};

let snapshot: HeyGenPresence = INITIAL;
const listeners = new Set<() => void>();

export function getHeyGenPresence(): HeyGenPresence {
  return snapshot;
}

/** Subscribe to presence changes; returns the unsubscribe. */
export function subscribeHeyGenPresence(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Merge a patch into the snapshot and notify subscribers. A patch that
 * changes nothing is a no-op, so callers may emit on every render or
 * state tick without looping subscribers.
 */
export function emitHeyGenPresence(patch: Partial<HeyGenPresence>): void {
  const next = { ...snapshot, ...patch };
  if (
    next.state === snapshot.state &&
    next.mode === snapshot.mode &&
    next.disclosure === snapshot.disclosure
  ) {
    return;
  }
  snapshot = next;
  for (const listener of listeners) listener();
}

/** Back to off/idle/no-disclosure: call ended, minimized, or unmounted. */
export function resetHeyGenPresence(): void {
  emitHeyGenPresence(INITIAL);
}

/** Narrow an untrusted reported value to a presence state. */
export function isHeyGenPresenceState(
  value: unknown,
): value is HeyGenPresenceState {
  return (
    typeof value === "string" &&
    (HEYGEN_PRESENCE_STATES as readonly string[]).includes(value)
  );
}

/** React read of the store; re-renders only when the snapshot changes. */
export function useHeyGenPresence(): HeyGenPresence {
  return useSyncExternalStore(
    subscribeHeyGenPresence,
    getHeyGenPresence,
    getHeyGenPresence,
  );
}

/** Session phases the live component reports via onModeChange. */
export type HeyGenPresencePhase =
  | "idle"
  | "connecting"
  | "live"
  | "failed"
  | "stopped";

/**
 * Merge the call-derived state with the live session's own reported
 * state. Thinking (a task is running) and concerned (the call failed)
 * come from the call and are never overwritten by a stale internal
 * idle/listening report; speaking from either side wins over
 * thinking; a barge-in interrupt from the call wins its beat. When
 * no session is live the call state governs (the fallback character
 * follows the call), except a failed session's concerned report
 * still shows over an idle call.
 */
export function resolveHeyGenPresenceState(
  callState: HeyGenPresenceState,
  reportedState: HeyGenPresenceState,
  phase: HeyGenPresencePhase,
): HeyGenPresenceState {
  if (callState === "concerned" || reportedState === "concerned")
    return "concerned";
  if (phase !== "live") {
    if (callState === "idle" && reportedState === "thinking") return "thinking";
    return callState;
  }
  if (callState === "interrupted") return "interrupted";
  if (callState === "speaking" || reportedState === "speaking")
    return "speaking";
  if (callState === "thinking" || reportedState === "thinking")
    return "thinking";
  if (reportedState === "interrupted" && callState === "idle")
    return "interrupted";
  if (callState === "listening" || reportedState === "listening")
    return "listening";
  return reportedState;
}

/**
 * Presence for the expanded call with the flag on. Mode is `live`
 * only when the component reports a real live session; every other
 * phase (idle, connecting, failed, stopped) is `fallback`.
 * Disclosure stays true for the whole expanded span because the
 * component shows the disclosure line whenever the flag is on.
 */
export function heyGenPresenceForExpandedCall(input: {
  phase: HeyGenPresencePhase;
  callState: HeyGenPresenceState;
  reportedState: HeyGenPresenceState;
}): HeyGenPresence {
  return {
    mode: input.phase === "live" ? "live" : "fallback",
    disclosure: true,
    state: resolveHeyGenPresenceState(
      input.callState,
      input.reportedState,
      input.phase,
    ),
  };
}

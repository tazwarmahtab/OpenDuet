/**
 * Bridge between the menu drawer and the existing voice call widget (unit J).
 *
 * The widget lives inside a channel conversation (`channel-chat.tsx`), so the
 * menu cannot call it directly from every screen. Instead:
 * - `requestVoiceOpen()` records a pending request (survives the navigation
 *   to Chat) and fires an event for a widget already on screen.
 * - The conversation consumes the pending request on mount and listens for
 *   the event, opening the real widget either way. It also publishes its
 *   real voice state back so any surface that shows it can show listening/speaking/alert.
 *
 * Nothing here starts a call by itself, approves anything, or carries audio.
 */

export const OPEN_VOICE_EVENT = "loy:open-voice";
export const VOICE_PRESENCE_EVENT = "loy:voice-presence";
const PENDING_KEY = "loy.pendingVoice";

export interface VoicePresence {
  phase: "idle" | "connecting" | "connected" | "error";
  listening: boolean;
  speaking: boolean;
}

export const VOICE_AT_REST: VoicePresence = {
  phase: "idle",
  listening: false,
  speaking: false,
};

let current: VoicePresence = VOICE_AT_REST;

export function currentVoicePresence(): VoicePresence {
  return current;
}

/** Ask the voice widget to open, wherever it is or will be mounted. */
export function requestVoiceOpen(): void {
  try {
    window.sessionStorage.setItem(PENDING_KEY, "1");
  } catch {
    // Storage unavailable: the event below still reaches a mounted widget.
  }
  window.dispatchEvent(new CustomEvent(OPEN_VOICE_EVENT));
}

/** Whether a menu voice tap is waiting for a conversation to mount. */
export function hasPendingVoice(): boolean {
  try {
    return window.sessionStorage.getItem(PENDING_KEY) === "1";
  } catch {
    return false;
  }
}

/** True once, for the conversation that mounts after a menu voice tap. */
export function consumePendingVoice(): boolean {
  try {
    const pending = window.sessionStorage.getItem(PENDING_KEY) === "1";
    if (pending) window.sessionStorage.removeItem(PENDING_KEY);
    return pending;
  } catch {
    return false;
  }
}

/** The conversation reports its real voice state for any surface that shows it. */
export function publishVoicePresence(presence: VoicePresence): void {
  current = presence;
  window.dispatchEvent(
    new CustomEvent<VoicePresence>(VOICE_PRESENCE_EVENT, { detail: presence }),
  );
}

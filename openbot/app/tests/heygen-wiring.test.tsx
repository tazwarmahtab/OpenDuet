import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  emitHeyGenPresence,
  getHeyGenPresence,
  HEYGEN_AVATAR_ON,
  HEYGEN_DISCLOSURE,
  HEYGEN_PRESENCE_STATES,
  heyGenPresenceForExpandedCall,
  isHeyGenPresenceState,
  resetHeyGenPresence,
  resolveHeyGenPresenceState,
  subscribeHeyGenPresence,
} from "@/lib/voice/heygen-presence";

/**
 * HeyGen wiring (Specialist C): the presence store's behaviour, plus
 * source assertions that the widget/header wiring is flag-gated so
 * flags-off renders exactly the current UI with zero provider calls.
 * Source assertions (not renders) keep this suite independent of the
 * parallel heygen-live-avatar component file.
 */

const source = (...parts: string[]) =>
  readFileSync(join(import.meta.dir, "..", ...parts), "utf8");

const widget = source("src", "components", "channels", "voice-call-widget.tsx");
const header = source("src", "components", "shell", "header.tsx");
const presence = source("src", "lib", "voice", "heygen-presence.ts");

afterEach(() => resetHeyGenPresence());

describe("heygen presence store", () => {
  test("starts off/idle with no disclosure, flag off by default", () => {
    expect(getHeyGenPresence()).toEqual({
      state: "idle",
      mode: "off",
      disclosure: false,
    });
    // No VITE_HEYGEN_LIVEAVATAR in the test env: the gate is shut.
    expect(HEYGEN_AVATAR_ON).toBe(false);
  });

  test("emit merges a patch and notifies subscribers once per change", () => {
    const seen: string[] = [];
    const unsubscribe = subscribeHeyGenPresence(() => {
      const p = getHeyGenPresence();
      seen.push(`${p.mode}/${p.state}/${p.disclosure}`);
    });
    emitHeyGenPresence({ mode: "live", disclosure: true });
    emitHeyGenPresence({ state: "speaking" });
    // Unchanged patch: no notification, no new snapshot churn.
    const before = getHeyGenPresence();
    emitHeyGenPresence({ state: "speaking" });
    expect(getHeyGenPresence()).toBe(before);
    expect(seen).toEqual(["live/idle/true", "live/speaking/true"]);
    unsubscribe();
    emitHeyGenPresence({ state: "listening" });
    expect(seen).toHaveLength(2);
  });

  test("every live state round-trips; reset returns to off/idle", () => {
    for (const state of HEYGEN_PRESENCE_STATES) {
      emitHeyGenPresence({ mode: "live", disclosure: true, state });
      expect(getHeyGenPresence().state).toBe(state);
    }
    resetHeyGenPresence();
    expect(getHeyGenPresence()).toEqual({
      state: "idle",
      mode: "off",
      disclosure: false,
    });
  });

  test("state guard accepts only the six presence states", () => {
    for (const state of HEYGEN_PRESENCE_STATES) {
      expect(isHeyGenPresenceState(state)).toBe(true);
    }
    for (const bad of ["happy", "fallback", "", null, undefined, 42, {}]) {
      expect(isHeyGenPresenceState(bad)).toBe(false);
    }
  });

  test("presence is live only with a real live session, fallback otherwise", () => {
    for (const phase of ["idle", "connecting", "failed", "stopped"] as const) {
      const presence = heyGenPresenceForExpandedCall({
        phase,
        callState: "listening",
        reportedState: "idle",
      });
      expect(presence.mode).toBe("fallback");
      expect(presence.disclosure).toBe(true);
    }
    expect(
      heyGenPresenceForExpandedCall({
        phase: "live",
        callState: "listening",
        reportedState: "speaking",
      }),
    ).toEqual({ mode: "live", disclosure: true, state: "speaking" });
  });

  test("thinking/concerned are not overwritten by stale internal state", () => {
    // Task running (thinking) vs stale internal idle/listening.
    expect(resolveHeyGenPresenceState("thinking", "idle", "live")).toBe(
      "thinking",
    );
    expect(resolveHeyGenPresenceState("thinking", "listening", "live")).toBe(
      "thinking",
    );
    expect(resolveHeyGenPresenceState("thinking", "idle", "connecting")).toBe(
      "thinking",
    );
    // Call failed (concerned) vs stale internal anything.
    expect(resolveHeyGenPresenceState("concerned", "idle", "live")).toBe(
      "concerned",
    );
    expect(resolveHeyGenPresenceState("concerned", "speaking", "failed")).toBe(
      "concerned",
    );
    // Internal concerned/thinking survive an idle call report.
    expect(resolveHeyGenPresenceState("idle", "concerned", "live")).toBe(
      "concerned",
    );
    expect(resolveHeyGenPresenceState("listening", "thinking", "live")).toBe(
      "thinking",
    );
    // Barge-in interrupt wins its beat over internal speaking.
    expect(resolveHeyGenPresenceState("interrupted", "speaking", "live")).toBe(
      "interrupted",
    );
  });

  test("store makes no provider calls", () => {
    expect(presence).not.toContain("fetch(");
    expect(presence).not.toMatch(/https?:\/\//);
    expect(HEYGEN_DISCLOSURE).toContain("not Taz and not a human");
  });
});

describe("voice call widget wiring, flags off", () => {
  test("live avatar renders only behind the flag, character is the fallback", () => {
    expect(widget).toContain(
      'import { HeyGenLiveAvatar } from "@/components/channels/heygen-live-avatar"',
    );
    expect(widget).toContain("{HEYGEN_AVATAR_ON ? (");
    expect(widget).toContain("<HeyGenLiveAvatar");
    expect(widget).toContain("fallback={");
    // Flags-off branch is the pre-existing transparent character, same size.
    expect(widget.match(/size=\{208\}/g)?.length).toBeGreaterThanOrEqual(2);
    expect(widget).toContain("state={avatarState}");
  });

  test("disclosure is present flag-on and not duplicated by the widget", () => {
    // The live component renders the disclosure line itself whenever
    // the flag is on; presence carries disclosure:true for the span.
    const live = source(
      "src",
      "components",
      "channels",
      "heygen-live-avatar.tsx",
    );
    expect(live).toContain("{avatar.disclosure}");
    // Presence disclosure is carried by the expanded-call helper.
    expect(presence).toContain("disclosure: true");
    expect(widget).toContain("heyGenPresenceForExpandedCall");
    expect(widget).not.toContain("{HEYGEN_DISCLOSURE}");
  });

  test("interrupt, listening, lifecycle and presence are flag-gated", () => {
    expect(widget).toContain("const heygenLive = HEYGEN_AVATAR_ON && expanded");
    expect(widget).toContain(
      "if (heygenLive) void heygenRef.current?.interrupt()",
    );
    expect(widget).toContain(
      "heygenRef.current?.setListening(state.listening && !state.muted)",
    );
    // Never auto-started: session start is the explicit tap.
    expect(widget).not.toContain("heygenRef.current?.start");
    expect(widget).not.toContain("autoStart");
    expect(widget).toContain("heygenRef.current?.stop()");
    // Presence live only on a real live phase reported by the
    // component; mounting alone never publishes live.
    expect(widget).not.toContain('mode: "live"');
    expect(widget).toContain("onModeChange=");
    expect(widget).toContain("heyGenPresenceForExpandedCall({");
    expect(widget).toContain("phase: heygenPhase");
    expect(widget).toContain("resetHeyGenPresence()");
    // speakText is never called: the call audio is the only voice.
    expect(widget).not.toContain(".speakText(");
  });

  test("thinking comes from taskRunning, minimized stays the character", () => {
    expect(widget).toContain("taskRunning,");
    expect(widget).toContain('if (input.taskRunning) return "thinking"');
    // Minimized branch: plain AbstractAvatar at 32, no live component.
    const minimized = widget.slice(
      widget.indexOf("{minimized ? ("),
      widget.indexOf("Expanded call:"),
    );
    expect(minimized).toContain("<AbstractAvatar");
    expect(minimized).toContain("size={32}");
    expect(minimized).not.toContain("HeyGenLiveAvatar");
  });
});

describe("header wiring, flags off", () => {
  test("centre character mirrors live presence only while live", () => {
    expect(header).toContain("useHeyGenPresence()");
    expect(header).toContain('heygen.mode === "live" ? heygen.state : state');
    expect(header).toContain("useChatOrb(waitingOnYou(inbox.data).count > 0)");
  });

  test("nav structure, destinations and sizes unchanged", () => {
    expect(header).toContain('aria-label="Menu"');
    expect(header).toContain('to="/"');
    expect(header).toContain('to="/settings"');
    expect(header).toContain("const SIDE = 46");
    expect(header).toContain("const centre = floating ? 62 : 48");
    expect(header).not.toContain("HeyGenLiveAvatar");
    expect(header).not.toContain("fetch(");
  });
});

describe("voice call widget audio feed", () => {
  test("AudioContext is resumed and the pending tail flushes before speak_end", () => {
    expect(widget).toContain("void context.resume()");
    const cleanup = widget.slice(widget.indexOf("Flush the pending tail"));
    expect(cleanup.indexOf("flushPending()")).toBeGreaterThanOrEqual(0);
    expect(cleanup.indexOf("flushPending()")).toBeLessThan(
      cleanup.indexOf("endSpeak()"),
    );
  });

  test("interrupt/listening effects are guarded so they never throw", () => {
    expect(widget).toContain("No-op unless a session is live; never throws");
  });

  test("barge-in suppresses the feed tail flush, never after agent.interrupt", () => {
    // Feed cleanup runs before the interrupt effect in the same
    // commit, so cleanup reads the latest call state: listening
    // while no longer speaking drops the pending tail instead of
    // flushing it after the interrupt.
    expect(widget).toContain("callStateRef.current.listening");
    expect(widget).toContain("!callStateRef.current.speaking");
    const cleanup = widget.slice(widget.indexOf("Flush the pending tail"));
    expect(cleanup).toContain("if (!bargedIn) flushPending();");
    expect(cleanup.indexOf("if (!bargedIn) flushPending();")).toBeLessThan(
      cleanup.indexOf("endSpeak()"),
    );
    // Any flush landing after the interrupt effect is dropped too,
    // and a new utterance re-arms the feed.
    expect(widget).toContain("bargeInRef.current = true;");
    expect(widget).toContain("if (bargeInRef.current) {");
    expect(widget).toContain("bargeInRef.current = false;");
  });
});

/**
 * HeyGenLiveAvatar + useHeyGenAvatar (Specialist B, client only).
 *
 * INTEGRATOR API
 * --------------
 * Flag OFF (default; `VITE_HEYGEN_LIVEAVATAR` unset or not "true"):
 * renders `fallback`/`children` ONLY. Zero fetches, zero sockets, zero
 * provider/CDN calls, even with `autoStart`. Pinned by should-fail test.
 *
 * Flag ON: renders the fallback character with a "Start live avatar"
 * button (or starts immediately with `autoStart`). Live mode shows the
 * chroma-keyed transparent canvas, the disclosure line (AI stock avatar,
 * not Taz, not a human), remote audio, and a Stop button. Any failure
 * falls back to the character with a calm error and a Retry button.
 * `prefers-reduced-motion` keeps the static fallback visual while audio
 * and state still run.
 *
 *   <HeyGenLiveAvatar
 *     ref={avatarRef}            // HeyGenLiveAvatarHandle
 *     size={208}                 // CSS px, square box, aspect preserved
 *     state={externalState}      // optional; live reducer state wins live
 *     autoStart={false}
 *     fallback={(s) => <LivingAvatar size={208} state={s} />}
 *     onStateChange={setState}   // HeyGenAvatarState (session report)
 *     onModeChange={setPhase}    // HeyGenPhase; live only with a
 *                                // real session, fallback otherwise
 *     onError={...}
 *     onSpeakFallback={(text, err) => speakWithLocalVoice(text)}
 *   />
 *
 * Imperative handle: start(), stop(), speakText(text), speakPcm16(buf),
 * interrupt(), setListening(bool), plus phase/state getters. speakText
 * auto-detects Bengali vs English and uses the server TTS route; if TTS
 * is unavailable it rejects and calls onSpeakFallback, never fakes it.
 *
 * `enabled` prop overrides the build flag (tests/storybook only; product
 * code should rely on the flag). `clientOptions` injects fetch/WS/LiveKit
 * for tests. Cleanup on unmount and pagehide stops the server session
 * with a keepalive POST. Core logic: `@/lib/voice/heygen-avatar`.
 */
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  canvasBackingSize,
  chromaKeyPixels,
  containFit,
  HEYGEN_DISCLOSURE,
  HEYGEN_LIVEAVATAR_ENABLED,
  HeyGenAvatarClient,
  type HeyGenAvatarState,
  type HeyGenClientOptions,
  type HeyGenPhase,
  heyGenAvatarReducer,
} from "@/lib/voice/heygen-avatar";
import { resolveHeyGenPresenceState } from "@/lib/voice/heygen-presence";

export type { HeyGenAvatarState, HeyGenPhase };

export type HeyGenLiveAvatarHandle = {
  start: () => Promise<boolean>;
  stop: () => Promise<void>;
  speakText: (text: string) => Promise<void>;
  speakPcm16: (pcm: ArrayBuffer | Uint8Array) => void;
  speakPcmChunk: (pcm: ArrayBuffer | Uint8Array) => boolean;
  endSpeak: () => boolean;
  interrupt: () => boolean;
  setListening: (listening: boolean) => boolean;
  readonly phase: HeyGenPhase;
  readonly state: HeyGenAvatarState;
};

export type UseHeyGenAvatarOptions = {
  enabled?: boolean;
  autoStart?: boolean;
  onStateChange?: (state: HeyGenAvatarState) => void;
  /** Reports every phase change; `live` only with a real session. */
  onModeChange?: (phase: HeyGenPhase) => void;
  onError?: (error: Error) => void;
  onSpeakFallback?: (text: string, error: Error) => void;
  clientOptions?: Omit<
    HeyGenClientOptions,
    "onState" | "onPhase" | "onError" | "onSpeakFallback" | "onSession"
  >;
};

export function useHeyGenAvatar(options: UseHeyGenAvatarOptions = {}) {
  const enabled = options.enabled ?? HEYGEN_LIVEAVATAR_ENABLED;
  const [phase, setPhase] = useState<HeyGenPhase>("idle");
  const [state, dispatch] = useReducer(heyGenAvatarReducer, "idle");
  const [error, setError] = useState<string | null>(null);
  const [disclosure, setDisclosure] = useState(HEYGEN_DISCLOSURE);
  const [avatarLabel, setAvatarLabel] = useState<string | null>(null);
  const [reducedMotion, setReducedMotion] = useState(false);

  const clientRef = useRef<HeyGenAvatarClient | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const stateRef = useRef(state);
  stateRef.current = state;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    optionsRef.current.onStateChange?.(state);
  }, [state]);

  useEffect(() => {
    optionsRef.current.onModeChange?.(phase);
  }, [phase]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(query.matches);
    const onChange = (event: MediaQueryListEvent) =>
      setReducedMotion(event.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);

  const getClient = useCallback((): HeyGenAvatarClient => {
    if (!clientRef.current) {
      clientRef.current = new HeyGenAvatarClient({
        ...optionsRef.current.clientOptions,
        onState: dispatch,
        onPhase: setPhase,
        onError: (caught) => {
          setError(caught.message);
          optionsRef.current.onError?.(caught);
        },
        onSpeakFallback: (text, caught) =>
          optionsRef.current.onSpeakFallback?.(text, caught),
        onSession: (session) => {
          if (session.disclosure) setDisclosure(session.disclosure);
          setAvatarLabel(session.avatarLabel ?? null);
        },
      });
    }
    return clientRef.current;
  }, []);

  const start = useCallback(async (): Promise<boolean> => {
    if (!enabled) return false; // Flag off: zero network, by construction.
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!video || !audio) return false;
    setError(null);
    try {
      await getClient().start({ video, audio });
      return true;
    } catch {
      return false; // phase/error already surfaced; fallback + retry show.
    }
  }, [enabled, getClient]);

  const stop = useCallback(async (): Promise<void> => {
    // A failed stop POST is already surfaced via error/phase failed
    // with the session retained for retry; never throw into callers
    // (buttons, unmount, pagehide).
    await clientRef.current?.stop().catch(() => undefined);
  }, []);

  const speakText = useCallback(
    async (text: string): Promise<void> => {
      if (!enabled || !clientRef.current)
        throw new Error("Live avatar is not connected.");
      await clientRef.current.speakText(text);
    },
    [enabled],
  );

  const speakPcm16 = useCallback((pcm: ArrayBuffer | Uint8Array) => {
    if (!clientRef.current) throw new Error("Live avatar is not connected.");
    clientRef.current.speakPcm16(pcm);
  }, []);

  const speakPcmChunk = useCallback((pcm: ArrayBuffer | Uint8Array) => {
    try {
      return clientRef.current?.speakPcmChunk(pcm) ?? false;
    } catch {
      return false;
    }
  }, []);
  const endSpeak = useCallback(() => {
    try {
      return clientRef.current?.endSpeak() ?? false;
    } catch {
      return false;
    }
  }, []);
  // No-op unless live, never throws: effects call these before
  // start and after stop as call state ticks.
  const interrupt = useCallback(() => {
    try {
      return clientRef.current?.interrupt() ?? false;
    } catch {
      return false;
    }
  }, []);
  const setListening = useCallback((listening: boolean) => {
    try {
      return clientRef.current?.setListening(listening) ?? false;
    } catch {
      return false;
    }
  }, []);

  // autoStart only ever fires with the flag on.
  const autoStart = options.autoStart ?? false;
  useEffect(() => {
    if (enabled && autoStart) void start();
  }, [enabled, autoStart, start]);

  // Cleanup: unmount + pagehide stop the (billing) server session.
  useEffect(() => {
    if (!enabled) return;
    const onPageHide = () => {
      void clientRef.current?.stop({ keepalive: true }).catch(() => undefined);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      void clientRef.current?.stop({ keepalive: true }).catch(() => undefined);
    };
  }, [enabled]);

  return {
    enabled,
    phase,
    state,
    error,
    disclosure,
    avatarLabel,
    reducedMotion,
    start,
    stop,
    speakText,
    speakPcm16,
    speakPcmChunk,
    endSpeak,
    interrupt,
    setListening,
    videoRef,
    audioRef,
    canvasRef,
    phaseRef,
    stateRef,
  };
}

/* Chroma-key render loop: pauses when hidden or offscreen. */
function useChromaLoop(
  active: boolean,
  size: number,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
) {
  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return;

    const backing = canvasBackingSize(size, window.devicePixelRatio ?? 1);
    canvas.width = backing;
    canvas.height = backing;

    let frame = 0;
    let onScreen = true;
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            onScreen = entries.some((entry) => entry.isIntersecting);
          })
        : null;
    observer?.observe(canvas);

    const draw = () => {
      frame = requestAnimationFrame(draw);
      if (document.hidden || !onScreen) return;
      if (video.readyState < 2 || video.videoWidth === 0) return;
      const fit = containFit(
        backing,
        backing,
        video.videoWidth / video.videoHeight,
      );
      context.clearRect(0, 0, backing, backing);
      context.drawImage(video, fit.x, fit.y, fit.width, fit.height);
      const image = context.getImageData(0, 0, backing, backing);
      chromaKeyPixels(image.data);
      context.putImageData(image, 0, 0);
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [active, size, videoRef, canvasRef]);
}

export type HeyGenLiveAvatarProps = {
  size?: number;
  state?: HeyGenAvatarState;
  fallback?: ReactNode | ((state: HeyGenAvatarState) => ReactNode);
  children?: ReactNode;
  autoStart?: boolean;
  /** Mute the avatar's own audio when another surface is the voice
   * (voice call: call output is heard, avatar is the visual layer
   * fed that same audio, so its echo must not double it). */
  muteRemoteAudio?: boolean;
  enabled?: boolean;
  onStateChange?: (state: HeyGenAvatarState) => void;
  onModeChange?: (phase: HeyGenPhase) => void;
  onError?: (error: Error) => void;
  onSpeakFallback?: (text: string, error: Error) => void;
  clientOptions?: UseHeyGenAvatarOptions["clientOptions"];
  ref?: Ref<HeyGenLiveAvatarHandle>;
};

export function HeyGenLiveAvatar(props: HeyGenLiveAvatarProps) {
  const size = props.size ?? 208;
  const avatar = useHeyGenAvatar({
    enabled: props.enabled,
    autoStart: props.autoStart,
    onStateChange: props.onStateChange,
    onModeChange: props.onModeChange,
    onError: props.onError,
    onSpeakFallback: props.onSpeakFallback,
    clientOptions: props.clientOptions,
  });

  useImperativeHandle(
    props.ref,
    (): HeyGenLiveAvatarHandle => ({
      start: avatar.start,
      stop: avatar.stop,
      speakText: avatar.speakText,
      speakPcm16: avatar.speakPcm16,
      speakPcmChunk: avatar.speakPcmChunk,
      endSpeak: avatar.endSpeak,
      interrupt: avatar.interrupt,
      setListening: avatar.setListening,
      get phase() {
        return avatar.phaseRef.current;
      },
      get state() {
        return avatar.stateRef.current;
      },
    }),
    [avatar],
  );

  const live = avatar.phase === "live";
  const connecting = avatar.phase === "connecting";
  // Call-derived thinking/concerned are never overwritten by a stale
  // internal idle/listening report (see resolveHeyGenPresenceState).
  const effectiveState = resolveHeyGenPresenceState(
    props.state ?? avatar.state,
    avatar.state,
    avatar.phase,
  );
  const fallbackNode =
    typeof props.fallback === "function"
      ? props.fallback(effectiveState)
      : (props.fallback ?? props.children ?? null);

  useChromaLoop(
    avatar.enabled && live && !avatar.reducedMotion,
    size,
    avatar.videoRef,
    avatar.canvasRef,
  );

  // Flag off: fallback only. No buttons, no disclosure, no network.
  if (!avatar.enabled) return <>{fallbackNode}</>;

  const showCanvas = live && !avatar.reducedMotion;

  return (
    <div
      data-heygen-live-avatar=""
      data-phase={avatar.phase}
      data-avatar-state={effectiveState}
      className="flex flex-col items-center gap-2"
    >
      <div
        className="relative"
        style={{ width: size, height: size }}
        aria-label={
          avatar.avatarLabel
            ? `Live AI avatar: ${avatar.avatarLabel}`
            : "Live AI avatar"
        }
        role="img"
      >
        {showCanvas ? (
          <canvas
            ref={avatar.canvasRef}
            width={size}
            height={size}
            style={{ width: size, height: size }}
            className="block bg-transparent"
          />
        ) : (
          fallbackNode
        )}
        {/* Hidden source video; the canvas is what the user sees. Kept
            rendered (not display:none) so frames keep flowing. */}
        <video
          ref={avatar.videoRef}
          autoPlay
          muted
          playsInline
          tabIndex={-1}
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
        />
        <audio
          ref={avatar.audioRef}
          autoPlay
          muted={props.muteRemoteAudio ?? false}
          tabIndex={-1}
          aria-hidden="true"
        />
      </div>

      <p className="max-w-xs text-center text-xs opacity-70">
        {avatar.disclosure}
      </p>

      {avatar.phase === "failed" && (
        <p role="status" className="max-w-xs text-center text-sm">
          Live avatar is unavailable. Showing the regular avatar instead.
          {avatar.error ? ` (${avatar.error})` : ""}
        </p>
      )}
      {connecting && (
        <p role="status" className="text-sm">
          Connecting live avatar…
        </p>
      )}

      <div className="flex gap-2">
        {live || connecting ? (
          <button
            type="button"
            onClick={() => void avatar.stop()}
            className="rounded-full border px-3 py-1 text-sm"
          >
            Stop live avatar
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void avatar.start()}
            className="rounded-full border px-3 py-1 text-sm"
          >
            {avatar.phase === "failed"
              ? "Retry live avatar"
              : "Start live avatar"}
          </button>
        )}
      </div>
    </div>
  );
}

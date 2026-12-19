import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import tazCharacter from "@/assets/taz-character.webp";
import {
  type AvatarClip,
  type AvatarLayer,
  CROSSFADE_MS,
  clipForState,
  frameCornersOpaque,
  initialLayerStack,
  type LayerStack,
  SPEAKING_POSTER,
  settleLayerStack,
  supportsAlphaVideo,
  transitionLayerStack,
} from "@/lib/avatar/clips";
import {
  type AudioFeatures,
  clamp01,
  createLipSyncState,
  type LipSyncState,
  MOUTH_CLOSED,
  type MouthShape,
  sampleVisemeTimeline,
  stepLipSync,
  type VisemeCue,
} from "@/lib/avatar/lip-sync";
import { driveMouth } from "@/lib/avatar/phoneme-timeline";
import {
  type AvatarSpeech,
  type SpeechTimeline,
  speechTimeline,
} from "@/lib/avatar/speech";

export type { AvatarSpeech };

/**
 * The living character avatar (v1 integration, 2026-12-15): Taz's supplied
 * portrait (burgundy Polo cap backwards, round specs, blue quarter-zip) as
 * a transparent cutout — `src/assets/taz-character.webp`, ISNet + alpha
 * matting, defringed, no face redraw — animated as the character itself.
 * No circle, disc, ring or background plate anywhere in this component;
 * whatever is behind it shows through, header-small and call-large alike.
 *
 * Two renderers, one layer stack, ~200ms crossfade between them
 * (lib/avatar/clips.ts):
 * - Non-speaking states (idle/listening/thinking/happy/concerned/approval/
 *   interrupted; done/finished play happy) are pre-rendered VP9-alpha
 *   clips from `public/avatar-clips/`, lazy-loaded per state
 *   (preload="none", src only on the mounted layer, poster until canplay).
 *   Safari/no-alpha-video gets the per-state alpha WebP poster instead —
 *   HEVC-alpha is unavailable (manifest records why) and an opaque video
 *   must never show: a runtime corner-alpha probe rejects opaque frames
 *   to the poster, and a missing/failed clip falls back the same way.
 * - Speaking is the live canvas-2D mesh warp (grid over the cutout,
 *   vertices displaced by region fields anchored to measured landmarks),
 *   mouth driven by `driveMouth`: phoneme timeline from the caller's
 *   `speech` text (lib/avatar/speech.ts) blended with the real audio
 *   envelope, envelope alone when no text exists, and a labelled
 *   fallback oscillation only when neither exists. Bilabial closures in
 *   the timeline win over the envelope.
 *
 * Reduced motion renders the static per-state poster; `still`, roster
 * sizes (<40px) and canvas failure render the static transparent cutout,
 * labelled via `data-avatar-fallback`. Offscreen/hidden pauses clip
 * playback and the mesh loop. The mesh keeps one shared rAF loop for
 * every avatar on the page (30fps idle-pose / 60fps audio-driven, DPR
 * capped at 2); clips are native video decode, no rAF. Fixed-size box,
 * no layout shift. The torso melts out at the bottom edge (gradient
 * alpha mask) so no straight cropped-bust plate edge reads at any size.
 */
export type AvatarState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "approval"
  | "done"
  | "finished"
  | "happy"
  | "concerned"
  | "interrupted";

export type AvatarAudio = MediaStream | HTMLAudioElement | AudioBuffer;

export interface MouthFrame {
  /** performance.now() timestamp of the frame. */
  t: number;
  open: number;
  wide: number;
  round: number;
  viseme: MouthShape["viseme"];
}

const LM = {
  eyeL: [0.372, 0.348],
  eyeR: [0.575, 0.339],
  browL: [0.363, 0.304],
  browR: [0.577, 0.293],
  mouth: [0.488, 0.505],
  cornerL: [0.408, 0.498],
  cornerR: [0.571, 0.495],
  chin: [0.492, 0.622],
  cheekL: [0.355, 0.462],
  cheekR: [0.615, 0.452],
} as const;

/** Framing rects in source-normalized coords: head for small presence, bust for large. */
const HEAD_RECT = { x: 0.05, y: 0.01, w: 0.867, h: 0.65 };
const BUST_RECT = { x: 0, y: 0.02, w: 1, h: 0.96 };
/** Clip frames are the bust rect rendered at 480x640, so in clip-normalized
 *  coords the bust is the whole frame and the head crop shifts by the bust
 *  offset. Same aspect as the source, so one framing formula serves both. */
const CLIP_BUST_RECT = { x: 0, y: 0, w: 1, h: 1 };
const CLIP_HEAD_RECT = {
  x: HEAD_RECT.x,
  y: (HEAD_RECT.y - BUST_RECT.y) / BUST_RECT.h,
  w: HEAD_RECT.w,
  h: HEAD_RECT.h / BUST_RECT.h,
};
/** Asset aspect: height/width (1024/768, clips 640/480). Normalized y is
 *  stretched by this against normalized x, so framing/mapping must carry
 *  it or the character renders 33% too tall. */
const ASPECT = 1024 / 768;
const ANIMATED_MIN = 40;
const LARGE_MIN = 90;

interface Pose {
  headX: number;
  headY: number;
  headRot: number; // radians
  headScale: number;
  brow: number; // + raised, - lowered
  browInner: number; // concerned inner-brow lift
  smile: number; // + smile, - corners down
  cheek: number;
  gazeX: number;
  gazeY: number;
  lift: number; // approval lift
}

/**
 * Pose targets per state, exported so tests can prove the states are
 * actually distinguishable (analysis §2: amplitudes were near-identical).
 * The mesh uses these live for speaking (and its crossfade tail); the
 * clips were rendered from the same poses at higher amplitude.
 */
export const AVATAR_POSES: Record<AvatarState, Pose> = {
  idle: pose({}),
  listening: pose({
    headX: 0.007,
    headY: 0.01,
    headRot: 0.026,
    brow: 0.4,
    smile: 0.28,
    gazeY: 0.45,
  }),
  thinking: pose({
    headX: -0.014,
    headY: -0.01,
    headRot: -0.056,
    brow: 0.85,
    smile: -0.08,
    gazeX: -1,
    gazeY: -1,
  }),
  speaking: pose({
    headY: 0.005,
    headRot: 0.014,
    brow: 0.35,
    smile: 0.22,
    cheek: 0.25,
  }),
  approval: pose({
    headY: -0.009,
    headRot: -0.02,
    brow: 0.8,
    smile: 0.7,
    cheek: 0.55,
    lift: 1,
  }),
  done: pose({ headY: 0.004, brow: 0.45, smile: 0.6, cheek: 0.5 }),
  finished: pose({
    headY: -0.006,
    brow: 0.6,
    smile: 0.85,
    cheek: 0.8,
    lift: 0.5,
  }),
  happy: pose({
    headY: -0.01,
    headRot: 0.018,
    brow: 0.7,
    smile: 1,
    cheek: 1,
    lift: 0.8,
  }),
  concerned: pose({
    headX: 0.004,
    headY: 0.012,
    headRot: 0.038,
    brow: -0.55,
    browInner: 1,
    smile: -0.75,
    gazeY: 0.3,
  }),
  interrupted: pose({
    headX: -0.012,
    headY: -0.018,
    headRot: -0.03,
    headScale: 0.95,
    brow: 1,
    smile: -0.15,
  }),
};
const POSES = AVATAR_POSES;

function pose(p: Partial<Pose>): Pose {
  return {
    headX: 0,
    headY: 0,
    headRot: 0,
    headScale: 1,
    brow: 0,
    browInner: 0,
    smile: 0,
    cheek: 0,
    gazeX: 0,
    gazeY: 0,
    lift: 0,
    ...p,
  };
}

/**
 * The one shared rAF loop for mesh layers: every speaking avatar
 * subscribes its frame here instead of starting its own
 * requestAnimationFrame chain, and the loop stops entirely when the last
 * one unsubscribes (offscreen, hidden tab, reduced motion, clip state).
 */
const frameSubscribers = new Set<(now: number) => void>();
let sharedRaf = 0;
function subscribeFrame(frame: (now: number) => void): () => void {
  frameSubscribers.add(frame);
  if (frameSubscribers.size === 1) {
    const loop = (now: number) => {
      if (frameSubscribers.size === 0) {
        sharedRaf = 0;
        return;
      }
      sharedRaf = requestAnimationFrame(loop);
      for (const subscriber of [...frameSubscribers]) subscriber(now);
    };
    sharedRaf = requestAnimationFrame(loop);
  }
  return () => {
    frameSubscribers.delete(frame);
    if (frameSubscribers.size === 0 && sharedRaf) {
      cancelAnimationFrame(sharedRaf);
      sharedRaf = 0;
    }
  };
}

let sharedContext: AudioContext | null = null;
const elementSources = new WeakMap<
  HTMLAudioElement,
  MediaElementAudioSourceNode
>();

function audioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  sharedContext ??= new Ctor();
  return sharedContext;
}

function detectAlphaVideo(): boolean {
  if (typeof document === "undefined") return false;
  const probe = document.createElement("video");
  return supportsAlphaVideo({
    canPlayType: (type) => probe.canPlayType(type),
    userAgent: navigator.userAgent,
  });
}

function detectReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Position a full-frame character image/clip inside the fixed square box. */
function frameStyle(
  size: number,
  rect: { x: number; y: number; w: number; h: number },
): CSSProperties {
  const scale = size / Math.max(rect.w, rect.h * ASPECT);
  const offsetX = (size - rect.w * scale) / 2;
  const offsetY = (size - rect.h * ASPECT * scale) / 2;
  return {
    width: scale,
    height: scale * ASPECT,
    left: offsetX - rect.x * scale,
    top: offsetY - rect.y * ASPECT * scale,
  };
}

export function PhotorealAvatar({
  size,
  state = "idle",
  still = false,
  phaseMs = 0,
  audio,
  speech,
  visemes,
  visemeStartAt,
  onMouthFrame,
}: {
  size: number;
  state?: AvatarState;
  still?: boolean;
  /** Desync breathing/blink where two avatars share a screen. */
  phaseMs?: number;
  /** Real speech to lip-sync to: call output stream, an element, or a buffer (played). */
  audio?: AvatarAudio | null;
  /**
   * The utterance being spoken, when the caller knows its text: drives the
   * phoneme timeline (shape + bilabial closure) blended with the audio
   * envelope. Absent = envelope only, labelled as such.
   */
  speech?: AvatarSpeech | null;
  /** Legacy phoneme-timing viseme cues; wins over the audio estimate. */
  visemes?: readonly VisemeCue[];
  /** performance.now() epoch the viseme timeline starts at. */
  visemeStartAt?: number;
  /** Per-frame mouth sample (evidence/telemetry; keep it cheap). */
  onMouthFrame?: (frame: MouthFrame) => void;
}) {
  const [assetFailed, setAssetFailed] = useState(false);
  const [canvasFailed, setCanvasFailed] = useState(false);
  const [paused, setPaused] = useState(false);
  const [reduced, setReduced] = useState(detectReducedMotion);
  const [alphaVideo] = useState(detectAlphaVideo);
  // Clip state -> why it was rejected ("error" | "opaque"); poster state ->
  // poster failed too. Failures are sticky per mount: no retry loop against
  // a missing clip, the poster/cutout simply takes over.
  const [clipFailures, setClipFailures] = useState<Record<string, string>>({});
  const [posterFailures, setPosterFailures] = useState<Record<string, true>>(
    {},
  );
  const rootRef = useRef<HTMLSpanElement>(null);

  // Timeline cache keyed by utterance identity: a caller re-rendering with
  // an inline speech object must not rebuild phonemes every frame.
  const timelineCache = useRef<{
    key: string;
    value: SpeechTimeline | null;
  }>({ key: "", value: null });
  const speechKey = speech
    ? `${speech.source}|${speech.startedAt}|${speech.durationMs ?? ""}|${speech.wordTimings?.length ?? ""}|${speech.text}`
    : "";
  if (timelineCache.current.key !== speechKey) {
    timelineCache.current = { key: speechKey, value: speechTimeline(speech) };
  }
  const timeline = timelineCache.current.value;

  const onAssetFail = useCallback(() => setAssetFailed(true), []);
  const onCanvasFail = useCallback(() => setCanvasFailed(true), []);
  const onClipFail = useCallback((clipState: string, reason: string) => {
    setClipFailures((prev) =>
      prev[clipState] ? prev : { ...prev, [clipState]: reason },
    );
  }, []);
  const onPosterFail = useCallback((clipState: string) => {
    setPosterFailures((prev) =>
      prev[clipState] ? prev : { ...prev, [clipState]: true },
    );
  }, []);

  const wantAnimated = !still && !reduced && size >= ANIMATED_MIN;
  const clip = clipForState(state);

  // The layer this state wants, and the honest fallback label for it.
  let desired: AvatarLayer;
  let fallback: string | undefined;
  if (!wantAnimated) {
    if (reduced && size >= ANIMATED_MIN && !still) {
      // Reduced motion: static, but still state-readable via the poster.
      desired = { key: "", kind: "poster", state, clip };
      fallback = "reduced-motion-poster";
      if (
        (clip && posterFailures[clip.state]) ||
        (!clip && state !== "speaking")
      )
        desired = { key: "", kind: "cutout", state, clip: null };
    } else {
      desired = { key: "", kind: "cutout", state, clip: null };
      fallback = "static-cutout";
    }
  } else if (state === "speaking") {
    desired = canvasFailed
      ? { key: "", kind: "cutout", state, clip: null }
      : { key: "", kind: "mesh", state, clip: null };
    if (canvasFailed) fallback = "canvas-failed-static-cutout";
  } else if (clip && alphaVideo && !clipFailures[clip.state]) {
    desired = { key: "", kind: "clip", state, clip };
  } else if (clip && !posterFailures[clip.state]) {
    desired = { key: "", kind: "poster", state, clip };
    fallback = clipFailures[clip.state]
      ? `clip-${clipFailures[clip.state]}-poster`
      : "poster-no-alpha-video";
  } else {
    desired = { key: "", kind: "cutout", state, clip: null };
    fallback = "static-cutout";
  }

  const [stack, setStack] = useState<LayerStack>(() =>
    initialLayerStack(desired),
  );
  // Crossfade to the desired layer whenever it changes; drop the layer
  // underneath once the fade has run.
  const desiredKind = desired.kind;
  const desiredState = desired.state;
  useEffect(() => {
    setStack((prev) =>
      transitionLayerStack(prev, {
        key: "",
        kind: desiredKind,
        state: desiredState,
        clip:
          desiredKind === "clip" || desiredKind === "poster"
            ? clipForState(desiredState)
            : null,
      }),
    );
  }, [desiredKind, desiredState]);
  useEffect(() => {
    if (!stack.previous) return;
    const timer = setTimeout(
      () => setStack((prev) => settleLayerStack(prev)),
      reduced ? 0 : CROSSFADE_MS + 40,
    );
    return () => clearTimeout(timer);
  }, [stack.previous, reduced]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => setReduced(mq.matches);
    apply();
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, []);

  useEffect(() => {
    if (!wantAnimated) return;
    const el = rootRef.current;
    let onScreen = true;
    const apply = () => setPaused(!onScreen || document.hidden);
    const observer =
      el && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            onScreen = entries.some((entry) => entry.isIntersecting);
            apply();
          })
        : null;
    if (el && observer) observer.observe(el);
    document.addEventListener("visibilitychange", apply);
    apply();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", apply);
    };
  }, [wantAnimated]);

  if (assetFailed) {
    // Asset failure: transparent nothing, never a disc or orb.
    return (
      <span
        aria-hidden="true"
        className="block shrink-0"
        data-avatar-fallback="asset-failed"
        data-photoreal-avatar=""
        data-avatar-state={state}
        style={{ height: size, width: size }}
      />
    );
  }

  const renderLayer = (layer: AvatarLayer, fadingIn: boolean) => (
    <Layer
      audio={audio}
      canvasFailed={canvasFailed}
      fadingIn={fadingIn}
      interrupted={state === "interrupted"}
      key={layer.key}
      layer={layer}
      onAssetFail={onAssetFail}
      onCanvasFail={onCanvasFail}
      onClipFail={onClipFail}
      onMouthFrame={onMouthFrame}
      onPosterFail={onPosterFail}
      paused={paused}
      phaseMs={phaseMs}
      reduced={reduced}
      rootRef={rootRef}
      size={size}
      timeline={timeline}
      visemes={visemes}
      visemeStartAt={visemeStartAt}
    />
  );

  return (
    <span
      className="relative block shrink-0 overflow-hidden"
      data-avatar-clip={
        stack.current.kind === "clip" ? stack.current.clip?.state : undefined
      }
      data-avatar-crossfade-ms={CROSSFADE_MS}
      data-avatar-fallback={fallback}
      data-avatar-layer={stack.current.kind}
      data-avatar-presence={size >= LARGE_MIN ? "large" : "small"}
      data-avatar-raf={stack.current.kind === "mesh" ? "shared" : undefined}
      data-avatar-state={state}
      data-avatar-torso-melt=""
      data-paused={paused || undefined}
      data-phoneme-lang={timeline?.timeline.lang}
      data-phoneme-source={timeline?.source}
      data-phoneme-timing={timeline?.timeline.timingSource}
      data-photoreal-avatar=""
      data-reduced-motion={reduced || undefined}
      ref={rootRef}
      style={{
        height: size,
        width: size,
        // Torso melt: the bust fades into whatever is behind it instead of
        // ending on the asset's straight bottom crop edge.
        maskImage: `linear-gradient(to bottom, black ${size >= LARGE_MIN ? 68 : 76}%, transparent 99%)`,
        WebkitMaskImage: `linear-gradient(to bottom, black ${size >= LARGE_MIN ? 68 : 76}%, transparent 99%)`,
      }}
    >
      {stack.previous ? renderLayer(stack.previous, false) : null}
      {renderLayer(stack.current, stack.previous !== null)}
    </span>
  );
}

/** The v1 name for the same component. */
export const LivingAvatar = PhotorealAvatar;

function Layer({
  layer,
  size,
  fadingIn,
  reduced,
  paused,
  phaseMs,
  audio,
  timeline,
  visemes,
  visemeStartAt,
  onMouthFrame,
  interrupted,
  canvasFailed,
  rootRef,
  onAssetFail,
  onCanvasFail,
  onClipFail,
  onPosterFail,
}: {
  layer: AvatarLayer;
  size: number;
  fadingIn: boolean;
  reduced: boolean;
  paused: boolean;
  phaseMs: number;
  audio?: AvatarAudio | null;
  timeline: SpeechTimeline | null;
  visemes?: readonly VisemeCue[];
  visemeStartAt?: number;
  onMouthFrame?: (frame: MouthFrame) => void;
  interrupted: boolean;
  canvasFailed: boolean;
  rootRef: RefObject<HTMLSpanElement | null>;
  onAssetFail: () => void;
  onCanvasFail: () => void;
  onClipFail: (clipState: string, reason: string) => void;
  onPosterFail: (clipState: string) => void;
}) {
  const [opacity, setOpacity] = useState(fadingIn && !reduced ? 0 : 1);
  useEffect(() => {
    if (opacity === 1) return;
    const raf = requestAnimationFrame(() => setOpacity(1));
    return () => cancelAnimationFrame(raf);
  }, [opacity]);

  const large = size >= LARGE_MIN;
  return (
    <span
      className="absolute inset-0 block"
      data-avatar-layer-kind={layer.kind}
      style={{
        opacity,
        transition: reduced ? undefined : `opacity ${CROSSFADE_MS}ms ease`,
      }}
    >
      {layer.kind === "mesh" && !canvasFailed ? (
        <MeshAvatar
          audio={audio}
          interrupted={interrupted}
          onCanvasFail={onCanvasFail}
          onMouthFrame={onMouthFrame}
          paused={paused}
          phaseMs={phaseMs}
          rootRef={rootRef}
          size={size}
          state={layer.state as AvatarState}
          timeline={timeline}
          visemes={visemes}
          visemeStartAt={visemeStartAt}
        />
      ) : layer.kind === "clip" && layer.clip ? (
        <ClipVideo
          clip={layer.clip}
          onFail={onClipFail}
          paused={paused}
          rect={large ? CLIP_BUST_RECT : CLIP_HEAD_RECT}
          size={size}
        />
      ) : layer.kind === "poster" ? (
        <img
          alt=""
          className="absolute max-w-none select-none"
          data-avatar-poster={layer.clip?.state ?? layer.state}
          draggable={false}
          onError={() =>
            layer.clip ? onPosterFail(layer.clip.state) : onAssetFail()
          }
          src={layer.clip?.poster ?? SPEAKING_POSTER}
          style={frameStyle(size, large ? CLIP_BUST_RECT : CLIP_HEAD_RECT)}
        />
      ) : (
        <img
          alt=""
          className="absolute max-w-none select-none"
          draggable={false}
          onError={onAssetFail}
          src={tazCharacter}
          style={frameStyle(size, large ? BUST_RECT : HEAD_RECT)}
        />
      )}
    </span>
  );
}

function ClipVideo({
  clip,
  size,
  rect,
  paused,
  onFail,
}: {
  clip: AvatarClip;
  size: number;
  rect: typeof CLIP_BUST_RECT;
  paused: boolean;
  onFail: (clipState: string, reason: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const probed = useRef(false);
  const [ended, setEnded] = useState(false);

  // Lazy per state: this layer only mounts when its state is wanted, and
  // preload="none" defers the fetch until we explicitly play. Pause the
  // moment the avatar leaves the screen or the tab hides.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (paused) {
      video.pause();
      return;
    }
    if (video.ended && !clip.loop) return; // one-shot holds its last frame
    void video.play().catch(() => {
      // Autoplay refusal / interrupted play is not a clip failure; the
      // poster stays up and the next state change retries.
    });
  }, [paused, clip.loop]);

  const probeAlpha = () => {
    const video = videoRef.current;
    if (!video || probed.current || video.videoWidth === 0) return;
    probed.current = true;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 24;
      canvas.height = 32;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (frameCornersOpaque(data, canvas.width, canvas.height))
        onFail(clip.state, "opaque");
    } catch {
      // Probe is best-effort; manifest proof + support gate still stand.
    }
  };

  return (
    <video
      className="absolute max-w-none select-none"
      data-avatar-clip-video={clip.state}
      data-clip-ended={ended || undefined}
      disablePictureInPicture
      loop={clip.loop}
      muted
      onCanPlay={probeAlpha}
      onEnded={() => setEnded(true)}
      onError={() => onFail(clip.state, "error")}
      onPlaying={probeAlpha}
      playsInline
      poster={clip.poster}
      preload="none"
      ref={videoRef}
      src={clip.src}
      style={frameStyle(size, rect)}
    />
  );
}

/**
 * The live speaking mesh: canvas-2D warp of the cutout, mouth from the
 * phoneme timeline blended with the audio envelope (`driveMouth`).
 */
function MeshAvatar({
  size,
  state,
  phaseMs,
  audio,
  timeline,
  visemes,
  visemeStartAt,
  onMouthFrame,
  paused,
  interrupted,
  rootRef,
  onCanvasFail,
}: {
  size: number;
  state: AvatarState;
  phaseMs: number;
  audio?: AvatarAudio | null;
  timeline: SpeechTimeline | null;
  visemes?: readonly VisemeCue[];
  visemeStartAt?: number;
  onMouthFrame?: (frame: MouthFrame) => void;
  paused: boolean;
  interrupted: boolean;
  rootRef: RefObject<HTMLSpanElement | null>;
  onCanvasFail: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const live = useRef({
    state,
    audio,
    timeline,
    visemes,
    visemeStartAt,
    onMouthFrame,
    interrupted,
  });
  live.current = {
    state,
    audio,
    timeline,
    visemes,
    visemeStartAt,
    onMouthFrame,
    interrupted,
  };
  const rect = size >= LARGE_MIN ? BUST_RECT : HEAD_RECT;

  useEffect(() => {
    if (paused) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) {
      if (canvas) onCanvasFail();
      return;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);

    let disposed = false;
    const img = new Image();
    img.src = tazCharacter;
    let source: HTMLCanvasElement | null = null;
    img.onload = () => {
      const w = Math.max(96, Math.round(size * dpr * 1.3));
      source = document.createElement("canvas");
      source.width = w;
      source.height = Math.round((w * img.naturalHeight) / img.naturalWidth);
      source
        .getContext("2d")
        ?.drawImage(img, 0, 0, source.width, source.height);
    };
    img.onerror = () => onCanvasFail();

    let analyser: AnalyserNode | null = null;
    let audioCleanup: (() => void) | null = null;
    let attached: AvatarAudio | null = null;
    const timeData = new Float32Array(1024);
    const freqData = new Uint8Array(512);
    const lip: LipSyncState = createLipSyncState();
    let mouth: MouthShape = MOUTH_CLOSED;

    const attachAudio = (input: AvatarAudio) => {
      const ac = audioContext();
      if (!ac) return;
      void ac.resume().catch(() => undefined);
      analyser = ac.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0;
      if (typeof MediaStream !== "undefined" && input instanceof MediaStream) {
        const node = ac.createMediaStreamSource(input);
        node.connect(analyser);
        audioCleanup = () => node.disconnect();
      } else if (
        typeof HTMLAudioElement !== "undefined" &&
        input instanceof HTMLAudioElement
      ) {
        let node = elementSources.get(input);
        if (!node) {
          node = ac.createMediaElementSource(input);
          elementSources.set(input, node);
          node.connect(ac.destination);
        }
        node.connect(analyser);
        const current = analyser;
        audioCleanup = () => node.disconnect(current);
      } else if (
        typeof AudioBuffer !== "undefined" &&
        input instanceof AudioBuffer
      ) {
        const node = ac.createBufferSource();
        node.buffer = input;
        node.connect(analyser);
        analyser.connect(ac.destination);
        node.start();
        audioCleanup = () => {
          try {
            node.stop();
          } catch {
            /* already ended */
          }
          node.disconnect();
        };
      }
    };

    const readFeatures = (): AudioFeatures | null => {
      if (!analyser) return null;
      analyser.getFloatTimeDomainData(timeData);
      let sum = 0;
      for (const v of timeData) sum += v * v;
      const rms = Math.sqrt(sum / timeData.length);
      analyser.getByteFrequencyData(freqData);
      const binHz = analyser.context.sampleRate / 2 / freqData.length;
      const band = (lo: number, hi: number) => {
        const a = Math.max(0, Math.floor(lo / binHz));
        const b = Math.min(freqData.length - 1, Math.ceil(hi / binHz));
        let s = 0;
        for (let i = a; i <= b; i++) s += freqData[i] ?? 0;
        return s / Math.max(1, b - a + 1) / 255;
      };
      return {
        rms,
        low: band(80, 500),
        mid: band(500, 2000),
        high: band(2000, 7000),
      };
    };

    const t0 = performance.now() + phaseMs;
    let last = performance.now();
    let lastDraw = 0;
    const current: Pose = { ...POSES[live.current.state] };
    let nextBlink = t0 + 1400 + Math.random() * 2600;
    let blinkStart = -1;
    const gaze = { x: 0, y: 0, tx: 0, ty: 0, next: t0 + 900 };
    let settleAt = 0;
    let prevState = live.current.state;

    const frame = (now: number) => {
      if (disposed) return;
      const audioDriven = Boolean(
        live.current.audio ||
          live.current.timeline ||
          live.current.visemes?.length,
      );
      const minGap = audioDriven ? 1000 / 60 : 1000 / 30;
      if (now - lastDraw < minGap - 1) return;
      const dt = Math.min(100, now - last);
      last = now;
      lastDraw = now;
      if (!source) return;

      const st = live.current.state;
      if (st !== prevState) {
        if (
          st === "done" ||
          st === "finished" ||
          st === "approval" ||
          st === "happy"
        )
          settleAt = now;
        prevState = st;
      }
      const t = (now - t0) / 1000;

      const input = live.current.audio ?? null;
      if (input !== attached) {
        audioCleanup?.();
        audioCleanup = null;
        analyser = null;
        attached = input;
        if (input) attachAudio(input);
      }

      // Mouth: phoneme timeline blended with envelope > legacy viseme
      // timeline > envelope alone > labelled fallback oscillation. The
      // source is labelled on the wrapper (`data-mouth-source`) so the
      // no-audio fallback is never mistaken for lip-sync, and a dead
      // phoneme path (timeline present but mouth not following it) is
      // visible in evidence instead of silent.
      let envelope: MouthShape | null = null;
      if (analyser) {
        const features = readFeatures();
        if (features) envelope = stepLipSync(lip, features, dt);
      }
      let mouthSource = "closed";
      const speechTl = live.current.timeline;
      const tlMs = speechTl ? now - speechTl.startedAt : null;
      const tlInRange =
        speechTl !== null &&
        tlMs !== null &&
        tlMs >= -60 &&
        tlMs <= speechTl.timeline.durationMs;
      const cues = live.current.visemes;
      const legacy =
        cues?.length && live.current.visemeStartAt !== undefined
          ? sampleVisemeTimeline(cues, now - live.current.visemeStartAt)
          : null;
      if (speechTl && tlInRange && tlMs !== null) {
        mouth = driveMouth(speechTl.timeline, tlMs, envelope);
        mouthSource = envelope ? "phoneme+envelope" : "phoneme";
      } else if (legacy) {
        mouth = legacy;
        mouthSource = "viseme-timeline";
      } else if (envelope) {
        mouth = envelope;
        mouthSource = "envelope";
      } else if (st === "speaking") {
        mouthSource = "fallback-oscillation";
        const env = 0.32 + 0.26 * Math.sin(t * 9.1) * Math.sin(t * 3.7 + 1.3);
        mouth = {
          open: clamp01(env),
          wide: 0.15,
          round: 0.05,
          viseme: env > 0.45 ? "open" : "slight",
        };
      } else {
        mouth = MOUTH_CLOSED;
        lip.envelope = 0;
      }
      if (live.current.interrupted || st === "interrupted") {
        mouth = {
          ...mouth,
          open: mouth.open * Math.exp(-dt / 45),
          viseme: "closed",
        };
        lip.envelope = mouth.open;
      }
      live.current.onMouthFrame?.({
        t: now,
        open: mouth.open,
        wide: mouth.wide,
        round: mouth.round,
        viseme: mouth.viseme,
      });
      if (rootRef.current) {
        rootRef.current.dataset.mouthViseme = mouth.viseme;
        rootRef.current.dataset.mouthSource = mouthSource;
      }

      const target = POSES[st];
      const k = 1 - Math.exp(-dt / 200);
      for (const key of Object.keys(current) as (keyof Pose)[]) {
        current[key] += (target[key] - current[key]) * k;
      }
      const breath = Math.sin(t * ((Math.PI * 2) / 4.6));
      const swayX = Math.sin(t * 0.55) * 0.0022 + Math.sin(t * 1.31) * 0.0009;
      const swayRot = Math.sin(t * 0.42 + 1.1) * 0.006;
      const nod =
        st === "listening"
          ? Math.max(0, Math.sin(t * 2.4)) ** 2 * 0.008
          : st === "approval" ||
              st === "done" ||
              st === "finished" ||
              st === "happy"
            ? Math.max(
                0,
                Math.sin(Math.min(1, (now - settleAt) / 900) * Math.PI),
              ) * (st === "happy" ? 0.013 : 0.009)
            : 0;
      const speakBob = st === "speaking" ? mouth.open * 0.0035 : 0;

      if (now > gaze.next) {
        gaze.tx = (Math.random() * 2 - 1) * 0.55;
        gaze.ty = (Math.random() * 2 - 1) * 0.4;
        gaze.next = now + 1200 + Math.random() * 1800;
      }
      const gk = 1 - Math.exp(-dt / 260);
      gaze.x += (gaze.tx + current.gazeX - gaze.x) * gk;
      gaze.y += (gaze.ty + current.gazeY - gaze.y) * gk;

      let blink = 0;
      if (blinkStart < 0 && now >= nextBlink) blinkStart = now;
      if (blinkStart >= 0) {
        const p = (now - blinkStart) / 180;
        if (p >= 1) {
          blinkStart = -1;
          nextBlink =
            now + (Math.random() < 0.14 ? 320 : 2400 + Math.random() * 3200);
        } else {
          blink = p < 0.4 ? p / 0.4 : 1 - (p - 0.4) / 0.6;
        }
      }

      draw(ctx, source, {
        box: size * dpr,
        rect,
        pose: current,
        breath,
        headX: current.headX + swayX,
        headY: current.headY + nod + speakBob - current.lift * 0.004,
        headRot: current.headRot + swayRot,
        gazeX: gaze.x,
        gazeY: gaze.y,
        blink,
        mouth,
      });
    };
    const unsubscribe = subscribeFrame(frame);
    return () => {
      disposed = true;
      unsubscribe();
      audioCleanup?.();
    };
  }, [paused, size, phaseMs, rect, rootRef, onCanvasFail]);

  return (
    <canvas
      className="block"
      ref={canvasRef}
      style={{ height: size, width: size }}
    />
  );
}

interface DrawParams {
  box: number;
  rect: typeof HEAD_RECT;
  pose: Pose;
  breath: number;
  headX: number;
  headY: number;
  headRot: number;
  gazeX: number;
  gazeY: number;
  blink: number;
  mouth: MouthShape;
}

function gauss(
  x: number,
  y: number,
  cx: number,
  cy: number,
  r: number,
): number {
  const dx = (x - cx) / r;
  const dy = (y - cy) / (r * 0.82);
  return Math.exp(-(dx * dx + dy * dy));
}

function smoothstep(a: number, b: number, v: number): number {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** Displace a source-normalized point; returns canvas px. */
function displace(x: number, y: number, p: DrawParams): [number, number] {
  const { rect, box } = p;
  const sx = box / Math.max(rect.w, rect.h * ASPECT);
  const sy = sx * ASPECT;
  const offsetX = (box - rect.w * sx) / 2;
  const offsetY = (box - rect.h * sy) / 2;
  let dx = 0;
  let dy = 0;

  // Torso breathing: chest widens, shoulders rise a touch.
  const torsoW = smoothstep(0.52, 0.78, y);
  dx += (x - 0.49) * p.breath * 0.011 * torsoW;
  dy -= p.breath * 0.0022 * torsoW;

  // Jaw drop: weight peaks at chin, zero above the mouth line.
  const jawW =
    gauss(x, y, LM.mouth[0], 0.56, 0.17) *
    smoothstep(LM.mouth[1] - 0.012, LM.chin[1], y) *
    (1 - smoothstep(0.66, 0.8, y));
  dy += p.mouth.open * 0.03 * jawW;
  // Lower-lip pull just under the mouth.
  dy += p.mouth.open * 0.012 * gauss(x, y, LM.mouth[0], 0.525, 0.07);

  // Smile / concern / viseme width at the corners.
  const smile = p.pose.smile;
  for (const [corner, dir] of [
    [LM.cornerL, -1],
    [LM.cornerR, 1],
  ] as const) {
    const w = gauss(x, y, corner[0], corner[1], 0.075);
    dx +=
      dir *
      w *
      (smile * 0.024 +
        p.mouth.wide * p.mouth.open * 0.01 -
        p.mouth.round * p.mouth.open * 0.012);
    dy -= w * smile * 0.028;
  }
  // Cheeks raise with a real smile.
  dy -= p.pose.cheek * 0.016 * gauss(x, y, LM.cheekL[0], LM.cheekL[1], 0.09);
  dy -= p.pose.cheek * 0.016 * gauss(x, y, LM.cheekR[0], LM.cheekR[1], 0.09);

  // Brows.
  dy -= p.pose.brow * 0.021 * gauss(x, y, LM.browL[0], LM.browL[1], 0.085);
  dy -= p.pose.brow * 0.021 * gauss(x, y, LM.browR[0], LM.browR[1], 0.085);
  dy -= p.pose.browInner * 0.019 * gauss(x, y, 0.445, 0.302, 0.05);
  dy -= p.pose.browInner * 0.019 * gauss(x, y, 0.525, 0.296, 0.05);

  // Gaze: iris region only, small enough not to bend the specs frame.
  for (const eye of [LM.eyeL, LM.eyeR]) {
    const w = gauss(x, y, eye[0], eye[1], 0.042);
    dx += p.gazeX * 0.008 * w;
    dy += p.gazeY * 0.0065 * w;
    // Blink squash toward the eye line.
    dy += (eye[1] - y) * p.blink * 0.4 * gauss(x, y, eye[0], eye[1], 0.055);
  }

  let px = offsetX + (x + dx - rect.x) * sx;
  let py = offsetY + (y + dy - rect.y) * sy;

  // Head as one weighted region: rotate/scale/translate about the neck pivot,
  // fading out through the shoulders so the torso stays planted.
  const headW = 1 - smoothstep(0.56, 0.8, y);
  if (headW > 0.001) {
    const pivotX = offsetX + (0.485 - rect.x) * sx;
    const pivotY = offsetY + (0.62 - rect.y) * sy;
    const cos = Math.cos(p.headRot * headW);
    const sin = Math.sin(p.headRot * headW);
    const scale = 1 + (p.pose.headScale - 1) * headW;
    const rx = (px - pivotX) * scale;
    const ry = (py - pivotY) * scale;
    px = pivotX + rx * cos - ry * sin + p.headX * sx * headW;
    py = pivotY + rx * sin + ry * cos + p.headY * sy * headW;
  }
  return [px, py];
}

function draw(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  p: DrawParams,
) {
  const { box, rect } = p;
  ctx.clearRect(0, 0, box, box);
  const n = box < 150 ? 14 : box < 320 ? 17 : 19;
  const pts: [number, number][][] = [];
  for (let j = 0; j <= n; j++) {
    const row: [number, number][] = [];
    for (let i = 0; i <= n; i++) {
      row.push(
        displace(rect.x + (i / n) * rect.w, rect.y + (j / n) * rect.h, p),
      );
    }
    pts.push(row);
  }
  const sw = source.width;
  const sh = source.height;
  const srcPt = (i: number, j: number): [number, number] => [
    (rect.x + (i / n) * rect.w) * sw,
    (rect.y + (j / n) * rect.h) * sh,
  ];
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = pts[j]?.[i];
      const b = pts[j]?.[i + 1];
      const c = pts[j + 1]?.[i];
      const d = pts[j + 1]?.[i + 1];
      if (!a || !b || !c || !d) continue;
      triangle(
        ctx,
        source,
        srcPt(i, j),
        srcPt(i + 1, j),
        srcPt(i, j + 1),
        a,
        b,
        c,
      );
      triangle(
        ctx,
        source,
        srcPt(i + 1, j),
        srcPt(i + 1, j + 1),
        srcPt(i, j + 1),
        b,
        d,
        c,
      );
    }
  }

  // Mouth interior over the stretched lip region.
  const open = p.mouth.open;
  if (open > 0.04) {
    const [mx, my] = displace(LM.mouth[0], LM.mouth[1] + 0.004, p);
    const sx = box / Math.max(rect.w, rect.h * ASPECT);
    const sy = sx * ASPECT;
    const rx = 0.068 * sx * (0.72 + p.mouth.wide * 0.38 - p.mouth.round * 0.34);
    const ry = (0.0035 + open * 0.03) * sy;
    const cy = my + open * 0.008 * sy;
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(mx, cy, Math.max(1, rx), Math.max(0.6, ry), 0, 0, Math.PI * 2);
    ctx.clip();
    const grad = ctx.createLinearGradient(0, cy - ry, 0, cy + ry);
    grad.addColorStop(0, "#2e130f");
    grad.addColorStop(0.55, "#571f18");
    grad.addColorStop(1, "#7a3527");
    ctx.fillStyle = grad;
    ctx.fillRect(mx - rx, cy - ry, rx * 2, ry * 2);
    if (open > 0.3) {
      // Upper teeth hint.
      ctx.fillStyle = `rgba(238,230,218,${0.75 * Math.min(1, (open - 0.3) * 2)})`;
      ctx.fillRect(mx - rx * 0.72, cy - ry, rx * 1.44, ry * 0.52);
    }
    ctx.restore();
    // Lower lip light under the opening.
    ctx.save();
    ctx.strokeStyle = "rgba(214,150,128,0.55)";
    ctx.lineWidth = Math.max(1, box * 0.004);
    ctx.beginPath();
    ctx.ellipse(
      mx,
      cy + ry * 0.35,
      rx * 0.92,
      ry * 0.95,
      0,
      Math.PI * 0.15,
      Math.PI * 0.85,
    );
    ctx.stroke();
    ctx.restore();
  }

  // Eyelids: skin-tone lid dropping inside an eye ellipse (light from left).
  if (p.blink > 0.02) {
    const sx = box / Math.max(rect.w, rect.h * ASPECT);
    const sy = sx * ASPECT;
    for (const [eye, tone] of [
      [LM.eyeL, "#c9905f"],
      [LM.eyeR, "#b57f52"],
    ] as const) {
      const [ex, ey] = displace(eye[0], eye[1], p);
      const rx = 0.05 * sx;
      const ry = 0.027 * sy;
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(ex, ey, rx, ry, 0, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = tone;
      ctx.globalAlpha = Math.min(1, p.blink * 1.6);
      ctx.fillRect(ex - rx, ey - ry, rx * 2, ry * 2 * p.blink);
      ctx.globalAlpha = p.blink;
      ctx.strokeStyle = "rgba(46,28,18,0.85)";
      ctx.lineWidth = Math.max(1, box * 0.0035);
      ctx.beginPath();
      ctx.moveTo(ex - rx, ey - ry + ry * 2 * p.blink);
      ctx.quadraticCurveTo(
        ex,
        ey - ry + ry * 2 * p.blink + ry * 0.35,
        ex + rx,
        ey - ry + ry * 2 * p.blink,
      );
      ctx.stroke();
      ctx.restore();
    }
  }

  // Torso melt: fade the bottom of the bust into the background with a
  // gradient alpha mask, over the asset's own fade, so the straight crop
  // edge never reads as a plate — at call size or header size.
  const meltStart = box * (rect === BUST_RECT ? 0.68 : 0.76);
  const melt = ctx.createLinearGradient(0, 0, 0, box);
  melt.addColorStop(0, "rgba(0,0,0,1)");
  melt.addColorStop(meltStart / box, "rgba(0,0,0,1)");
  melt.addColorStop(0.99, "rgba(0,0,0,0)");
  melt.addColorStop(1, "rgba(0,0,0,0)");
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = melt;
  // Whole box: destination-in keeps only where this fill is opaque.
  ctx.fillRect(0, 0, box, box);
  ctx.restore();
}

/** Affine-textured triangle: clip to dst, map src onto it, draw.
 *  The dst triangle is inflated ~0.35px about its centroid so neighbouring
 *  cells overlap instead of leaving anti-aliased seams of background. */
function triangle(
  ctx: CanvasRenderingContext2D,
  img: HTMLCanvasElement,
  s0: [number, number],
  s1: [number, number],
  s2: [number, number],
  d0in: [number, number],
  d1in: [number, number],
  d2in: [number, number],
) {
  const cx = (d0in[0] + d1in[0] + d2in[0]) / 3;
  const cy = (d0in[1] + d1in[1] + d2in[1]) / 3;
  const inflate = (d: [number, number]): [number, number] => {
    const dx = d[0] - cx;
    const dy = d[1] - cy;
    const len = Math.hypot(dx, dy) || 1;
    return [d[0] + (dx / len) * 0.35, d[1] + (dy / len) * 0.35];
  };
  const d0 = inflate(d0in);
  const d1 = inflate(d1in);
  const d2 = inflate(d2in);
  const ux = s1[0] - s0[0];
  const uy = s1[1] - s0[1];
  const vx = s2[0] - s0[0];
  const vy = s2[1] - s0[1];
  const det = ux * vy - vx * uy;
  if (Math.abs(det) < 1e-6) return;
  const Ux = d1[0] - d0[0];
  const Uy = d1[1] - d0[1];
  const Vx = d2[0] - d0[0];
  const Vy = d2[1] - d0[1];
  const a = (Ux * vy - Vx * uy) / det;
  const c = (Vx * ux - Ux * vx) / det;
  const b = (Uy * vy - Vy * uy) / det;
  const d = (Vy * ux - Uy * vx) / det;
  const e = d0[0] - a * s0[0] - c * s0[1];
  const f = d0[1] - b * s0[0] - d * s0[1];
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(d0[0], d0[1]);
  ctx.lineTo(d1[0], d1[1]);
  ctx.lineTo(d2[0], d2[1]);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  // Draw only the source sub-rect this cell needs (perf in software canvas).
  const minX = Math.min(s0[0], s1[0], s2[0]) - 2;
  const minY = Math.min(s0[1], s1[1], s2[1]) - 2;
  const w = Math.max(s0[0], s1[0], s2[0]) - minX + 2;
  const h = Math.max(s0[1], s1[1], s2[1]) - minY + 2;
  ctx.drawImage(img, minX, minY, w, h, minX, minY, w, h);
  ctx.restore();
}

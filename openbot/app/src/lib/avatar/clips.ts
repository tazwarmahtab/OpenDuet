/**
 * Alpha-clip registry + state machine for the living avatar (v1 integration).
 *
 * The clips in `public/avatar-clips/` (Unit A) are VP9-alpha WebM rendered
 * from the exact transparent cutout, one per non-speaking state, each with
 * an alpha WebP poster. HEVC-alpha for Safari/iOS is unavailable on this
 * machine (manifest.json records why), so Safari gets the per-state poster,
 * never an opaque video. Speaking never uses a clip: it is the live canvas
 * mesh driven by the phoneme timeline / audio envelope.
 *
 * This module is the pure half: which clip a state uses, whether this
 * browser can show alpha video at all, whether a clip manifest actually
 * proves alpha (the should-fail opaque gate), and the crossfade layer
 * machine the component renders. No DOM here except the injected
 * `canPlayType`, so every rule is unit-testable.
 */

/** States with a pre-rendered alpha clip. `speaking` is deliberately absent. */
export type ClipState =
  | "idle"
  | "listening"
  | "thinking"
  | "happy"
  | "concerned"
  | "approval"
  | "interrupted";

export interface AvatarClip {
  state: ClipState;
  /** Public URL, lazy-loaded per state (preload="none", src set on demand). */
  src: string;
  /** Alpha WebP poster: shown until canplay, and as the Safari fallback. */
  poster: string;
  loop: boolean;
  durationMs: number;
  bytes: number;
}

/**
 * Mirrors `public/avatar-clips/manifest.json` (Unit A, alpha-proofed:
 * corner alpha 0, ~34-36% transparent, alpha_mode tag 1). A test reads the
 * manifest from disk and fails if this table drifts from it or if any clip
 * loses its alpha proof, so an opaque clip can never ship by accident.
 */
export const AVATAR_CLIPS: Record<ClipState, AvatarClip> = {
  idle: clip("idle", true, 4000, 186350),
  listening: clip("listening", true, 3000, 161064),
  thinking: clip("thinking", true, 4000, 183997),
  happy: clip("happy", false, 1584, 133938),
  concerned: clip("concerned", false, 1792, 138799),
  approval: clip("approval", false, 1417, 125274),
  interrupted: clip("interrupted", false, 1000, 113764),
};

function clip(
  state: ClipState,
  loop: boolean,
  durationMs: number,
  bytes: number,
): AvatarClip {
  return {
    state,
    src: `/avatar-clips/${state}.webm`,
    poster: `/avatar-clips/${state}-poster.webp`,
    loop,
    durationMs,
    bytes,
  };
}

/** Poster for the speaking pose (reduced motion / still speaking). */
export const SPEAKING_POSTER = "/avatar-clips/speaking-poster.webp";

/**
 * The clip a state plays, or null when the state is live-rendered.
 * `done`/`finished` are settled celebrations: they play the happy clip
 * rather than a near-duplicate render. `speaking` returns null on purpose.
 */
export function clipForState(state: string): AvatarClip | null {
  if (state === "done" || state === "finished") return AVATAR_CLIPS.happy;
  return AVATAR_CLIPS[state as ClipState] ?? null;
}

/**
 * Can this browser actually show VP9 alpha? Chrome/Android/Firefox yes.
 * Safari reports WebM/VP9 support on newer versions but drops the alpha
 * channel (opaque, usually black) and there is no HEVC-alpha encode yet,
 * so WebKit-without-Chromium is gated to the poster regardless of what
 * `canPlayType` claims. An opaque rectangle is the one failure this
 * avatar must never show.
 */
export function supportsAlphaVideo(input: {
  canPlayType: (type: string) => string;
  userAgent: string;
}): boolean {
  const ua = input.userAgent;
  const isWebKitSafari =
    /AppleWebKit/.test(ua) &&
    /Safari/.test(ua) &&
    !/Chrome|Chromium|Edg|OPR|CriOS|FxiOS/.test(ua);
  if (isWebKitSafari) return false;
  return input.canPlayType('video/webm; codecs="vp9"') !== "";
}

/** The slice of manifest.json the alpha gate reads. */
export interface ClipManifestEntry {
  file: string;
  poster: string;
  loop: boolean;
  bytes: number;
  alpha_min: number;
  alpha_max: number;
  transparent_pct: number;
  corner_alpha: number[];
  alpha_proof_pass: boolean;
}

/**
 * Alpha proof gate over a clip manifest. Returns one problem per failure;
 * an empty list means every clip is proven transparent. This is the
 * should-fail check: feed it an opaque clip (corner alpha 255, no
 * transparent pixels, proof flag off) and it must complain.
 */
export function clipManifestProblems(
  clips: Record<string, ClipManifestEntry>,
): string[] {
  const problems: string[] = [];
  for (const state of Object.keys(AVATAR_CLIPS) as ClipState[]) {
    const entry = clips[state];
    if (!entry) {
      problems.push(`${state}: missing from manifest`);
      continue;
    }
    if (!entry.alpha_proof_pass) problems.push(`${state}: alpha proof failed`);
    if (entry.alpha_min !== 0 || entry.alpha_max !== 255)
      problems.push(
        `${state}: alpha range ${entry.alpha_min}-${entry.alpha_max}, not 0-255`,
      );
    if (entry.transparent_pct < 20)
      problems.push(
        `${state}: only ${entry.transparent_pct}% transparent, reads opaque`,
      );
    if (entry.corner_alpha.some((a) => a > 8))
      problems.push(
        `${state}: corner alpha ${entry.corner_alpha.join(",")} not transparent`,
      );
    const registered = AVATAR_CLIPS[state];
    if (!registered.src.endsWith(`/${entry.file}`))
      problems.push(`${state}: registry src drifts from manifest file`);
    if (!registered.poster.endsWith(`/${entry.poster}`))
      problems.push(`${state}: registry poster drifts from manifest poster`);
    if (registered.loop !== entry.loop)
      problems.push(`${state}: registry loop drifts from manifest`);
    if (registered.bytes !== entry.bytes)
      problems.push(`${state}: registry bytes drift from manifest`);
  }
  return problems;
}

/**
 * Runtime opaque guard: corners of a decoded clip frame must be
 * transparent. `rgba` is a small downscaled frame (row-major RGBA).
 * Returns true when the frame is opaque at the corners and the clip must
 * be rejected in favour of its poster. The threshold is 96, not ~0: the
 * bottom corners of a real alpha frame read ~25-31 after downscaling
 * (torso-melt semi-transparency averaged into the corner pixel, measured
 * in Chromium 2026-12-15), while an opaque frame reads 255.
 */
export function frameCornersOpaque(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): boolean {
  if (width < 2 || height < 2 || rgba.length < width * height * 4) return false;
  const alphaAt = (x: number, y: number) => rgba[(y * width + x) * 4 + 3] ?? 0;
  const corners = [
    alphaAt(0, 0),
    alphaAt(width - 1, 0),
    alphaAt(0, height - 1),
    alphaAt(width - 1, height - 1),
  ];
  return corners.some((a) => a > 96);
}

// ---------------------------------------------------------------------------
// Crossfade layer machine
// ---------------------------------------------------------------------------

/** What one rendered layer is. `mesh` is the live speaking canvas. */
export type AvatarLayerKind = "clip" | "poster" | "mesh" | "cutout";

export interface AvatarLayer {
  /** Stable per mount: a new key restarts the layer (and its fade-in). */
  key: string;
  kind: AvatarLayerKind;
  /** Avatar state this layer was created for. */
  state: string;
  clip: AvatarClip | null;
}

export interface LayerStack {
  /** Top layer, fading in over `previous` for CROSSFADE_MS. */
  current: AvatarLayer;
  /** Layer underneath during a crossfade; removed when the fade ends. */
  previous: AvatarLayer | null;
  /** Monotonic counter so repeated states still get fresh keys. */
  seq: number;
}

export const CROSSFADE_MS = 200;

export function initialLayerStack(layer: AvatarLayer): LayerStack {
  return {
    current: { ...layer, key: `${layer.kind}-${layer.state}-0` },
    previous: null,
    seq: 0,
  };
}

/**
 * Move the stack to a new layer. Same kind+state is a no-op (a re-render
 * or a repeated state must not restart a clip or re-fade). Otherwise the
 * old current becomes `previous` and the new layer fades in over it;
 * `settleLayerStack` drops the previous once the fade has run.
 */
export function transitionLayerStack(
  stack: LayerStack,
  next: AvatarLayer,
): LayerStack {
  if (stack.current.kind === next.kind && stack.current.state === next.state)
    return stack;
  const seq = stack.seq + 1;
  return {
    current: { ...next, key: `${next.kind}-${next.state}-${seq}` },
    previous: stack.current,
    seq,
  };
}

export function settleLayerStack(stack: LayerStack): LayerStack {
  return stack.previous ? { ...stack, previous: null } : stack;
}

/**
 * Audio-driven mouth for the living character avatar (Unit R).
 *
 * Pure signal math, no DOM: the component feeds it per-frame features from a
 * Web Audio AnalyserNode (time-domain RMS + FFT band energies) and it returns
 * a smoothed mouth shape. The mapping is deliberately honest about what it
 * is: an amplitude envelope with spectral shaping, not phoneme recognition.
 * Closed/slight/open come from the envelope; wide (spread lips, /i/-like)
 * from high-band energy share; rounded (/u/-like) from low-band dominance
 * with a low spectral centroid. A caller that does have phoneme timing can
 * pass a viseme timeline instead (see `sampleVisemeTimeline`), which wins
 * over the audio estimate for the frames it covers.
 */

export type Viseme = "closed" | "slight" | "open" | "wide" | "rounded";

export interface MouthShape {
  /** Jaw/lip opening, 0 (closed) to 1 (fully open). */
  open: number;
  /** Lip spread, 0 (neutral) to 1 (wide). */
  wide: number;
  /** Lip rounding/protrusion, 0 to 1. */
  round: number;
  viseme: Viseme;
}

export const MOUTH_CLOSED: MouthShape = {
  open: 0,
  wide: 0,
  round: 0,
  viseme: "closed",
};

/** One viseme cue from a phoneme-timing source (TTS marks, forced alignment). */
export interface VisemeCue {
  /** Milliseconds from the start of the utterance. */
  tMs: number;
  viseme: Viseme;
  /** Optional strength 0..1; defaults to the viseme's canonical opening. */
  weight?: number;
}

const VISEME_SHAPES: Record<Viseme, Omit<MouthShape, "viseme">> = {
  closed: { open: 0, wide: 0, round: 0 },
  slight: { open: 0.32, wide: 0.15, round: 0 },
  open: { open: 0.85, wide: 0.1, round: 0.1 },
  wide: { open: 0.42, wide: 1, round: 0 },
  rounded: { open: 0.5, wide: 0, round: 1 },
};

export function visemeShape(viseme: Viseme, weight = 1): MouthShape {
  const base = VISEME_SHAPES[viseme];
  const w = clamp01(weight);
  return {
    open: base.open * w,
    wide: base.wide * w,
    round: base.round * w,
    viseme,
  };
}

/**
 * Sample a viseme timeline at `tMs`, crossfading between neighbouring cues
 * over `blendMs` so the mouth never pops. Returns null outside the timeline
 * (before the first cue minus blend, after the last cue plus `holdMs`), so
 * the caller can fall back to the audio estimate or closure.
 */
export function sampleVisemeTimeline(
  cues: readonly VisemeCue[],
  tMs: number,
  blendMs = 70,
  holdMs = 160,
): MouthShape | null {
  if (cues.length === 0) return null;
  const sorted = [...cues].sort((a, b) => a.tMs - b.tMs);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (!first || !last) return null;
  if (tMs < first.tMs - blendMs || tMs > last.tMs + holdMs) return null;
  let prev: VisemeCue = first;
  let next: VisemeCue | undefined;
  for (const cue of sorted) {
    if (cue.tMs <= tMs) prev = cue;
    else {
      next = cue;
      break;
    }
  }
  const a = visemeShape(prev.viseme, prev.weight ?? 1);
  if (!next) {
    // Past the last cue: ease to closed across the hold window.
    const k = clamp01((tMs - last.tMs) / Math.max(1, holdMs));
    return lerpShape(a, MOUTH_CLOSED, smooth(k));
  }
  const span = next.tMs - prev.tMs;
  if (span <= 0) return a;
  // Crossfade only in the last blendMs before the next cue.
  const k = clamp01((tMs - (next.tMs - blendMs)) / blendMs);
  const b = visemeShape(next.viseme, next.weight ?? 1);
  return lerpShape(a, b, smooth(k));
}

export interface AudioFeatures {
  /** Time-domain RMS, 0..1 (typical speech peaks 0.1–0.5). */
  rms: number;
  /** Band energies 0..1: low 80–500Hz, mid 500–2000Hz, high 2000–7000Hz. */
  low: number;
  mid: number;
  high: number;
}

export interface LipSyncState {
  /** Smoothed opening envelope. */
  envelope: number;
  wide: number;
  round: number;
  /** Adaptive peak tracker so quiet and loud voices both use the range. */
  peak: number;
  /** Adaptive noise floor; below gate × floor the mouth closes. */
  floor: number;
  viseme: Viseme;
}

export function createLipSyncState(): LipSyncState {
  return {
    envelope: 0,
    wide: 0,
    round: 0,
    peak: 0.18,
    floor: 0.004,
    viseme: "closed",
  };
}

const ATTACK_MS = 28; // mouth opens fast on a syllable onset
const RELEASE_MS = 68; // ...and closes a little slower, but silence still shuts it
const SHAPE_MS = 70; // wide/round crossfade
const GATE = 2.6; // rms must clear floor × GATE to count as speech

/**
 * Advance the lip-sync estimate by one frame. `dtMs` is the real frame gap,
 * so attack/release are time constants, not per-frame factors: the same
 * audio produces the same mouth at 30fps and 60fps.
 */
export function stepLipSync(
  state: LipSyncState,
  features: AudioFeatures,
  dtMs: number,
): MouthShape {
  const dt = Math.min(100, Math.max(1, dtMs));
  const { rms, low, mid, high } = features;

  // Adaptive floor: falls quickly toward quiet, rises very slowly, so room
  // tone is learned but speech never raises the gate under itself.
  const floorTarget = Math.min(rms, 0.05);
  state.floor +=
    (floorTarget - state.floor) *
    (1 - Math.exp(-dt / (rms < state.floor ? 180 : 4000)));
  state.floor = Math.max(0.0015, state.floor);

  // Adaptive peak: jumps up on loud syllables, decays over ~2.5s.
  state.peak = Math.max(rms, state.peak * Math.exp(-dt / 2500), 0.06);

  const speaking = rms > state.floor * GATE && rms > 0.008;
  const normalized = speaking
    ? clamp01((rms - state.floor * GATE) / Math.max(0.02, state.peak * 0.92))
    : 0;
  // Perceptual curve: small sounds still move the lips a little.
  const target = normalized ** 0.72;

  const tau = target > state.envelope ? ATTACK_MS : RELEASE_MS;
  state.envelope += (target - state.envelope) * (1 - Math.exp(-dt / tau));
  if (!speaking && state.envelope < 0.02) state.envelope = 0;

  // Spectral shape, only trusted while speaking; decays to neutral in silence.
  const total = low + mid + high + 1e-6;
  const highShare = high / total;
  const lowShare = low / total;
  const wideTarget = speaking ? clamp01((highShare - 0.18) * 2.4) : 0;
  const roundTarget =
    speaking && highShare < 0.22 ? clamp01((lowShare - 0.45) * 2.2) : 0;
  const shapeK = 1 - Math.exp(-dt / SHAPE_MS);
  state.wide += (wideTarget - state.wide) * shapeK;
  state.round += (roundTarget - state.round) * shapeK;

  state.viseme = classify(
    state.envelope,
    state.wide,
    state.round,
    state.viseme,
  );
  return {
    open: state.envelope,
    wide: state.wide * Math.min(1, state.envelope * 2.2),
    round: state.round * Math.min(1, state.envelope * 2.2),
    viseme: state.viseme,
  };
}

/** Viseme label with hysteresis so it does not flicker on a threshold. */
function classify(
  open: number,
  wide: number,
  round: number,
  prev: Viseme,
): Viseme {
  if (open < (prev === "closed" ? 0.07 : 0.06)) return "closed";
  if (round > 0.45 && open < 0.75) return "rounded";
  if (wide > 0.45 && open < 0.8) return "wide";
  if (open > 0.55) return "open";
  return "slight";
}

export function lerpShape(a: MouthShape, b: MouthShape, k: number): MouthShape {
  const t = clamp01(k);
  const open = a.open + (b.open - a.open) * t;
  const wide = a.wide + (b.wide - a.wide) * t;
  const round = a.round + (b.round - a.round) * t;
  return {
    open,
    wide,
    round,
    viseme: t < 0.5 ? a.viseme : b.viseme,
  };
}

function smooth(k: number): number {
  const t = clamp01(k);
  return t * t * (3 - 2 * t);
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

import { describe, expect, test } from "bun:test";
import {
  type AudioFeatures,
  createLipSyncState,
  sampleVisemeTimeline,
  stepLipSync,
} from "@/lib/avatar/lip-sync";

const SILENCE: AudioFeatures = { rms: 0.001, low: 0.01, mid: 0.01, high: 0.01 };
const VOWEL: AudioFeatures = { rms: 0.22, low: 0.55, mid: 0.5, high: 0.08 };
const SIBILANT: AudioFeatures = { rms: 0.16, low: 0.08, mid: 0.3, high: 0.62 };
const ROUNDED: AudioFeatures = { rms: 0.18, low: 0.7, mid: 0.18, high: 0.02 };

function run(features: AudioFeatures, frames: number, dtMs = 16.7) {
  const state = createLipSyncState();
  let shape = stepLipSync(state, features, dtMs);
  for (let i = 1; i < frames; i++) shape = stepLipSync(state, features, dtMs);
  return shape;
}

describe("audio-driven lip sync", () => {
  test("silence keeps the mouth closed", () => {
    const shape = run(SILENCE, 60);
    expect(shape.open).toBe(0);
    expect(shape.viseme).toBe("closed");
  });

  test("a loud vowel opens the mouth", () => {
    const shape = run(VOWEL, 30);
    expect(shape.open).toBeGreaterThan(0.55);
    expect(["open", "rounded"]).toContain(shape.viseme);
  });

  test("mouth closes after speech stops (silence closure)", () => {
    const state = createLipSyncState();
    for (let i = 0; i < 30; i++) stepLipSync(state, VOWEL, 16.7);
    let shape = stepLipSync(state, SILENCE, 16.7);
    let framesToClose = 1;
    while (shape.open > 0.05 && framesToClose < 60) {
      shape = stepLipSync(state, SILENCE, 16.7);
      framesToClose++;
    }
    // Release tau 95ms: closed within ~300ms of silence.
    expect(framesToClose * 16.7).toBeLessThan(320);
    expect(shape.viseme).toBe("closed");
  });

  test("attack is fast: most of the opening within 3 frames of onset", () => {
    const state = createLipSyncState();
    for (let i = 0; i < 30; i++) stepLipSync(state, SILENCE, 16.7);
    let shape = stepLipSync(state, VOWEL, 16.7);
    shape = stepLipSync(state, VOWEL, 16.7);
    shape = stepLipSync(state, VOWEL, 16.7);
    expect(shape.open).toBeGreaterThan(0.4);
  });

  test("high-band energy spreads the lips (wide), low dominance rounds them", () => {
    expect(run(SIBILANT, 40).wide).toBeGreaterThan(0.3);
    const rounded = run(ROUNDED, 40);
    expect(rounded.round).toBeGreaterThan(0.3);
  });

  test("same audio at 30fps and 60fps gives a similar mouth (time constants)", () => {
    const at60 = run(VOWEL, 60, 16.7);
    const at30 = run(VOWEL, 30, 33.3);
    expect(Math.abs(at60.open - at30.open)).toBeLessThan(0.08);
  });
});

describe("viseme timeline", () => {
  const cues = [
    { tMs: 0, viseme: "closed" as const },
    { tMs: 200, viseme: "open" as const },
    { tMs: 450, viseme: "rounded" as const },
    { tMs: 700, viseme: "closed" as const },
  ];

  test("samples and crossfades between cues", () => {
    expect(sampleVisemeTimeline(cues, 0)?.open).toBe(0);
    expect(sampleVisemeTimeline(cues, 260)?.open).toBeGreaterThan(0.6);
    const mid = sampleVisemeTimeline(cues, 500);
    expect(mid?.round).toBeGreaterThan(0.5);
    expect(sampleVisemeTimeline(cues, 760)?.open).toBeLessThan(0.1);
  });

  test("outside the timeline returns null so audio/closure can take over", () => {
    expect(sampleVisemeTimeline(cues, -500)).toBeNull();
    expect(sampleVisemeTimeline(cues, 2000)).toBeNull();
    expect(sampleVisemeTimeline([], 0)).toBeNull();
  });
});

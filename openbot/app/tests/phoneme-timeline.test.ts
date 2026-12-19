import { describe, expect, test } from "bun:test";
import { sampleVisemeTimeline } from "@/lib/avatar/lip-sync";
import {
  bengaliWordPhonemes,
  buildPhonemeTimeline,
  driveMouth,
  englishWordPhonemes,
  phonemeViseme,
  samplePhonemeTimeline,
} from "@/lib/avatar/phoneme-timeline";

const LOUD = { open: 0.95, wide: 0.1, round: 0, viseme: "open" as const };

function bilabialClosureRate(text: string, durationMs?: number) {
  const tl = buildPhonemeTimeline({ text, durationMs });
  const bilabials = tl.cues.filter((c) => c.bilabial);
  let shut = 0;
  let total = 0;
  for (const cue of bilabials) {
    // Sample the middle half of each closure, where lips must be shut.
    for (let f = 0.25; f <= 0.75; f += 0.1) {
      const shape = driveMouth(tl, cue.tMs + cue.durMs * f, LOUD);
      total += 1;
      if (shape.open < 0.08) shut += 1;
    }
  }
  return { rate: total ? shut / total : 0, count: bilabials.length, tl };
}

describe("grapheme-to-phoneme", () => {
  test("english bilabials p/b/m are produced and map to closed", () => {
    expect(englishWordPhonemes("papa")).toEqual(["p", "ɑ", "p", "ə"]);
    expect(englishWordPhonemes("baby")).toContain("b");
    expect(englishWordPhonemes("mama")).toContain("m");
    for (const p of ["p", "b", "m"]) {
      expect(phonemeViseme(p)).toEqual({
        viseme: "closed",
        weight: 1,
        bilabial: true,
      });
    }
  });

  test("english digraphs, vowel teams and silent e", () => {
    expect(englishWordPhonemes("ship")).toEqual(["ʃ", "ɪ", "p"]);
    expect(englishWordPhonemes("see")).toEqual(["s", "i"]);
    expect(englishWordPhonemes("make")).toEqual(["m", "e", "k"]);
    expect(phonemeViseme("i").viseme).toBe("wide");
    expect(phonemeViseme("u").viseme).toBe("rounded");
    expect(phonemeViseme("a").viseme).toBe("open");
  });

  test("bengali প ব ম ভ ফ are bilabial closures", () => {
    // বাবা baba, মামা mama, পাপা papa, ভাই bhai, ফুল phul
    expect(bengaliWordPhonemes("বাবা")).toEqual(["b", "a", "b", "a"]);
    expect(bengaliWordPhonemes("মামা")).toEqual(["m", "a", "m", "a"]);
    expect(bengaliWordPhonemes("পাপা")).toEqual(["p", "a", "p", "a"]);
    expect(bengaliWordPhonemes("ভাই")[0]).toBe("bʱ");
    expect(bengaliWordPhonemes("ফুল")[0]).toBe("pʰ");
    for (const p of ["p", "pʰ", "b", "bʱ", "m"]) {
      expect(phonemeViseme(p).bilabial).toBe(true);
      expect(phonemeViseme(p).viseme).toBe("closed");
    }
  });

  test("bengali inherent vowel, vowel signs, virama, final deletion", () => {
    // আমি ami, বাংলা bangla (ং + virama conjunct), নাম nam (final deletion)
    expect(bengaliWordPhonemes("আমি")).toEqual(["a", "m", "i"]);
    expect(bengaliWordPhonemes("বাংলা")).toEqual(["b", "a", "ŋ", "l", "a"]);
    expect(bengaliWordPhonemes("নাম")).toEqual(["n", "a", "m"]);
    expect(bengaliWordPhonemes("বলি")).toEqual(["b", "ɔ", "l", "i"]);
  });
});

describe("timeline construction (caller-ready API)", () => {
  test("text + duration scales cues to the utterance and feeds viseme cues", () => {
    const tl = buildPhonemeTimeline({
      text: "Peter Piper picked peppers.",
      durationMs: 2400,
    });
    expect(tl.lang).toBe("en");
    expect(tl.timingSource).toBe("duration-scaled");
    expect(tl.durationMs).toBeCloseTo(2400, 0);
    expect(tl.cues.filter((c) => c.bilabial).length).toBeGreaterThanOrEqual(6);
    // The existing lip-sync sampler consumes the produced cues directly.
    const firstBilabial = tl.cues.find((c) => c.bilabial);
    const shape = sampleVisemeTimeline(
      tl.visemeCues,
      (firstBilabial?.tMs ?? 0) + 5,
    );
    expect(shape?.open).toBeLessThan(0.2);
  });

  test("word timings allocate phonemes inside word windows with silence gaps", () => {
    const tl = buildPhonemeTimeline({
      text: "মামা বাবা",
      wordTimings: [
        { word: "মামা", startMs: 0, endMs: 500 },
        { word: "বাবা", startMs: 900, endMs: 1400 },
      ],
    });
    expect(tl.lang).toBe("bn");
    expect(tl.timingSource).toBe("word-timings");
    const gap = tl.cues.find(
      (c) => c.phoneme === "sil" && c.tMs >= 500 && c.tMs < 900,
    );
    expect(gap).toBeDefined();
    expect(driveMouth(tl, 700, LOUD).open).toBeLessThan(0.08);
    expect(tl.cues.filter((c) => c.bilabial).length).toBe(4);
  });

  test("no duration and no timings estimates, and labels itself estimated", () => {
    const tl = buildPhonemeTimeline({ text: "আমি বাংলা বলি।" });
    expect(tl.timingSource).toBe("estimated-duration");
    expect(tl.durationMs).toBeGreaterThan(800);
    expect(tl.cues[tl.cues.length - 1]?.phoneme).toBe("sil");
  });
});

describe("mouth driving", () => {
  test("bilabial closure rate >= 90% in English, envelope cannot pry lips open", () => {
    const { rate, count } = bilabialClosureRate(
      "Peter Piper picked a peck of peppers. Mama, papa and baby brother bumped the big map.",
    );
    expect(count).toBeGreaterThanOrEqual(15);
    expect(rate).toBeGreaterThanOrEqual(0.9);
  });

  test("bilabial closure rate >= 90% in Bengali", () => {
    const { rate, count } = bilabialClosureRate(
      "আমি বাংলা বলি। বাবা মামা পাপা ভাই বোন মা ফুল।",
    );
    expect(count).toBeGreaterThanOrEqual(10);
    expect(rate).toBeGreaterThanOrEqual(0.9);
  });

  test("open vowels open, rounded vowels round, silence shuts", () => {
    const tl = buildPhonemeTimeline({ text: "আমি।", durationMs: 1000 });
    const a = tl.cues.find((c) => c.phoneme === "a");
    expect(
      samplePhonemeTimeline(tl.cues, (a?.tMs ?? 0) + 20)?.open,
    ).toBeGreaterThan(0.5);
    const en = buildPhonemeTimeline({ text: "you", durationMs: 600 });
    const u = en.cues.find((c) => c.phoneme === "u");
    expect(
      samplePhonemeTimeline(en.cues, (u?.tMs ?? 0) + 30)?.round,
    ).toBeGreaterThan(0.5);
    expect(driveMouth(tl, tl.durationMs - 50, LOUD).open).toBeLessThan(0.08);
  });

  test("fallback blend: envelope alone, timeline alone, neither rests closed", () => {
    expect(driveMouth(null, 0, LOUD)).toEqual(LOUD);
    expect(driveMouth(null, 0, null).open).toBe(0);
    const tl = buildPhonemeTimeline({ text: "see", durationMs: 600 });
    const i = tl.cues.find((c) => c.phoneme === "i");
    const blended = driveMouth(tl, (i?.tMs ?? 0) + 30, LOUD);
    expect(blended.viseme).toBe("wide"); // timeline leads shape
    expect(blended.open).toBeGreaterThan(0.3);
    // Outside the timeline the envelope takes over again.
    expect(driveMouth(tl, tl.durationMs + 5000, LOUD)).toEqual(LOUD);
  });

  test("should-fail: a timeline with bilabials stripped does not close", () => {
    // Guards the closure claim: if G2P stopped emitting p/b/m, this fails.
    const tl = buildPhonemeTimeline({ text: "mama papa baby" });
    const stripped = tl.cues.filter((c) => !c.bilabial);
    const m = tl.cues.find((c) => c.bilabial);
    expect(m).toBeDefined();
    const shape = driveMouth(stripped, (m?.tMs ?? 0) + 10, LOUD);
    expect(shape.open).toBeGreaterThan(0.08);
  });
});

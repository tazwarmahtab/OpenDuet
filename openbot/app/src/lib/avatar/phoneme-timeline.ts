/**
 * Phoneme/viseme timeline for the living avatar (Unit B).
 *
 * Caller-ready producer for the viseme timeline that `lip-sync.ts` already
 * knows how to sample (`sampleVisemeTimeline`) but nothing fed: given the
 * text a TTS is about to speak, plus either its total duration or per-word
 * timings (TTS word marks / forced alignment), this builds timed phoneme
 * cues for English and Bengali, maps each phoneme to a viseme, and drives
 * the mouth from the timeline blended with the live audio envelope.
 *
 * Honesty bounds: grapheme-to-phoneme here is rule-based, not a dictionary
 * or a model. English rules cover common digraphs/vowel teams/silent-e and
 * a small exception list; irregular words will be mispronounced in the
 * timeline (mouth shape only, never audio). Bengali rules follow the script:
 * consonant + inherent vowel, vowel signs, virama conjuncts, word-final
 * inherent-vowel deletion. Timing without word marks is proportional
 * allocation across the supplied/estimated duration, so it tracks phrase
 * rhythm, not true phoneme boundaries. When word timings exist, phonemes
 * are allocated inside each word window and gaps become silence cues.
 *
 * Bilabials (EN p/b/m, BN প ফ ব ভ ম) map to the `closed` viseme and win
 * over the audio envelope in `driveMouth`: lips shut for the closure even
 * if the envelope is loud. That is the one phonetic claim this module
 * makes, and the tests measure it.
 */

import {
  clamp01,
  lerpShape,
  MOUTH_CLOSED,
  type MouthShape,
  type Viseme,
  type VisemeCue,
  visemeShape,
} from "./lip-sync";

export type PhonemeLang = "en" | "bn";

/** One timed phoneme. `tMs`/`durMs` are from utterance start. */
export interface PhonemeCue {
  tMs: number;
  durMs: number;
  /** IPA-ish phoneme symbol, or "sil" for a pause cue. */
  phoneme: string;
  viseme: Viseme;
  /** Mouth-opening strength 0..1 for this phoneme. */
  weight: number;
  /** True for p/b/m-class closures (lips fully shut). */
  bilabial: boolean;
  /** Source word, when known. */
  word?: string;
}

export interface WordTiming {
  word: string;
  startMs: number;
  endMs: number;
}

export interface PhonemeTimeline {
  cues: PhonemeCue[];
  /** Same timeline in the shape `sampleVisemeTimeline` consumes. */
  visemeCues: VisemeCue[];
  durationMs: number;
  lang: PhonemeLang;
  /** How timing was derived; never claim more than this. */
  timingSource: "word-timings" | "duration-scaled" | "estimated-duration";
  text: string;
}

export interface BuildTimelineOptions {
  text: string;
  /** Total utterance duration from the TTS, if known. */
  durationMs?: number;
  /** Per-word timings from TTS marks/alignment, if known. Wins over duration. */
  wordTimings?: readonly WordTiming[];
  /** Force a language; default: Bengali script present -> "bn", else "en". */
  lang?: PhonemeLang;
}

/** Phonemes whose articulation shuts the lips. */
export const BILABIAL_PHONEMES: ReadonlySet<string> = new Set([
  "p",
  "pʰ",
  "b",
  "bʱ",
  "m",
]);

const VISEME_BY_PHONEME: Record<string, { viseme: Viseme; weight: number }> = {
  sil: { viseme: "closed", weight: 0 },
  // Bilabial closure: the phonetic claim.
  p: { viseme: "closed", weight: 1 },
  pʰ: { viseme: "closed", weight: 1 },
  b: { viseme: "closed", weight: 1 },
  bʱ: { viseme: "closed", weight: 1 },
  m: { viseme: "closed", weight: 1 },
  // Labiodental / dental fricatives: teeth near lip, slight opening.
  f: { viseme: "slight", weight: 0.8 },
  v: { viseme: "slight", weight: 0.8 },
  θ: { viseme: "slight", weight: 0.9 },
  ð: { viseme: "slight", weight: 0.9 },
  // Open vowels.
  a: { viseme: "open", weight: 1 },
  æ: { viseme: "open", weight: 0.95 },
  ɑ: { viseme: "open", weight: 1 },
  ʌ: { viseme: "open", weight: 0.8 },
  // Spread vowels / glide.
  i: { viseme: "wide", weight: 0.9 },
  ɪ: { viseme: "wide", weight: 0.75 },
  e: { viseme: "wide", weight: 0.85 },
  ɛ: { viseme: "wide", weight: 0.9 },
  j: { viseme: "wide", weight: 0.7 },
  // Rounded vowels / glide.
  u: { viseme: "rounded", weight: 0.95 },
  ʊ: { viseme: "rounded", weight: 0.8 },
  o: { viseme: "rounded", weight: 0.9 },
  ɔ: { viseme: "rounded", weight: 0.75 },
  w: { viseme: "rounded", weight: 0.9 },
  // Central / reduced.
  ə: { viseme: "slight", weight: 0.9 },
  // Sibilants and affricates: narrow, slightly spread.
  s: { viseme: "slight", weight: 0.85 },
  z: { viseme: "slight", weight: 0.85 },
  ʃ: { viseme: "rounded", weight: 0.55 },
  ʒ: { viseme: "rounded", weight: 0.55 },
  tʃ: { viseme: "rounded", weight: 0.6 },
  dʒ: { viseme: "rounded", weight: 0.6 },
  // Remaining consonants: slight opening, shape from neighbours.
  t: { viseme: "slight", weight: 0.8 },
  tʰ: { viseme: "slight", weight: 0.8 },
  d: { viseme: "slight", weight: 0.8 },
  dʱ: { viseme: "slight", weight: 0.8 },
  ʈ: { viseme: "slight", weight: 0.8 },
  ɖ: { viseme: "slight", weight: 0.8 },
  k: { viseme: "slight", weight: 0.85 },
  kʰ: { viseme: "slight", weight: 0.85 },
  ɡ: { viseme: "slight", weight: 0.85 },
  ɡʱ: { viseme: "slight", weight: 0.85 },
  n: { viseme: "slight", weight: 0.8 },
  ŋ: { viseme: "slight", weight: 0.75 },
  ɳ: { viseme: "slight", weight: 0.8 },
  l: { viseme: "slight", weight: 0.9 },
  r: { viseme: "slight", weight: 0.85 },
  ɾ: { viseme: "slight", weight: 0.85 },
  h: { viseme: "slight", weight: 0.9 },
  ɦ: { viseme: "slight", weight: 0.9 },
};

export function phonemeViseme(phoneme: string): {
  viseme: Viseme;
  weight: number;
  bilabial: boolean;
} {
  const hit = VISEME_BY_PHONEME[phoneme];
  return {
    viseme: hit?.viseme ?? "slight",
    weight: hit?.weight ?? 0.8,
    bilabial: BILABIAL_PHONEMES.has(phoneme),
  };
}

/** Nominal duration weight (ms at conversational rate) per phoneme class. */
function nominalMs(phoneme: string): number {
  if (phoneme === "sil") return 420;
  if ("aæɑʌiɪeɛuʊoɔə".includes(phoneme)) return 95;
  if (BILABIAL_PHONEMES.has(phoneme)) return 75;
  if (["s", "z", "ʃ", "ʒ", "f", "v", "θ", "ð", "h", "ɦ"].includes(phoneme))
    return 85;
  if (["tʃ", "dʒ"].includes(phoneme)) return 95;
  return 65;
}

// ---------------------------------------------------------------------------
// English grapheme-to-phoneme (rules + small exception list)
// ---------------------------------------------------------------------------

const EN_EXCEPTIONS: Record<string, string[]> = {
  the: ["ð", "ə"],
  a: ["ə"],
  an: ["ə", "n"],
  to: ["t", "u"],
  of: ["ə", "v"],
  and: ["æ", "n", "d"],
  is: ["ɪ", "z"],
  are: ["ɑ", "r"],
  you: ["j", "u"],
  i: ["a", "ɪ"],
  we: ["w", "i"],
  be: ["b", "i"],
  my: ["m", "a", "ɪ"],
  me: ["m", "i"],
  mama: ["m", "ɑ", "m", "ə"],
  papa: ["p", "ɑ", "p", "ə"],
  baby: ["b", "e", "b", "i"],
  people: ["p", "i", "p", "ə", "l"],
  brother: ["b", "r", "ʌ", "ð", "ə", "r"],
  mother: ["m", "ʌ", "ð", "ə", "r"],
  family: ["f", "æ", "m", "ə", "l", "i"],
  bangladesh: ["b", "æ", "ŋ", "ɡ", "l", "ə", "d", "ɛ", "ʃ"],
  dhaka: ["d", "ɑ", "k", "ə"],
  chattogram: ["tʃ", "æ", "t", "ə", "ɡ", "r", "æ", "m"],
};

const EN_DIGRAPHS: [string, string[]][] = [
  ["tch", ["tʃ"]],
  ["dge", ["dʒ"]],
  ["sh", ["ʃ"]],
  ["ch", ["tʃ"]],
  ["th", ["θ"]],
  ["ph", ["f"]],
  ["wh", ["w"]],
  ["ck", ["k"]],
  ["ng", ["ŋ"]],
  ["qu", ["k", "w"]],
  ["ee", ["i"]],
  ["ea", ["i"]],
  ["oo", ["u"]],
  ["ou", ["a", "ʊ"]],
  ["ow", ["a", "ʊ"]],
  ["oi", ["ɔ", "ɪ"]],
  ["oy", ["ɔ", "ɪ"]],
  ["au", ["ɔ"]],
  ["aw", ["ɔ"]],
  ["ai", ["e"]],
  ["ay", ["e"]],
  ["oa", ["o"]],
  ["ie", ["i"]],
  ["ei", ["e"]],
  ["ey", ["e"]],
  ["ue", ["u"]],
  ["ui", ["u"]],
  ["er", ["ə", "r"]],
  ["ar", ["ɑ", "r"]],
  ["or", ["ɔ", "r"]],
  ["ir", ["ə", "r"]],
  ["ur", ["ə", "r"]],
];

export function englishWordPhonemes(rawWord: string): string[] {
  const word = rawWord.toLowerCase().replace(/[^a-z']/g, "");
  if (!word) return [];
  const exception = EN_EXCEPTIONS[word];
  if (exception) return [...exception];
  const out: string[] = [];
  let i = 0;
  // Silent final e after a consonant lengthens the previous vowel (make, home).
  const silentE =
    word.length > 2 &&
    word.endsWith("e") &&
    !"aeiou".includes(word[word.length - 2] ?? "");
  const body = silentE ? word.slice(0, -1) : word;
  while (i < body.length) {
    const rest = body.slice(i);
    const digraph = EN_DIGRAPHS.find(([g]) => rest.startsWith(g));
    if (digraph) {
      out.push(...digraph[1]);
      i += digraph[0].length;
      continue;
    }
    const ch = body[i] ?? "";
    const next = body[i + 1] ?? "";
    switch (ch) {
      case "a":
        out.push(silentE && i === body.length - 2 ? "e" : "æ");
        break;
      case "e":
        out.push("ɛ");
        break;
      case "i":
        out.push(silentE && i === body.length - 2 ? "a" : "ɪ");
        if (silentE && i === body.length - 2) out.push("ɪ");
        break;
      case "o":
        out.push(silentE && i === body.length - 2 ? "o" : "ɑ");
        break;
      case "u":
        out.push(silentE && i === body.length - 2 ? "u" : "ʌ");
        break;
      case "y":
        out.push(i === body.length - 1 ? "i" : "j");
        break;
      case "c":
        out.push("eiy".includes(next) ? "s" : "k");
        break;
      case "g":
        out.push("eiy".includes(next) ? "dʒ" : "ɡ");
        break;
      case "x":
        out.push("k", "s");
        break;
      case "j":
        out.push("dʒ");
        break;
      case "q":
        out.push("k");
        break;
      case "'":
        break;
      default:
        out.push(ch === "g" ? "ɡ" : ch);
    }
    i += 1;
  }
  return out.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Bengali grapheme-to-phoneme (script rules)
// ---------------------------------------------------------------------------

const BN_CONSONANTS: Record<string, string> = {
  ক: "k",
  খ: "kʰ",
  গ: "ɡ",
  ঘ: "ɡʱ",
  ঙ: "ŋ",
  চ: "tʃ",
  ছ: "tʃ",
  জ: "dʒ",
  ঝ: "dʒ",
  ঞ: "n",
  ট: "ʈ",
  ঠ: "ʈ",
  ড: "ɖ",
  ঢ: "ɖ",
  ণ: "ɳ",
  ত: "t",
  থ: "tʰ",
  দ: "d",
  ধ: "dʱ",
  ন: "n",
  প: "p",
  ফ: "pʰ",
  ব: "b",
  ভ: "bʱ",
  ম: "m",
  য: "dʒ",
  র: "r",
  ল: "l",
  শ: "ʃ",
  ষ: "ʃ",
  স: "ʃ",
  হ: "ɦ",
  ড়: "ɾ",
  ঢ়: "ɾ",
  য়: "j",
};
const BN_VOWELS: Record<string, string> = {
  অ: "ɔ",
  আ: "a",
  ই: "i",
  ঈ: "i",
  উ: "u",
  ঊ: "u",
  ঋ: "r",
  এ: "e",
  ঐ: "ɔ",
  ও: "o",
  ঔ: "o",
};
const BN_VOWEL_SIGNS: Record<string, string> = {
  "া": "a",
  "ি": "i",
  "ী": "i",
  "ু": "u",
  "ূ": "u",
  "ৃ": "r",
  "ে": "e",
  "ৈ": "ɔ",
  "ো": "o",
  "ৌ": "o",
};
const VIRAMA = "্"; // ্

export function bengaliWordPhonemes(rawWord: string): string[] {
  const chars = [...rawWord.normalize("NFC")];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    const two = ch + (chars[i + 1] ?? "");
    // ড় / ঢ় / য় are consonant + nukta (two code points after NFC in some text).
    const consonant = BN_CONSONANTS[two] ?? BN_CONSONANTS[ch];
    if (consonant) {
      if (BN_CONSONANTS[two]) i += 1;
      out.push(consonant);
      const next = chars[i + 1] ?? "";
      if (next === VIRAMA) {
        i += 1; // conjunct: no inherent vowel
      } else if (BN_VOWEL_SIGNS[next]) {
        out.push(BN_VOWEL_SIGNS[next] ?? "ɔ");
        i += 1;
        if (chars[i + 1] === "ঁ") i += 1;
      } else if (i < chars.length - 1) {
        out.push("ɔ"); // inherent vowel, kept mid-word
      }
      // Word-final inherent vowel is deleted (নাম nam, আম am).
      continue;
    }
    if (BN_VOWELS[ch]) {
      out.push(BN_VOWELS[ch] ?? "ɔ");
      if (ch === "ঐ" || ch === "ঔ") out.push("ɪ");
      continue;
    }
    if (BN_VOWEL_SIGNS[ch]) {
      out.push(BN_VOWEL_SIGNS[ch] ?? "ɔ");
      continue;
    }
    if (ch === "ং") {
      out.push("ŋ");
      continue;
    }
    if (ch === "ঃ") {
      out.push("h");
      continue;
    }
    if (ch === "ঁ" || ch === VIRAMA || ch === "়") continue;
    // Latin/digits inside Bengali text fall back to English rules per char run.
    if (/[a-zA-Z]/.test(ch)) out.push(...englishWordPhonemes(ch));
  }
  return out;
}

export function detectLang(text: string): PhonemeLang {
  return /[\u0980-\u09FF]/.test(text) ? "bn" : "en";
}

export function wordPhonemes(word: string, lang: PhonemeLang): string[] {
  return lang === "bn" ? bengaliWordPhonemes(word) : englishWordPhonemes(word);
}

/** Phonemes for a whole text, with "sil" cues at sentence punctuation. */
export function textPhonemes(
  text: string,
  lang: PhonemeLang = detectLang(text),
): { phoneme: string; word?: string }[] {
  const out: { phoneme: string; word?: string }[] = [];
  const tokens = text.match(/[\u0980-\u09FF]+|[A-Za-z']+|[.!?।,;:]/g) ?? [];
  for (const token of tokens) {
    if (/^[.!?।,;:]$/.test(token)) {
      out.push({ phoneme: "sil" });
      continue;
    }
    for (const phoneme of wordPhonemes(token, lang)) {
      out.push({ phoneme, word: token });
    }
  }
  // Collapse repeated/leading/trailing silence into single pauses, keep one
  // trailing pause so the mouth settles shut at the end of the utterance.
  const collapsed: typeof out = [];
  for (const item of out) {
    if (
      item.phoneme === "sil" &&
      collapsed[collapsed.length - 1]?.phoneme === "sil"
    )
      continue;
    collapsed.push(item);
  }
  while (collapsed[0]?.phoneme === "sil") collapsed.shift();
  if (collapsed.length && collapsed[collapsed.length - 1]?.phoneme !== "sil") {
    collapsed.push({ phoneme: "sil" });
  }
  return collapsed;
}

// ---------------------------------------------------------------------------
// Timeline construction
// ---------------------------------------------------------------------------

function makeCue(
  phoneme: string,
  tMs: number,
  durMs: number,
  word?: string,
): PhonemeCue {
  const { viseme, weight, bilabial } = phonemeViseme(phoneme);
  return { tMs, durMs, phoneme, viseme, weight, bilabial, word };
}

export function buildPhonemeTimeline(
  options: BuildTimelineOptions,
): PhonemeTimeline {
  const lang = options.lang ?? detectLang(options.text);
  let cues: PhonemeCue[];
  let timingSource: PhonemeTimeline["timingSource"];

  if (options.wordTimings?.length) {
    timingSource = "word-timings";
    cues = [];
    const sorted = [...options.wordTimings].sort(
      (a, b) => a.startMs - b.startMs,
    );
    let cursor = 0;
    for (const wt of sorted) {
      if (wt.startMs > cursor + 30) {
        cues.push(makeCue("sil", cursor, wt.startMs - cursor));
      }
      const phonemes = wordPhonemes(wt.word, lang);
      const weights = phonemes.map(nominalMs);
      const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
      const span = Math.max(1, wt.endMs - wt.startMs);
      let t = wt.startMs;
      phonemes.forEach((phoneme, idx) => {
        const dur = (span * (weights[idx] ?? 65)) / totalWeight;
        cues.push(makeCue(phoneme, t, dur, wt.word));
        t += dur;
      });
      cursor = Math.max(cursor, wt.endMs);
    }
    cues.push(makeCue("sil", cursor, 420));
  } else {
    const items = textPhonemes(options.text, lang);
    const weights = items.map((item) => nominalMs(item.phoneme));
    const nominalTotal = weights.reduce((a, b) => a + b, 0);
    const target =
      options.durationMs && options.durationMs > 0
        ? options.durationMs
        : nominalTotal;
    timingSource = options.durationMs
      ? "duration-scaled"
      : "estimated-duration";
    const scale = nominalTotal > 0 ? target / nominalTotal : 1;
    cues = [];
    let t = 0;
    items.forEach((item, idx) => {
      const dur = (weights[idx] ?? 65) * scale;
      cues.push(makeCue(item.phoneme, t, dur, item.word));
      t += dur;
    });
  }

  const durationMs = cues.reduce((max, c) => Math.max(max, c.tMs + c.durMs), 0);
  return {
    cues,
    visemeCues: cues.map((c) => ({
      tMs: c.tMs,
      viseme: c.viseme,
      weight: c.weight,
    })),
    durationMs,
    lang,
    timingSource,
    text: options.text,
  };
}

// ---------------------------------------------------------------------------
// Mouth driving: timeline sample + envelope fallback blend
// ---------------------------------------------------------------------------

/**
 * Sample the phoneme timeline at `tMs` with coarticulation blending.
 * Bilabial and silence cues are protected: blending into a closure starts
 * early enough that the lips are shut at the cue start, and blending out
 * of a closure waits until its last 15ms, so the closure centre is fully
 * shut. Returns null outside the timeline so the caller can fall back.
 */
export function samplePhonemeTimeline(
  cues: readonly PhonemeCue[],
  tMs: number,
): MouthShape | null {
  if (!cues.length) return null;
  const first = cues[0];
  const last = cues[cues.length - 1];
  if (!first || !last) return null;
  if (tMs < first.tMs - 60 || tMs > last.tMs + last.durMs) return null;
  if (tMs < first.tMs)
    return liftOpening(visemeShape(first.viseme, first.weight));

  let idx = cues.findIndex((c) => tMs < c.tMs + c.durMs);
  if (idx === -1) idx = cues.length - 1;
  const current = cues[idx];
  if (!current) return null;
  const shape = visemeShape(current.viseme, current.weight);
  const next = cues[idx + 1];
  if (!next) return liftOpening(shape);

  const msToNext = next.tMs - tMs;
  const nextIsClosure = next.bilabial || next.phoneme === "sil";
  const currentIsClosure = current.bilabial || current.phoneme === "sil";
  // Close early into a closure; leave a closure late; otherwise blend 50ms.
  const blendMs = nextIsClosure ? 55 : currentIsClosure ? 15 : 50;
  if (msToNext >= blendMs) return liftOpening(shape);
  const k = clamp01(1 - msToNext / blendMs);
  const smoothK = k * k * (3 - 2 * k);
  return liftOpening(
    lerpShape(shape, visemeShape(next.viseme, next.weight), smoothK),
  );
}

/**
 * Perceptual opening lift: canonical viseme openings compress loud but
 * narrow phonemes (/i/, /u/, consonants) far below their audio energy, so
 * mouth opening tracks loudness poorly. open^0.7 lifts mid openings while
 * leaving closure (0) and full open (1) untouched.
 */
function liftOpening(shape: MouthShape): MouthShape {
  return { ...shape, open: clamp01(shape.open ** 0.7) };
}

export interface DriveMouthOptions {
  /** Timeline weight vs envelope for opening, 0..1. Default 0.3: the
   * timeline leads shape/closure, the envelope leads amplitude. */
  timelineWeight?: number;
}

/**
 * One mouth shape from whatever the caller has: a phoneme timeline, a live
 * audio-envelope shape (from `stepLipSync`), or both. Closure cues win over
 * the envelope; otherwise the timeline leads shape (wide/round/viseme) and the
 * envelope leads opening amplitude. With neither, the mouth rests closed. This replaces
 * the no-audio sine fallback: no timeline and no audio means no fake speech.
 */
export function driveMouth(
  timeline: PhonemeTimeline | readonly PhonemeCue[] | null,
  tMs: number,
  envelope: MouthShape | null,
  options: DriveMouthOptions = {},
): MouthShape {
  const cues = timeline
    ? Array.isArray(timeline)
      ? timeline
      : (timeline as PhonemeTimeline).cues
    : null;
  const fromTimeline = cues ? samplePhonemeTimeline(cues, tMs) : null;
  if (!fromTimeline) return envelope ?? MOUTH_CLOSED;
  if (!envelope) return fromTimeline;
  if (fromTimeline.viseme === "closed") {
    // Bilabial/silence closure: envelope may not pry the lips open.
    return {
      ...fromTimeline,
      open: Math.min(fromTimeline.open, envelope.open * 0.1),
    };
  }
  const w = clamp01(options.timelineWeight ?? 0.3);
  return {
    open: clamp01(fromTimeline.open * w + envelope.open * (1 - w)),
    wide: clamp01(fromTimeline.wide * 0.75 + envelope.wide * 0.25),
    round: clamp01(fromTimeline.round * 0.75 + envelope.round * 0.25),
    viseme: fromTimeline.viseme,
  };
}

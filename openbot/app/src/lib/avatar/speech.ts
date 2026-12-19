/**
 * Phoneme caller: turns "the Bot is saying this text" into the timeline
 * the speaking mesh drives its mouth from (Unit B's `buildPhonemeTimeline`,
 * finally fed).
 *
 * Honesty about the live source: there is no TTS speak() path in this app
 * and no duration/word-mark feed. The voice call is a realtime provider
 * stream; the only text is the reply transcript, arriving as deltas
 * (`response.output_audio_transcript.delta`) roughly alongside the audio,
 * with unknown lead/lag. So the live caller anchors the timeline at the
 * moment speaking starts, builds it from the reply text so far with
 * estimated (nominal phoneme) duration, and lets the live audio envelope
 * lead amplitude in `driveMouth` while the timeline leads shape and
 * bilabial closure. `timingSource` says exactly that; nothing here claims
 * word-accurate sync. A future TTS path that knows its text + duration
 * (or word marks) passes them through `AvatarSpeech` unchanged and gets
 * `duration-scaled` / `word-timings` instead.
 */
import { useEffect, useRef, useState } from "react";
import {
  buildPhonemeTimeline,
  type PhonemeTimeline,
  type WordTiming,
} from "./phoneme-timeline";

/** What a caller knows about an utterance being spoken right now. */
export interface AvatarSpeech {
  /** The text being spoken (full, or so-far for a streaming transcript). */
  text: string;
  /** performance.now() epoch the utterance audio started. */
  startedAt: number;
  /** Total duration when a TTS knows it; absent = estimated. */
  durationMs?: number;
  /** Per-word timings when a TTS/alignment provides them. Wins. */
  wordTimings?: readonly WordTiming[];
  /** Where the text came from, for labelling. Never upgraded silently. */
  source: "tts" | "reply-transcript";
}

export interface SpeechTimeline {
  timeline: PhonemeTimeline;
  startedAt: number;
  source: AvatarSpeech["source"];
}

/** Build the timeline for an utterance, or null when there is no text. */
export function speechTimeline(
  speech: AvatarSpeech | null | undefined,
): SpeechTimeline | null {
  if (!speech?.text.trim()) return null;
  return {
    timeline: buildPhonemeTimeline({
      text: speech.text,
      durationMs: speech.durationMs,
      wordTimings: speech.wordTimings,
    }),
    startedAt: speech.startedAt,
    source: speech.source,
  };
}

/**
 * Live voice-call caller: reply transcript + speaking flag in, anchored
 * `AvatarSpeech` out. The anchor is set when speaking flips on and held
 * while the reply grows (nominal-duration cues only append, so earlier
 * phonemes never retime). Speaking off, or a reply reset (new response:
 * text no longer extends the old), clears it, so a stale timeline can
 * never drive the next utterance.
 */
export function useReplySpeech(
  reply: string,
  speaking: boolean,
): AvatarSpeech | null {
  const [speech, setSpeech] = useState<AvatarSpeech | null>(null);
  const anchor = useRef<{ startedAt: number; text: string } | null>(null);

  useEffect(() => {
    if (!speaking) {
      anchor.current = null;
      setSpeech((prev) => (prev === null ? prev : null));
      return;
    }
    const current = anchor.current;
    if (!current || !reply.startsWith(current.text)) {
      // New utterance (or a reset reply): re-anchor at now. Text already
      // present at flip-on was spoken before we could anchor, so the
      // timeline starts from the flip, not from a guessed past.
      anchor.current = { startedAt: performance.now(), text: reply };
    } else {
      current.text = reply;
    }
    const startedAt = anchor.current?.startedAt ?? performance.now();
    setSpeech((prev) =>
      prev && prev.text === reply && prev.startedAt === startedAt
        ? prev
        : { text: reply, startedAt, source: "reply-transcript" },
    );
  }, [reply, speaking]);

  return speaking ? speech : null;
}

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
} from "@testing-library/react";
import { PhotorealAvatar } from "@/components/agents/living-avatar";
import {
  AVATAR_CLIPS,
  type ClipManifestEntry,
  CROSSFADE_MS,
  clipForState,
  clipManifestProblems,
  frameCornersOpaque,
  initialLayerStack,
  settleLayerStack,
  supportsAlphaVideo,
  transitionLayerStack,
} from "@/lib/avatar/clips";
import { driveMouth } from "@/lib/avatar/phoneme-timeline";
import { speechTimeline, useReplySpeech } from "@/lib/avatar/speech";

/**
 * v1 integration: alpha clips for non-speaking states with ~200ms
 * crossfade, live mesh + phoneme timeline for speaking, poster/static
 * fallbacks. Should-fails: an opaque clip manifest, an opaque decoded
 * frame, a missing clip, Safari claiming WebM support, and a phoneme
 * path that does not shut the lips on bilabials must all be caught.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => cleanup());
afterAll(() => GlobalRegistrator.unregister());

const CLIP_STATES = [
  "idle",
  "listening",
  "thinking",
  "happy",
  "concerned",
  "approval",
  "interrupted",
] as const;

function manifestClips(): Record<string, ClipManifestEntry> {
  const manifest = JSON.parse(
    readFileSync(
      join(import.meta.dir, "..", "public", "avatar-clips", "manifest.json"),
      "utf8",
    ),
  ) as { clips: Record<string, ClipManifestEntry> };
  return manifest.clips;
}

describe("clip registry + alpha proof gate", () => {
  test("every non-speaking state has a clip; speaking is live mesh, never a clip", () => {
    for (const state of CLIP_STATES) {
      const clip = clipForState(state);
      expect(clip?.state).toBe(state);
      expect(clip?.src).toBe(`/avatar-clips/${state}.webm`);
      expect(clip?.poster).toBe(`/avatar-clips/${state}-poster.webp`);
    }
    expect(clipForState("speaking")).toBeNull();
    expect(clipForState("done")?.state).toBe("happy");
    expect(clipForState("finished")?.state).toBe("happy");
    expect(AVATAR_CLIPS.idle.loop).toBe(true);
    expect(AVATAR_CLIPS.happy.loop).toBe(false);
  });

  test("shipped manifest proves alpha for every clip and matches the registry", () => {
    expect(clipManifestProblems(manifestClips())).toEqual([]);
  });

  test("should-fail: an opaque clip in the manifest is rejected", () => {
    const clips = manifestClips();
    const idle = clips.idle as ClipManifestEntry;
    clips.idle = {
      ...idle,
      alpha_min: 255,
      transparent_pct: 0,
      corner_alpha: [255, 255, 255, 255],
      alpha_proof_pass: false,
    };
    const problems = clipManifestProblems(clips);
    expect(problems.length).toBeGreaterThanOrEqual(4);
    expect(problems.join(" ")).toContain("idle");
  });

  test("should-fail: a missing clip in the manifest is rejected", () => {
    const clips = manifestClips();
    delete clips.thinking;
    expect(clipManifestProblems(clips)).toContain(
      "thinking: missing from manifest",
    );
  });

  test("alpha-video support: Chrome/Firefox yes, Safari gated to poster even if it claims WebM", () => {
    const chrome =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
    const safari =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const firefox =
      "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
    const probably = () => "probably";
    const never = () => "";
    expect(
      supportsAlphaVideo({ canPlayType: probably, userAgent: chrome }),
    ).toBe(true);
    expect(
      supportsAlphaVideo({ canPlayType: probably, userAgent: firefox }),
    ).toBe(true);
    // Safari drops VP9 alpha (opaque); canPlayType must not override the gate.
    expect(
      supportsAlphaVideo({ canPlayType: probably, userAgent: safari }),
    ).toBe(false);
    expect(supportsAlphaVideo({ canPlayType: never, userAgent: chrome })).toBe(
      false,
    );
  });

  test("runtime opaque-frame probe: transparent corners pass, opaque corners rejected", () => {
    const frame = (cornerAlpha: number) => {
      const data = new Uint8ClampedArray(4 * 4 * 4);
      for (let i = 0; i < 16; i++) data[i * 4 + 3] = 255; // character body
      for (const idx of [0, 3, 12, 15]) data[idx * 4 + 3] = cornerAlpha;
      return data;
    };
    expect(frameCornersOpaque(frame(0), 4, 4)).toBe(false);
    // Downscaled torso-melt bleed at the bottom corners (~30) is not opaque.
    expect(frameCornersOpaque(frame(30), 4, 4)).toBe(false);
    expect(frameCornersOpaque(frame(255), 4, 4)).toBe(true);
  });
});

describe("crossfade layer machine", () => {
  const layer = (kind: "clip" | "mesh" | "poster", state: string) => ({
    key: "",
    kind,
    state,
    clip: clipForState(state),
  });

  test("state change crossfades: previous held under current, then settled", () => {
    expect(CROSSFADE_MS).toBe(200);
    let stack = initialLayerStack(layer("clip", "idle"));
    stack = transitionLayerStack(stack, layer("clip", "happy"));
    expect(stack.current.state).toBe("happy");
    expect(stack.previous?.state).toBe("idle");
    stack = settleLayerStack(stack);
    expect(stack.previous).toBeNull();
    expect(stack.current.state).toBe("happy");
  });

  test("speaking swaps clip for mesh and back; same state never restarts a clip", () => {
    let stack = initialLayerStack(layer("clip", "listening"));
    const same = transitionLayerStack(stack, layer("clip", "listening"));
    expect(same).toBe(stack);
    stack = transitionLayerStack(stack, layer("mesh", "speaking"));
    expect(stack.current.kind).toBe("mesh");
    expect(stack.previous?.kind).toBe("clip");
    stack = transitionLayerStack(
      settleLayerStack(stack),
      layer("clip", "interrupted"),
    );
    expect(stack.current.kind).toBe("clip");
    expect(stack.previous?.kind).toBe("mesh");
  });
});

describe("phoneme caller (speech.ts)", () => {
  test("no text, no timeline; duration and word timings label themselves", () => {
    expect(speechTimeline(null)).toBeNull();
    expect(
      speechTimeline({ text: "  ", startedAt: 0, source: "tts" }),
    ).toBeNull();
    const scaled = speechTimeline({
      text: "Hello mama",
      startedAt: 100,
      durationMs: 1200,
      source: "tts",
    });
    expect(scaled?.timeline.timingSource).toBe("duration-scaled");
    const marked = speechTimeline({
      text: "Hello mama",
      startedAt: 100,
      wordTimings: [
        { word: "Hello", startMs: 0, endMs: 500 },
        { word: "mama", startMs: 600, endMs: 1100 },
      ],
      source: "tts",
    });
    expect(marked?.timeline.timingSource).toBe("word-timings");
  });

  test("should-fail: phoneme path shut on bilabials even under a loud envelope (EN + BN)", () => {
    const loud = { open: 0.95, wide: 0.2, round: 0, viseme: "open" as const };
    for (const text of ["mama papa baby", "বাবা মামা পাপা"]) {
      const built = speechTimeline({
        text,
        startedAt: 0,
        source: "reply-transcript",
      });
      expect(built).not.toBeNull();
      const bilabials = built?.timeline.cues.filter((c) => c.bilabial) ?? [];
      expect(bilabials.length).toBeGreaterThan(2);
      for (const cue of bilabials) {
        const mouth = driveMouth(
          built?.timeline ?? null,
          cue.tMs + cue.durMs / 2,
          loud,
        );
        expect(mouth.open).toBeLessThan(0.08);
      }
    }
  });

  test("reply-speech hook anchors at speaking start, holds while text grows, clears after", () => {
    const { result, rerender } = renderHook(
      ({ reply, speaking }: { reply: string; speaking: boolean }) =>
        useReplySpeech(reply, speaking),
      { initialProps: { reply: "", speaking: false } },
    );
    expect(result.current).toBeNull();
    rerender({ reply: "Hello", speaking: true });
    const first = result.current;
    expect(first?.source).toBe("reply-transcript");
    expect(first?.text).toBe("Hello");
    rerender({ reply: "Hello mama", speaking: true });
    expect(result.current?.startedAt).toBe(first?.startedAt);
    expect(result.current?.text).toBe("Hello mama");
    rerender({ reply: "Hello mama", speaking: false });
    expect(result.current).toBeNull();
    // A reset reply is a new utterance: re-anchored, never the stale timeline.
    rerender({ reply: "Different answer", speaking: true });
    expect(result.current?.text).toBe("Different answer");
    expect(result.current?.startedAt).toBeGreaterThanOrEqual(
      first?.startedAt ?? 0,
    );
  });
});

describe("<PhotorealAvatar> integrated layers", () => {
  const root = (container: HTMLElement) =>
    container.querySelector("[data-photoreal-avatar]");

  function stubAlphaVideo(supported: boolean) {
    const proto = HTMLVideoElement.prototype as unknown as {
      canPlayType: (type: string) => string;
    };
    const original = proto.canPlayType;
    proto.canPlayType = () => (supported ? "probably" : "");
    return () => {
      proto.canPlayType = original;
    };
  }

  test("clip state renders a lazy alpha video with poster, preload none", () => {
    const restore = stubAlphaVideo(true);
    try {
      const { container } = render(<PhotorealAvatar size={208} state="idle" />);
      const video = container.querySelector("video");
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toBe("/avatar-clips/idle.webm");
      expect(video?.getAttribute("poster")).toBe(
        "/avatar-clips/idle-poster.webp",
      );
      expect(video?.getAttribute("preload")).toBe("none");
      expect(video?.muted).toBe(true);
      expect(video?.loop).toBe(true);
      expect(root(container)?.getAttribute("data-avatar-layer")).toBe("clip");
      expect(root(container)?.getAttribute("data-avatar-clip")).toBe("idle");
      expect(root(container)?.getAttribute("data-avatar-crossfade-ms")).toBe(
        "200",
      );
    } finally {
      restore();
    }
  });

  test("header-small clip state is the same transparent character, no disc", () => {
    const restore = stubAlphaVideo(true);
    try {
      const { container } = render(
        <PhotorealAvatar size={46} state="thinking" />,
      );
      expect(container.querySelector("video")).not.toBeNull();
      expect(root(container)?.getAttribute("data-avatar-presence")).toBe(
        "small",
      );
      for (const el of container.querySelectorAll("*")) {
        expect(String(el.className)).not.toMatch(
          /rounded-full|ring-|shadow|disc|orb/i,
        );
      }
    } finally {
      restore();
    }
  });

  test("should-fail: missing/failed clip falls back to its poster, labelled, no opaque video left", async () => {
    const restore = stubAlphaVideo(true);
    try {
      const { container } = render(
        <PhotorealAvatar size={208} state="happy" />,
      );
      const video = container.querySelector("video");
      expect(video).not.toBeNull();
      fireEvent.error(video as HTMLVideoElement);
      expect(root(container)?.getAttribute("data-avatar-layer")).toBe("poster");
      expect(root(container)?.getAttribute("data-avatar-fallback")).toBe(
        "clip-error-poster",
      );
      const poster = container.querySelector("[data-avatar-poster]");
      expect(poster?.getAttribute("src")).toBe(
        "/avatar-clips/happy-poster.webp",
      );
      // After the crossfade settles the failed video is gone entirely.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
      expect(container.querySelector("video")).toBeNull();
    } finally {
      restore();
    }
  });

  test("no alpha video (Safari path) renders the poster, never a video", () => {
    const restore = stubAlphaVideo(false);
    try {
      const { container } = render(
        <PhotorealAvatar size={208} state="concerned" />,
      );
      expect(container.querySelector("video")).toBeNull();
      expect(
        container.querySelector("[data-avatar-poster]")?.getAttribute("src"),
      ).toBe("/avatar-clips/concerned-poster.webp");
      expect(root(container)?.getAttribute("data-avatar-fallback")).toBe(
        "poster-no-alpha-video",
      );
    } finally {
      restore();
    }
  });

  test("state change crossfades two layers, then settles to one", async () => {
    const restore = stubAlphaVideo(false);
    try {
      const { container, rerender } = render(
        <PhotorealAvatar size={124} state="idle" />,
      );
      rerender(<PhotorealAvatar size={124} state="approval" />);
      const layers = container.querySelectorAll("[data-avatar-layer-kind]");
      expect(layers.length).toBe(2);
      expect(root(container)?.getAttribute("data-avatar-state")).toBe(
        "approval",
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
      expect(
        container.querySelectorAll("[data-avatar-layer-kind]").length,
      ).toBe(1);
    } finally {
      restore();
    }
  });

  test("speaking carries the phoneme timeline labels (reply transcript, estimated, BN)", () => {
    const { container } = render(
      <PhotorealAvatar
        size={208}
        speech={{
          text: "আমি বাংলা বলি, বাবা মামা",
          startedAt: performance.now(),
          source: "reply-transcript",
        }}
        state="speaking"
      />,
    );
    const el = root(container);
    expect(el?.getAttribute("data-phoneme-source")).toBe("reply-transcript");
    expect(el?.getAttribute("data-phoneme-timing")).toBe("estimated-duration");
    expect(el?.getAttribute("data-phoneme-lang")).toBe("bn");
    // Live mesh in a real browser; happy-dom has no 2d context, so the
    // labelled static cutout stands in there. Browser evidence proves mesh.
    expect(["mesh", "cutout"]).toContain(
      el?.getAttribute("data-avatar-layer") ?? "",
    );
    expect(container.querySelector("video")).toBeNull();
  });

  test("reduced motion is a static state poster: no video, no canvas", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      const { container } = render(
        <PhotorealAvatar size={208} state="listening" />,
      );
      expect(container.querySelector("video")).toBeNull();
      expect(container.querySelector("canvas")).toBeNull();
      expect(
        container.querySelector("[data-avatar-poster]")?.getAttribute("src"),
      ).toBe("/avatar-clips/listening-poster.webp");
      expect(root(container)?.getAttribute("data-avatar-fallback")).toBe(
        "reduced-motion-poster",
      );
      expect(root(container)?.hasAttribute("data-reduced-motion")).toBe(true);
    } finally {
      window.matchMedia = original;
    }
  });
});

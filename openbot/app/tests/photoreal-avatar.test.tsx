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
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  AbstractAvatar,
  type AvatarState,
  PhotorealAvatar,
} from "@/components/agents/abstract-avatar";
import { appConfig } from "@/lib/generated/application-config";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => cleanup());
afterAll(() => GlobalRegistrator.unregister());

const STATES: AvatarState[] = [
  "idle",
  "listening",
  "thinking",
  "speaking",
  "approval",
  "done",
  "finished",
  "happy",
  "concerned",
  "interrupted",
];
const FORBIDDEN = /rounded-full|taz-avatar|ring-|border|bg-|shadow|disc|orb/i;

describe("<PhotorealAvatar> transparent living character", () => {
  test("header size is a transparent canvas character, no disc/ring/plate", () => {
    const { container } = render(<PhotorealAvatar size={60} />);
    const root = container.querySelector("[data-photoreal-avatar]");
    expect(root?.getAttribute("data-avatar-state")).toBe("idle");
    expect(root?.getAttribute("data-avatar-presence")).toBe("small");
    expect((root as HTMLElement).style.width).toBe("60px");
    // Canvas in a real browser; happy-dom has no 2d context, so the static
    // cutout fallback renders there. Browser evidence proves the canvas path.
    expect(container.querySelector("canvas, img")).not.toBeNull();
    for (const el of container.querySelectorAll("*")) {
      expect(String(el.className)).not.toMatch(FORBIDDEN);
    }
  });

  test("large presence (voice/call) uses same component, bust framing", () => {
    const { container } = render(
      <PhotorealAvatar size={208} state="speaking" />,
    );
    const root = container.querySelector("[data-photoreal-avatar]");
    expect(root?.getAttribute("data-avatar-presence")).toBe("large");
    expect(container.querySelector("canvas, img")).not.toBeNull();
  });

  test("every state is carried on the wrapper", () => {
    for (const state of STATES) {
      const { container, unmount } = render(
        <PhotorealAvatar size={124} state={state} />,
      );
      expect(
        container
          .querySelector("[data-photoreal-avatar]")
          ?.getAttribute("data-avatar-state"),
      ).toBe(state);
      unmount();
    }
  });

  test("roster sizes and still render the static transparent cutout", () => {
    for (const size of [16, 24, 28, 32, 36]) {
      const { container, unmount } = render(<PhotorealAvatar size={size} />);
      expect(container.querySelector("canvas")).toBeNull();
      const img = container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.className).not.toMatch(/rounded/);
      unmount();
    }
    const { container } = render(<PhotorealAvatar size={208} still />);
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.querySelector("img")).not.toBeNull();
  });

  test("fallback is labelled and the torso melts at the bottom edge", () => {
    const { container } = render(<PhotorealAvatar size={208} still />);
    const root = container.querySelector("[data-photoreal-avatar]");
    expect(root?.getAttribute("data-avatar-fallback")).toBe("static-cutout");
    expect(root?.hasAttribute("data-avatar-torso-melt")).toBe(true);
    expect((root as HTMLElement).style.maskImage).toContain("linear-gradient");
    expect((root as HTMLElement).style.maskImage).toContain("transparent");
  });

  test("failed asset falls back to transparent nothing, never disc/orb", () => {
    const { container } = render(<PhotorealAvatar size={28} />);
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    const fallback = container.querySelector("[data-avatar-fallback]");
    expect(fallback).not.toBeNull();
    expect(fallback?.getAttribute("data-avatar-fallback")).toBe("asset-failed");
    expect(fallback?.className).not.toMatch(FORBIDDEN);
    expect(container.querySelector("img")).toBeNull();
  });

  test("pauses while the tab is hidden", () => {
    const { container } = render(<PhotorealAvatar size={60} />);
    const root = container.querySelector("[data-photoreal-avatar]");
    expect(root?.hasAttribute("data-paused")).toBe(false);
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    fireEvent(document, new Event("visibilitychange"));
    expect(root?.hasAttribute("data-paused")).toBe(true);
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });
    fireEvent(document, new Event("visibilitychange"));
    expect(root?.hasAttribute("data-paused")).toBe(false);
  });
});

describe("<AbstractAvatar> state pass-through", () => {
  test("tenant Bot wears the living character in the given state", () => {
    const { container } = render(
      <AbstractAvatar
        id={appConfig.brand.tenantId}
        name="Loy"
        size={208}
        state="interrupted"
      />,
    );
    expect(
      container
        .querySelector("[data-photoreal-avatar]")
        ?.getAttribute("data-avatar-state"),
    ).toBe("interrupted");
  });

  test("another Bot keeps its still orb, not the character", () => {
    const { container } = render(
      <AbstractAvatar id="some-other-bot" name="Other" size={80} />,
    );
    expect(container.querySelector("[data-photoreal-avatar]")).toBeNull();
  });
});

describe("transparent asset contract", () => {
  test("taz-character.webp is WebP with alpha, reasonable size", () => {
    const bytes = readFileSync(
      join(import.meta.dir, "..", "src", "assets", "taz-character.webp"),
    );
    expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(bytes.subarray(8, 12).toString("ascii")).toBe("WEBP");
    const head = bytes.subarray(0, 64).toString("latin1");
    const vp8xAlpha = head.includes("VP8X") && ((bytes[20] ?? 0) & 0x10) !== 0;
    expect(vp8xAlpha || head.includes("ALPH")).toBe(true);
    expect(bytes.length).toBeLessThan(220_000);
  });

  test("no disc/ring avatar CSS remains; renderer honours reduced motion + pause", () => {
    const css = readFileSync(
      join(import.meta.dir, "..", "src", "styles.css"),
      "utf8",
    );
    expect(css).not.toContain(".taz-avatar");
    const src = readFileSync(
      join(
        import.meta.dir,
        "..",
        "src",
        "components",
        "agents",
        "living-avatar.tsx",
      ),
      "utf8",
    );
    expect(src).toContain("prefers-reduced-motion");
    expect(src).toContain("IntersectionObserver");
    expect(src).toContain("visibilitychange");
    // One shared rAF loop page-wide, fallback mouth labelled, torso melt.
    expect(src).toContain("subscribeFrame");
    expect(src).toContain("fallback-oscillation");
    expect(src).toContain("destination-in");
    expect(src).not.toMatch(/rounded-full/);
  });
});

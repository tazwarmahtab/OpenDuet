import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { useDockSpace } from "@/components/shell/app-shell";
import { settleReactWork } from "./settle-react-work";

/**
 * The space kept for the Loy dock is the dock bar's real footprint (height plus its distance from
 * the foot of the screen), so at a large text size the dock does not cover Chat's composer.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

let barHeight = 64;
let resized: (() => void) | null = null;

function Column() {
  const column = useRef<HTMLDivElement>(null);
  useDockSpace(column);
  return (
    <div ref={column}>
      <div data-loy-dock-root="">
        <nav
          aria-label="Main"
          data-loy-dock-bar=""
          ref={(nav) => {
            if (nav)
              nav.getBoundingClientRect = () =>
                ({
                  height: barHeight,
                  // The bar sits 12px (plus any safe-area inset) off the foot.
                  top: window.innerHeight - barHeight - 12,
                }) as DOMRect;
          }}
        />
      </div>
    </div>
  );
}

test("the inset is the dock bar's footprint, and follows it as text grows", () => {
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback: () => void) {
      resized = callback;
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  try {
    barHeight = 64;
    const view = render(<Column />);
    const host = view.container.firstElementChild as HTMLElement;
    expect(host.style.getPropertyValue("--duet-tab-space")).toBe("76px");
    // The person's text size doubles: the bar is 128px tall.
    barHeight = 128;
    act(() => resized?.());
    expect(host.style.getPropertyValue("--duet-tab-space")).toBe("140px");
  } finally {
    globalThis.ResizeObserver = original;
  }
});

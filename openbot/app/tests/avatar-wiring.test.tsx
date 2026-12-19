import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import { AVATAR_POSES } from "@/components/agents/living-avatar";
import { voiceSheetAvatarState } from "@/components/channels/composer/voice-sheet";
import { voiceCallAvatarState } from "@/components/channels/voice-call-widget";
import {
  ChatPresenceProvider,
  CONCERN_MS,
  useChatOrb,
} from "@/components/shell/chat-presence";
import {
  failedForYou,
  finishedForYou,
} from "@/components/shell/finished-for-you";
import { ShellHeader } from "@/components/shell/header";
import type { ApprovalRequest } from "@/lib/approvals";
import { authKeys } from "@/lib/auth/queries";
import {
  emitAvatarReaction,
  reactionForApprovalDecision,
} from "@/lib/avatar-events";
import { settleReactWork } from "./settle-react-work";

/**
 * Unit C wiring: happy/concerned only from real events, voice/call errors
 * concerned (never idle), approval on the header beyond the menu, header
 * settings character with no disc, distinguishable state amplitudes.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function Probe({ approval = false }: { approval?: boolean }) {
  const { state } = useChatOrb(approval);
  return <output data-state={state} />;
}
const stateOf = (view: { container: HTMLElement }) =>
  view.container.querySelector("output")?.getAttribute("data-state");

describe("real-event reactions through the shell presence", () => {
  test("should-fail: no event, no happy — idle stays idle over time", () => {
    jest.useFakeTimers();
    const view = render(
      <ChatPresenceProvider>
        <Probe />
      </ChatPresenceProvider>,
    );
    expect(stateOf(view)).toBe("idle");
    act(() => jest.advanceTimersByTime(60_000));
    expect(stateOf(view)).toBe("idle");
  });

  test("an emitted happy (approval/task finish) plays, then settles back", () => {
    jest.useFakeTimers();
    const view = render(
      <ChatPresenceProvider>
        <Probe />
      </ChatPresenceProvider>,
    );
    act(() => emitAvatarReaction("happy"));
    expect(stateOf(view)).toBe("happy");
    act(() => jest.advanceTimersByTime(10_000));
    expect(stateOf(view)).toBe("idle");
  });

  test("an emitted concerned (real failure) plays, then settles back", () => {
    jest.useFakeTimers();
    const view = render(
      <ChatPresenceProvider>
        <Probe />
      </ChatPresenceProvider>,
    );
    act(() => emitAvatarReaction("concerned"));
    expect(stateOf(view)).toBe("concerned");
    act(() => jest.advanceTimersByTime(CONCERN_MS - 1));
    expect(stateOf(view)).toBe("concerned");
    act(() => jest.advanceTimersByTime(1));
    expect(stateOf(view)).toBe("idle");
  });

  test("approval waiting shows on the header presence, beyond the menu", () => {
    const view = render(
      <ChatPresenceProvider>
        <Probe approval />
      </ChatPresenceProvider>,
    );
    expect(stateOf(view)).toBe("approval");
  });

  test("approval decisions: allow earns happy, refuse is neutral", () => {
    expect(reactionForApprovalDecision("allow_once")).toBe("happy");
    expect(reactionForApprovalDecision("allow_always")).toBe("happy");
    expect(reactionForApprovalDecision("handled")).toBe("happy");
    expect(reactionForApprovalDecision("deny")).toBeNull();
  });
});

describe("voice and call error mapping", () => {
  test("voice-sheet error is concerned, not idle", () => {
    expect(voiceSheetAvatarState("error")).toBe("concerned");
    expect(voiceSheetAvatarState("recording")).toBe("listening");
    expect(voiceSheetAvatarState("transcribing")).toBe("thinking");
  });

  test("call error is concerned even with stale speaking/listening flags", () => {
    const base = {
      failed: false,
      interrupted: false,
      speaking: false,
      taskRunning: false,
      listening: false,
      muted: false,
    };
    expect(voiceCallAvatarState({ ...base, failed: true })).toBe("concerned");
    expect(
      voiceCallAvatarState({
        ...base,
        failed: true,
        speaking: true,
        listening: true,
      }),
    ).toBe("concerned");
    expect(voiceCallAvatarState({ ...base, speaking: true })).toBe("speaking");
    expect(voiceCallAvatarState({ ...base, listening: true })).toBe(
      "listening",
    );
    expect(voiceCallAvatarState(base)).toBe("idle");
  });
});

describe("approval completion outcomes", () => {
  const request = (more: Partial<ApprovalRequest>): ApprovalRequest => ({
    id: "r1",
    status: "completed",
    createdAt: "2026-12-15T00:00:00.000Z",
    action: {
      botId: "duet",
      toolRef: "gmail/GMAIL_REPLY_TO_THREAD",
      effect: "send",
      scope: "external:sam@example.com",
      threadId: "t1",
      args: {},
      target: null,
      policy: { behaviour: "ask", source: "default", reason: "It sends." },
    },
    decision: "allow_once",
    ...more,
  });

  test("allowed + completed clean = happy source; allowed + errored = concerned source", () => {
    expect(finishedForYou(request({}))).toBe(true);
    expect(failedForYou(request({}))).toBe(false);
    const errored = request({ result: { error: "Bounced." } });
    expect(finishedForYou(errored)).toBe(false);
    expect(failedForYou(errored)).toBe(true);
  });

  test("a refusal earns neither, even though it ends completed with an error", () => {
    const refused = request({
      decision: "deny",
      result: { error: "The person declined." },
    });
    expect(finishedForYou(refused)).toBe(false);
    expect(failedForYou(refused)).toBe(false);
  });
});

describe("state amplitudes are distinguishable", () => {
  const distance = (
    a: keyof typeof AVATAR_POSES,
    b: keyof typeof AVATAR_POSES,
  ) => {
    const pa = AVATAR_POSES[a];
    const pb = AVATAR_POSES[b];
    // Weight head rotation up: 0.01 rad is a visible tilt at call size.
    return (
      Math.abs(pa.headRot - pb.headRot) * 8 +
      Math.abs(pa.headX - pb.headX) * 4 +
      Math.abs(pa.headY - pb.headY) * 4 +
      Math.abs(pa.brow - pb.brow) +
      Math.abs(pa.browInner - pb.browInner) +
      Math.abs(pa.smile - pb.smile) +
      Math.abs(pa.cheek - pb.cheek) +
      Math.abs(pa.gazeX - pb.gazeX) * 0.5 +
      Math.abs(pa.gazeY - pb.gazeY) * 0.5 +
      Math.abs(pa.lift - pb.lift) * 0.5
    );
  };

  test("every headline pair differs by a visible margin", () => {
    const states = [
      "idle",
      "listening",
      "thinking",
      "speaking",
      "approval",
      "done",
      "happy",
      "concerned",
      "interrupted",
    ] as const;
    for (const a of states)
      for (const b of states)
        if (a < b) expect(distance(a, b)).toBeGreaterThan(0.35);
  });

  test("happy is the biggest smile, concerned the only inner-brow frown", () => {
    expect(AVATAR_POSES.happy.smile).toBe(1);
    expect(AVATAR_POSES.concerned.browInner).toBe(1);
    expect(AVATAR_POSES.concerned.smile).toBeLessThan(0);
    expect(AVATAR_POSES.thinking.gazeY).toBeLessThan(
      AVATAR_POSES.listening.gazeY,
    );
  });
});

test("header settings character has no glass disc; centre carries approval", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), {
    id: "u",
    email: "maya@example.com",
    name: "Maya",
    role: "user",
    onboarding: null,
  });
  client.setQueryData(["approvals"], {
    enabled: true,
    requests: [
      {
        id: "r1",
        status: "pending",
        createdAt: "2026-12-15T00:00:00.000Z",
        action: {
          botId: "duet",
          toolRef: "gmail/send",
          effect: "send",
          scope: "external:sam@example.com",
          threadId: "t1",
          args: {},
          target: null,
        },
      },
    ],
    rules: [],
    teamRules: [],
    questions: [],
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <ChatPresenceProvider>
          <ShellHeader floating menuOpen={false} onMenu={() => {}} />
        </ChatPresenceProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const settings = await view.findByRole("link", { name: "Your settings" });
  // Transparent character, no disc: no glass, no shadow plate on the link.
  expect(settings.className).not.toMatch(/duet-glass|shadow/);
  expect(settings.querySelector("[data-photoreal-avatar]")).not.toBeNull();
  const chat = await view.findByRole("link", { name: /chat$/ });
  expect(
    chat
      .querySelector("[data-avatar-state]")
      ?.getAttribute("data-avatar-state"),
  ).toBe("approval");
});

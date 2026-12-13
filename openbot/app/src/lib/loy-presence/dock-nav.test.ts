import { describe, expect, test } from "bun:test";
import {
  DOCK_FOOTPRINT,
  type DockSearchItem,
  type DockPresenceInputs,
  dockMoodFromApprovals,
  dockPresenceState,
  isCurrentDestination,
  readDockForm,
  searchDockItems,
  tabForPath,
} from "./dock-nav";

const REST: DockPresenceInputs = {
  orbState: "idle",
  pendingApprovalIds: [],
  pendingQuestions: 0,
  voice: { phase: "idle", listening: false, speaking: false },
};

describe("dockPresenceState: no event, no state", () => {
  test("at rest is idle, never a fabricated state", () => {
    expect(dockPresenceState(REST)).toBe("idle");
  });
  test("typing in Chat listens; a working turn thinks", () => {
    expect(dockPresenceState({ ...REST, orbState: "listening" })).toBe(
      "listening",
    );
    expect(dockPresenceState({ ...REST, orbState: "thinking" })).toBe(
      "thinking",
    );
  });
  test("voice speaking/listening come from the voice session only", () => {
    expect(
      dockPresenceState({
        ...REST,
        voice: { phase: "connected", listening: false, speaking: true },
      }),
    ).toBe("speaking");
    expect(
      dockPresenceState({
        ...REST,
        voice: { phase: "connected", listening: true, speaking: false },
      }),
    ).toBe("listening");
  });
  test("pending approvals wait on you, outranking thinking", () => {
    expect(
      dockPresenceState({
        ...REST,
        orbState: "thinking",
        pendingApprovalIds: ["a1"],
      }),
    ).toBe("approval");
    expect(dockPresenceState({ ...REST, pendingQuestions: 2 })).toBe(
      "approval",
    );
  });
  test("a live conversation outranks approval; an error outranks all", () => {
    expect(
      dockPresenceState({
        ...REST,
        pendingApprovalIds: ["a1"],
        voice: { phase: "connected", listening: false, speaking: true },
      }),
    ).toBe("speaking");
    expect(
      dockPresenceState({
        ...REST,
        pendingApprovalIds: ["a1"],
        voice: { phase: "error", listening: false, speaking: false },
      }),
    ).toBe("alert");
  });
  test("done/finished landings read as idle on the ring", () => {
    expect(dockPresenceState({ ...REST, orbState: "done" })).toBe("idle");
    expect(dockPresenceState({ ...REST, orbState: "finished" })).toBe("idle");
  });
});

describe("dockMoodFromApprovals folds through reduceDock", () => {
  test("real pending ids produce waiting-on-you with those ids kept", () => {
    const state = dockMoodFromApprovals(
      ["a1", "a2"],
      true,
      "2026-12-13T00:00:00Z",
    );
    expect(state.mood).toBe("waiting-on-you");
    expect(state.pendingApprovalIds).toEqual(["a1", "a2"]);
  });
  test("no approvals and no work is idle (should-fail for fake badges)", () => {
    expect(dockMoodFromApprovals([], false, "2026-12-13T00:00:00Z").mood).toBe(
      "idle",
    );
  });
});

describe("tabForPath / isCurrentDestination", () => {
  test("tabs keep their old meanings", () => {
    expect(tabForPath("/")).toBe("chat");
    expect(tabForPath("/channels/abc")).toBe("chat");
    expect(tabForPath("/channel/abc")).toBeNull();
    expect(tabForPath("/tasks")).toBe("tasks");
    expect(tabForPath("/tasks/t1")).toBe("tasks");
    expect(tabForPath("/tasks/questions/q1")).toBeNull();
    expect(tabForPath("/make/m1")).toBe("make");
    expect(tabForPath("/settings")).toBeNull();
  });
  test("current destination matches sub-pages, Chat stays exact", () => {
    expect(isCurrentDestination("/", "/")).toBe(true);
    expect(isCurrentDestination("/tasks", "/")).toBe(false);
    expect(isCurrentDestination("/bots/b1", "/bots")).toBe(true);
    expect(isCurrentDestination("/settings", "/settings/approvals")).toBe(
      false,
    );
    expect(
      isCurrentDestination("/settings/approvals", "/settings/approvals"),
    ).toBe(true);
  });
});

describe("dock form persistence", () => {
  test("only the exact stored avatar form collapses the dock", () => {
    expect(readDockForm({ getItem: () => "avatar" })).toBe("avatar");
    expect(readDockForm({ getItem: () => "bar" })).toBe("bar");
    expect(readDockForm({ getItem: () => null })).toBe("bar");
    expect(
      readDockForm({
        getItem: () => {
          throw new Error("denied");
        },
      }),
    ).toBe("bar");
  });
});

describe("searchDockItems", () => {
  const items: DockSearchItem[] = [
    {
      id: "1",
      kind: "destination" as const,
      label: "Tasks",
      detail: null,
      to: "/tasks",
    },
    {
      id: "2",
      kind: "channel" as const,
      label: "Solar leads",
      detail: "BFIDC follow-up",
      to: "/channels/$channelId",
      params: { channelId: "c1" },
    },
    {
      id: "3",
      kind: "task" as const,
      label: "Draft proposal",
      detail: null,
      to: "/tasks/$taskId",
      params: { taskId: "t1" },
    },
  ];
  test("empty query lists destinations only, no fake recents", () => {
    expect(searchDockItems(items, "  ").map((i) => i.id)).toEqual(["1"]);
  });
  test("matches label and detail, case-insensitively", () => {
    expect(searchDockItems(items, "bfidc").map((i) => i.id)).toEqual(["2"]);
    expect(searchDockItems(items, "DRAFT").map((i) => i.id)).toEqual(["3"]);
    expect(searchDockItems(items, "zzz")).toEqual([]);
  });
});

describe("footprint limits", () => {
  test("bar and panel stay inside the spec caps", () => {
    expect(DOCK_FOOTPRINT.barHeight).toBeLessThanOrEqual(64);
    expect(DOCK_FOOTPRINT.avatarOnlySize).toBeLessThanOrEqual(56);
    expect(DOCK_FOOTPRINT.maxWidth).toBeLessThanOrEqual(398);
    expect(DOCK_FOOTPRINT.panelMaxHeightVh).toBeLessThanOrEqual(70);
  });
});

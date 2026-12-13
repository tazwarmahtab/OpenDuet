import { describe, expect, test } from "bun:test";
import {
  connectivityOf,
  INITIAL_DOCK_STATE,
  isUnlocked,
  normalizePersonality,
  reduceDock,
  resolveProvider,
  spendUnlock,
  withinBudget,
  type CastMember,
  type ProviderDescriptor,
} from "./types";

const ollama: ProviderDescriptor = {
  id: "ollama-local",
  kind: "ollama",
  label: "Ollama (this machine)",
  localBaseUrl: "http://127.0.0.1:11434",
  models: ["llama3.1"],
  keyCustody: "none",
  reachability: "reachable",
  onDevice: true,
};
const hosted: ProviderDescriptor = {
  id: "loy-hosted",
  kind: "hosted-loy",
  label: "Loy hosted",
  models: ["default"],
  keyCustody: "server-vault",
  reachability: "reachable",
  onDevice: false,
};

describe("resolveProvider", () => {
  test("active reachable wins; unreachable falls to fallback", () => {
    expect(
      resolveProvider([ollama, hosted], {
        activeId: "ollama-local",
        fallbackIds: ["loy-hosted"],
        pinned: false,
      })?.id,
    ).toBe("ollama-local");
    const down = { ...ollama, reachability: "unreachable" as const };
    expect(
      resolveProvider([down, hosted], {
        activeId: "ollama-local",
        fallbackIds: ["loy-hosted"],
        pinned: false,
      })?.id,
    ).toBe("loy-hosted");
  });

  test("pinned unreachable returns null instead of silently switching", () => {
    const down = { ...ollama, reachability: "unreachable" as const };
    expect(
      resolveProvider([down, hosted], {
        activeId: "ollama-local",
        fallbackIds: ["loy-hosted"],
        pinned: true,
      }),
    ).toBeNull();
  });

  test("connectivity badge derives from onDevice, null is offline", () => {
    expect(connectivityOf(ollama)).toBe("on-device");
    expect(connectivityOf(hosted)).toBe("hosted");
    expect(connectivityOf(null)).toBe("offline");
  });
});

const eye: CastMember = {
  id: "loy-eye",
  kind: "loy-eye",
  displayName: "Loy",
  skins: [],
  consent: "not-applicable",
  unlock: { type: "always" },
};
const clone: CastMember = {
  id: "taz-clone",
  kind: "taz-clone",
  displayName: "Taz",
  skins: [{ id: "cream", label: "Cream sweater", outfitNote: "cream sweater, no accessories" }],
  consent: "recorded",
  unlock: { type: "owner-only" },
};
const guest: CastMember = {
  id: "guest-1",
  kind: "character",
  displayName: "Guest",
  skins: [],
  consent: "not-applicable",
  unlock: { type: "earn", currency: "loy-marks", cost: 100, earnHint: "finish tasks" },
};

describe("cast unlocks", () => {
  test("eye always; clone owner-only; earn needs unlock record", () => {
    const state = { balance: 150, unlockedIds: [] };
    expect(isUnlocked(eye, state, false)).toBe(true);
    expect(isUnlocked(clone, state, true)).toBe(true);
    expect(isUnlocked(clone, state, false)).toBe(false);
    expect(isUnlocked(guest, state, true)).toBe(false);
  });

  test("spendUnlock deducts once, refuses when short or not earnable", () => {
    const after = spendUnlock(guest, { balance: 150, unlockedIds: [] });
    expect(after).toEqual({ balance: 50, unlockedIds: ["guest-1"] });
    expect(spendUnlock(guest, { balance: 50, unlockedIds: [] })).toBeNull();
    expect(spendUnlock(clone, { balance: 9999, unlockedIds: [] })).toBeNull();
  });

  test("pending consent blocks even the owner", () => {
    const pending = { ...clone, consent: "pending" as const };
    expect(isUnlocked(pending, { balance: 0, unlockedIds: [] }, true)).toBe(false);
  });
});

describe("dock reducer", () => {
  test("approval outranks working and resolves back", () => {
    let s = reduceDock(INITIAL_DOCK_STATE, {
      type: "agent-working",
      agent: "claude-code",
      at: "2026-12-13T00:00:00Z",
    });
    expect(s.mood).toBe("working");
    s = reduceDock(s, {
      type: "approval-needed",
      agent: "claude-code",
      approvalId: "a1",
      at: "2026-12-13T00:00:01Z",
    });
    expect(s.mood).toBe("waiting-on-you");
    s = reduceDock(s, { type: "approval-resolved", approvalId: "a1", at: "2026-12-13T00:00:02Z" });
    expect(s.mood).toBe("working");
    s = reduceDock(s, { type: "agent-done", agent: "claude-code", at: "2026-12-13T00:00:03Z" });
    expect(s.mood).toBe("done");
    expect(s.activeAgents).toEqual([]);
  });
});

describe("personality + expression budget", () => {
  test("sliders clamp to 0..1 and default when absent", () => {
    const p = normalizePersonality({ directness: 2, verbosity: -1 });
    expect(p.directness).toBe(1);
    expect(p.verbosity).toBe(0);
    expect(p.challenge).toBeGreaterThan(0.5);
  });

  test("budget gate rejects over-latency measurement (must-fail case)", () => {
    const budget = {
      stage: "audio-driven" as const,
      maxAddedLatencyMs: 80,
      maxResidentMb: 300,
      minFps: 24,
    };
    expect(
      withinBudget(budget, { stage: "audio-driven", addedLatencyMs: 40, residentMb: 120, fps: 30 }),
    ).toBe(true);
    expect(
      withinBudget(budget, { stage: "audio-driven", addedLatencyMs: 400, residentMb: 120, fps: 30 }),
    ).toBe(false);
  });
});

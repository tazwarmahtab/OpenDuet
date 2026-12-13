/**
 * Loy presence scaffold (unit H, 2026-12-13).
 *
 * Pure types + pure helpers for the Unclaw-lessons plan in
 * ui-audit/H/UNCLAW-LESSONS.md. Deliberately disjoint: nothing in the app
 * imports this yet, it imports nothing from the app, and it performs no I/O.
 * Wiring (dock, provider switcher UI, CLI bridge) is a later, separately
 * approved unit. Key custody rule encoded here: a ProviderDescriptor never
 * carries a secret value, only where the secret lives.
 */

// ---------------------------------------------------------------- providers

export type ProviderKind =
  | "ollama" // local HTTP, default 127.0.0.1:11434
  | "lm-studio" // local HTTP, default 127.0.0.1:1234
  | "claude-code-cli" // detected binary, passthrough / headless
  | "codex-cli"
  | "gemini-cli"
  | "hosted-byok" // user key, held server-side only
  | "hosted-loy"; // Loy-hosted fallback

/** Where a credential lives. "none" = local/no-key. Never a raw value. */
export type KeyCustody = "none" | "os-keychain" | "server-vault" | "cli-own-login";

export type ProviderReachability = "unknown" | "reachable" | "unreachable" | "not-installed";

export interface ProviderDescriptor {
  id: string;
  kind: ProviderKind;
  label: string;
  /** Local base URL for ollama/lm-studio; undefined for CLI/hosted. */
  localBaseUrl?: string;
  models: string[];
  keyCustody: KeyCustody;
  reachability: ProviderReachability;
  /** True when inference stays on the user's machine (drives offline badge). */
  onDevice: boolean;
  lastProbedAt?: string; // ISO timestamp of last detection probe
}

export interface ProviderSelection {
  activeId: string | null;
  /** Ordered fallback ids tried when the active provider is unreachable. */
  fallbackIds: string[];
  /** User pinned this provider; never auto-switch away from a pin. */
  pinned: boolean;
}

/**
 * Pick the provider to actually use: active if reachable, else first
 * reachable fallback, else null (caller shows offline state, never guesses).
 * A pinned-but-unreachable provider returns null rather than silently
 * switching, so the UI can say so instead of changing brains mid-task.
 */
export function resolveProvider(
  providers: ProviderDescriptor[],
  selection: ProviderSelection,
): ProviderDescriptor | null {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const active = selection.activeId ? byId.get(selection.activeId) : undefined;
  if (active?.reachability === "reachable") return active;
  if (selection.pinned && active) return null;
  for (const id of selection.fallbackIds) {
    const candidate = byId.get(id);
    if (candidate?.reachability === "reachable") return candidate;
  }
  return null;
}

/** Offline badge state: on-device brain, hosted brain, or no brain. */
export type PresenceConnectivity = "on-device" | "hosted" | "offline";

export function connectivityOf(provider: ProviderDescriptor | null): PresenceConnectivity {
  if (!provider) return "offline";
  return provider.onDevice ? "on-device" : "hosted";
}

// --------------------------------------------------------------------- cast

export type CastMemberKind = "taz-clone" | "loy-eye" | "character";

export interface WardrobeSkin {
  id: string;
  label: string;
  /** e.g. "cream sweater, no accessories" — a favoured outfit, not a costume. */
  outfitNote: string;
  assetRef?: string; // poster/rig asset id once built
}

export interface CastMember {
  id: string;
  kind: CastMemberKind;
  displayName: string;
  skins: WardrobeSkin[];
  /**
   * Identity gate: a real person's likeness (taz-clone) requires recorded
   * consent from that person and is never unlockable by anyone else.
   * Fictional characters carry "not-applicable".
   */
  consent: "recorded" | "pending" | "not-applicable";
  unlock: UnlockRule;
}

export type UnlockRule =
  | { type: "always" }
  | { type: "earn"; currency: "loy-marks"; cost: number; earnHint: string }
  | { type: "owner-only" }; // taz-clone: not earnable, not purchasable

export interface UnlockState {
  balance: number; // loy-marks, earned by use, never bought (see plan §3)
  unlockedIds: string[];
}

export function isUnlocked(member: CastMember, state: UnlockState, isOwner: boolean): boolean {
  if (member.consent === "pending") return false;
  switch (member.unlock.type) {
    case "always":
      return true;
    case "owner-only":
      return isOwner && member.consent === "recorded";
    case "earn":
      return state.unlockedIds.includes(member.id);
  }
}

/** Pure purchase-with-earned-marks; returns null when not affordable/allowed. */
export function spendUnlock(
  member: CastMember,
  state: UnlockState,
): UnlockState | null {
  if (member.unlock.type !== "earn") return null;
  if (state.unlockedIds.includes(member.id)) return state;
  if (state.balance < member.unlock.cost) return null;
  return {
    balance: state.balance - member.unlock.cost,
    unlockedIds: [...state.unlockedIds, member.id],
  };
}

// ---------------------------------------------------------- presence events

/**
 * Events a coding-agent CLI (or the Loy server) can push to the dock.
 * The dock renders state; it never approves anything by itself — an
 * "approval-needed" event only surfaces the existing approval flow.
 */
export type PresenceEvent =
  | { type: "agent-started"; agent: string; taskLabel?: string; at: string }
  | { type: "agent-working"; agent: string; detail?: string; at: string }
  | { type: "agent-idle"; agent: string; at: string }
  | { type: "agent-done"; agent: string; summary?: string; at: string }
  | { type: "agent-error"; agent: string; message: string; at: string }
  | { type: "approval-needed"; agent: string; approvalId: string; at: string }
  | { type: "approval-resolved"; approvalId: string; at: string };

export type DockMood = "idle" | "working" | "waiting-on-you" | "done" | "error";

export interface DockState {
  mood: DockMood;
  activeAgents: string[];
  pendingApprovalIds: string[];
  lastEventAt?: string;
}

export const INITIAL_DOCK_STATE: DockState = {
  mood: "idle",
  activeAgents: [],
  pendingApprovalIds: [],
};

/** Reducer: approval-needed outranks working; error outranks done. */
export function reduceDock(state: DockState, event: PresenceEvent): DockState {
  const active = new Set(state.activeAgents);
  const pending = new Set(state.pendingApprovalIds);
  let mood: DockMood = state.mood;
  switch (event.type) {
    case "agent-started":
    case "agent-working":
      active.add(event.agent);
      mood = pending.size > 0 ? "waiting-on-you" : "working";
      break;
    case "agent-idle":
      active.delete(event.agent);
      mood = pending.size > 0 ? "waiting-on-you" : active.size > 0 ? "working" : "idle";
      break;
    case "agent-done":
      active.delete(event.agent);
      mood = pending.size > 0 ? "waiting-on-you" : active.size > 0 ? "working" : "done";
      break;
    case "agent-error":
      active.delete(event.agent);
      mood = "error";
      break;
    case "approval-needed":
      pending.add(event.approvalId);
      mood = "waiting-on-you";
      break;
    case "approval-resolved":
      pending.delete(event.approvalId);
      mood = pending.size > 0 ? "waiting-on-you" : active.size > 0 ? "working" : "idle";
      break;
  }
  return {
    mood,
    activeAgents: [...active],
    pendingApprovalIds: [...pending],
    lastEventAt: event.at,
  };
}

// -------------------------------------------------------------- personality

/** Onboarding sliders, each 0..1. Mapped to Loy traits in plan §6. */
export interface PersonalityProfile {
  directness: number; // gentle <-> blunt
  verbosity: number; // terse <-> expansive
  proactivity: number; // only when asked <-> surfaces unprompted
  humour: number; // dry/none <-> playful
  formality: number; // casual <-> formal
  challenge: number; // agreeable <-> pushes back with evidence
}

export const DEFAULT_PERSONALITY: PersonalityProfile = {
  directness: 0.8,
  verbosity: 0.35,
  proactivity: 0.4,
  humour: 0.3,
  formality: 0.4,
  challenge: 0.8,
};

const clamp01 = (n: number): number =>
  Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5;

export function normalizePersonality(
  partial: Partial<PersonalityProfile>,
): PersonalityProfile {
  return {
    directness: clamp01(partial.directness ?? DEFAULT_PERSONALITY.directness),
    verbosity: clamp01(partial.verbosity ?? DEFAULT_PERSONALITY.verbosity),
    proactivity: clamp01(partial.proactivity ?? DEFAULT_PERSONALITY.proactivity),
    humour: clamp01(partial.humour ?? DEFAULT_PERSONALITY.humour),
    formality: clamp01(partial.formality ?? DEFAULT_PERSONALITY.formality),
    challenge: clamp01(partial.challenge ?? DEFAULT_PERSONALITY.challenge),
  };
}

// --------------------------------------------------------------- expression

export type ExpressionStage =
  | "poster-motion" // stage 0: still poster + subtle motion (have)
  | "audio-driven" // stage 1: lip/expression from TTS audio features
  | "generative-face"; // stage 2: small mocap-trained face model

export interface ExpressionBudget {
  stage: ExpressionStage;
  /** Added latency budget for expression generation, ms per frame/chunk. */
  maxAddedLatencyMs: number;
  /** Resident memory budget for the expression engine, MB. */
  maxResidentMb: number;
  /** Minimum sustained frame rate the stage must hold on target hardware. */
  minFps: number;
}

export interface ExpressionMeasurement {
  stage: ExpressionStage;
  addedLatencyMs: number;
  residentMb: number;
  fps: number;
}

/** A stage ships only inside its budget; claims from others are not budgets. */
export function withinBudget(
  budget: ExpressionBudget,
  measured: ExpressionMeasurement,
): boolean {
  return (
    measured.stage === budget.stage &&
    measured.addedLatencyMs <= budget.maxAddedLatencyMs &&
    measured.residentMb <= budget.maxResidentMb &&
    measured.fps >= budget.minFps
  );
}

export interface ExpressionEngine {
  readonly stage: ExpressionStage;
  readonly budget: ExpressionBudget;
  /** Feed an audio chunk (stage >= 1) or a mood (stage 0); render is host-side. */
  pushAudio?(pcm: Float32Array, sampleRate: number): void;
  setMood?(mood: DockMood): void;
  dispose(): void;
}

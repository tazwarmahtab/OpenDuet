/**
 * Pure navigation + presence logic for the Loy glass dock (unit J, 2026-12-13).
 *
 * No I/O, no React: the dock component feeds real query/router/voice data in
 * and renders what these helpers decide, so every state below is traceable to
 * a real event (spec v1.1 §17.4: no event, no state). Approval mood is
 * derived through the unit-H `reduceDock` reducer fed with the real pending
 * approval ids from the approvals inbox, never a fabricated count.
 */
import {
  type DockState,
  INITIAL_DOCK_STATE,
  type PresenceEvent,
  reduceDock,
} from "./types";

/** The six ring states the dock can show. Each names its real source below. */
export type DockPresenceState =
  | "idle" // nothing reported: at rest
  | "listening" // voice session listening, or a draft being typed in Chat
  | "thinking" // Chat turn working (reported by Chat or the server)
  | "speaking" // voice session speaking
  | "approval" // >=1 pending approval/question waiting on the person
  | "alert"; // voice session error

export interface DockPresenceInputs {
  /** Mic-orb state Chat reports: idle | listening | thinking | done | finished. */
  orbState: string;
  /** Pending approval ids from the real approvals inbox. */
  pendingApprovalIds: readonly string[];
  /** Open questions waiting on the person (same inbox). */
  pendingQuestions: number;
  voice: {
    phase: "idle" | "connecting" | "connected" | "error";
    listening: boolean;
    speaking: boolean;
  };
}

/**
 * Fold the real pending approvals through the loy-presence reducer so the
 * dock mood and the scaffold agree on priority (approval outranks working).
 */
export function dockMoodFromApprovals(
  pendingApprovalIds: readonly string[],
  working: boolean,
  at: string,
): DockState {
  let state = INITIAL_DOCK_STATE;
  const events: PresenceEvent[] = pendingApprovalIds.map((approvalId) => ({
    type: "approval-needed",
    agent: "loy",
    approvalId,
    at,
  }));
  if (working) {
    events.push({ type: "agent-working", agent: "loy", at });
  }
  for (const event of events) state = reduceDock(state, event);
  return state;
}

/**
 * One ring state from the real inputs. Priority: alert (a failure the person
 * must see) > speaking > listening (a live conversation in progress) >
 * approval (waiting on the person) > thinking > idle. The approval badge
 * itself stays visible in every state, so approval is never hidden by a
 * higher-priority ring.
 */
export function dockPresenceState(
  inputs: DockPresenceInputs,
  at = "1970-01-01T00:00:00.000Z",
): DockPresenceState {
  if (inputs.voice.phase === "error") return "alert";
  if (inputs.voice.speaking) return "speaking";
  if (inputs.voice.listening || inputs.orbState === "listening") {
    return "listening";
  }
  const mood = dockMoodFromApprovals(
    inputs.pendingApprovalIds,
    inputs.orbState === "thinking",
    at,
  ).mood;
  if (mood === "waiting-on-you" || inputs.pendingQuestions > 0) {
    return "approval";
  }
  if (inputs.orbState === "thinking" || mood === "working") return "thinking";
  return "idle";
}

/** Human label for the ring state, for aria text and the expanded header. */
export const DOCK_STATE_LABEL: Record<DockPresenceState, string> = {
  idle: "Idle",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  approval: "Waiting on you",
  alert: "Needs attention",
};

/** Which primary tab a path belongs to, or null for a page over the app. */
export type ShellTab = "chat" | "tasks" | "make";

export function tabForPath(pathname: string): ShellTab | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return "chat";
  if (/^\/channels\/[^/]+$/.test(path)) return "chat";
  if (path === "/tasks" || /^\/tasks\/[^/]+$/.test(path)) return "tasks";
  if (path === "/make" || /^\/make\/[^/]+$/.test(path)) return "make";
  return null;
}

/**
 * Whether a dock destination is the current place. Chat is exact ("/" would
 * match everything) plus its channel conversations; every other destination
 * matches itself and its sub-pages, except Approval rules, which must not
 * light up for the rest of Settings.
 */
export function isCurrentDestination(pathname: string, to: string): boolean {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (to === "/") return tabForPath(path) === "chat";
  if (to === "/tasks") return tabForPath(path) === "tasks";
  if (to === "/make") return tabForPath(path) === "make";
  return path === to || path.startsWith(`${to}/`);
}

/** Dock footprint limits (spec v1.1 §17.4), in CSS pixels. */
export const DOCK_FOOTPRINT = {
  /** Compact bar height; the avatar-only form is a 56px disc. */
  barHeight: 64,
  avatarOnlySize: 56,
  /** Bar/panel width never exceeds this, nor the viewport minus margins. */
  maxWidth: 398,
  viewportMargin: 24,
  /** Expanded panel height cap: the smaller of these two. */
  panelMaxHeightPx: 560,
  panelMaxHeightVh: 70,
  /** Gap between the dock and the screen edge, before safe-area insets. */
  edgeGap: 12,
} as const;

/** Persisted per-device dock form. The expanded menu is never persisted. */
export type DockForm = "bar" | "avatar";
export const DOCK_FORM_STORAGE_KEY = "loy.dock.form";

export function readDockForm(storage: {
  getItem(key: string): string | null;
}): DockForm {
  try {
    return storage.getItem(DOCK_FORM_STORAGE_KEY) === "avatar"
      ? "avatar"
      : "bar";
  } catch {
    return "bar";
  }
}

/** One searchable thing in the dock search, already resolved to a route. */
export interface DockSearchItem {
  id: string;
  kind: "destination" | "channel" | "task" | "bot";
  label: string;
  detail: string | null;
  to: string;
  params?: Record<string, string>;
}

/**
 * Case-insensitive substring search over label + detail. An empty query
 * returns destinations only (the menu's own list), never a fake recents row.
 */
export function searchDockItems(
  items: readonly DockSearchItem[],
  query: string,
  limit = 24,
): DockSearchItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items.filter((item) => item.kind === "destination");
  return items
    .filter((item) =>
      `${item.label} ${item.detail ?? ""}`.toLowerCase().includes(needle),
    )
    .slice(0, limit);
}

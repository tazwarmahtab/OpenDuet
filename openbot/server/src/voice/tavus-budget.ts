import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Persistent budget guards for Tavus sessions (spec section 17.6).
 * The pre-existing in-memory limiter reset on every sandbox restart and
 * 10/hr x 900s could burn 150 billable minutes against a 25 free
 * minute/month tier. Here every guard reads and writes one durable
 * state document through a store abstraction, so caps, the rate window,
 * conversation ownership and idempotency all survive a restart.
 *
 * Accounting is reserve-then-refund: starting a session reserves its
 * full per-session cap against the monthly and daily budgets, ending it
 * refunds the unused remainder (elapsed seconds, minimum the provider's
 * 30s billing floor, stay charged). A crashed process therefore fails
 * closed (minutes stay reserved until the orphan reaper ends the call),
 * never open.
 *
 * Store implementations: FileBudgetStore (atomic tmp+rename, mode 0600;
 * the state holds conversation URLs, which are bearer links) and
 * MemoryBudgetStore (tests, and non-Tavus providers). A Postgres-backed
 * store can implement the same interface later; the interface is the
 * contract, the file is today's durable home.
 */

export type TavusSessionRecord = {
  conversationId: string;
  conversationUrl: string;
  /** Hashed actor identity; raw actor ids are never persisted here. */
  ownerHash: string;
  startedAt: number;
  capSeconds: number;
  endedAt?: number;
  chargedSeconds?: number;
  idempotencyKey?: string;
};

export type TavusBudgetState = {
  version: 1;
  /** UTC month key the monthly counter belongs to, e.g. 2026-12. */
  monthKey: string;
  monthReservedSeconds: number;
  dayKey: string;
  dayReservedSeconds: number;
  sessions: Record<string, TavusSessionRecord>;
  /** actorHash -> session-start timestamps (persistent rate window). */
  rateStarts: Record<string, number[]>;
  /** idempotencyKey -> conversationId, for safe create retries. */
  idempotency: Record<string, string>;
};

export interface BudgetStore {
  load(): Promise<TavusBudgetState>;
  save(state: TavusBudgetState): Promise<void>;
}

export function emptyBudgetState(now: number): TavusBudgetState {
  return {
    version: 1,
    monthKey: monthKeyOf(now),
    monthReservedSeconds: 0,
    dayKey: dayKeyOf(now),
    dayReservedSeconds: 0,
    sessions: {},
    rateStarts: {},
    idempotency: {},
  };
}

export function monthKeyOf(now: number): string {
  const date = new Date(now);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function dayKeyOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class MemoryBudgetStore implements BudgetStore {
  private state: TavusBudgetState | null = null;
  async load(): Promise<TavusBudgetState> {
    // Deep copy both ways: callers must not mutate stored state by
    // reference, or the restart-persistence tests would pass vacuously.
    return this.state
      ? (JSON.parse(JSON.stringify(this.state)) as TavusBudgetState)
      : emptyBudgetState(Date.now());
  }
  async save(state: TavusBudgetState): Promise<void> {
    this.state = JSON.parse(JSON.stringify(state)) as TavusBudgetState;
  }
}

export class FileBudgetStore implements BudgetStore {
  constructor(private readonly path: string) {}
  async load(): Promise<TavusBudgetState> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        (parsed as TavusBudgetState).version === 1
      ) {
        return parsed as TavusBudgetState;
      }
      // Corrupt or foreign state fails closed upstream: treat as empty
      // only for shape, but the caller re-derives counters from
      // sessions; a parse failure below throws instead.
      throw new Error("Unrecognised live-avatar budget state shape.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyBudgetState(Date.now());
      }
      throw error;
    }
  }
  async save(state: TavusBudgetState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

export type BudgetCaps = {
  monthlyMinuteCap: number;
  dailyMinuteCap: number;
  sessionCapSeconds: number;
};

/** Caps from env, clamped to the section 17.6 trial/prod envelope. */
export function tavusBudgetCaps(
  env: NodeJS.ProcessEnv = process.env,
): BudgetCaps {
  const monthly = clampInt(env.LOY_TAVUS_MONTHLY_MINUTE_CAP, 25, 1, 100_000);
  const daily = clampInt(env.LOY_TAVUS_DAILY_MINUTE_CAP, monthly, 1, 100_000);
  // 120s trial default, 300s hard ceiling (section 17.6); the old 900s
  // cap let one orphan eat 60% of the free month.
  const session = clampInt(env.LOY_TAVUS_SESSION_CAP_SECONDS, 120, 30, 300);
  return {
    monthlyMinuteCap: monthly,
    dailyMinuteCap: daily,
    sessionCapSeconds: session,
  };
}

function clampInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Roll month/day counters when the calendar moves; sessions persist. */
export function rollBudgetWindows(
  state: TavusBudgetState,
  now: number,
): TavusBudgetState {
  if (state.monthKey !== monthKeyOf(now)) {
    state.monthKey = monthKeyOf(now);
    state.monthReservedSeconds = 0;
  }
  if (state.dayKey !== dayKeyOf(now)) {
    state.dayKey = dayKeyOf(now);
    state.dayReservedSeconds = 0;
  }
  return state;
}

export type ReserveResult =
  | { ok: true; alert: boolean }
  | {
      ok: false;
      reason: "monthly_budget" | "daily_budget" | "concurrent_session";
    };

/**
 * Check-then-reserve one session cap. Mutates `state`; caller saves.
 * Concurrency is 1 active session per owner (section 17.6). `alert`
 * fires at 50% of the monthly cap (section 17.6 budget alert).
 */
export function reserveSession(
  state: TavusBudgetState,
  caps: BudgetCaps,
  ownerHash: string,
  now: number,
): ReserveResult {
  rollBudgetWindows(state, now);
  const active = Object.values(state.sessions).some(
    (session) =>
      session.ownerHash === ownerHash && session.endedAt === undefined,
  );
  if (active) return { ok: false, reason: "concurrent_session" };
  if (
    state.monthReservedSeconds + caps.sessionCapSeconds >
    caps.monthlyMinuteCap * 60
  ) {
    return { ok: false, reason: "monthly_budget" };
  }
  if (
    state.dayReservedSeconds + caps.sessionCapSeconds >
    caps.dailyMinuteCap * 60
  ) {
    return { ok: false, reason: "daily_budget" };
  }
  state.monthReservedSeconds += caps.sessionCapSeconds;
  state.dayReservedSeconds += caps.sessionCapSeconds;
  return {
    ok: true,
    alert: state.monthReservedSeconds >= caps.monthlyMinuteCap * 30,
  };
}

/** Give a reservation back (create failed upstream, or cleanup). */
export function releaseReservation(
  state: TavusBudgetState,
  caps: BudgetCaps,
  now: number,
): void {
  rollBudgetWindows(state, now);
  state.monthReservedSeconds = Math.max(
    0,
    state.monthReservedSeconds - caps.sessionCapSeconds,
  );
  state.dayReservedSeconds = Math.max(
    0,
    state.dayReservedSeconds - caps.sessionCapSeconds,
  );
}

const BILLING_FLOOR_SECONDS = 30;

/**
 * Mark a session ended and refund the unused reservation. Idempotent:
 * ending an already-ended session changes nothing, so end-call,
 * callback and reaper can race safely. Returns false when unknown.
 */
export function settleSession(
  state: TavusBudgetState,
  conversationId: string,
  now: number,
): boolean {
  const session = state.sessions[conversationId];
  if (!session) return false;
  if (session.endedAt !== undefined) return true;
  const elapsed = Math.max(0, Math.floor((now - session.startedAt) / 1000));
  const charged = Math.min(
    session.capSeconds,
    Math.max(BILLING_FLOOR_SECONDS, elapsed),
  );
  session.endedAt = now;
  session.chargedSeconds = charged;
  const refund = session.capSeconds - charged;
  // Refund only into the windows the reservation was taken from; a
  // session that straddles midnight/month-end keeps its charge there.
  if (state.monthKey === monthKeyOf(session.startedAt)) {
    state.monthReservedSeconds = Math.max(
      0,
      state.monthReservedSeconds - refund,
    );
  }
  if (state.dayKey === dayKeyOf(session.startedAt)) {
    state.dayReservedSeconds = Math.max(0, state.dayReservedSeconds - refund);
  }
  return true;
}

/** Sessions past cap + grace with no end recorded: orphan candidates. */
export function staleSessions(
  state: TavusBudgetState,
  now: number,
  graceMs = 60_000,
): TavusSessionRecord[] {
  return Object.values(state.sessions).filter(
    (session) =>
      session.endedAt === undefined &&
      now > session.startedAt + session.capSeconds * 1000 + graceMs,
  );
}

/**
 * Persistent sliding-window rate limit. Records the attempt and returns
 * retry-after seconds when over the cap, null when allowed. Mutates
 * `state`; caller saves. End-call never passes through here.
 */
export function checkPersistentRateLimit(
  state: TavusBudgetState,
  actorHash: string,
  limit: { max: number; windowMs: number },
  now: number,
): number | null {
  const cutoff = now - limit.windowMs;
  const recent = (state.rateStarts[actorHash] ?? []).filter(
    (started) => started > cutoff,
  );
  if (recent.length >= limit.max) {
    state.rateStarts[actorHash] = recent;
    const oldest = recent[0] ?? now;
    return Math.max(1, Math.ceil((oldest + limit.windowMs - now) / 1000));
  }
  recent.push(now);
  state.rateStarts[actorHash] = recent;
  // Prune fully-expired actors so the state file cannot grow unbounded.
  for (const [key, starts] of Object.entries(state.rateStarts)) {
    if (starts.every((started) => started <= cutoff)) {
      delete state.rateStarts[key];
    }
  }
  return null;
}

/** Drop ended sessions and idempotency keys older than the window. */
export function pruneBudgetState(
  state: TavusBudgetState,
  now: number,
  retainMs = 35 * 24 * 60 * 60_000,
): void {
  for (const [id, session] of Object.entries(state.sessions)) {
    if (session.endedAt !== undefined && now - session.endedAt > retainMs) {
      delete state.sessions[id];
      if (
        session.idempotencyKey &&
        state.idempotency[session.idempotencyKey] === id
      ) {
        delete state.idempotency[session.idempotencyKey];
      }
    }
  }
}

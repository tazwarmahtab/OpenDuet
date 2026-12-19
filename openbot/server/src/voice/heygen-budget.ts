import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Persistent credit ledger for HeyGen LiveAvatar sessions.
 *
 * Production LITE sessions bill 1 credit/minute, so a session reserves
 * ceil(durationSeconds / 60) credits against daily and monthly caps
 * BEFORE the token mint; stopping settles the reservation against the
 * measured credit delta (refund the unused part, charge any overage).
 * Sandbox sessions reserve 0 (zero-credit by provider contract) but are
 * still recorded: any measured credit delta in sandbox is a FAIL, and
 * spent > reserve in either mode latches `abortLatched`, which blocks
 * every new session until an operator clears the state file. The latch
 * and the counters live in one durable document so they survive a
 * restart; a crashed process fails closed (reservation stays charged),
 * never open.
 *
 * The state holds live session tokens (bearer credentials for the stop
 * call), so the file store writes atomically with mode 0600, mirroring
 * tavus-budget.ts. Tokens are cleared from the record once a session
 * stops or expires. Production requires the file store
 * (LOY_HEYGEN_STATE_FILE); sandbox may run on the memory store.
 *
 * Cross-instance safety: the global one-session slot is only as
 * strong as the ledger lock. The file store serialises whole
 * load-reserve-provider-settle critical sections across processes
 * with an exclusive lock file (`<state>.lock`, O_EXCL create) on a
 * local filesystem, so two server instances sharing one state file
 * cannot both mint: the second waits, then sees the active session
 * and is refused. Instances with different state files, or on
 * different hosts without a shared local filesystem, do NOT
 * coordinate and must not both serve production. The memory store
 * serialises only within its own process (shared injected instance
 * included); it is a single-instance store by construction.
 */

export type HeygenMode = "sandbox" | "production";

export type HeygenSessionRecord = {
  sessionId: string;
  /** Hashed actor identity; raw actor ids are never persisted here. */
  ownerHash: string;
  mode: HeygenMode;
  startedAt: number;
  durationSeconds: number;
  /** Credits reserved up front: ceil(duration/60) production, 0 sandbox. */
  reserveCredits: number;
  creditsBefore: number;
  /** Bearer for POST /v1/sessions/stop; server-only, cleared on settle. */
  sessionToken?: string;
  endedAt?: number;
  creditsAfter?: number;
  creditsSpent?: number;
  creditVerdict?: "PASS" | "FAIL";
  /** True when the record expired without a measured stop (orphan). */
  expired?: boolean;
};

export type HeygenBudgetState = {
  version: 1;
  /** UTC month key the monthly counter belongs to, e.g. 2026-12. */
  monthKey: string;
  monthReservedCredits: number;
  dayKey: string;
  dayReservedCredits: number;
  /** Spent exceeded reserve at some stop: no new sessions, ever, until
   * an operator inspects and clears the state file. */
  abortLatched: boolean;
  sessions: Record<string, HeygenSessionRecord>;
  /** actorHash -> session-start timestamps (persistent rate window). */
  rateStarts: Record<string, number[]>;
  /**
   * actorHash -> TTS attempt timestamps. Optional on disk so ledgers
   * written before TTS rate limiting moved into the ledger still load;
   * validation normalises a missing bucket to {}.
   */
  ttsRateStarts?: Record<string, number[]>;
};

export interface HeygenBudgetStore {
  load(): Promise<HeygenBudgetState>;
  save(state: HeygenBudgetState): Promise<void>;
  /**
   * Serialise a whole ledger critical section (load -> reserve ->
   * provider calls -> settle) against every other holder of the
   * same store: cross-process for the file store, in-process for
   * the memory store. Callers must not nest it. Throws
   * HeygenLedgerLockTimeoutError when the lock cannot be acquired
   * in time; callers fail closed with no provider call.
   */
  withLock<T>(fn: () => Promise<T>): Promise<T>;
}

export class HeygenLedgerLockTimeoutError extends Error {
  constructor() {
    super("HeyGen credit ledger lock timed out.");
    this.name = "HeygenLedgerLockTimeoutError";
  }
}

/**
 * The one session-id shape every path agrees on: the stop route's
 * pattern, plus explicit rejection of the prototype-polluting keys.
 * A provider session_id outside this shape is incomplete data, never
 * a ledger key: `sessions["__proto__"] = record` on a plain object
 * sets the prototype instead of an own property, so the record
 * would vanish from JSON, the active-session check would miss it,
 * and a second session could mint over a live billing one.
 */
const RESERVED_SESSION_IDS = new Set(["__proto__", "constructor", "prototype"]);
export function isValidHeygenSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
    !RESERVED_SESSION_IDS.has(value)
  );
}

/** Null-prototype map: even a reserved key is an inert own property. */
function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function toNullRecord<T>(value: Record<string, T>): Record<string, T> {
  const out = nullRecord<T>();
  for (const [key, entry] of Object.entries(value)) out[key] = entry;
  return out;
}

export function monthKeyOf(now: number): string {
  const date = new Date(now);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function dayKeyOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function emptyHeygenBudgetState(now: number): HeygenBudgetState {
  return {
    version: 1,
    monthKey: monthKeyOf(now),
    monthReservedCredits: 0,
    dayKey: dayKeyOf(now),
    dayReservedCredits: 0,
    abortLatched: false,
    sessions: nullRecord(),
    rateStarts: nullRecord(),
    ttsRateStarts: nullRecord(),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const STATE_KEYS = new Set([
  "version",
  "monthKey",
  "monthReservedCredits",
  "dayKey",
  "dayReservedCredits",
  "abortLatched",
  "sessions",
  "rateStarts",
  "ttsRateStarts",
]);

const SESSION_KEYS = new Set([
  "sessionId",
  "ownerHash",
  "mode",
  "startedAt",
  "durationSeconds",
  "reserveCredits",
  "creditsBefore",
  "sessionToken",
  "endedAt",
  "creditsAfter",
  "creditsSpent",
  "creditVerdict",
  "expired",
]);

function validRateBucket(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return Object.entries(value).every(
    ([key, starts]) =>
      isValidHeygenSessionId(key) &&
      Array.isArray(starts) &&
      starts.every((at) => isFiniteNonNegative(at)),
  );
}

function validSessionRecord(key: string, value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((field) => !SESSION_KEYS.has(field))) {
    return false;
  }
  if (value.sessionId !== key) return false;
  // Reserved keys (__proto__/constructor/prototype) and any id the
  // stop route would reject make the whole ledger malformed.
  if (!isValidHeygenSessionId(value.sessionId)) return false;
  if (
    typeof value.ownerHash !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.ownerHash)
  ) {
    return false;
  }
  if (value.mode !== "sandbox" && value.mode !== "production") return false;
  if (!isFiniteNonNegative(value.startedAt)) return false;
  if (
    !isFiniteNumber(value.durationSeconds) ||
    value.durationSeconds <= 0 ||
    value.durationSeconds > 3600
  ) {
    return false;
  }
  if (!isFiniteNonNegative(value.reserveCredits)) return false;
  if (!isFiniteNonNegative(value.creditsBefore)) return false;
  if (
    value.sessionToken !== undefined &&
    (typeof value.sessionToken !== "string" || !value.sessionToken)
  ) {
    return false;
  }
  if (
    value.endedAt !== undefined &&
    (!isFiniteNonNegative(value.endedAt) || value.endedAt < value.startedAt)
  ) {
    return false;
  }
  if (
    value.creditsAfter !== undefined &&
    !isFiniteNonNegative(value.creditsAfter)
  ) {
    return false;
  }
  if (value.creditsSpent !== undefined && !isFiniteNumber(value.creditsSpent)) {
    return false;
  }
  if (
    value.creditVerdict !== undefined &&
    value.creditVerdict !== "PASS" &&
    value.creditVerdict !== "FAIL"
  ) {
    return false;
  }
  if (value.expired !== undefined && typeof value.expired !== "boolean") {
    return false;
  }
  return true;
}

/**
 * Full-shape validation of a loaded ledger. Anything malformed throws
 * so callers fail closed: a counter that is a string, null, negative
 * or non-finite must never compare as "under cap" and let a reserve
 * through, and a sessions/rate bucket of the wrong shape must never
 * read as "no active session". A large-but-well-formed counter (e.g.
 * 999 reserved) is valid shape and is refused by the caps in
 * reserveHeygenSession, not here.
 */
export function validateHeygenBudgetState(value: unknown): HeygenBudgetState {
  if (!isPlainRecord(value)) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (Object.keys(value).some((field) => !STATE_KEYS.has(field))) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (value.version !== 1) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (
    typeof value.monthKey !== "string" ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.monthKey)
  ) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (
    typeof value.dayKey !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.dayKey) ||
    !Number.isFinite(Date.parse(`${value.dayKey}T00:00:00.000Z`)) ||
    dayKeyOf(Date.parse(`${value.dayKey}T00:00:00.000Z`)) !== value.dayKey
  ) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (!isFiniteNonNegative(value.monthReservedCredits)) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (!isFiniteNonNegative(value.dayReservedCredits)) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (typeof value.abortLatched !== "boolean") {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (!isPlainRecord(value.sessions)) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  for (const [id, session] of Object.entries(value.sessions)) {
    if (!validSessionRecord(id, session)) {
      throw new Error("Unrecognised HeyGen budget state shape.");
    }
  }
  if (!validRateBucket(value.rateStarts)) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  if (
    value.ttsRateStarts !== undefined &&
    !validRateBucket(value.ttsRateStarts)
  ) {
    throw new Error("Unrecognised HeyGen budget state shape.");
  }
  const state = value as unknown as HeygenBudgetState;
  state.ttsRateStarts ??= nullRecord();
  // Normalise every keyed map to null-prototype, whatever shape the
  // JSON/injected source had, so no later key assignment can ever
  // touch Object.prototype.
  state.sessions = toNullRecord(state.sessions);
  state.rateStarts = toNullRecord(state.rateStarts);
  state.ttsRateStarts = toNullRecord(state.ttsRateStarts);
  return state;
}

export class MemoryHeygenBudgetStore implements HeygenBudgetStore {
  private state: HeygenBudgetState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    // In-process only: a shared injected instance serialises its
    // holders, separate instances/processes do not coordinate.
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
  async load(): Promise<HeygenBudgetState> {
    // Deep copy both ways so callers cannot mutate stored state by
    // reference and persistence tests cannot pass vacuously.
    return this.state
      ? validateHeygenBudgetState(
          JSON.parse(JSON.stringify(this.state)) as unknown,
        )
      : emptyHeygenBudgetState(Date.now());
  }
  async save(state: HeygenBudgetState): Promise<void> {
    this.state = JSON.parse(JSON.stringify(state)) as HeygenBudgetState;
  }
}

export type HeygenFileLockOptions = {
  /** Max wait for another holder before failing closed. Must exceed
   * the longest critical section (orphan cleanup + credits + mint +
   * start + cleanup, each provider call timeout-bounded, ~48s). */
  lockTimeoutMs?: number;
  /** A lock older than this is presumed abandoned by a crashed
   * holder and may be stolen. Must exceed lockTimeoutMs and the
   * longest critical section, or a live holder could be stolen from. */
  lockStaleMs?: number;
  lockRetryMs?: number;
};

const DEFAULT_LOCK_TIMEOUT_MS = 90_000;
const DEFAULT_LOCK_STALE_MS = 120_000;
const DEFAULT_LOCK_RETRY_MS = 25;

export class FileHeygenBudgetStore implements HeygenBudgetStore {
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly lockRetryMs: number;
  constructor(
    private readonly path: string,
    options: HeygenFileLockOptions = {},
  ) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
  }

  /**
   * Exclusive lock file around the caller's whole critical section.
   * Acquisition is an O_EXCL create (`wx`) of `<state>.lock`
   * carrying a random owner token; contenders poll until
   * lockTimeoutMs, then throw HeygenLedgerLockTimeoutError so the
   * caller fails closed before any provider call. A lock whose
   * mtime is older than lockStaleMs is stolen (its holder crashed:
   * no live critical section runs that long, every provider call
   * inside is timeout-bounded), after re-checking inode+mtime so a
   * lock released and re-acquired in the race window is not the one
   * removed. Release unlinks only when the token still matches, so
   * a holder whose lock was stolen never deletes its successor's.
   * Local filesystem only: O_EXCL semantics on network filesystems
   * are not relied on.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock();
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    await mkdir(dirname(this.path), { recursive: true });
    const lockPath = `${this.path}.lock`;
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        const handle = await open(lockPath, "wx", 0o600);
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, token, at: Date.now() }),
          );
        } finally {
          await handle.close();
        }
        return async () => {
          try {
            const current = JSON.parse(await readFile(lockPath, "utf8")) as {
              token?: unknown;
            };
            if (current.token === token) await unlink(lockPath);
          } catch {
            // Already gone or replaced: nothing of ours to release.
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // Held by someone else: steal only a provably stale lock.
      try {
        const before = await stat(lockPath);
        if (Date.now() - before.mtimeMs > this.lockStaleMs) {
          const again = await stat(lockPath);
          if (
            again.ino === before.ino &&
            again.mtimeMs === before.mtimeMs &&
            Date.now() - again.mtimeMs > this.lockStaleMs
          ) {
            await unlink(lockPath).catch(() => undefined);
            continue;
          }
        }
      } catch {
        continue; // Vanished between create and stat: retry at once.
      }
      if (Date.now() >= deadline) throw new HeygenLedgerLockTimeoutError();
      await new Promise((resolve) => setTimeout(resolve, this.lockRetryMs));
    }
  }

  async load(): Promise<HeygenBudgetState> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      // Corrupt, foreign or malformed state throws: callers fail
      // closed rather than resetting the credit ledger to zero or
      // reading a malformed counter as under-cap.
      return validateHeygenBudgetState(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyHeygenBudgetState(Date.now());
      }
      throw error;
    }
  }
  async save(state: HeygenBudgetState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    // Unique tmp per save: same-process instances share a pid.
    const tmp = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

export type HeygenCreditCaps = {
  dailyCreditCap: number;
  monthlyCreditCap: number;
};

export const DEFAULT_DAILY_CREDIT_CAP = 5;
export const DEFAULT_MONTHLY_CREDIT_CAP = 9;

/**
 * Caps from env. A malformed (non-numeric, non-positive) cap returns
 * null so the caller fails closed instead of silently using a default
 * the operator did not intend.
 */
export function heygenCreditCaps(
  env: NodeJS.ProcessEnv = process.env,
): HeygenCreditCaps | null {
  const parse = (value: string | undefined, fallback: number) => {
    if (value === undefined || value.trim() === "") return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };
  const daily = parse(
    env.LOY_HEYGEN_DAILY_CREDIT_CAP,
    DEFAULT_DAILY_CREDIT_CAP,
  );
  const monthly = parse(
    env.LOY_HEYGEN_MONTHLY_CREDIT_CAP,
    DEFAULT_MONTHLY_CREDIT_CAP,
  );
  if (daily === null || monthly === null) return null;
  return { dailyCreditCap: daily, monthlyCreditCap: monthly };
}

/** LITE bills 1 credit/minute; sandbox is zero-credit by contract. */
export function reserveCreditsFor(
  mode: HeygenMode,
  durationSeconds: number,
): number {
  return mode === "sandbox" ? 0 : Math.ceil(durationSeconds / 60);
}

/** Roll month/day counters when the calendar moves; sessions persist. */
export function rollHeygenWindows(
  state: HeygenBudgetState,
  now: number,
): HeygenBudgetState {
  if (state.monthKey !== monthKeyOf(now)) {
    state.monthKey = monthKeyOf(now);
    state.monthReservedCredits = 0;
  }
  if (state.dayKey !== dayKeyOf(now)) {
    state.dayKey = dayKeyOf(now);
    state.dayReservedCredits = 0;
  }
  return state;
}

export type HeygenReserveResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "abort_latched"
        | "concurrent_session"
        | "daily_budget"
        | "monthly_budget";
    };

/**
 * Check-then-reserve. Mutates `state`; caller saves. Concurrency is 1
 * active session GLOBALLY, across all owners: settlement is a single
 * account-wide credit delta (creditsBefore -> creditsAfter), so two
 * overlapping sessions from different users would attribute each
 * other's spend. One active session keeps that delta unambiguous.
 * The reservation is charged to the counters immediately (before
 * mint), so a crash mid-mint fails closed.
 */
export function reserveHeygenSession(
  state: HeygenBudgetState,
  caps: HeygenCreditCaps,
  ownerHash: string,
  reserveCredits: number,
  now: number,
): HeygenReserveResult {
  rollHeygenWindows(state, now);
  if (state.abortLatched) return { ok: false, reason: "abort_latched" };
  void ownerHash;
  const active = Object.values(state.sessions).some(
    (session) => session.endedAt === undefined,
  );
  if (active) return { ok: false, reason: "concurrent_session" };
  if (state.dayReservedCredits + reserveCredits > caps.dailyCreditCap) {
    return { ok: false, reason: "daily_budget" };
  }
  if (state.monthReservedCredits + reserveCredits > caps.monthlyCreditCap) {
    return { ok: false, reason: "monthly_budget" };
  }
  state.dayReservedCredits += reserveCredits;
  state.monthReservedCredits += reserveCredits;
  return { ok: true };
}

/** Give a reservation back (mint/start failed before a session existed). */
export function releaseHeygenReservation(
  state: HeygenBudgetState,
  reserveCredits: number,
  now: number,
): void {
  rollHeygenWindows(state, now);
  state.dayReservedCredits = Math.max(
    0,
    state.dayReservedCredits - reserveCredits,
  );
  state.monthReservedCredits = Math.max(
    0,
    state.monthReservedCredits - reserveCredits,
  );
}

function roundCredits(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export type HeygenSettleResult = {
  creditsSpent: number;
  creditVerdict: "PASS" | "FAIL";
};

/**
 * Settle a stopped session against the measured credit delta. Sandbox:
 * any delta at all is FAIL (zero-credit contract broken). Production:
 * spent above the reserve is FAIL. Either FAIL latches the abort.
 * Counters are adjusted so they end up reflecting actual spend:
 * refund reserve-spent when under, charge the overage when over.
 * Idempotent for already-ended sessions. Mutates `state`; caller saves.
 */
export function settleHeygenSession(
  state: HeygenBudgetState,
  session: HeygenSessionRecord,
  creditsAfter: number,
  now: number,
): HeygenSettleResult {
  if (session.endedAt !== undefined && session.creditsSpent !== undefined) {
    return {
      creditsSpent: session.creditsSpent,
      creditVerdict: session.creditVerdict ?? "FAIL",
    };
  }
  const spent = roundCredits(session.creditsBefore - creditsAfter);
  const verdict: "PASS" | "FAIL" =
    session.mode === "sandbox"
      ? spent === 0
        ? "PASS"
        : "FAIL"
      : spent <= session.reserveCredits + 1e-9
        ? "PASS"
        : "FAIL";
  session.endedAt = now;
  session.creditsAfter = creditsAfter;
  session.creditsSpent = spent;
  session.creditVerdict = verdict;
  delete session.sessionToken;
  if (verdict === "FAIL") state.abortLatched = true;
  // Adjust only the windows the reservation was taken from; a session
  // straddling midnight/month-end keeps its charge there.
  const adjustment = roundCredits(Math.max(0, spent) - session.reserveCredits);
  if (state.monthKey === monthKeyOf(session.startedAt)) {
    state.monthReservedCredits = Math.max(
      0,
      roundCredits(state.monthReservedCredits + adjustment),
    );
  }
  if (state.dayKey === dayKeyOf(session.startedAt)) {
    state.dayReservedCredits = Math.max(
      0,
      roundCredits(state.dayReservedCredits + adjustment),
    );
  }
  return { creditsSpent: spent, creditVerdict: verdict };
}

/**
 * Expire orphan sessions: past duration + grace with no stop recorded
 * (tab close, crashed client). The reservation stays fully charged —
 * actual spend is unknown, so nothing is refunded — and the token is
 * dropped. Returns the expired records so the caller can best-effort
 * stop them upstream first if it still holds the tokens. Mutates
 * `state`; caller saves.
 */
export function expireOrphanHeygenSessions(
  state: HeygenBudgetState,
  now: number,
  graceMs = 60_000,
): HeygenSessionRecord[] {
  const expired: HeygenSessionRecord[] = [];
  for (const session of Object.values(state.sessions)) {
    if (
      session.endedAt === undefined &&
      now > session.startedAt + session.durationSeconds * 1000 + graceMs
    ) {
      session.endedAt = now;
      session.expired = true;
      delete session.sessionToken;
      expired.push(session);
    }
  }
  return expired;
}

/**
 * Persistent sliding-window rate limit. Records the attempt and returns
 * retry-after seconds when over the cap, null when allowed. Mutates
 * `state`; caller saves. Stop never passes through here: stopping
 * billing must never be throttled.
 */
export function checkHeygenRateLimit(
  state: HeygenBudgetState,
  actorHash: string,
  limit: { max: number; windowMs: number },
  now: number,
  bucket: "rateStarts" | "ttsRateStarts" = "rateStarts",
): number | null {
  state.ttsRateStarts ??= nullRecord();
  const startsByActor = state[bucket] as Record<string, number[]>;
  const cutoff = now - limit.windowMs;
  const recent = (startsByActor[actorHash] ?? []).filter(
    (started) => started > cutoff,
  );
  if (recent.length >= limit.max) {
    startsByActor[actorHash] = recent;
    const oldest = recent[0] ?? now;
    return Math.max(1, Math.ceil((oldest + limit.windowMs - now) / 1000));
  }
  recent.push(now);
  startsByActor[actorHash] = recent;
  for (const [key, starts] of Object.entries(startsByActor)) {
    if (starts.every((started) => started <= cutoff)) {
      delete startsByActor[key];
    }
  }
  return null;
}

/** Drop ended sessions older than the retain window. */
export function pruneHeygenBudgetState(
  state: HeygenBudgetState,
  now: number,
  retainMs = 35 * 24 * 60 * 60_000,
): void {
  for (const [id, session] of Object.entries(state.sessions)) {
    if (session.endedAt !== undefined && now - session.endedAt > retainMs) {
      delete state.sessions[id];
    }
  }
}

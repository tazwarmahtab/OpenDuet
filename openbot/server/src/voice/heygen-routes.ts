import { createHash, randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppVariables } from "../auth/guards";
import {
  checkHeygenRateLimit,
  expireOrphanHeygenSessions,
  FileHeygenBudgetStore,
  type HeygenBudgetState,
  type HeygenBudgetStore,
  HeygenLedgerLockTimeoutError,
  type HeygenMode,
  heygenCreditCaps,
  isValidHeygenSessionId,
  MemoryHeygenBudgetStore,
  pruneHeygenBudgetState,
  releaseHeygenReservation,
  reserveCreditsFor,
  reserveHeygenSession,
  settleHeygenSession,
  validateHeygenBudgetState,
} from "./heygen-budget";

/**
 * HeyGen LiveAvatar server integration (LITE mode, stock avatars only).
 *
 * Flags off by default: nothing here calls the provider until
 * HEYGEN_LIVEAVATAR_ENABLED=true and HEYGEN_API_KEY is set server-side.
 * The API key and the minted session_token never leave the server; the
 * browser receives only the LiveKit join material and the avatar event
 * websocket URL. Client request bodies can never choose the avatar,
 * mode, or duration: those come from server env only.
 *
 * Modes (HEYGEN_LIVEAVATAR_MODE, default sandbox):
 * - sandbox: is_sandbox=true against a stock sandbox avatar (default
 *   Wayne). Zero-credit by provider contract; any measured credit
 *   delta at stop is a FAIL and latches the abort in the ledger.
 * - production: is_sandbox=false against an operator-set stock
 *   green-screen avatar (HEYGEN_GREEN_AVATAR_ID, e.g. Pedro). Requires
 *   HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED=true AND the avatar id AND a
 *   persistent ledger file (LOY_HEYGEN_STATE_FILE); missing any one
 *   fails closed. Credits are reserved up front (1/minute LITE)
 *   against LOY_HEYGEN_DAILY_CREDIT_CAP (default 5) and
 *   LOY_HEYGEN_MONTHLY_CREDIT_CAP (default 9), and the live balance
 *   must cover the reserve before minting.
 *
 * Exactly one session may be active globally (any owner): credit
 * settlement is one account-wide balance delta, so overlapping
 * sessions would misattribute spend. A second start, whoever asks,
 * is 409 until the active session stops or expires as an orphan.
 * That slot is enforced cross-instance, not just in-process: every
 * ledger critical section (session start incl. provider calls,
 * stop settle, TTS rate check) runs under the store lock, which
 * for the file store is an exclusive lock file beside
 * LOY_HEYGEN_STATE_FILE, so two processes sharing one state file
 * serialise and the second start waits, then 409s. Separate state
 * files/hosts do not coordinate (see heygen-budget.ts); production
 * must share one state file on one local filesystem, or run a
 * single instance. Lock timeout fails closed (503, no mint).
 *
 * A provider session_id is validated against the stop route's
 * pattern and the reserved keys __proto__/constructor/prototype
 * are rejected: an invalid or duplicate id is incomplete start
 * data, handled by cleanup-or-retain under a synthetic orphan id,
 * never written to the ledger as-is. Ledger maps are
 * null-prototype as defence in depth.
 *
 * Orphan expiry assumes the provider ends a session at
 * max_session_duration: past duration + 60s grace the record is
 * expired (reserve stays charged), its retained token gets a
 * best-effort stop, and the slot frees even if that stop is
 * unconfirmed, on the stated assumption the provider has already
 * ended it. If that assumption is wrong, an unconfirmed orphan
 * could overlap the next session.
 *
 * Provider flow (verified against the harness evidence,
 * ui-audit/U/harness/server.py): credits GET /v1/users/credits
 * (X-API-KEY, credits_left is a numeric string), mint POST
 * /v1/sessions/token, start POST /v1/sessions/start (Bearer
 * session_token), stop POST /v1/sessions/stop (Bearer). Credits are
 * re-read after stop and the delta is the verdict. A minted token is
 * cleaned up (best-effort stop) whenever start fails or returns
 * incomplete data. No custom avatar upload exists here by design.
 *
 * POST /tts is a separate gate (LOY_TTS_ENABLED + LOY_TTS_API_KEY):
 * OpenAI-compatible POST {LOY_TTS_BASE_URL}/audio/speech with
 * response_format=pcm (24 kHz PCM16), returned base64 for the client
 * to stream into the avatar websocket. Flags off: 503, zero calls.
 * TTS is spend too, so it is additionally gated on the master
 * HEYGEN_LIVEAVATAR_ENABLED flag: LOY_TTS_* alone never enables it.
 * Its per-user rate window lives in the same ledger as sessions
 * (persistent when LOY_HEYGEN_STATE_FILE is set, in-memory for the
 * process otherwise) and fails closed when the ledger is unreadable
 * or unwritable.
 *
 * Stop is the exception to every gate: it needs neither the master
 * flag nor HEYGEN_API_KEY, because the ledger-held session bearer
 * alone authorises POST /v1/sessions/stop. Without an API key the
 * credits re-read is skipped (fail soft: stopped, spend unmeasured,
 * reserve stays charged) rather than refusing the stop.
 */

export const HEYGEN_DISCLOSURE =
  "I am Loy, an AI avatar using a stock avatar face. I am not Taz and not a real person; this face and voice are generated.";

const LIVEAVATAR_BASE = "https://api.liveavatar.com";
const SANDBOX_DEFAULT_AVATAR_ID = "dd73ea75-1218-4ef3-92ce-606d5f7fbc0a"; // Wayne
const KNOWN_AVATAR_LABELS: Record<string, string> = {
  "dd73ea75-1218-4ef3-92ce-606d5f7fbc0a": "Wayne (sandbox stock avatar)",
  "7001c332-8101-4e5a-b695-eac2a72d9568": "Pedro (green-screen stock avatar)",
};
const AVATAR_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DEFAULT_MAX_SESSION_DURATION = 60;
const MAX_SESSION_DURATION_CAP = 300;
const TIMEOUTS_MS = {
  credits: 8_000,
  mint: 12_000,
  start: 12_000,
  stop: 8_000,
  tts: 30_000,
} as const;
const MAX_TTS_TEXT_LENGTH = 500;
const MAX_TTS_AUDIO_BYTES = 8 * 1024 * 1024;
const DEFAULT_TTS_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_TTS_MODEL = "tts-1";
const DEFAULT_TTS_VOICE = "alloy";

/** Default per-user session-creation cap (sandbox and production). */
export const HEYGEN_SESSION_RATE_LIMIT = {
  max: 10,
  windowMs: 60 * 60_000,
} as const;

/** Default per-user TTS cap; sentence-chunked speech stays well under. */
export const HEYGEN_TTS_RATE_LIMIT = {
  max: 60,
  windowMs: 10 * 60_000,
} as const;

export type HeygenConfig = {
  enabled: boolean;
  configured: boolean;
  mode: HeygenMode;
  productionApproved: boolean;
  avatarLabel: string;
  /** Null when HEYGEN_MAX_SESSION_DURATION is malformed (fail closed). */
  maxSessionDuration: number | null;
  disclosure: string;
  /** Env var names still missing or malformed (names only, never values). */
  missing: string[];
  /** Resolved avatar id for minting; server-only, never serialised. */
  avatarId: string | null;
};

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  return Boolean(env[name]?.trim());
}

export function heygenConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { storeInjected?: boolean } = {},
): HeygenConfig {
  const enabled = env.HEYGEN_LIVEAVATAR_ENABLED === "true";
  const productionApproved =
    env.HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED === "true";
  const missing: string[] = [];
  if (!enabled) missing.push("HEYGEN_LIVEAVATAR_ENABLED");
  if (!present(env, "HEYGEN_API_KEY")) missing.push("HEYGEN_API_KEY");

  const rawMode = env.HEYGEN_LIVEAVATAR_MODE?.trim() || "sandbox";
  let mode: HeygenMode = "sandbox";
  if (rawMode === "sandbox" || rawMode === "production") {
    mode = rawMode;
  } else {
    // Unknown mode fails closed; it never silently becomes production,
    // and sandbox is not assumed either.
    missing.push("HEYGEN_LIVEAVATAR_MODE");
  }

  const rawDuration = env.HEYGEN_MAX_SESSION_DURATION?.trim();
  let maxSessionDuration: number | null = DEFAULT_MAX_SESSION_DURATION;
  if (rawDuration) {
    const parsed = Number(rawDuration);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      maxSessionDuration = null;
      missing.push("HEYGEN_MAX_SESSION_DURATION");
    } else {
      maxSessionDuration = Math.min(parsed, MAX_SESSION_DURATION_CAP);
    }
  }

  if (heygenCreditCaps(env) === null) {
    if (
      present(env, "LOY_HEYGEN_DAILY_CREDIT_CAP") &&
      !(Number(env.LOY_HEYGEN_DAILY_CREDIT_CAP) > 0)
    ) {
      missing.push("LOY_HEYGEN_DAILY_CREDIT_CAP");
    }
    if (
      present(env, "LOY_HEYGEN_MONTHLY_CREDIT_CAP") &&
      !(Number(env.LOY_HEYGEN_MONTHLY_CREDIT_CAP) > 0)
    ) {
      missing.push("LOY_HEYGEN_MONTHLY_CREDIT_CAP");
    }
  }

  let avatarId: string | null = null;
  if (mode === "production") {
    if (!productionApproved) {
      missing.push("HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED");
    }
    const greenId = env.HEYGEN_GREEN_AVATAR_ID?.trim() ?? "";
    if (!greenId || !AVATAR_ID_RE.test(greenId)) {
      missing.push("HEYGEN_GREEN_AVATAR_ID");
    } else {
      avatarId = greenId;
    }
    // Production spend must survive restarts: no ledger file, no mint.
    if (!present(env, "LOY_HEYGEN_STATE_FILE") && !options.storeInjected) {
      missing.push("LOY_HEYGEN_STATE_FILE");
    }
  } else {
    const sandboxId =
      env.HEYGEN_SANDBOX_AVATAR_ID?.trim() || SANDBOX_DEFAULT_AVATAR_ID;
    if (!AVATAR_ID_RE.test(sandboxId)) {
      missing.push("HEYGEN_SANDBOX_AVATAR_ID");
    } else {
      avatarId = sandboxId;
    }
  }

  const avatarLabel =
    (avatarId && KNOWN_AVATAR_LABELS[avatarId]) ||
    (mode === "production"
      ? "Green-screen stock avatar"
      : "Sandbox stock avatar");

  return {
    enabled,
    configured: missing.length === 0,
    mode,
    productionApproved,
    avatarLabel,
    maxSessionDuration,
    disclosure: HEYGEN_DISCLOSURE,
    missing,
    avatarId,
  };
}

/** Stable per-user handle; raw actor ids never reach the ledger. */
function hashedIdentity(actorId: string): string {
  return createHash("sha256").update(actorId).digest("hex").slice(0, 16);
}

type UpstreamResult =
  | { ok: true; status: number; data: Record<string, unknown> }
  | { ok: false; status: number };

/** JSON call to LiveAvatar. Errors are status-only: upstream bodies may
 * carry tokens and are never forwarded or logged here. */
async function liveAvatarCall(
  fetchImpl: typeof fetch,
  path: string,
  init: {
    method: "GET" | "POST";
    apiKey?: string;
    bearer?: string;
    body?: Record<string, unknown>;
    timeoutMs: number;
  },
): Promise<UpstreamResult> {
  let response: Response;
  try {
    response = await fetchImpl(`${LIVEAVATAR_BASE}${path}`, {
      method: init.method,
      headers: {
        "Content-Type": "application/json",
        ...(init.apiKey ? { "X-API-KEY": init.apiKey } : {}),
        ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs),
    });
  } catch {
    return { ok: false, status: 0 };
  }
  if (!response.ok) return { ok: false, status: response.status };
  const parsed = (await response.json().catch(() => null)) as unknown;
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, status: response.status };
  }
  return {
    ok: true,
    status: response.status,
    data: parsed as Record<string, unknown>,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

/** Provider payloads nest under data (sometimes data.data). */
function payloadOf(data: Record<string, unknown>): Record<string, unknown> {
  const inner = asRecord(data.data);
  if (!inner) return data;
  return asRecord(inner.data) ?? inner;
}

/**
 * Credits must be a finite non-negative number. The live API returns a
 * numeric string ("10.0", harness-verified), so parse that; bools,
 * NaN/inf, negatives and non-numeric strings are unreadable and the
 * caller fails closed before minting.
 */
export function parseCredits(value: unknown): number | null {
  const numeric =
    typeof value === "string" && value.trim() !== ""
      ? Number(value.trim())
      : value;
  return typeof numeric === "number" && Number.isFinite(numeric) && numeric >= 0
    ? numeric
    : null;
}

async function readCredits(
  fetchImpl: typeof fetch,
  apiKey: string,
): Promise<number | null> {
  const result = await liveAvatarCall(fetchImpl, "/v1/users/credits", {
    method: "GET",
    apiKey,
    timeoutMs: TIMEOUTS_MS.credits,
  });
  if (!result.ok) return null;
  return parseCredits(payloadOf(result.data).credits_left);
}

/** Best-effort stop of a minted-but-unusable session. Never throws. */
async function cleanupToken(
  fetchImpl: typeof fetch,
  sessionToken: string,
): Promise<boolean> {
  const result = await liveAvatarCall(fetchImpl, "/v1/sessions/stop", {
    method: "POST",
    bearer: sessionToken,
    body: {},
    timeoutMs: TIMEOUTS_MS.stop,
  });
  return result.ok;
}

/** Join URLs must be wss without embedded credentials. */
function isAllowedJoinUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "wss:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function notConfigured(missing: string[]) {
  return {
    error: `HeyGen LiveAvatar isn't configured yet. Set ${missing.join(", ")} on the server.`,
    configured: false,
    missing,
  };
}

export function createHeygenRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    /** Test/ops overrides; default to the exported rate limits. */
    rateLimit?: { max: number; windowMs: number };
    ttsRateLimit?: { max: number; windowMs: number };
    /** Clock override for tests. */
    now?: () => number;
    /** Ledger store; defaults to LOY_HEYGEN_STATE_FILE, else memory. */
    store?: HeygenBudgetStore;
  } = {},
) {
  const app = new Hono<{ Variables: AppVariables }>();
  const env = () => options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const rateLimit = options.rateLimit ?? HEYGEN_SESSION_RATE_LIMIT;
  const ttsRateLimit = options.ttsRateLimit ?? HEYGEN_TTS_RATE_LIMIT;
  const now = options.now ?? Date.now;
  const config = () =>
    heygenConfig(env(), { storeInjected: Boolean(options.store) });

  let cachedStore: { path: string; store: HeygenBudgetStore } | null = null;
  const memoryStore = new MemoryHeygenBudgetStore();
  const store = (): HeygenBudgetStore => {
    if (options.store) return options.store;
    const path = env().LOY_HEYGEN_STATE_FILE?.trim();
    if (!path) return memoryStore;
    if (cachedStore?.path !== path) {
      cachedStore = { path, store: new FileHeygenBudgetStore(path) };
    }
    return cachedStore.store;
  };

  // Every ledger read goes through full-shape validation, including
  // injected stores: malformed state throws and callers fail closed.
  const loadLedger = async (): Promise<HeygenBudgetState> =>
    validateHeygenBudgetState(await store().load());

  // Serialize ledger read-modify-write and the whole session
  // lifecycle: in-process queue first (cheap, and keeps this app's
  // own requests ordered), then the store lock, which for the file
  // store is the cross-process lock file and for a shared memory
  // store its own queue. Lock acquisition order is always
  // queue -> store, and withLock never nests, so no deadlock.
  // A lock timeout throws before fn runs: no provider call, and
  // each caller maps it to a fail-closed 503.
  let queue: Promise<unknown> = Promise.resolve();
  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(
      () => store().withLock(fn),
      () => store().withLock(fn),
    );
    queue = run.catch(() => undefined);
    return run;
  };

  app.use("*", requireUser);

  // Local only: reads env and the local ledger latch, zero provider
  // calls whether flags are on or off.
  app.get("/config", async (context) => {
    context.header("Cache-Control", "no-store");
    const cfg = config();
    let abortLatched = false;
    let ledgerReadable = true;
    try {
      abortLatched = (await loadLedger()).abortLatched;
    } catch {
      ledgerReadable = false;
    }
    return context.json({
      enabled: cfg.enabled,
      configured: cfg.configured && ledgerReadable && !abortLatched,
      mode: cfg.mode,
      productionApproved: cfg.productionApproved,
      avatarLabel: cfg.avatarLabel,
      maxSessionDuration: cfg.maxSessionDuration,
      disclosure: cfg.disclosure,
      missing: cfg.missing,
      abortLatched,
    });
  });

  app.post(
    "/session",
    bodyLimit({
      // The body is never read (server env chooses everything), but
      // the envelope is still bounded like stop/tts.
      maxSize: 8192,
      onError: (context) =>
        context.json({ error: "Session request is too large." }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      // Cross-origin HTML forms cannot set this header; no CORS granted.
      if (context.req.header("x-openbot-voice") !== "1") {
        return context.json({ error: "Invalid voice request." }, 403);
      }
      // The client body is deliberately never read: avatar, mode and
      // duration come from server env only.
      const cfg = config();
      if (!cfg.configured || !cfg.avatarId || cfg.maxSessionDuration === null) {
        return context.json(notConfigured(cfg.missing), 503);
      }
      const caps = heygenCreditCaps(env());
      if (!caps) return context.json(notConfigured(cfg.missing), 503);
      const apiKey = env().HEYGEN_API_KEY?.trim() ?? "";
      const ownerHash = hashedIdentity(context.var.actor.id);
      const duration = cfg.maxSessionDuration;
      const reserve = reserveCreditsFor(cfg.mode, duration);

      return withLock(async () => {
        const ledger = store();
        let state: HeygenBudgetState;
        try {
          state = await loadLedger();
        } catch {
          return context.json(
            { error: "HeyGen credit ledger is unreadable; refusing to mint." },
            503,
          );
        }
        const startedAt = now();
        // Orphans first: expire past-duration records (reservation stays
        // charged) and best-effort stop them upstream while their tokens
        // are still on record, so a stale session cannot hold the
        // concurrency slot or keep billing.
        const orphanTokens = Object.values(state.sessions)
          .filter(
            (session) =>
              session.endedAt === undefined &&
              startedAt >
                session.startedAt + session.durationSeconds * 1000 + 60_000,
          )
          .map((session) => session.sessionToken)
          .filter((token): token is string => Boolean(token));
        expireOrphanHeygenSessions(state, startedAt);
        pruneHeygenBudgetState(state, startedAt);
        for (const token of orphanTokens) {
          await cleanupToken(fetchImpl, token);
        }

        const retryAfter = checkHeygenRateLimit(
          state,
          ownerHash,
          rateLimit,
          startedAt,
        );
        if (retryAfter !== null) {
          await ledger.save(state).catch(() => undefined);
          context.header("Retry-After", String(retryAfter));
          return context.json(
            {
              error: `Too many avatar sessions. Try again in ${retryAfter} seconds.`,
              retryAfterSeconds: retryAfter,
            },
            429,
          );
        }
        const reserved = reserveHeygenSession(
          state,
          caps,
          ownerHash,
          reserve,
          startedAt,
        );
        if (!reserved.ok) {
          await ledger.save(state).catch(() => undefined);
          if (reserved.reason === "abort_latched") {
            return context.json(
              {
                error:
                  "HeyGen sessions are latched off after a credit overage. An operator must inspect the ledger before re-enabling.",
                abortLatched: true,
              },
              503,
            );
          }
          if (reserved.reason === "concurrent_session") {
            return context.json(
              { error: "An avatar session is already active." },
              409,
            );
          }
          return context.json(
            {
              error: "HeyGen credit budget exhausted for this period.",
              reason: reserved.reason,
            },
            429,
          );
        }
        // Persist the reservation BEFORE any provider call: a crash from
        // here fails closed with the credits held, never double-spent.
        try {
          await ledger.save(state);
        } catch {
          return context.json(
            { error: "HeyGen credit ledger is unwritable; refusing to mint." },
            503,
          );
        }
        const releaseAndFail = async (status: 402 | 502, error: string) => {
          releaseHeygenReservation(state, reserve, now());
          await ledger.save(state).catch(() => undefined);
          return context.json({ error }, status);
        };
        // A minted token whose cleanup stop is UNCONFIRMED may still be
        // a live, billing session upstream. Refunding the reserve or
        // dropping the token would lose both the charge and the only
        // handle that can stop it, so: keep the reserve charged, retain
        // a session record (provider id when usable, else a synthetic
        // orphan id) with the token, and let orphan expiry retry the
        // stop. The retained record also holds the global concurrency
        // slot, so no second session can overlap the unconfirmed one.
        // Only a confirmed cleanup earns the refund in releaseAndFail.
        const cleanupOrRetainAndFail = async (
          sessionToken: string,
          creditsBefore: number,
          providerSessionId: unknown,
          error: string,
        ) => {
          if (await cleanupToken(fetchImpl, sessionToken)) {
            return releaseAndFail(502, error);
          }
          const recordId =
            isValidHeygenSessionId(providerSessionId) &&
            !Object.hasOwn(state.sessions, providerSessionId)
              ? providerSessionId
              : `orphan-${randomUUID()}`;
          state.sessions[recordId] = {
            sessionId: recordId,
            ownerHash,
            mode: cfg.mode,
            startedAt,
            durationSeconds: duration,
            reserveCredits: reserve,
            creditsBefore,
            sessionToken,
          };
          // The reserve was already persisted before mint; this save
          // persists the token record. If it fails the charge still
          // stands (no refund path is taken either way).
          await ledger.save(state).catch(() => undefined);
          return context.json({ error }, 502);
        };

        const creditsBefore = await readCredits(fetchImpl, apiKey);
        if (creditsBefore === null) {
          return releaseAndFail(
            502,
            "Couldn't verify HeyGen credits; aborting before mint.",
          );
        }
        if (creditsBefore < reserve) {
          return releaseAndFail(
            402,
            "HeyGen credit balance does not cover this session; refusing to mint.",
          );
        }

        const mint = await liveAvatarCall(fetchImpl, "/v1/sessions/token", {
          method: "POST",
          apiKey,
          body: {
            avatar_id: cfg.avatarId,
            mode: "LITE",
            is_sandbox: cfg.mode === "sandbox",
            max_session_duration: duration,
          },
          timeoutMs: TIMEOUTS_MS.mint,
        });
        const sessionToken = mint.ok
          ? payloadOf(mint.data).session_token
          : undefined;
        if (!mint.ok || typeof sessionToken !== "string" || !sessionToken) {
          return releaseAndFail(502, "HeyGen refused the session token.");
        }

        const start = await liveAvatarCall(fetchImpl, "/v1/sessions/start", {
          method: "POST",
          bearer: sessionToken,
          body: {},
          timeoutMs: TIMEOUTS_MS.start,
        });
        if (!start.ok) {
          return cleanupOrRetainAndFail(
            sessionToken,
            creditsBefore,
            undefined,
            "HeyGen refused to start the session.",
          );
        }
        const started = payloadOf(start.data);
        const sessionId = started.session_id;
        if (
          // Same shape the stop route accepts, reserved keys rejected,
          // and no collision with an existing record: anything else is
          // incomplete data and must never become a ledger key (a
          // __proto__ key would vanish from the record and free the
          // global slot over a live billing session).
          !isValidHeygenSessionId(sessionId) ||
          Object.hasOwn(state.sessions, sessionId) ||
          !isAllowedJoinUrl(started.livekit_url) ||
          typeof started.livekit_client_token !== "string" ||
          !started.livekit_client_token ||
          !isAllowedJoinUrl(started.ws_url)
        ) {
          return cleanupOrRetainAndFail(
            sessionToken,
            creditsBefore,
            sessionId,
            "HeyGen returned incomplete session data; session refused.",
          );
        }

        state.sessions[sessionId] = {
          sessionId,
          ownerHash,
          mode: cfg.mode,
          startedAt,
          durationSeconds: duration,
          reserveCredits: reserve,
          creditsBefore,
          sessionToken,
        };
        try {
          await ledger.save(state);
        } catch {
          // Without a durable record the session cannot be stopped or
          // accounted: kill it now rather than leak a billing session.
          // If that cleanup is unconfirmed, retry persisting the record
          // (token included) for orphan expiry; the reserve, persisted
          // before mint, is never refunded on this path.
          if (!(await cleanupToken(fetchImpl, sessionToken))) {
            await ledger.save(state).catch(() => undefined);
          }
          return context.json(
            { error: "HeyGen credit ledger is unwritable; session stopped." },
            503,
          );
        }

        return context.json({
          sessionId,
          livekitUrl: started.livekit_url,
          livekitClientToken: started.livekit_client_token,
          wsUrl: started.ws_url,
          mode: cfg.mode,
          avatarLabel: cfg.avatarLabel,
          maxSessionDuration: duration,
          creditsBefore,
          disclosure: cfg.disclosure,
        });
      }).catch((error: unknown) => {
        if (!(error instanceof HeygenLedgerLockTimeoutError)) throw error;
        return context.json(
          { error: "HeyGen credit ledger is busy; refusing to mint." },
          503,
        );
      });
    },
  );

  // Stop is exempt from the master flag, HEYGEN_API_KEY and every
  // limiter: rollback flag-off (or a rotated-out API key) must never
  // strand a billing session, and the ledger-held bearer alone
  // authorises the upstream stop. Owner-checked against the ledger;
  // unknown and other-owner ids are indistinguishable (404).
  app.post(
    "/session/stop",
    bodyLimit({
      maxSize: 8192,
      onError: (context) =>
        context.json({ error: "Stop request is too large." }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      if (context.req.header("x-openbot-voice") !== "1") {
        return context.json({ error: "Invalid voice request." }, 403);
      }
      const body: unknown = await context.req.json().catch(() => null);
      const sessionId =
        body && typeof body === "object"
          ? (body as { sessionId?: unknown }).sessionId
          : undefined;
      if (!isValidHeygenSessionId(sessionId)) {
        return context.json({ error: "A valid sessionId is required." }, 400);
      }
      // No HEYGEN_API_KEY requirement here (see above); the key only
      // feeds the optional credits re-read, which fails soft without it.
      const apiKey = env().HEYGEN_API_KEY?.trim() ?? "";
      const ownerHash = hashedIdentity(context.var.actor.id);

      return withLock(async () => {
        const ledger = store();
        let state: HeygenBudgetState;
        try {
          state = await loadLedger();
        } catch {
          return context.json(
            { error: "HeyGen credit ledger is unreadable.", stopped: false },
            503,
          );
        }
        const session = state.sessions[sessionId];
        if (!session || session.ownerHash !== ownerHash) {
          return context.json(
            { error: "Couldn't find that avatar session.", stopped: false },
            404,
          );
        }
        if (session.endedAt !== undefined) {
          // Idempotent: already stopped/expired, report the recorded
          // settlement without touching the provider again.
          return context.json({
            stopped: true,
            creditsBefore: session.creditsBefore,
            creditsAfter: session.creditsAfter ?? null,
            creditsSpent: session.creditsSpent ?? null,
            creditVerdict: session.creditVerdict ?? null,
          });
        }
        const token = session.sessionToken;
        if (!token) {
          return context.json(
            {
              error: "Avatar session cannot be stopped from the server.",
              stopped: false,
            },
            502,
          );
        }
        const stop = await liveAvatarCall(fetchImpl, "/v1/sessions/stop", {
          method: "POST",
          bearer: token,
          body: {},
          timeoutMs: TIMEOUTS_MS.stop,
        });
        if (!stop.ok) {
          // Record kept active with its token: the client can retry stop.
          const creditsAfter = apiKey
            ? await readCredits(fetchImpl, apiKey)
            : null;
          return context.json(
            {
              error: "HeyGen refused to stop the session.",
              stopped: false,
              creditsBefore: session.creditsBefore,
              creditsAfter,
              creditsSpent: null,
              creditVerdict: null,
            },
            502,
          );
        }
        const creditsAfter = apiKey
          ? await readCredits(fetchImpl, apiKey)
          : null;
        if (creditsAfter === null) {
          // Stopped upstream but spend unmeasured: keep the full reserve
          // charged and clear the token. Without an API key this is the
          // expected fail-soft path (200, verdict null); with a key an
          // unreadable balance is a 502 the operator should see.
          session.endedAt = now();
          delete session.sessionToken;
          await ledger.save(state).catch(() => undefined);
          if (!apiKey) {
            return context.json({
              stopped: true,
              creditsBefore: session.creditsBefore,
              creditsAfter: null,
              creditsSpent: null,
              creditVerdict: null,
            });
          }
          return context.json(
            {
              error: "Session stopped, but the credit balance is unreadable.",
              stopped: true,
              creditsBefore: session.creditsBefore,
              creditsAfter: null,
              creditsSpent: null,
              creditVerdict: null,
            },
            502,
          );
        }
        const settled = settleHeygenSession(
          state,
          session,
          creditsAfter,
          now(),
        );
        await ledger.save(state).catch(() => undefined);
        return context.json({
          stopped: true,
          creditsBefore: session.creditsBefore,
          creditsAfter,
          creditsSpent: settled.creditsSpent,
          creditVerdict: settled.creditVerdict,
        });
      }).catch((error: unknown) => {
        if (!(error instanceof HeygenLedgerLockTimeoutError)) throw error;
        // Lock timeout: nothing was stopped or settled; retryable.
        return context.json(
          { error: "HeyGen credit ledger is busy.", stopped: false },
          503,
        );
      });
    },
  );

  app.post(
    "/tts",
    bodyLimit({
      // Text is capped at 500 chars; 16 KiB leaves ample room for
      // UTF-8 / \u-escaped Bengali while bounding the envelope.
      maxSize: 16_384,
      onError: (context) =>
        context.json({ error: "Speech request is too large." }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      if (context.req.header("x-openbot-voice") !== "1") {
        return context.json({ error: "Invalid voice request." }, 403);
      }
      const missing: string[] = [];
      // Master gate first: TTS is independent spend, so LOY_TTS_* alone
      // must never enable it while LiveAvatar is flagged off.
      if (env().HEYGEN_LIVEAVATAR_ENABLED !== "true") {
        missing.push("HEYGEN_LIVEAVATAR_ENABLED");
      }
      if (env().LOY_TTS_ENABLED !== "true") missing.push("LOY_TTS_ENABLED");
      if (!present(env(), "LOY_TTS_API_KEY")) missing.push("LOY_TTS_API_KEY");
      const baseUrl = (
        env().LOY_TTS_BASE_URL?.trim() || DEFAULT_TTS_BASE_URL
      ).replace(/\/+$/, "");
      let baseValid = false;
      try {
        const parsed = new URL(baseUrl);
        baseValid =
          parsed.protocol === "https:" ||
          (parsed.protocol === "http:" &&
            (parsed.hostname === "127.0.0.1" ||
              parsed.hostname === "localhost"));
      } catch {
        baseValid = false;
      }
      if (!baseValid) missing.push("LOY_TTS_BASE_URL");
      if (missing.length > 0) {
        // Flags off / unconfigured: 503, zero provider calls.
        return context.json(
          {
            error: `Avatar speech isn't configured yet. Set ${missing.join(", ")} on the server.`,
            configured: false,
            missing,
          },
          503,
        );
      }
      const body: unknown = await context.req.json().catch(() => null);
      const text =
        body && typeof body === "object"
          ? (body as { text?: unknown }).text
          : undefined;
      const lang =
        body && typeof body === "object"
          ? ((body as { lang?: unknown }).lang ?? "en")
          : "en";
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > MAX_TTS_TEXT_LENGTH
      ) {
        return context.json(
          { error: `Text of 1-${MAX_TTS_TEXT_LENGTH} characters is required.` },
          400,
        );
      }
      if (lang !== "en" && lang !== "bn") {
        return context.json({ error: "lang must be en or bn." }, 400);
      }
      const ownerHash = hashedIdentity(context.var.actor.id);
      // Persistent-ish rate limit in the session ledger: durable across
      // restarts when LOY_HEYGEN_STATE_FILE is set, process-memory
      // otherwise. Serialised with session lifecycle writes so neither
      // clobbers the other, but the lock is released before the
      // provider call so a slow TTS request can never block stop.
      // Unreadable/unwritable ledger fails closed: no rate record, no
      // spend.
      const rateCheck = await withLock(async () => {
        let state: HeygenBudgetState;
        try {
          state = await loadLedger();
        } catch {
          return { kind: "ledger" as const };
        }
        const retryAfter = checkHeygenRateLimit(
          state,
          ownerHash,
          ttsRateLimit,
          now(),
          "ttsRateStarts",
        );
        try {
          await store().save(state);
        } catch {
          return { kind: "ledger" as const };
        }
        return retryAfter === null
          ? { kind: "ok" as const }
          : { kind: "limited" as const, retryAfter };
      }).catch((error: unknown) => {
        if (!(error instanceof HeygenLedgerLockTimeoutError)) throw error;
        return { kind: "ledger" as const };
      });
      if (rateCheck.kind === "ledger") {
        return context.json(
          { error: "HeyGen credit ledger is unreadable; refusing speech." },
          503,
        );
      }
      if (rateCheck.kind === "limited") {
        context.header("Retry-After", String(rateCheck.retryAfter));
        return context.json(
          {
            error: `Too many speech requests. Try again in ${rateCheck.retryAfter} seconds.`,
            retryAfterSeconds: rateCheck.retryAfter,
          },
          429,
        );
      }

      const voice =
        (lang === "bn"
          ? env().LOY_TTS_VOICE_BN?.trim() || env().LOY_TTS_VOICE_EN?.trim()
          : env().LOY_TTS_VOICE_EN?.trim()) || DEFAULT_TTS_VOICE;
      let upstream: Response;
      try {
        upstream = await fetchImpl(`${baseUrl}/audio/speech`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env().LOY_TTS_API_KEY?.trim() ?? ""}`,
          },
          body: JSON.stringify({
            model: env().LOY_TTS_MODEL?.trim() || DEFAULT_TTS_MODEL,
            voice,
            input: text,
            response_format: "pcm",
          }),
          signal: AbortSignal.timeout(TIMEOUTS_MS.tts),
        });
      } catch {
        return context.json({ error: "Speech provider is unreachable." }, 502);
      }
      if (!upstream.ok) {
        return context.json(
          {
            error: `Speech provider refused the request (${upstream.status}).`,
          },
          502,
        );
      }
      const audio = await upstream.arrayBuffer().catch(() => null);
      if (
        !audio ||
        audio.byteLength === 0 ||
        audio.byteLength > MAX_TTS_AUDIO_BYTES
      ) {
        return context.json(
          { error: "Speech provider returned unusable audio." },
          502,
        );
      }
      return context.json({
        audioBase64: Buffer.from(audio).toString("base64"),
        sampleRate: 24000,
        lang,
      });
    },
  );

  return app;
}

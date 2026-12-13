import { createHash, createHmac } from "node:crypto";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import {
  type BrainComplete,
  type LoyToolExecutors,
  parseBrainMessages,
  runBrain,
  verifyBrainRequest,
} from "./tavus-brain";
import {
  type BudgetStore,
  checkPersistentRateLimit,
  FileBudgetStore,
  MemoryBudgetStore,
  pruneBudgetState,
  releaseReservation,
  reserveSession,
  settleSession,
  staleSessions,
  tavusBudgetCaps,
} from "./tavus-budget";
import {
  buildTavusPersonaPayload,
  LOY_AI_DISCLOSURE,
  loyCustomGreeting,
} from "./tavus-persona";

/**
 * Own-stack live avatar session routes (local, 2026-12-11), provider-agnostic
 * sibling of nuance-routes.ts. Feature-flagged off by default: nothing here
 * activates until LIVE_AVATAR_ENABLED=true and the chosen provider's server
 * env is set. Secrets never leave the server; the browser only receives a
 * short-lived session handle (Tavus conversation URL, Gemini ephemeral
 * token, or LiveKit room JWT). No provider SDKs: fetch + node:crypto only.
 *
 * Providers (documented API shapes; REPORTED, untested without keys):
 * - tavus:   POST https://tavusapi.com/v2/conversations (x-api-key header,
 *            replica_id/persona_id) -> { conversation_id, conversation_url }.
 *            Needs TAVUS_API_KEY plus TAVUS_REPLICA_ID and/or
 *            TAVUS_PERSONA_ID (a persona may carry a default replica).
 * - gemini:  POST https://generativelanguage.googleapis.com/v1alpha/auth_tokens
 *            (x-goog-api-key header) mints an ephemeral token; the client
 *            opens the BidiGenerateContentConstrained websocket with
 *            ?access_token=<token name>. Needs GEMINI_API_KEY; model from
 *            GEMINI_LIVE_MODEL (default below, env-overridable).
 *            TODO(verify-with-key): exact REST path/casing for token creation
 *            (auth_tokens vs authTokens) and setup field names are from docs
 *            summaries, not a live call; confirm on first keyed run.
 * - livekit: HS256 JWT minted locally per LiveKit's documented access-token
 *            grants (iss=API key, sub=identity, video.room/roomJoin/...).
 *            Needs LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET.
 *            TODO(verify-with-key): grant claim names are documented shape,
 *            not yet exercised against a real LiveKit server.
 *
 * Absent env returns a clear 503 naming the missing variables (names only,
 * never values), per provider, so the client can render not-configured.
 *
 * Architecture A (2026-12-13, spec section 17.1, Taz decision): Tavus
 * CVI face + Duet brain. The persona LLM layer points at Duet's brain
 * webhook (POST /brain/chat/completions, bearer/HMAC secret), tools map
 * to brief/triage/tasks read surfaces, approvals are request-only.
 * Persistent budget guards (section 17.6) live in tavus-budget.ts:
 * monthly + daily minute caps, per-session cap (120s trial, 300s max),
 * concurrency 1/user, orphan reaper, persistent rate limiter,
 * idempotency, conversation_id required, end-call exempt from the
 * master flag and never throttled. Tavus therefore also requires
 * LOY_TAVUS_BRAIN_SECRET, LOY_TAVUS_BRAIN_BASE_URL and
 * LOY_LIVE_AVATAR_STATE_FILE; without them it reports not-configured
 * rather than falling back to the Tavus-hosted LLM.
 *
 * Pre-enable guards (2026-12-12):
 * - End call: DELETE /session/tavus/:conversationId issues
 *   DELETE https://tavusapi.com/v2/conversations/:id (x-api-key header) so
 *   a call can be stopped server-side instead of only unmounting the
 *   iframe while Tavus keeps billing. Auth required, 503 without the key.
 * - Session creation is rate-limited per user (default 10/hour across
 *   providers, in-memory sliding window; single-instance assumption).
 *   End-call is deliberately not rate-limited: stopping billing must
 *   never be throttled.
 * - The Tavus conversation_url is host-validated before it reaches the
 *   browser (https only, Tavus hosts only); the client re-validates
 *   before putting it in an iframe.
 */

export const LIVE_AVATAR_PROVIDERS = ["tavus", "gemini", "livekit"] as const;
export type LiveAvatarProvider = (typeof LIVE_AVATAR_PROVIDERS)[number];

const DEFAULT_GEMINI_LIVE_MODEL = "gemini-3.1-flash-live-preview";
const GEMINI_LIVE_WEBSOCKET_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
const UPSTREAM_TIMEOUT_MS = 15_000;
const LIVEKIT_TOKEN_TTL_SECONDS = 15 * 60;

/** Default per-user session-creation cap (all providers combined). */
export const LIVE_AVATAR_SESSION_RATE_LIMIT = {
  max: 10,
  windowMs: 60 * 60_000,
} as const;

/**
 * Hosts a Tavus conversation_url may point at. Tavus serves the call page
 * from tavus.daily.co; tavus.io subdomains are Tavus-owned. Anything else
 * (lookalikes, generic daily.co rooms, plain http, embedded credentials,
 * non-default ports) is rejected so a compromised or spoofed upstream
 * response cannot put an arbitrary page in the avatar iframe with camera
 * and microphone permissions. Mirror: app live-avatar-url.ts.
 */
export function isAllowedTavusConversationUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  return (
    host === "tavus.daily.co" ||
    host === "tavus.io" ||
    host.endsWith(".tavus.io")
  );
}

type ProviderConfig = {
  configured: boolean;
  /** Env var names still missing (names only, never values). */
  missing: string[];
};

export type LiveAvatarConfig = {
  enabled: boolean;
  providers: Record<LiveAvatarProvider, ProviderConfig>;
};

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  return Boolean(env[name]?.trim());
}

export function liveAvatarConfig(
  env: NodeJS.ProcessEnv = process.env,
): LiveAvatarConfig {
  const enabled = env.LIVE_AVATAR_ENABLED === "true";
  const gate = enabled ? [] : ["LIVE_AVATAR_ENABLED"];
  const missingFor = (required: string[]): string[] => [
    ...gate,
    ...required.filter((name) => !present(env, name)),
  ];
  const tavusMissing = missingFor([
    "TAVUS_API_KEY",
    "LOY_TAVUS_BRAIN_SECRET",
    "LOY_TAVUS_BRAIN_BASE_URL",
    "LOY_LIVE_AVATAR_STATE_FILE",
  ]);
  if (!present(env, "TAVUS_REPLICA_ID") && !present(env, "TAVUS_PERSONA_ID")) {
    tavusMissing.push("TAVUS_REPLICA_ID|TAVUS_PERSONA_ID");
  }
  const providers: Record<LiveAvatarProvider, ProviderConfig> = {
    tavus: { configured: tavusMissing.length === 0, missing: tavusMissing },
    gemini: (() => {
      const missing = missingFor(["GEMINI_API_KEY"]);
      return { configured: missing.length === 0, missing };
    })(),
    livekit: (() => {
      const missing = missingFor([
        "LIVEKIT_URL",
        "LIVEKIT_API_KEY",
        "LIVEKIT_API_SECRET",
      ]);
      return { configured: missing.length === 0, missing };
    })(),
  };
  return { enabled, providers };
}

function notConfigured(provider: LiveAvatarProvider, missing: string[]) {
  return {
    error: `Live avatar provider "${provider}" isn't configured yet. Set ${missing.join(", ")} on the server.`,
    configured: false,
    provider,
    missing,
  };
}

/** Stable per-user handle; raw actor ids never reach a provider. */
function hashedIdentity(actorId: string): string {
  return createHash("sha256").update(actorId).digest("hex").slice(0, 16);
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** LiveKit access token: HS256 JWT signed with the API secret (server-only). */
export function mintLiveKitToken(input: {
  apiKey: string;
  apiSecret: string;
  identity: string;
  room: string;
  ttlSeconds?: number;
  nowSeconds?: number;
}): { token: string; expiresAt: string } {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = now + (input.ttlSeconds ?? LIVEKIT_TOKEN_TTL_SECONDS);
  const header = base64UrlJson({ alg: "HS256", typ: "JWT" });
  const payload = base64UrlJson({
    iss: input.apiKey,
    sub: input.identity,
    nbf: now,
    exp,
    video: {
      room: input.room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    },
  });
  const signature = createHmac("sha256", input.apiSecret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return {
    token: `${header}.${payload}.${signature}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

type SessionResult =
  | { ok: true; session: Record<string, unknown>; expiresAt?: string }
  | {
      ok: false;
      status: 502;
      error: string;
      /** Upstream id to DELETE as cleanup, when one was returned. */
      cleanupConversationId?: string;
    };

async function tavusSession(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  options: { capSeconds: number; memoryContext?: string } = {
    capSeconds: 120,
  },
): Promise<SessionResult> {
  let upstream: Response;
  try {
    upstream = await fetchImpl("https://tavusapi.com/v2/conversations", {
      method: "POST",
      headers: {
        "x-api-key": env.TAVUS_API_KEY?.trim() ?? "",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(present(env, "TAVUS_REPLICA_ID")
          ? { replica_id: env.TAVUS_REPLICA_ID?.trim() }
          : {}),
        ...(present(env, "TAVUS_PERSONA_ID")
          ? { persona_id: env.TAVUS_PERSONA_ID?.trim() }
          : {}),
        conversation_name: "Loy live avatar",
        // Disclosure is the first thing spoken (section 17.2); bounded
        // owner memory rides conversational_context, never the persona.
        custom_greeting: loyCustomGreeting(),
        ...(options.memoryContext?.trim()
          ? { conversational_context: options.memoryContext.trim() }
          : {}),
        ...(present(env, "LOY_TAVUS_CALLBACK_URL")
          ? { callback_url: env.LOY_TAVUS_CALLBACK_URL?.trim() }
          : {}),
        properties: { max_call_duration: options.capSeconds },
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 502, error: "Tavus is unreachable." };
  }
  if (!upstream.ok) {
    return {
      ok: false,
      status: 502,
      error: `Tavus refused the conversation (${upstream.status}).`,
    };
  }
  const body = (await upstream.json().catch(() => null)) as {
    conversation_id?: string;
    conversation_url?: string;
    status?: string;
  } | null;
  // conversation_id is required (section 17.6): without it the call
  // cannot be ended, reaped or accounted, so it must not start. Any id
  // that did come back is handed to the caller for a cleanup DELETE.
  if (!body?.conversation_id || typeof body.conversation_id !== "string") {
    return {
      ok: false,
      status: 502,
      error: "Tavus returned no conversation id; session refused.",
    };
  }
  if (!body.conversation_url) {
    return {
      ok: false,
      status: 502,
      error: "Tavus returned no conversation URL.",
      cleanupConversationId: body.conversation_id,
    };
  }
  if (!isAllowedTavusConversationUrl(body.conversation_url)) {
    // Never echo the rejected URL: it may carry a join token.
    return {
      ok: false,
      status: 502,
      error: "Tavus returned an untrusted conversation URL.",
      cleanupConversationId: body.conversation_id,
    };
  }
  return {
    ok: true,
    session: {
      conversationId: body.conversation_id,
      conversationUrl: body.conversation_url,
      status: body.status,
    },
  };
}

async function geminiSession(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<SessionResult> {
  const model = env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL;
  const now = Date.now();
  let upstream: Response;
  try {
    // TODO(verify-with-key): path/casing per header note; REPORTED shape.
    upstream = await fetchImpl(
      "https://generativelanguage.googleapis.com/v1alpha/auth_tokens",
      {
        method: "POST",
        headers: {
          "x-goog-api-key": env.GEMINI_API_KEY?.trim() ?? "",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          uses: 1,
          expire_time: new Date(now + 30 * 60_000).toISOString(),
          new_session_expire_time: new Date(now + 2 * 60_000).toISOString(),
          bidi_generate_content_setup: {
            model: `models/${model}`,
            generation_config: { response_modalities: ["AUDIO"] },
          },
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    );
  } catch {
    return { ok: false, status: 502, error: "Gemini Live is unreachable." };
  }
  if (!upstream.ok) {
    return {
      ok: false,
      status: 502,
      error: `Gemini Live refused the session token (${upstream.status}).`,
    };
  }
  const body = (await upstream.json().catch(() => null)) as {
    name?: string;
    expire_time?: string;
    expireTime?: string;
  } | null;
  if (!body?.name) {
    return {
      ok: false,
      status: 502,
      error: "Gemini Live returned no session token.",
    };
  }
  return {
    ok: true,
    expiresAt: body.expireTime ?? body.expire_time,
    session: {
      // Ephemeral token name (auth_tokens/...); client appends it as
      // ?access_token= to websocketUrl. The API key itself never ships.
      token: body.name,
      model,
      websocketUrl: GEMINI_LIVE_WEBSOCKET_URL,
    },
  };
}

function livekitSession(
  env: NodeJS.ProcessEnv,
  actorId: string,
): SessionResult {
  const identity = `loy-${hashedIdentity(actorId)}`;
  const room = `loy-live-avatar-${hashedIdentity(actorId)}`;
  const { token, expiresAt } = mintLiveKitToken({
    apiKey: env.LIVEKIT_API_KEY?.trim() ?? "",
    apiSecret: env.LIVEKIT_API_SECRET?.trim() ?? "",
    identity,
    room,
  });
  return {
    ok: true,
    expiresAt,
    session: { url: env.LIVEKIT_URL?.trim(), room, identity, token },
  };
}

type EndCallResult = { ok: true } | { ok: false; status: 502; error: string };

/** Tavus end-call: DELETE /v2/conversations/:id (documented API shape). */
async function tavusEndCall(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  conversationId: string,
): Promise<EndCallResult> {
  let upstream: Response;
  try {
    upstream = await fetchImpl(
      `https://tavusapi.com/v2/conversations/${encodeURIComponent(conversationId)}`,
      {
        method: "DELETE",
        headers: { "x-api-key": env.TAVUS_API_KEY?.trim() ?? "" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    );
  } catch {
    return { ok: false, status: 502, error: "Tavus is unreachable." };
  }
  if (!upstream.ok) {
    return {
      ok: false,
      status: 502,
      error: `Tavus refused to end the conversation (${upstream.status}).`,
    };
  }
  return { ok: true };
}

/**
 * Orphan reaper: end every session past cap + grace that never recorded
 * an end (tab close, crashed client, sleeping origin). Exported for a
 * scheduled caller; also run opportunistically before session creation.
 * Settles the budget either way: if Tavus refuses, the record stays
 * active so the next sweep retries instead of leaking the reservation.
 */
export async function reapOrphanTavusSessions(input: {
  store: BudgetStore;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  now: number;
}): Promise<{ reaped: string[]; failed: string[] }> {
  const state = await input.store.load();
  const reaped: string[] = [];
  const failed: string[] = [];
  for (const session of staleSessions(state, input.now)) {
    const result = await tavusEndCall(
      input.env,
      input.fetch,
      session.conversationId,
    );
    if (result.ok) {
      settleSession(state, session.conversationId, input.now);
      reaped.push(session.conversationId);
    } else {
      failed.push(session.conversationId);
    }
  }
  pruneBudgetState(state, input.now);
  await input.store.save(state);
  return { reaped, failed };
}

export function createLiveAvatarRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    /** Test/ops override; defaults to LIVE_AVATAR_SESSION_RATE_LIMIT. */
    rateLimit?: { max: number; windowMs: number };
    /** Clock override for tests. */
    now?: () => number;
    /** Persistent budget store; defaults to the state-file env, else memory. */
    store?: BudgetStore;
    /** Duet brain completion; absent = brain webhook reports not wired. */
    brain?: BrainComplete;
    /** Brief/triage/tasks/approval-request executors for brain tools. */
    executors?: LoyToolExecutors;
    /** Bounded owner memory context for a session (see tavus-persona). */
    memoryContext?: (actorId: string) => Promise<string> | string;
  } = {},
) {
  const app = new Hono<{ Variables: AppVariables }>();
  const env = () => options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const rateLimit = options.rateLimit ?? LIVE_AVATAR_SESSION_RATE_LIMIT;
  const now = options.now ?? Date.now;

  let cachedStore: { path: string; store: BudgetStore } | null = null;
  const memoryStore = new MemoryBudgetStore();
  const store = (): BudgetStore => {
    if (options.store) return options.store;
    const path = env().LOY_LIVE_AVATAR_STATE_FILE?.trim();
    if (!path) return memoryStore;
    if (cachedStore?.path !== path) {
      cachedStore = { path, store: new FileBudgetStore(path) };
    }
    return cachedStore.store;
  };

  // Serialize budget read-modify-write inside this process; the store
  // document is the cross-restart truth, this lock is the in-process one.
  let queue: Promise<unknown> = Promise.resolve();
  const withBudgetLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  // --- Duet brain webhook + Tavus lifecycle callback -------------------
  // Registered BEFORE requireUser: Tavus has no user session. Both fail
  // closed on flag-off, missing secret, or bad bearer/HMAC.
  const brainGate = async (
    context: Context<{ Variables: AppVariables }>,
  ): Promise<{ rawBody: string } | Response> => {
    context.header("Cache-Control", "no-store");
    const rawBody = await context.req.text();
    if (env().LIVE_AVATAR_ENABLED !== "true") {
      return context.json(notConfigured("tavus", ["LIVE_AVATAR_ENABLED"]), 503);
    }
    if (!present(env(), "LOY_TAVUS_BRAIN_SECRET")) {
      return context.json(
        notConfigured("tavus", ["LOY_TAVUS_BRAIN_SECRET"]),
        503,
      );
    }
    const verified = verifyBrainRequest({
      authorization: context.req.header("authorization"),
      signature: context.req.header("x-loy-tavus-signature"),
      rawBody,
      secret: env().LOY_TAVUS_BRAIN_SECRET,
    });
    if (!verified) {
      return context.json({ error: "Unauthenticated brain request." }, 401);
    }
    return { rawBody };
  };

  app.post("/brain/chat/completions", async (context) => {
    const gate = await brainGate(context);
    if (gate instanceof Response) return gate;
    if (!options.brain) {
      return context.json(
        {
          error:
            "Duet brain is not wired to voice yet. Set the brain completion at activation; no Tavus-hosted fallback exists.",
          configured: false,
          missing: ["LOY_TAVUS_BRAIN_WIRING"],
        },
        503,
      );
    }
    let body: unknown = null;
    try {
      body = JSON.parse(gate.rawBody);
    } catch {
      return context.json({ error: "Invalid JSON body." }, 400);
    }
    const messages = parseBrainMessages(body);
    if (!messages) {
      return context.json({ error: "messages are required." }, 400);
    }
    const content = await runBrain({
      messages,
      complete: options.brain,
      executors: options.executors ?? {},
    });
    const stream =
      body !== null &&
      typeof body === "object" &&
      (body as { stream?: unknown }).stream === true;
    const model =
      body !== null &&
      typeof body === "object" &&
      typeof (body as { model?: unknown }).model === "string"
        ? (body as { model: string }).model
        : "loy-duet-brain";
    if (stream) {
      // OpenAI SSE shape Tavus streams into TTS: one content chunk,
      // a finish chunk, [DONE]. TODO(verify-with-key): chunk cadence
      // and whether Tavus requires incremental deltas for latency.
      const chunk = (delta: Record<string, unknown>, finish: unknown) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-loy",
          object: "chat.completion.chunk",
          created: Math.floor(now() / 1000),
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      return new Response(
        chunk({ role: "assistant", content }, null) +
          chunk({}, "stop") +
          "data: [DONE]\n\n",
        {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
          },
        },
      );
    }
    return context.json({
      id: "chatcmpl-loy",
      object: "chat.completion",
      created: Math.floor(now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    });
  });

  app.post("/tavus/callback", async (context) => {
    const gate = await brainGate(context);
    if (gate instanceof Response) return gate;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(gate.rawBody) as Record<string, unknown>;
    } catch {
      return context.json({ error: "Invalid JSON body." }, 400);
    }
    const conversationId =
      typeof body.conversation_id === "string" ? body.conversation_id : "";
    const eventType =
      typeof body.event_type === "string"
        ? body.event_type
        : typeof body.status === "string"
          ? body.status
          : "";
    // TODO(verify-with-key): exact Tavus callback event names. The
    // matcher is deliberately broad on end-shaped events; settling is
    // idempotent and the reaper covers a missed callback.
    if (conversationId && /end|complete|terminat/i.test(eventType)) {
      await withBudgetLock(async () => {
        const state = await store().load();
        settleSession(state, conversationId, now());
        await store().save(state);
      });
    }
    return context.json({ received: true });
  });

  app.use("*", requireUser);

  app.get("/config", (context) => {
    context.header("Cache-Control", "no-store");
    const config = liveAvatarConfig(env());
    return context.json({
      enabled: config.enabled,
      providers: config.providers,
      disclosure: LOY_AI_DISCLOSURE,
    });
  });

  // Persona creation from versioned code (section 17.1). Auth + voice
  // header, flag-gated: with flags off this never fetches Tavus.
  app.post("/persona/tavus", async (context) => {
    context.header("Cache-Control", "no-store");
    if (context.req.header("x-openbot-voice") !== "1") {
      return context.json({ error: "Invalid voice request." }, 403);
    }
    const config = liveAvatarConfig(env());
    if (!config.providers.tavus.configured) {
      return context.json(
        notConfigured("tavus", config.providers.tavus.missing),
        503,
      );
    }
    const payload = buildTavusPersonaPayload({
      brainBaseUrl: env().LOY_TAVUS_BRAIN_BASE_URL?.trim() ?? "",
      brainSecret: env().LOY_TAVUS_BRAIN_SECRET?.trim() ?? "",
      ...(present(env(), "TAVUS_REPLICA_ID")
        ? { replicaId: env().TAVUS_REPLICA_ID?.trim() }
        : {}),
      ...(present(env(), "LOY_TAVUS_MODEL")
        ? { model: env().LOY_TAVUS_MODEL?.trim() }
        : {}),
    });
    let upstream: Response;
    try {
      upstream = await fetchImpl("https://tavusapi.com/v2/personas", {
        method: "POST",
        headers: {
          "x-api-key": env().TAVUS_API_KEY?.trim() ?? "",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return context.json(
        { error: "Tavus is unreachable.", provider: "tavus" },
        502,
      );
    }
    if (!upstream.ok) {
      return context.json(
        {
          error: `Tavus refused the persona (${upstream.status}).`,
          provider: "tavus",
        },
        502,
      );
    }
    const body = (await upstream.json().catch(() => null)) as {
      persona_id?: string;
    } | null;
    if (!body?.persona_id) {
      return context.json(
        { error: "Tavus returned no persona id.", provider: "tavus" },
        502,
      );
    }
    // The payload carries the brain secret; only the id comes back.
    return context.json({
      provider: "tavus",
      personaId: body.persona_id,
      disclosure: LOY_AI_DISCLOSURE,
    });
  });

  const createSession = async (
    context: Context<{ Variables: AppVariables }>,
    providerInput: unknown,
  ) => {
    context.header("Cache-Control", "no-store");
    if (context.req.header("x-openbot-voice") !== "1") {
      return context.json({ error: "Invalid voice request." }, 403);
    }
    if (
      typeof providerInput !== "string" ||
      !(LIVE_AVATAR_PROVIDERS as readonly string[]).includes(providerInput)
    ) {
      return context.json(
        {
          error: `Unknown live avatar provider. Use one of: ${LIVE_AVATAR_PROVIDERS.join(", ")}.`,
        },
        400,
      );
    }
    const provider = providerInput as LiveAvatarProvider;
    const config = liveAvatarConfig(env());
    const providerConfig = config.providers[provider];
    if (!providerConfig.configured) {
      // Flags off / unconfigured: no upstream fetch, no budget touched.
      return context.json(notConfigured(provider, providerConfig.missing), 503);
    }
    const actorHash = hashedIdentity(context.var.actor.id);
    const idempotencyKey = context.req.header("idempotency-key")?.trim();

    if (provider !== "tavus") {
      const retryAfter = await withBudgetLock(async () => {
        const state = await store().load();
        const retry = checkPersistentRateLimit(
          state,
          actorHash,
          rateLimit,
          now(),
        );
        await store().save(state);
        return retry;
      });
      if (retryAfter !== null) {
        context.header("Retry-After", String(retryAfter));
        return context.json(
          {
            error: `Too many live avatar sessions. Try again in ${retryAfter} seconds.`,
            provider,
            retryAfterSeconds: retryAfter,
          },
          429,
        );
      }
      const result =
        provider === "gemini"
          ? await geminiSession(env(), fetchImpl)
          : livekitSession(env(), context.var.actor.id);
      if (!result.ok) {
        return context.json({ error: result.error, provider }, result.status);
      }
      return context.json({
        provider,
        status: "connecting",
        ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
        session: result.session,
      });
    }

    // Tavus: reap orphans first so a stale call cannot block the
    // concurrency slot or hold its reservation hostage.
    await withBudgetLock(() =>
      reapOrphanTavusSessions({
        store: store(),
        env: env(),
        fetch: fetchImpl,
        now: now(),
      }).catch(() => ({ reaped: [], failed: [] })),
    );

    const caps = tavusBudgetCaps(env());
    const gate = await withBudgetLock(async () => {
      const state = await store().load();
      if (idempotencyKey) {
        const existingId = state.idempotency[idempotencyKey];
        const existing = existingId ? state.sessions[existingId] : undefined;
        if (existing && existing.ownerHash === actorHash) {
          return { kind: "replay" as const, session: existing };
        }
        if (existing) return { kind: "conflict" as const };
      }
      const retry = checkPersistentRateLimit(
        state,
        actorHash,
        rateLimit,
        now(),
      );
      if (retry !== null) {
        await store().save(state);
        return { kind: "rate" as const, retryAfter: retry };
      }
      const reserve = reserveSession(state, caps, actorHash, now());
      if (!reserve.ok) {
        await store().save(state);
        return { kind: "budget" as const, reason: reserve.reason };
      }
      await store().save(state);
      return { kind: "reserved" as const, alert: reserve.alert };
    });

    if (gate.kind === "replay") {
      return context.json({
        provider,
        status: "connecting",
        idempotentReplay: true,
        disclosure: LOY_AI_DISCLOSURE,
        session: {
          conversationId: gate.session.conversationId,
          conversationUrl: gate.session.conversationUrl,
        },
      });
    }
    if (gate.kind === "conflict") {
      return context.json(
        { error: "Idempotency key belongs to another user.", provider },
        409,
      );
    }
    if (gate.kind === "rate") {
      context.header("Retry-After", String(gate.retryAfter));
      return context.json(
        {
          error: `Too many live avatar sessions. Try again in ${gate.retryAfter} seconds.`,
          provider,
          retryAfterSeconds: gate.retryAfter,
        },
        429,
      );
    }
    if (gate.kind === "budget") {
      return context.json(
        {
          error:
            gate.reason === "concurrent_session"
              ? "A live avatar session is already active for this user."
              : "Live avatar minute budget exhausted for this period.",
          provider,
          reason: gate.reason,
        },
        gate.reason === "concurrent_session" ? 409 : 429,
      );
    }

    const memoryContext = options.memoryContext
      ? await Promise.resolve(
          options.memoryContext(context.var.actor.id),
        ).catch(() => "")
      : "";
    const result = await tavusSession(env(), fetchImpl, {
      capSeconds: caps.sessionCapSeconds,
      memoryContext,
    });
    if (!result.ok) {
      // Cleanup attempt for any upstream id, then release the reserve.
      if (result.cleanupConversationId) {
        await tavusEndCall(
          env(),
          fetchImpl,
          result.cleanupConversationId,
        ).catch(() => ({
          ok: false as const,
          status: 502 as const,
          error: "",
        }));
      }
      await withBudgetLock(async () => {
        const state = await store().load();
        releaseReservation(state, caps, now());
        await store().save(state);
      });
      return context.json({ error: result.error, provider }, result.status);
    }

    const conversationId = String(result.session.conversationId);
    const budget = await withBudgetLock(async () => {
      const state = await store().load();
      state.sessions[conversationId] = {
        conversationId,
        conversationUrl: String(result.session.conversationUrl),
        ownerHash: actorHash,
        startedAt: now(),
        capSeconds: caps.sessionCapSeconds,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      if (idempotencyKey) state.idempotency[idempotencyKey] = conversationId;
      await store().save(state);
      return {
        monthReservedMinutes: Math.ceil(state.monthReservedSeconds / 60),
        monthCapMinutes: caps.monthlyMinuteCap,
        sessionCapSeconds: caps.sessionCapSeconds,
        alert: gate.alert,
      };
    });
    return context.json({
      provider,
      status: "connecting",
      disclosure: LOY_AI_DISCLOSURE,
      budget,
      session: result.session,
    });
  };

  app.post("/session", async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    const provider =
      body && typeof body === "object" && "provider" in body
        ? (body as { provider: unknown }).provider
        : undefined;
    return createSession(context, provider);
  });

  app.post("/session/:provider", (context) =>
    createSession(context, context.req.param("provider")),
  );

  // Server-side Tavus end-call. Exempt from the master flag and from
  // every limiter (section 17.6): rollback flag-off must never strand a
  // billing call. Only the key is required. Owner is checked against
  // the persistent record, so the check survives restarts; an unknown
  // id may still be ended by any authenticated user (ids unguessable,
  // stopping billing beats strictness).
  app.delete("/session/tavus/:conversationId", async (context) => {
    context.header("Cache-Control", "no-store");
    if (context.req.header("x-openbot-voice") !== "1") {
      return context.json({ error: "Invalid voice request." }, 403);
    }
    const conversationId = context.req.param("conversationId");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) {
      return context.json({ error: "Invalid conversation id." }, 400);
    }
    if (!present(env(), "TAVUS_API_KEY")) {
      return context.json(notConfigured("tavus", ["TAVUS_API_KEY"]), 503);
    }
    const actorHash = hashedIdentity(context.var.actor.id);
    const owner = await withBudgetLock(async () => {
      const state = await store().load();
      return state.sessions[conversationId]?.ownerHash;
    }).catch(() => undefined);
    if (owner && owner !== actorHash) {
      return context.json(
        { error: "This conversation belongs to another user." },
        403,
      );
    }
    const result = await tavusEndCall(env(), fetchImpl, conversationId);
    if (!result.ok) {
      return context.json(
        { error: result.error, provider: "tavus" },
        result.status,
      );
    }
    await withBudgetLock(async () => {
      const state = await store().load();
      settleSession(state, conversationId, now());
      await store().save(state);
    }).catch(() => undefined);
    return context.json({
      provider: "tavus",
      status: "ended",
      ended: true,
      conversationId,
    });
  });

  return app;
}

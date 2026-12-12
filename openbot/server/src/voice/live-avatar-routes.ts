import { createHash, createHmac } from "node:crypto";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";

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
  const tavusMissing = missingFor(["TAVUS_API_KEY"]);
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
  | { ok: false; status: 502; error: string };

async function tavusSession(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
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
        properties: { max_call_duration: 900 },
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
  if (!body?.conversation_url) {
    return {
      ok: false,
      status: 502,
      error: "Tavus returned no conversation URL.",
    };
  }
  if (!isAllowedTavusConversationUrl(body.conversation_url)) {
    // Never echo the rejected URL: it may carry a join token.
    return {
      ok: false,
      status: 502,
      error: "Tavus returned an untrusted conversation URL.",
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

export function createLiveAvatarRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    /** Test/ops override; defaults to LIVE_AVATAR_SESSION_RATE_LIMIT. */
    rateLimit?: { max: number; windowMs: number };
    /** Clock override for tests. */
    now?: () => number;
  } = {},
) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser);
  const env = () => options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const rateLimit = options.rateLimit ?? LIVE_AVATAR_SESSION_RATE_LIMIT;
  const now = options.now ?? Date.now;
  // Per-user session-creation timestamps (sliding window, in-memory).
  const sessionStarts = new Map<string, number[]>();
  // conversationId -> hashed creator identity, so only the creator can
  // end a call this process started. Entries are best-effort: after a
  // restart the map is empty and any authenticated user may end a call
  // by id (ids are unguessable; stopping billing beats strictness here).
  const conversationOwners = new Map<string, string>();

  /** Records an attempt; returns retry-after seconds when over the cap. */
  const checkSessionRateLimit = (actorId: string): number | null => {
    const at = now();
    const cutoff = at - rateLimit.windowMs;
    const recent = (sessionStarts.get(actorId) ?? []).filter(
      (started) => started > cutoff,
    );
    if (recent.length >= rateLimit.max) {
      sessionStarts.set(actorId, recent);
      const oldest = recent[0] ?? at;
      return Math.max(1, Math.ceil((oldest + rateLimit.windowMs - at) / 1000));
    }
    recent.push(at);
    sessionStarts.set(actorId, recent);
    if (sessionStarts.size > 10_000) {
      for (const [key, starts] of sessionStarts) {
        if (starts.every((started) => started <= cutoff)) {
          sessionStarts.delete(key);
        }
      }
    }
    return null;
  };

  app.get("/config", (context) => {
    context.header("Cache-Control", "no-store");
    const config = liveAvatarConfig(env());
    return context.json({
      enabled: config.enabled,
      providers: config.providers,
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
      return context.json(notConfigured(provider, providerConfig.missing), 503);
    }
    // Count the attempt before calling upstream: a failing provider must
    // not become a free retry loop, and each Tavus conversation bills.
    const retryAfter = checkSessionRateLimit(context.var.actor.id);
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
      provider === "tavus"
        ? await tavusSession(env(), fetchImpl)
        : provider === "gemini"
          ? await geminiSession(env(), fetchImpl)
          : livekitSession(env(), context.var.actor.id);
    if (!result.ok) {
      return context.json({ error: result.error, provider }, result.status);
    }
    if (
      provider === "tavus" &&
      typeof result.session.conversationId === "string"
    ) {
      if (conversationOwners.size > 10_000) conversationOwners.clear();
      conversationOwners.set(
        result.session.conversationId,
        hashedIdentity(context.var.actor.id),
      );
    }
    return context.json({
      provider,
      status: "connecting",
      ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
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

  // Server-side Tavus end-call. Auth comes from requireUser above; the
  // voice header matches session creation (a cross-origin form cannot
  // set it). Not rate-limited, by design (see header note).
  app.delete("/session/tavus/:conversationId", async (context) => {
    context.header("Cache-Control", "no-store");
    if (context.req.header("x-openbot-voice") !== "1") {
      return context.json({ error: "Invalid voice request." }, 403);
    }
    const conversationId = context.req.param("conversationId");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) {
      return context.json({ error: "Invalid conversation id." }, 400);
    }
    // Ending needs only the master flag and the key, not a replica or
    // persona: a call must stay endable if creation config is removed.
    const missing = [
      ...(env().LIVE_AVATAR_ENABLED === "true" ? [] : ["LIVE_AVATAR_ENABLED"]),
      ...(present(env(), "TAVUS_API_KEY") ? [] : ["TAVUS_API_KEY"]),
    ];
    if (missing.length > 0) {
      return context.json(notConfigured("tavus", missing), 503);
    }
    const owner = conversationOwners.get(conversationId);
    if (owner && owner !== hashedIdentity(context.var.actor.id)) {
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
    conversationOwners.delete(conversationId);
    return context.json({
      provider: "tavus",
      status: "ended",
      ended: true,
      conversationId,
    });
  });

  return app;
}

import { describe, expect, test } from "bun:test";
import { readFile, utimes, writeFile } from "node:fs/promises";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  emptyHeygenBudgetState,
  FileHeygenBudgetStore,
  type HeygenBudgetState,
  isValidHeygenSessionId,
  MemoryHeygenBudgetStore,
  validateHeygenBudgetState,
} from "../src/voice/heygen-budget";
import { createHeygenRoutes, parseCredits } from "../src/voice/heygen-routes";

const API_KEY = "heygen-secret-value";
const WAYNE = "dd73ea75-1218-4ef3-92ce-606d5f7fbc0a";
const PEDRO = "7001c332-8101-4e5a-b695-eac2a72d9568";

function requireUserAs(
  getId: () => string,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", {
      id: getId(),
      email: `${getId()}@example.com`,
      role: "admin",
    } as AppVariables["actor"]);
    await next();
  };
}
const requireUser = requireUserAs(() => "user-1");

type Call = {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | null;
};

/** Scripted LiveAvatar + TTS upstream. No live provider calls, ever. */
function mockUpstream(
  overrides: {
    credits?: (callCount: number) => Response | Promise<Response>;
    mint?: () => Response | Promise<Response>;
    start?: (sessionId: string) => Response | Promise<Response>;
    stop?: (callCount: number) => Response | Promise<Response>;
    tts?: () => Response | Promise<Response>;
  } = {},
) {
  const calls: Call[] = [];
  let sessionSeq = 0;
  let creditsSeq = 0;
  let stopSeq = 0;
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url: String(url),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body:
        typeof init.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null,
    };
    calls.push(call);
    if (call.url.endsWith("/v1/users/credits")) {
      creditsSeq += 1;
      return (
        overrides.credits?.(creditsSeq) ??
        Response.json({ data: { data: { credits_left: "10.0" } } })
      );
    }
    if (call.url.endsWith("/v1/sessions/token")) {
      return (
        overrides.mint?.() ??
        Response.json({ data: { session_token: "session-token-secret" } })
      );
    }
    if (call.url.endsWith("/v1/sessions/start")) {
      sessionSeq += 1;
      const sessionId = `sess-${sessionSeq}`;
      return (
        overrides.start?.(sessionId) ??
        Response.json({
          data: {
            session_id: sessionId,
            livekit_url: "wss://livekit.example.cloud",
            livekit_client_token: "livekit-client-jwt",
            ws_url: "wss://avatar.example.cloud/ws",
          },
        })
      );
    }
    if (call.url.endsWith("/v1/sessions/stop")) {
      stopSeq += 1;
      return overrides.stop?.(stopSeq) ?? Response.json({ data: {} });
    }
    if (call.url.endsWith("/audio/speech")) {
      return (
        overrides.tts?.() ??
        new Response(new Uint8Array([1, 2, 3, 4]), {
          headers: { "content-type": "audio/pcm" },
        })
      );
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  const to = (suffix: string) => calls.filter((c) => c.url.endsWith(suffix));
  return { calls, fetchImpl, to };
}

const sandboxEnv = {
  HEYGEN_LIVEAVATAR_ENABLED: "true",
  HEYGEN_API_KEY: API_KEY,
};

function sessionRequest(body?: unknown, voiceHeader = true) {
  return new Request("http://localhost/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(voiceHeader ? { "x-openbot-voice": "1" } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
}

function stopRequest(sessionId: string) {
  return new Request("http://localhost/session/stop", {
    method: "POST",
    headers: { "content-type": "application/json", "x-openbot-voice": "1" },
    body: JSON.stringify({ sessionId }),
  });
}

function ttsRequest(body: unknown) {
  return new Request("http://localhost/tts", {
    method: "POST",
    headers: { "content-type": "application/json", "x-openbot-voice": "1" },
    body: JSON.stringify(body),
  });
}

describe("heygen config, flags off (should-fail gate)", () => {
  test("config is local-only, zero provider calls, env names only", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: { HEYGEN_API_KEY: API_KEY },
      fetch: upstream.fetchImpl,
    });
    const response = await app.request("/config");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(API_KEY);
    const body = JSON.parse(text);
    expect(body.enabled).toBe(false);
    expect(body.configured).toBe(false);
    expect(body.mode).toBe("sandbox");
    expect(body.productionApproved).toBe(false);
    expect(body.avatarLabel).toContain("Wayne");
    expect(body.maxSessionDuration).toBe(60);
    expect(body.disclosure).toContain("AI avatar");
    expect(body.disclosure).toContain("not Taz");
    expect(body.missing).toContain("HEYGEN_LIVEAVATAR_ENABLED");
    expect(upstream.calls).toHaveLength(0);
  });

  test("session flags-off is 503 with zero calls; missing header is 403", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: {},
      fetch: upstream.fetchImpl,
    });
    const refused = await app.request(sessionRequest());
    expect(refused.status).toBe(503);
    expect((await refused.json()).missing).toContain("HEYGEN_API_KEY");
    expect((await app.request(sessionRequest({}, false))).status).toBe(403);
    expect(upstream.calls).toHaveLength(0);
  });

  test("production config names every missing gate", async () => {
    const app = createHeygenRoutes(requireUser, {
      env: { ...sandboxEnv, HEYGEN_LIVEAVATAR_MODE: "production" },
      fetch: mockUpstream().fetchImpl,
    });
    const body = await (await app.request("/config")).json();
    expect(body.mode).toBe("production");
    expect(body.configured).toBe(false);
    expect(body.missing).toContain("HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED");
    expect(body.missing).toContain("HEYGEN_GREEN_AVATAR_ID");
    expect(body.missing).toContain("LOY_HEYGEN_STATE_FILE");
  });

  test("malformed duration/mode fail closed; duration caps at 300", async () => {
    const upstream = mockUpstream();
    const bad = createHeygenRoutes(requireUser, {
      env: { ...sandboxEnv, HEYGEN_MAX_SESSION_DURATION: "soon" },
      fetch: upstream.fetchImpl,
    });
    const badBody = await (await bad.request("/config")).json();
    expect(badBody.maxSessionDuration).toBeNull();
    expect(badBody.missing).toContain("HEYGEN_MAX_SESSION_DURATION");
    expect((await bad.request(sessionRequest())).status).toBe(503);

    const badMode = createHeygenRoutes(requireUser, {
      env: { ...sandboxEnv, HEYGEN_LIVEAVATAR_MODE: "prod" },
      fetch: upstream.fetchImpl,
    });
    expect((await (await badMode.request("/config")).json()).missing).toContain(
      "HEYGEN_LIVEAVATAR_MODE",
    );

    const capped = createHeygenRoutes(requireUser, {
      env: { ...sandboxEnv, HEYGEN_MAX_SESSION_DURATION: "9999" },
      fetch: upstream.fetchImpl,
    });
    expect(
      (await (await capped.request("/config")).json()).maxSessionDuration,
    ).toBe(300);
    expect(upstream.calls).toHaveLength(0);
  });
});

describe("heygen sandbox session lifecycle", () => {
  test("credits -> mint -> start -> stop, client body cannot choose anything", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: upstream.fetchImpl,
    });
    const response = await app.request(
      sessionRequest({
        avatar_id: PEDRO,
        mode: "production",
        is_sandbox: false,
        max_session_duration: 3600,
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain("session-token-secret");
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      sessionId: "sess-1",
      livekitUrl: "wss://livekit.example.cloud",
      livekitClientToken: "livekit-client-jwt",
      wsUrl: "wss://avatar.example.cloud/ws",
      mode: "sandbox",
      maxSessionDuration: 60,
      creditsBefore: 10,
    });
    expect(body.avatarLabel).toContain("Wayne");
    expect(body.disclosure).toContain("not Taz");

    const [credits, mint, start] = upstream.calls;
    expect(credits?.url).toBe("https://api.liveavatar.com/v1/users/credits");
    expect(credits?.headers.get("x-api-key")).toBe(API_KEY);
    expect(mint?.body).toEqual({
      avatar_id: WAYNE,
      mode: "LITE",
      is_sandbox: true,
      max_session_duration: 60,
    });
    expect(mint?.headers.get("x-api-key")).toBe(API_KEY);
    expect(start?.headers.get("authorization")).toBe(
      "Bearer session-token-secret",
    );

    const stopped = await app.request(stopRequest("sess-1"));
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({
      stopped: true,
      creditsBefore: 10,
      creditsAfter: 10,
      creditsSpent: 0,
      creditVerdict: "PASS",
    });
    const stopCall = upstream.to("/v1/sessions/stop")[0];
    expect(stopCall?.headers.get("authorization")).toBe(
      "Bearer session-token-secret",
    );
    // Idempotent second stop: recorded settlement, no new upstream stop.
    const again = await app.request(stopRequest("sess-1"));
    expect(again.status).toBe(200);
    expect((await again.json()).creditVerdict).toBe("PASS");
    expect(upstream.to("/v1/sessions/stop")).toHaveLength(1);
  });

  test("any sandbox credit delta is FAIL and latches further sessions", async () => {
    const upstream = mockUpstream({
      credits: (n) =>
        Response.json({
          data: { credits_left: n === 1 ? "10.0" : "9.5" },
        }),
    });
    const app = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: upstream.fetchImpl,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    const stopped = await app.request(stopRequest("sess-1"));
    const stopBody = await stopped.json();
    expect(stopBody.creditsSpent).toBe(0.5);
    expect(stopBody.creditVerdict).toBe("FAIL");

    const config = await (await app.request("/config")).json();
    expect(config.abortLatched).toBe(true);
    expect(config.configured).toBe(false);
    const callsBefore = upstream.calls.length;
    const refused = await app.request(sessionRequest());
    expect(refused.status).toBe(503);
    expect((await refused.json()).abortLatched).toBe(true);
    expect(upstream.calls).toHaveLength(callsBefore);
  });

  test("unreadable credits fail closed before mint", async () => {
    for (const credits of [
      () => Response.json({ data: { credits_left: "lots" } }),
      () => Response.json({ data: { credits_left: -1 } }),
      () => Response.json({ data: {} }),
      () => new Response("nope", { status: 500 }),
    ]) {
      const upstream = mockUpstream({ credits });
      const app = createHeygenRoutes(requireUser, {
        env: sandboxEnv,
        fetch: upstream.fetchImpl,
      });
      expect((await app.request(sessionRequest())).status).toBe(502);
      expect(upstream.to("/v1/sessions/token")).toHaveLength(0);
    }
    expect(parseCredits("10.0")).toBe(10);
    expect(parseCredits(0)).toBe(0);
    expect(parseCredits(true)).toBeNull();
    expect(parseCredits("")).toBeNull();
    expect(parseCredits(Number.NaN)).toBeNull();
  });

  test("start failure and incomplete start data clean up the minted token", async () => {
    const failing = mockUpstream({
      start: () => new Response("nope", { status: 500 }),
    });
    const appA = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: failing.fetchImpl,
    });
    expect((await appA.request(sessionRequest())).status).toBe(502);
    expect(failing.to("/v1/sessions/stop")).toHaveLength(1);

    const incomplete = mockUpstream({
      start: () => Response.json({ data: { session_id: "sess-x" } }),
    });
    const appB = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: incomplete.fetchImpl,
    });
    const refused = await appB.request(sessionRequest());
    expect(refused.status).toBe(502);
    expect(await refused.text()).not.toContain("session-token-secret");
    expect(incomplete.to("/v1/sessions/stop")).toHaveLength(1);
    // Reservation/concurrency released: a retry reaches upstream again.
    expect((await appB.request(sessionRequest())).status).toBe(502);
    expect(incomplete.to("/v1/sessions/token")).toHaveLength(2);
  });

  test("one concurrent session globally; other user blocked until settlement", async () => {
    // Settlement is one account-wide credit delta, so a second user's
    // overlapping session would misattribute spend: it is 409, with
    // no mint, whoever asks. After user-1 settles, user-2 may start
    // and settle cleanly on its own delta.
    let actor = "user-1";
    const upstream = mockUpstream();
    const app = createHeygenRoutes(
      requireUserAs(() => actor),
      {
        env: sandboxEnv,
        fetch: upstream.fetchImpl,
      },
    );
    expect((await app.request(sessionRequest())).status).toBe(200);
    expect((await app.request(sessionRequest())).status).toBe(409);
    actor = "user-2";
    expect((await app.request(sessionRequest())).status).toBe(409);
    expect(upstream.to("/v1/sessions/token")).toHaveLength(1);
    // Owner check: user-2 cannot stop user-1's session, no upstream stop.
    expect((await app.request(stopRequest("sess-1"))).status).toBe(404);
    expect(upstream.to("/v1/sessions/stop")).toHaveLength(0);
    actor = "user-1";
    const settled = await app.request(stopRequest("sess-1"));
    expect(settled.status).toBe(200);
    expect((await settled.json()).creditVerdict).toBe("PASS");
    actor = "user-2";
    expect((await app.request(sessionRequest())).status).toBe(200);
    const settled2 = await app.request(stopRequest("sess-2"));
    expect(settled2.status).toBe(200);
    expect(await settled2.json()).toMatchObject({
      stopped: true,
      creditsSpent: 0,
      creditVerdict: "PASS",
    });
    expect((await app.request(stopRequest("nope-404"))).status).toBe(404);
    expect((await app.request(stopRequest("../etc"))).status).toBe(400);
  });

  test("session rate limit returns 429 with Retry-After", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: upstream.fetchImpl,
      rateLimit: { max: 1, windowMs: 60_000 },
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    await app.request(stopRequest("sess-1"));
    const blocked = await app.request(sessionRequest());
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("failed stop keeps the session retryable", async () => {
    const upstream = mockUpstream({
      stop: (n) =>
        n === 1 ? new Response("nope", { status: 500 }) : Response.json({}),
    });
    const app = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: upstream.fetchImpl,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    const failed = await app.request(stopRequest("sess-1"));
    expect(failed.status).toBe(502);
    expect((await failed.json()).stopped).toBe(false);
    const retried = await app.request(stopRequest("sess-1"));
    expect(retried.status).toBe(200);
    expect((await retried.json()).creditVerdict).toBe("PASS");
  });

  test("orphan session expires, frees the slot, stop reports unmeasured", async () => {
    let at = 1_000_000;
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: sandboxEnv,
      fetch: upstream.fetchImpl,
      now: () => at,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    at += 121_000; // past 60s duration + 60s grace
    expect((await app.request(sessionRequest())).status).toBe(200);
    // Orphan was best-effort stopped upstream during the second start.
    expect(upstream.to("/v1/sessions/stop")).toHaveLength(1);
    const orphanStop = await app.request(stopRequest("sess-1"));
    expect(orphanStop.status).toBe(200);
    const body = await orphanStop.json();
    expect(body.stopped).toBe(true);
    expect(body.creditVerdict).toBeNull();
  });
});

describe("heygen production gates and credit budget", () => {
  const stateFile = () =>
    `/tmp/loy-heygen-test-${Date.now()}-${Math.random()}.json`;
  const productionEnv = (file: string) => ({
    ...sandboxEnv,
    HEYGEN_LIVEAVATAR_MODE: "production",
    HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED: "true",
    HEYGEN_GREEN_AVATAR_ID: PEDRO,
    LOY_HEYGEN_STATE_FILE: file,
  });

  test("production mint is LITE green-screen, is_sandbox false, reserve settled", async () => {
    const file = stateFile();
    const upstream = mockUpstream({
      credits: (n) =>
        Response.json({ data: { credits_left: n === 1 ? "10" : "9.3" } }),
    });
    const app = createHeygenRoutes(requireUser, {
      env: { ...productionEnv(file), HEYGEN_MAX_SESSION_DURATION: "60" },
      fetch: upstream.fetchImpl,
    });
    const config = await (await app.request("/config")).json();
    expect(config).toMatchObject({
      configured: true,
      mode: "production",
      productionApproved: true,
    });
    expect(config.avatarLabel).toContain("Pedro");
    const response = await app.request(sessionRequest({ avatar_id: WAYNE }));
    expect(response.status).toBe(200);
    expect((await response.json()).mode).toBe("production");
    expect(upstream.to("/v1/sessions/token")[0]?.body).toEqual({
      avatar_id: PEDRO,
      mode: "LITE",
      is_sandbox: false,
      max_session_duration: 60,
    });
    const stopped = await app.request(stopRequest("sess-1"));
    expect(await stopped.json()).toEqual({
      stopped: true,
      creditsBefore: 10,
      creditsAfter: 9.3,
      creditsSpent: 0.7,
      creditVerdict: "PASS",
    });
    // Ledger persisted, token cleared, no abort latch on PASS.
    const ledger = JSON.parse(await readFile(file, "utf8"));
    expect(ledger.abortLatched).toBe(false);
    expect(ledger.sessions["sess-1"].sessionToken).toBeUndefined();
    expect(ledger.dayReservedCredits).toBe(0.7);
  });

  test("balance below reserve refuses pre-mint; spent over reserve latches in file", async () => {
    const file = stateFile();
    const poor = mockUpstream({
      credits: () => Response.json({ data: { credits_left: "1.5" } }),
    });
    const poorApp = createHeygenRoutes(requireUser, {
      env: { ...productionEnv(file), HEYGEN_MAX_SESSION_DURATION: "120" },
      fetch: poor.fetchImpl,
    });
    // 120s reserves 2 credits; balance 1.5 cannot cover it.
    expect((await poorApp.request(sessionRequest())).status).toBe(402);
    expect(poor.to("/v1/sessions/token")).toHaveLength(0);

    const over = mockUpstream({
      credits: (n) =>
        Response.json({ data: { credits_left: n === 1 ? "10" : "7.5" } }),
    });
    const overApp = createHeygenRoutes(requireUser, {
      env: { ...productionEnv(file), HEYGEN_MAX_SESSION_DURATION: "120" },
      fetch: over.fetchImpl,
    });
    expect((await overApp.request(sessionRequest())).status).toBe(200);
    const stopped = await overApp.request(stopRequest("sess-1"));
    const body = await stopped.json();
    expect(body.creditsSpent).toBe(2.5);
    expect(body.creditVerdict).toBe("FAIL");
    const ledger = JSON.parse(await readFile(file, "utf8"));
    expect(ledger.abortLatched).toBe(true);
    // A fresh process over the same ledger stays latched.
    const restarted = createHeygenRoutes(requireUser, {
      env: productionEnv(file),
      fetch: over.fetchImpl,
    });
    expect((await restarted.request(sessionRequest())).status).toBe(503);
  });

  test("daily credit cap blocks once the reserve would exceed it", async () => {
    const upstream = mockUpstream({
      credits: (n) =>
        Response.json({
          data: { credits_left: String(10 - (n - 1)) },
        }),
    });
    const app = createHeygenRoutes(requireUser, {
      env: {
        ...productionEnv(stateFile()),
        LOY_HEYGEN_DAILY_CREDIT_CAP: "1",
      },
      fetch: upstream.fetchImpl,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    await app.request(stopRequest("sess-1")); // spent 1, cap reached
    const blocked = await app.request(sessionRequest());
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).reason).toBe("daily_budget");
  });

  test("production session survives restart via the ledger file", async () => {
    const file = stateFile();
    const upstream = mockUpstream();
    const first = createHeygenRoutes(requireUser, {
      env: productionEnv(file),
      fetch: upstream.fetchImpl,
    });
    expect((await first.request(sessionRequest())).status).toBe(200);
    const second = createHeygenRoutes(requireUser, {
      env: productionEnv(file),
      fetch: upstream.fetchImpl,
    });
    const stopped = await second.request(stopRequest("sess-1"));
    expect(stopped.status).toBe(200);
    expect(upstream.to("/v1/sessions/stop")).toHaveLength(1);
  });

  test("injected store satisfies the production ledger requirement (test seam)", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: {
        ...sandboxEnv,
        HEYGEN_LIVEAVATAR_MODE: "production",
        HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED: "true",
        HEYGEN_GREEN_AVATAR_ID: PEDRO,
      },
      fetch: upstream.fetchImpl,
      store: new MemoryHeygenBudgetStore(),
    });
    expect((await (await app.request("/config")).json()).configured).toBe(true);
    expect((await app.request(sessionRequest())).status).toBe(200);
  });
});

describe("heygen tts gate", () => {
  const ttsEnv = {
    HEYGEN_LIVEAVATAR_ENABLED: "true",
    LOY_TTS_ENABLED: "true",
    LOY_TTS_API_KEY: "tts-secret-value",
    LOY_TTS_MODEL: "tts-test-model",
    LOY_TTS_VOICE_EN: "voice-en",
    LOY_TTS_VOICE_BN: "voice-bn",
  };

  test("flags off is 503 with zero provider calls", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: {},
      fetch: upstream.fetchImpl,
    });
    const refused = await app.request(ttsRequest({ text: "hello" }));
    expect(refused.status).toBe(503);
    const missing = (await refused.json()).missing;
    expect(missing).toContain("HEYGEN_LIVEAVATAR_ENABLED");
    expect(missing).toContain("LOY_TTS_ENABLED");
    expect(upstream.calls).toHaveLength(0);
  });

  test("tts gated by master flag even when LOY_TTS_* is fully set", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: { ...ttsEnv, HEYGEN_LIVEAVATAR_ENABLED: "false" },
      fetch: upstream.fetchImpl,
    });
    const refused = await app.request(ttsRequest({ text: "hello" }));
    expect(refused.status).toBe(503);
    expect((await refused.json()).missing).toEqual([
      "HEYGEN_LIVEAVATAR_ENABLED",
    ]);
    expect(upstream.calls).toHaveLength(0);
  });

  test("tts rate limit persists in the ledger across app instances", async () => {
    const store = new MemoryHeygenBudgetStore();
    const upstream = mockUpstream();
    const first = createHeygenRoutes(requireUser, {
      env: ttsEnv,
      fetch: upstream.fetchImpl,
      store,
      ttsRateLimit: { max: 1, windowMs: 60_000 },
    });
    expect((await first.request(ttsRequest({ text: "hi" }))).status).toBe(200);
    expect((await first.request(ttsRequest({ text: "hi" }))).status).toBe(429);
    // A fresh process over the same ledger is still limited.
    const second = createHeygenRoutes(requireUser, {
      env: ttsEnv,
      fetch: upstream.fetchImpl,
      store,
      ttsRateLimit: { max: 1, windowMs: 60_000 },
    });
    const blocked = await second.request(ttsRequest({ text: "hi" }));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(upstream.to("/audio/speech")).toHaveLength(1);
  });

  test("pcm speech per language, key server-side only", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: ttsEnv,
      fetch: upstream.fetchImpl,
    });
    const bn = await app.request(
      ttsRequest({ text: "আসসালামু আলাইকুম", lang: "bn" }),
    );
    expect(bn.status).toBe(200);
    const text = await bn.text();
    expect(text).not.toContain("tts-secret-value");
    const body = JSON.parse(text);
    expect(body.sampleRate).toBe(24000);
    expect(body.lang).toBe("bn");
    expect(Buffer.from(body.audioBase64, "base64")).toEqual(
      Buffer.from([1, 2, 3, 4]),
    );
    const call = upstream.to("/audio/speech")[0];
    expect(call?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(call?.headers.get("authorization")).toBe("Bearer tts-secret-value");
    expect(call?.body).toMatchObject({
      model: "tts-test-model",
      voice: "voice-bn",
      response_format: "pcm",
    });
    const en = await app.request(ttsRequest({ text: "hello" }));
    expect((await en.json()).lang).toBe("en");
    expect(upstream.to("/audio/speech")[1]?.body?.voice).toBe("voice-en");
  });

  test("validation and upstream failure stay generic, no key leak", async () => {
    const upstream = mockUpstream({
      tts: () => new Response("bad key tts-secret-value", { status: 401 }),
    });
    const app = createHeygenRoutes(requireUser, {
      env: ttsEnv,
      fetch: upstream.fetchImpl,
    });
    expect(
      (await app.request(ttsRequest({ text: "x".repeat(501) }))).status,
    ).toBe(400);
    expect((await app.request(ttsRequest({ text: "  " }))).status).toBe(400);
    expect(
      (await app.request(ttsRequest({ text: "hi", lang: "fr" }))).status,
    ).toBe(400);
    expect(upstream.calls).toHaveLength(0);
    const failed = await app.request(ttsRequest({ text: "hi" }));
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("tts-secret-value");
  });
});

describe("heygen review-fix regressions", () => {
  const productionEnvFor = (store?: MemoryHeygenBudgetStore) => ({
    ...sandboxEnv,
    HEYGEN_LIVEAVATAR_MODE: "production",
    HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED: "true",
    HEYGEN_GREEN_AVATAR_ID: PEDRO,
    ...(store ? {} : { LOY_HEYGEN_STATE_FILE: "/tmp/unused-heygen.json" }),
  });

  test("stop without HEYGEN_API_KEY uses the ledger bearer, credits fail soft", async () => {
    const store = new MemoryHeygenBudgetStore();
    const env: Record<string, string | undefined> = {
      ...productionEnvFor(store),
    };
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env,
      fetch: upstream.fetchImpl,
      store,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    // Rollback: master flag off AND API key removed. Stop must still
    // reach upstream on the ledger bearer alone.
    env.HEYGEN_LIVEAVATAR_ENABLED = "false";
    delete env.HEYGEN_API_KEY;
    const stopped = await app.request(stopRequest("sess-1"));
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({
      stopped: true,
      creditsBefore: 10,
      creditsAfter: null,
      creditsSpent: null,
      creditVerdict: null,
    });
    const stopCall = upstream.to("/v1/sessions/stop")[0];
    expect(stopCall?.headers.get("authorization")).toBe(
      "Bearer session-token-secret",
    );
    // No credits re-read was attempted without a key, and the reserve
    // stays charged because spend went unmeasured.
    expect(upstream.to("/v1/users/credits")).toHaveLength(1);
    const ledger = await store.load();
    expect(ledger.dayReservedCredits).toBe(1);
    expect(ledger.sessions["sess-1"]?.endedAt).toBeDefined();
    expect(ledger.sessions["sess-1"]?.sessionToken).toBeUndefined();
  });

  test("malformed ledger fails closed; 999 reserved refuses the reserve", async () => {
    const now = new Date();
    const validState = {
      version: 1,
      monthKey: now.toISOString().slice(0, 7),
      monthReservedCredits: 0,
      dayKey: now.toISOString().slice(0, 10),
      dayReservedCredits: 0,
      abortLatched: false,
      sessions: {},
      rateStarts: {},
      ttsRateStarts: {},
    };
    const malformed: Record<string, unknown>[] = [
      { ...validState, dayReservedCredits: "0" },
      { ...validState, monthReservedCredits: -999 },
      { ...validState, dayReservedCredits: null },
      { ...validState, abortLatched: "false" },
      { ...validState, sessions: null },
      { ...validState, sessions: [] },
      { ...validState, rateStarts: { abc: ["soon"] } },
      { ...validState, ttsRateStarts: "many" },
      { ...validState, monthKey: "2026-13" },
      { ...validState, dayKey: "2026-02-30" },
      {
        ...validState,
        sessions: {
          "sess-1": {
            sessionId: "sess-1",
            ownerHash: "abc",
            mode: "production",
            startedAt: "now",
            durationSeconds: 60,
            reserveCredits: 1,
            creditsBefore: 10,
          },
        },
      },
      { ...validState, surprise: true },
    ];
    for (const state of malformed) {
      expect(() => validateHeygenBudgetState(state)).toThrow();
      const file = `/tmp/loy-heygen-malformed-${Date.now()}-${Math.random()}.json`;
      await writeFile(file, JSON.stringify(state));
      const upstream = mockUpstream();
      const app = createHeygenRoutes(requireUser, {
        env: { ...productionEnvFor(), LOY_HEYGEN_STATE_FILE: file },
        fetch: upstream.fetchImpl,
      });
      expect((await app.request(sessionRequest())).status).toBe(503);
      expect((await (await app.request("/config")).json()).configured).toBe(
        false,
      );
      expect(upstream.calls).toHaveLength(0);
    }
    // Non-finite counters cannot arrive via JSON, but an injected
    // store can hand them over; validation still refuses.
    expect(() =>
      validateHeygenBudgetState({
        ...validState,
        dayReservedCredits: Number.NaN,
      }),
    ).toThrow();
    expect(() =>
      validateHeygenBudgetState({
        ...validState,
        monthReservedCredits: Number.POSITIVE_INFINITY,
      }),
    ).toThrow();
    // Well-formed but huge: 999 already reserved must refuse, pre-mint.
    const file = `/tmp/loy-heygen-999-${Date.now()}-${Math.random()}.json`;
    await writeFile(
      file,
      JSON.stringify({
        ...validState,
        dayReservedCredits: 999,
        monthReservedCredits: 999,
      }),
    );
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: { ...productionEnvFor(), LOY_HEYGEN_STATE_FILE: file },
      fetch: upstream.fetchImpl,
    });
    const refused = await app.request(sessionRequest());
    expect(refused.status).toBe(429);
    expect((await refused.json()).reason).toBe("daily_budget");
    expect(upstream.calls).toHaveLength(0);
  });

  test("cleanup failure after start failure retains reserve, token and slot", async () => {
    let at = 1_000_000;
    const store = new MemoryHeygenBudgetStore();
    let startSeq = 0;
    const upstream = mockUpstream({
      start: (sessionId) => {
        startSeq += 1;
        return startSeq === 1
          ? new Response("nope", { status: 500 })
          : Response.json({
              data: {
                session_id: sessionId,
                livekit_url: "wss://livekit.example.cloud",
                livekit_client_token: "livekit-client-jwt",
                ws_url: "wss://avatar.example.cloud/ws",
              },
            });
      },
      // First cleanup stop unconfirmed; orphan-expiry retry succeeds.
      stop: (n) =>
        n === 1 ? new Response("nope", { status: 500 }) : Response.json({}),
    });
    const app = createHeygenRoutes(requireUser, {
      env: productionEnvFor(store),
      fetch: upstream.fetchImpl,
      store,
      now: () => at,
    });
    expect((await app.request(sessionRequest())).status).toBe(502);
    const ledger = await store.load();
    // No refund: the 60s production reserve stays fully charged.
    expect(ledger.dayReservedCredits).toBe(1);
    expect(ledger.monthReservedCredits).toBe(1);
    const retained = Object.values(ledger.sessions);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.sessionToken).toBe("session-token-secret");
    expect(retained[0]?.endedAt).toBeUndefined();
    // The unconfirmed session holds the global slot: no overlap, no mint.
    expect((await app.request(sessionRequest())).status).toBe(409);
    expect(upstream.to("/v1/sessions/token")).toHaveLength(1);
    // Past duration + grace, orphan expiry retries the retained token
    // upstream and only then frees the slot for a new session.
    at += 121_000;
    expect((await app.request(sessionRequest())).status).toBe(200);
    expect(upstream.to("/v1/sessions/stop")).toHaveLength(2);
    const after = await store.load();
    const expired = Object.values(after.sessions).find((s) => s.expired);
    expect(expired?.sessionToken).toBeUndefined();
    // Orphan reserve was never refunded either (spend unknown).
    expect(after.dayReservedCredits).toBe(2);
  });

  test("cleanup failure after incomplete start data also retains the record", async () => {
    const store = new MemoryHeygenBudgetStore();
    const upstream = mockUpstream({
      start: () => Response.json({ data: { session_id: "sess-x" } }),
      stop: () => new Response("nope", { status: 500 }),
    });
    const app = createHeygenRoutes(requireUser, {
      env: productionEnvFor(store),
      fetch: upstream.fetchImpl,
      store,
    });
    expect((await app.request(sessionRequest())).status).toBe(502);
    const ledger = await store.load();
    expect(ledger.dayReservedCredits).toBe(1);
    expect(ledger.sessions["sess-x"]?.sessionToken).toBe(
      "session-token-secret",
    );
    expect((await app.request(sessionRequest())).status).toBe(409);
    expect(upstream.to("/v1/sessions/token")).toHaveLength(1);
  });

  test("body limits on session, stop and tts refuse oversized envelopes, zero calls", async () => {
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: {
        ...sandboxEnv,
        LOY_TTS_ENABLED: "true",
        LOY_TTS_API_KEY: "tts-secret-value",
      },
      fetch: upstream.fetchImpl,
    });
    const oversized = (path: string, payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      return new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-openbot-voice": "1",
          "content-length": String(new TextEncoder().encode(body).length),
        },
        body,
      });
    };
    const session = await app.request(
      oversized("/session", { pad: "x".repeat(9_000) }),
    );
    expect(session.status).toBe(413);
    const stop = await app.request(
      oversized("/session/stop", {
        sessionId: "sess-1",
        pad: "x".repeat(9_000),
      }),
    );
    expect(stop.status).toBe(413);
    const tts = await app.request(
      oversized("/tts", { text: "hi", pad: "x".repeat(20_000) }),
    );
    expect(tts.status).toBe(413);
    expect(upstream.calls).toHaveLength(0);
    // Normal-sized bodies still pass the envelope check.
    expect((await app.request(ttsRequest({ text: "hi" }))).status).toBe(200);
  });

  test("legacy ledger without ttsRateStarts still loads and mints", async () => {
    const store = new MemoryHeygenBudgetStore();
    const legacy = {
      version: 1,
      monthKey: new Date().toISOString().slice(0, 7),
      monthReservedCredits: 0,
      dayKey: new Date().toISOString().slice(0, 10),
      dayReservedCredits: 0,
      abortLatched: false,
      sessions: {},
      rateStarts: {},
    } as unknown as HeygenBudgetState;
    await store.save(legacy);
    const upstream = mockUpstream();
    const app = createHeygenRoutes(requireUser, {
      env: productionEnvFor(store),
      fetch: upstream.fetchImpl,
      store,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
  });
});

describe("heygen D1/D4 re-review regressions", () => {
  const productionEnv = {
    ...sandboxEnv,
    HEYGEN_LIVEAVATAR_MODE: "production",
    HEYGEN_LIVEAVATAR_PRODUCTION_APPROVED: "true",
    HEYGEN_GREEN_AVATAR_ID: PEDRO,
  };
  const fullStart = (sessionId: unknown) =>
    Response.json({
      data: {
        session_id: sessionId,
        livekit_url: "wss://livekit.example.cloud",
        livekit_client_token: "livekit-client-jwt",
        ws_url: "wss://avatar.example.cloud/ws",
      },
    });

  test("D1 invalid provider session_id, cleanup confirmed: refund, no poison, next user mints", async () => {
    for (const badId of [
      "__proto__",
      "constructor",
      "prototype",
      "bad/id",
      "has space",
      "x".repeat(129),
      "",
      42,
      null,
    ]) {
      let actor = "user-1";
      let startSeq = 0;
      const store = new MemoryHeygenBudgetStore();
      const upstream = mockUpstream({
        start: (sessionId) => {
          startSeq += 1;
          // First start: otherwise-complete data, unusable id.
          // Second start (other user): a normal session.
          return fullStart(startSeq === 1 ? badId : sessionId);
        },
      });
      const app = createHeygenRoutes(
        requireUserAs(() => actor),
        { env: productionEnv, fetch: upstream.fetchImpl, store },
      );
      const refused = await app.request(sessionRequest());
      expect(refused.status).toBe(502);
      // Incomplete data => minted token cleaned up upstream.
      expect(upstream.to("/v1/sessions/stop")).toHaveLength(1);
      const ledger = await store.load(); // validates: not poisoned
      expect(Object.keys(ledger.sessions)).toHaveLength(0);
      expect(Object.getPrototypeOf(ledger.sessions)).toBeNull();
      // Confirmed cleanup earns the refund.
      expect(ledger.dayReservedCredits).toBe(0);
      expect(ledger.monthReservedCredits).toBe(0);
      // No prototype pollution leaked into plain objects.
      expect(({} as Record<string, unknown>).sessionToken).toBeUndefined();
      expect(isValidHeygenSessionId(badId)).toBe(false);
      // The slot is genuinely free: a second user can mint now.
      actor = "user-2";
      expect((await app.request(sessionRequest())).status).toBe(200);
      expect(upstream.to("/v1/sessions/token")).toHaveLength(2);
    }
  });

  test("D1 invalid provider session_id, cleanup unconfirmed: synthetic orphan holds slot, second user 409", async () => {
    for (const badId of ["__proto__", "constructor", "bad/id"]) {
      let actor = "user-1";
      const store = new MemoryHeygenBudgetStore();
      const upstream = mockUpstream({
        start: () => fullStart(badId),
        stop: () => new Response("nope", { status: 500 }),
      });
      const app = createHeygenRoutes(
        requireUserAs(() => actor),
        { env: productionEnv, fetch: upstream.fetchImpl, store },
      );
      expect((await app.request(sessionRequest())).status).toBe(502);
      expect(upstream.to("/v1/sessions/stop")).toHaveLength(1);
      const ledger = await store.load();
      // Retained under a synthetic orphan id, never the provider id.
      const ids = Object.keys(ledger.sessions);
      expect(ids).toHaveLength(1);
      expect(ids[0]).toStartWith("orphan-");
      expect(ids).not.toContain(badId);
      const retained = ledger.sessions[ids[0] as string];
      expect(retained?.sessionToken).toBe("session-token-secret");
      expect(retained?.endedAt).toBeUndefined();
      // Reserve stays charged: spend is unconfirmed, not refunded.
      expect(ledger.dayReservedCredits).toBe(1);
      expect(ledger.monthReservedCredits).toBe(1);
      // Second user cannot mint concurrently over the orphan.
      actor = "user-2";
      expect((await app.request(sessionRequest())).status).toBe(409);
      expect(upstream.to("/v1/sessions/token")).toHaveLength(1);
      // Reserved ids are not stoppable handles either.
      expect((await app.request(stopRequest("__proto__"))).status).toBe(400);
      expect((await app.request(stopRequest("constructor"))).status).toBe(400);
    }
  });

  test("D1 duplicate provider session_id is incomplete data, settled record preserved", async () => {
    const store = new MemoryHeygenBudgetStore();
    const upstream = mockUpstream({ start: () => fullStart("sess-dup") });
    const app = createHeygenRoutes(requireUser, {
      env: productionEnv,
      fetch: upstream.fetchImpl,
      store,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    expect((await app.request(stopRequest("sess-dup"))).status).toBe(200);
    // Provider reissues the same id: refuse rather than overwrite the
    // settled record; cleanup confirmed, so the reserve is refunded.
    expect((await app.request(sessionRequest())).status).toBe(502);
    const ledger = await store.load();
    expect(Object.keys(ledger.sessions)).toEqual(["sess-dup"]);
    expect(ledger.sessions["sess-dup"]?.endedAt).toBeDefined();
    expect(ledger.sessions["sess-dup"]?.creditVerdict).toBe("PASS");
  });

  test("D1 reserved-key ledger is malformed; state maps are null-prototype", () => {
    const poisoned = JSON.parse(
      JSON.stringify({
        ...emptyHeygenBudgetState(Date.now()),
        sessions: {
          ["__proto__"]: {
            sessionId: "__proto__",
            ownerHash: "abc",
            mode: "production",
            startedAt: 1,
            durationSeconds: 60,
            reserveCredits: 1,
            creditsBefore: 10,
          },
        },
      }),
    ) as unknown;
    expect(() => validateHeygenBudgetState(poisoned)).toThrow();
    const empty = emptyHeygenBudgetState(Date.now());
    expect(Object.getPrototypeOf(empty.sessions)).toBeNull();
    expect(Object.getPrototypeOf(empty.rateStarts)).toBeNull();
    const loaded = validateHeygenBudgetState(
      JSON.parse(JSON.stringify(empty)) as unknown,
    );
    expect(Object.getPrototypeOf(loaded.sessions)).toBeNull();
    expect(Object.getPrototypeOf(loaded.ttsRateStarts)).toBeNull();
  });

  test("D4 two instances sharing one state file: concurrent starts, one 200 one 409, one mint", async () => {
    const file = `/tmp/loy-heygen-d4-${Date.now()}-${Math.random()}.json`;
    const upstream = mockUpstream({
      // Hold the first critical section open so the second instance
      // genuinely contends for the lock instead of arriving after.
      credits: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return Response.json({ data: { credits_left: "10.0" } });
      },
    });
    const appA = createHeygenRoutes(
      requireUserAs(() => "user-1"),
      {
        env: productionEnv,
        fetch: upstream.fetchImpl,
        store: new FileHeygenBudgetStore(file),
      },
    );
    const appB = createHeygenRoutes(
      requireUserAs(() => "user-2"),
      {
        env: productionEnv,
        fetch: upstream.fetchImpl,
        store: new FileHeygenBudgetStore(file),
      },
    );
    const [a, b] = await Promise.all([
      appA.request(sessionRequest()),
      appB.request(sessionRequest()),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(upstream.to("/v1/sessions/token")).toHaveLength(1);
    expect(upstream.to("/v1/sessions/start")).toHaveLength(1);
    // Ledger on disk holds exactly the winning session, still active.
    const ledger = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(ledger.sessions)).toHaveLength(1);
    expect(ledger.dayReservedCredits).toBe(1);
    // Lock released after the critical sections.
    await expect(readFile(`${file}.lock`, "utf8")).rejects.toThrow();
  });

  test("D4 fresh lock times out fail-closed (503, zero calls); stale lock is stolen", async () => {
    const file = `/tmp/loy-heygen-lock-${Date.now()}-${Math.random()}.json`;
    await writeFile(
      `${file}.lock`,
      JSON.stringify({ pid: 999_999, token: "other-holder", at: Date.now() }),
    );
    const upstream = mockUpstream();
    const impatient = createHeygenRoutes(requireUser, {
      env: productionEnv,
      fetch: upstream.fetchImpl,
      store: new FileHeygenBudgetStore(file, {
        lockTimeoutMs: 150,
        lockStaleMs: 60_000,
        lockRetryMs: 10,
      }),
    });
    const refused = await impatient.request(sessionRequest());
    expect(refused.status).toBe(503);
    expect(upstream.calls).toHaveLength(0);
    // Age the lock past the stale threshold, as a crashed holder
    // would leave it: the next start steals it and proceeds.
    const longAgo = new Date(Date.now() - 10_000);
    await utimes(`${file}.lock`, longAgo, longAgo);
    const patient = createHeygenRoutes(requireUser, {
      env: productionEnv,
      fetch: upstream.fetchImpl,
      store: new FileHeygenBudgetStore(file, {
        lockTimeoutMs: 2_000,
        lockStaleMs: 1_000,
        lockRetryMs: 10,
      }),
    });
    expect((await patient.request(sessionRequest())).status).toBe(200);
    expect(upstream.to("/v1/sessions/token")).toHaveLength(1);
    await expect(readFile(`${file}.lock`, "utf8")).rejects.toThrow();
  });
});

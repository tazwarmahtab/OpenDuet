import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  createLiveAvatarRoutes,
  isAllowedTavusConversationUrl,
} from "../src/voice/live-avatar-routes";

const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", {
    id: "user-1",
    email: "taz@example.com",
    role: "admin",
  } as AppVariables["actor"]);
  await next();
};

function requireUserAs(
  id: string,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", {
      id,
      email: `${id}@example.com`,
      role: "admin",
    } as AppVariables["actor"]);
    await next();
  };
}

const rejectUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
) => context.json({ error: "Sign in required." }, 401);

function endCallRequest(conversationId: string, voiceHeader = true) {
  return new Request(
    `http://localhost/session/tavus/${encodeURIComponent(conversationId)}`,
    {
      method: "DELETE",
      headers: voiceHeader ? { "x-openbot-voice": "1" } : {},
    },
  );
}

function sessionRequest(provider: string) {
  return new Request("http://localhost/session", {
    method: "POST",
    headers: { "content-type": "application/json", "x-openbot-voice": "1" },
    body: JSON.stringify({ provider }),
  });
}

describe("live avatar routes, flags off default (should-fail gate)", () => {
  test("config reports every provider unconfigured with env names only", async () => {
    const app = createLiveAvatarRoutes(requireUser, { env: {} });
    const response = await app.request("/config");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      enabled: boolean;
      providers: Record<string, { configured: boolean; missing: string[] }>;
    };
    expect(body.enabled).toBe(false);
    for (const provider of ["tavus", "gemini", "livekit"]) {
      expect(body.providers[provider]?.configured).toBe(false);
      expect(body.providers[provider]?.missing).toContain(
        "LIVE_AVATAR_ENABLED",
      );
    }
  });

  test("session is a clear 503 per provider and leaks no secret value", async () => {
    const app = createLiveAvatarRoutes(requireUser, {
      env: {
        // Keys present but master flag off: still 503, values never echoed.
        TAVUS_API_KEY: "tavus-secret-value",
        GEMINI_API_KEY: "gemini-secret-value",
        LIVEKIT_API_SECRET: "livekit-secret-value",
      },
    });
    for (const provider of ["tavus", "gemini", "livekit"]) {
      const response = await app.request(sessionRequest(provider));
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(text).not.toContain("secret-value");
      const body = JSON.parse(text) as {
        configured: boolean;
        provider: string;
        missing: string[];
      };
      expect(body.configured).toBe(false);
      expect(body.provider).toBe(provider);
      expect(body.missing).toContain("LIVE_AVATAR_ENABLED");
    }
  });

  test("unknown provider is 400 and missing voice header is 403", async () => {
    const app = createLiveAvatarRoutes(requireUser, { env: {} });
    expect((await app.request(sessionRequest("nuance"))).status).toBe(400);
    const noHeader = await app.request(
      new Request("http://localhost/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "tavus" }),
      }),
    );
    expect(noHeader.status).toBe(403);
  });
});

describe("live avatar routes, configured (stubbed upstream, REPORTED shapes)", () => {
  test("livekit mints a verifiable HS256 room JWT without leaking the secret", async () => {
    const app = createLiveAvatarRoutes(requireUser, {
      env: {
        LIVE_AVATAR_ENABLED: "true",
        LIVEKIT_URL: "wss://example.livekit.cloud",
        LIVEKIT_API_KEY: "test-api-key",
        LIVEKIT_API_SECRET: "test-api-secret",
      },
    });
    const response = await app.request(sessionRequest("livekit"));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("test-api-secret");
    const body = JSON.parse(text) as {
      status: string;
      session: { token: string; room: string; identity: string };
    };
    expect(body.status).toBe("connecting");
    const [header, payload, signature] = body.session.token.split(".");
    const expected = createHmac("sha256", "test-api-secret")
      .update(`${header}.${payload}`)
      .digest("base64url");
    expect(signature).toBe(expected);
    const claims = JSON.parse(
      Buffer.from(payload ?? "", "base64url").toString(),
    ) as { iss: string; sub: string; video: { room: string } };
    expect(claims.iss).toBe("test-api-key");
    expect(claims.sub).toBe(body.session.identity);
    expect(claims.video.room).toBe(body.session.room);
    expect(body.session.identity).not.toContain("user-1");
  });

  test("tavus and gemini sessions go through fetch, keys stay server-side", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), headers: new Headers(init.headers) });
      return String(url).includes("tavusapi.com")
        ? Response.json({
            conversation_id: "c123",
            conversation_url: "https://tavus.daily.co/c123",
            status: "active",
          })
        : Response.json({ name: "auth_tokens/abc" });
    }) as typeof fetch;
    const app = createLiveAvatarRoutes(requireUser, {
      env: {
        LIVE_AVATAR_ENABLED: "true",
        TAVUS_API_KEY: "tavus-secret-value",
        TAVUS_REPLICA_ID: "r123",
        LOY_TAVUS_BRAIN_SECRET: "brain-secret-value",
        LOY_TAVUS_BRAIN_BASE_URL:
          "https://duet.example/api/voice/live-avatar/brain",
        LOY_LIVE_AVATAR_STATE_FILE: `/tmp/loy-live-avatar-test-${Date.now()}-${Math.random()}.json`,
        GEMINI_API_KEY: "gemini-secret-value",
      },
      fetch: fetchStub,
    });
    const tavus = await app.request(sessionRequest("tavus"));
    expect(tavus.status).toBe(200);
    const tavusText = await tavus.text();
    expect(tavusText).not.toContain("tavus-secret-value");
    expect(JSON.parse(tavusText).session.conversationUrl).toContain("c123");
    const gemini = await app.request(sessionRequest("gemini"));
    expect(gemini.status).toBe(200);
    const geminiText = await gemini.text();
    expect(geminiText).not.toContain("gemini-secret-value");
    expect(JSON.parse(geminiText).session.token).toBe("auth_tokens/abc");
    // Keys reached the upstream headers only.
    expect(seen[0]?.headers.get("x-api-key")).toBe("tavus-secret-value");
    expect(seen[1]?.headers.get("x-goog-api-key")).toBe("gemini-secret-value");
  });
});

describe("tavus conversation URL host validation (should-fail hosts)", () => {
  test("allowlist accepts only https Tavus hosts", () => {
    expect(isAllowedTavusConversationUrl("https://tavus.daily.co/c123")).toBe(
      true,
    );
    expect(isAllowedTavusConversationUrl("https://tavus.io/c123")).toBe(true);
    expect(isAllowedTavusConversationUrl("https://call.tavus.io/c123")).toBe(
      true,
    );
    for (const bad of [
      "https://evil.example/c123",
      "https://tavus.daily.co.evil.example/c123",
      "https://evil-tavus.daily.co/c123",
      "https://daily.co/c123",
      "https://nottavus.io/c123",
      "http://tavus.daily.co/c123",
      "javascript:alert(1)",
      "https://user:pass@tavus.daily.co/c123",
      "https://tavus.daily.co:8443/c123",
      "not a url",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(isAllowedTavusConversationUrl(bad)).toBe(false);
    }
  });

  test("session refuses a bad-host conversation_url and does not echo it", async () => {
    const fetchStub = (async () =>
      Response.json({
        conversation_id: "c123",
        conversation_url:
          "https://tavus.daily.co.evil.example/secret-join-token",
        status: "active",
      })) as typeof fetch;
    const app = createLiveAvatarRoutes(requireUser, {
      env: {
        LIVE_AVATAR_ENABLED: "true",
        TAVUS_API_KEY: "tavus-secret-value",
        TAVUS_REPLICA_ID: "r123",
        LOY_TAVUS_BRAIN_SECRET: "brain-secret-value",
        LOY_TAVUS_BRAIN_BASE_URL:
          "https://duet.example/api/voice/live-avatar/brain",
        LOY_LIVE_AVATAR_STATE_FILE: `/tmp/loy-live-avatar-test-${Date.now()}-${Math.random()}.json`,
      },
      fetch: fetchStub,
    });
    const response = await app.request(sessionRequest("tavus"));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("secret-join-token");
    expect(text).not.toContain("tavus-secret-value");
  });
});

describe("session rate limit per user (should-fail over cap)", () => {
  const livekitEnv = {
    LIVE_AVATAR_ENABLED: "true",
    LIVEKIT_URL: "wss://example.livekit.cloud",
    LIVEKIT_API_KEY: "test-api-key",
    LIVEKIT_API_SECRET: "test-api-secret",
  };

  test("cap triggers 429 with Retry-After, other users unaffected, window expiry frees", async () => {
    let at = 1_000_000;
    let actor = "user-1";
    const switchable: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", {
        id: actor,
        email: `${actor}@example.com`,
        role: "admin",
      } as AppVariables["actor"]);
      await next();
    };
    const app = createLiveAvatarRoutes(switchable, {
      env: livekitEnv,
      rateLimit: { max: 2, windowMs: 60_000 },
      now: () => at,
    });
    expect((await app.request(sessionRequest("livekit"))).status).toBe(200);
    expect((await app.request(sessionRequest("livekit"))).status).toBe(200);
    const blocked = await app.request(sessionRequest("livekit"));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    const blockedText = await blocked.text();
    expect(blockedText).not.toContain("test-api-secret");
    // Per-user: a different actor is not blocked by user-1's attempts.
    actor = "user-2";
    expect((await app.request(sessionRequest("livekit"))).status).toBe(200);
    // Window expiry frees user-1 again.
    actor = "user-1";
    at += 60_001;
    expect((await app.request(sessionRequest("livekit"))).status).toBe(200);
  });

  test("unconfigured 503s do not consume the rate-limit budget", async () => {
    const app = createLiveAvatarRoutes(requireUser, {
      env: { ...livekitEnv },
      rateLimit: { max: 1, windowMs: 60_000 },
    });
    // tavus unconfigured here: 503, then the one livekit slot still works.
    expect((await app.request(sessionRequest("tavus"))).status).toBe(503);
    expect((await app.request(sessionRequest("livekit"))).status).toBe(200);
    expect((await app.request(sessionRequest("livekit"))).status).toBe(429);
  });
});

describe("tavus end-call route", () => {
  test("503 without key; flag-off still ends the call (17.6), no secret echo", async () => {
    let calls = 0;
    const fetchStub = (async () => {
      calls += 1;
      return Response.json({});
    }) as typeof fetch;
    const noKey = createLiveAvatarRoutes(requireUser, {
      env: { LIVE_AVATAR_ENABLED: "true" },
      fetch: fetchStub,
    });
    const noKeyResponse = await noKey.request(endCallRequest("c123"));
    expect(noKeyResponse.status).toBe(503);
    const noKeyBody = (await noKeyResponse.json()) as {
      configured: boolean;
      missing: string[];
    };
    expect(noKeyBody.configured).toBe(false);
    expect(noKeyBody.missing).toContain("TAVUS_API_KEY");

    const flagOff = createLiveAvatarRoutes(requireUser, {
      env: { TAVUS_API_KEY: "tavus-secret-value" },
      fetch: fetchStub,
    });
    // Section 17.6: end-call is exempt from the master flag, so a
    // rollback flag-off can never strand a billing call. With only the
    // key present it issues the DELETE.
    const flagOffResponse = await flagOff.request(endCallRequest("c123"));
    expect(flagOffResponse.status).toBe(200);
    const flagOffText = await flagOffResponse.text();
    expect(flagOffText).not.toContain("tavus-secret-value");
    expect(calls).toBe(1);
  });

  test("auth required and voice header required, upstream never called", async () => {
    let calls = 0;
    const fetchStub = (async () => {
      calls += 1;
      return Response.json({});
    }) as typeof fetch;
    const env = {
      LIVE_AVATAR_ENABLED: "true",
      TAVUS_API_KEY: "tavus-secret-value",
    };
    const unauthenticated = createLiveAvatarRoutes(rejectUser, {
      env,
      fetch: fetchStub,
    });
    expect((await unauthenticated.request(endCallRequest("c123"))).status).toBe(
      401,
    );
    const app = createLiveAvatarRoutes(requireUser, { env, fetch: fetchStub });
    expect((await app.request(endCallRequest("c123", false))).status).toBe(403);
    expect((await app.request(endCallRequest("../etc"))).status).toBe(400);
    expect(calls).toBe(0);
  });

  test("issues DELETE to Tavus with key server-side, ends only own call", async () => {
    const seen: { url: string; method: string; apiKey: string | null }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      seen.push({
        url: String(url),
        method: init.method ?? "GET",
        apiKey: new Headers(init.headers).get("x-api-key"),
      });
      return init.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({
            conversation_id: "c123",
            conversation_url: "https://tavus.daily.co/c123",
            status: "active",
          });
    }) as typeof fetch;
    const env = {
      LIVE_AVATAR_ENABLED: "true",
      TAVUS_API_KEY: "tavus-secret-value",
      TAVUS_REPLICA_ID: "r123",
      LOY_TAVUS_BRAIN_SECRET: "brain-secret-value",
      LOY_TAVUS_BRAIN_BASE_URL:
        "https://duet.example/api/voice/live-avatar/brain",
      LOY_LIVE_AVATAR_STATE_FILE: `/tmp/loy-live-avatar-test-${Date.now()}-${Math.random()}.json`,
    };
    let actor = "user-1";
    const switchable: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", {
        id: actor,
        email: `${actor}@example.com`,
        role: "admin",
      } as AppVariables["actor"]);
      await next();
    };
    const app = createLiveAvatarRoutes(switchable, { env, fetch: fetchStub });
    expect((await app.request(sessionRequest("tavus"))).status).toBe(200);
    // Another user cannot end user-1's call; upstream DELETE not issued.
    actor = "user-2";
    expect((await app.request(endCallRequest("c123"))).status).toBe(403);
    expect(seen.filter((call) => call.method === "DELETE")).toHaveLength(0);
    // The creator can, and the key reaches only the upstream header.
    actor = "user-1";
    const ended = await app.request(endCallRequest("c123"));
    expect(ended.status).toBe(200);
    const endedText = await ended.text();
    expect(endedText).not.toContain("tavus-secret-value");
    expect(JSON.parse(endedText)).toMatchObject({
      ended: true,
      status: "ended",
    });
    const deletes = seen.filter((call) => call.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.url).toBe("https://tavusapi.com/v2/conversations/c123");
    expect(deletes[0]?.apiKey).toBe("tavus-secret-value");
  });

  test("upstream refusal is 502 without secret echo", async () => {
    const fetchStub = (async () =>
      new Response("nope", { status: 404 })) as typeof fetch;
    const app = createLiveAvatarRoutes(requireUserAs("user-9"), {
      env: {
        LIVE_AVATAR_ENABLED: "true",
        TAVUS_API_KEY: "tavus-secret-value",
      },
      fetch: fetchStub,
    });
    const response = await app.request(endCallRequest("missing1"));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("tavus-secret-value");
  });
});

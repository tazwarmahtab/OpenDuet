import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  createLiveAvatarRoutes,
  reapOrphanTavusSessions,
} from "../src/voice/live-avatar-routes";
import { executeLoyTool } from "../src/voice/tavus-brain";
import { FileBudgetStore, MemoryBudgetStore } from "../src/voice/tavus-budget";
import {
  buildMemoryContext,
  buildTavusPersonaPayload,
  LOY_AI_DISCLOSURE,
} from "../src/voice/tavus-persona";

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

const ARCH_A_ENV = {
  LIVE_AVATAR_ENABLED: "true",
  TAVUS_API_KEY: "tavus-secret-value",
  TAVUS_REPLICA_ID: "r123",
  LOY_TAVUS_BRAIN_SECRET: "brain-secret-value",
  LOY_TAVUS_BRAIN_BASE_URL: "https://duet.example/api/voice/live-avatar/brain",
  LOY_LIVE_AVATAR_STATE_FILE: "/tmp/unused-when-store-injected.json",
};

function sessionRequest(headers: Record<string, string> = {}) {
  return new Request("http://localhost/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openbot-voice": "1",
      ...headers,
    },
    body: JSON.stringify({ provider: "tavus" }),
  });
}

function okFetch(calls: { url: string; method: string; body?: string }[]) {
  let n = 0;
  return (async (url: string, init: RequestInit) => {
    calls.push({
      url: String(url),
      method: init.method ?? "GET",
      body: typeof init.body === "string" ? init.body : undefined,
    });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    n += 1;
    return Response.json({
      conversation_id: `c${n}`,
      conversation_url: `https://tavus.daily.co/c${n}`,
      status: "active",
    });
  }) as typeof fetch;
}

describe("persona payload (Architecture A)", () => {
  test("disclosure, Bengali+English, brain endpoint and tools are in the payload", () => {
    const payload = buildTavusPersonaPayload({
      brainBaseUrl: "https://duet.example/api/voice/live-avatar/brain/",
      brainSecret: "brain-secret-value",
      replicaId: "r123",
    });
    expect(payload.system_prompt).toContain(LOY_AI_DISCLOSURE);
    expect(payload.context).toContain(LOY_AI_DISCLOSURE);
    expect(payload.system_prompt).toContain("Bengali to Bengali");
    expect(payload.system_prompt).toContain("never approve");
    expect(payload.layers.llm.base_url).toBe(
      "https://duet.example/api/voice/live-avatar/brain",
    );
    expect(payload.layers.llm.tools.map((t) => t.function.name)).toEqual([
      "loy_morning_brief",
      "loy_triage_inbox",
      "loy_list_tasks",
      "loy_request_approval",
    ]);
  });

  test("memory context is owner-only, restricted lanes dropped, bounded", () => {
    const context = buildMemoryContext(
      [
        { ownerId: "user-1", text: "Prefers direct bullets." },
        { ownerId: "user-2", text: "Someone else's secret." },
        {
          ownerId: "user-1",
          text: "Netso deal status detail.",
          lane: "restricted",
        },
        ...Array.from({ length: 20 }, (_, i) => ({
          ownerId: "user-1",
          text: `fact ${i} ${"x".repeat(300)}`,
        })),
      ],
      "user-1",
    );
    expect(context).toContain("direct bullets");
    expect(context).not.toContain("Someone else");
    expect(context).not.toContain("deal status");
    expect(context.length).toBeLessThanOrEqual(2_100);
  });
});

describe("budget guards (should-fail)", () => {
  test("monthly budget exceeded refuses start, upstream never called", async () => {
    const calls: { url: string; method: string }[] = [];
    const app = createLiveAvatarRoutes(requireUser, {
      env: { ...ARCH_A_ENV, LOY_TAVUS_MONTHLY_MINUTE_CAP: "2" },
      fetch: okFetch(calls),
      store: new MemoryBudgetStore(),
    });
    // 120s session cap = the whole 2-minute month.
    expect((await app.request(sessionRequest())).status).toBe(200);
    const blocked = await app.request(sessionRequest());
    expect(blocked.status).toBe(409); // concurrency hits first for same user
    const deletes = calls.filter((c) => c.method === "DELETE");
    expect(deletes).toHaveLength(0);
    // End it immediately: 30s floor charged, 90s refunded, still <120s
    // headroom, so the next start is refused on budget.
    const end = await app.request(
      new Request("http://localhost/session/tavus/c1", {
        method: "DELETE",
        headers: { "x-openbot-voice": "1" },
      }),
    );
    expect(end.status).toBe(200);
    const refused = await app.request(sessionRequest());
    expect(refused.status).toBe(429);
    expect((await refused.json()).reason).toBe("monthly_budget");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  test("missing conversation_id fails, reservation released", async () => {
    const fetchStub = (async () =>
      Response.json({
        conversation_url: "https://tavus.daily.co/cx",
      })) as typeof fetch;
    const store = new MemoryBudgetStore();
    const app = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: fetchStub,
      store,
    });
    const response = await app.request(sessionRequest());
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("no conversation id");
    const state = await store.load();
    expect(state.monthReservedSeconds).toBe(0);
    expect(Object.keys(state.sessions)).toHaveLength(0);
  });

  test("untrusted URL with id triggers cleanup DELETE", async () => {
    const calls: { url: string; method: string }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), method: init.method ?? "GET" });
      return init.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({
            conversation_id: "cBad",
            conversation_url: "https://evil.example/cBad",
          });
    }) as typeof fetch;
    const app = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: fetchStub,
      store: new MemoryBudgetStore(),
    });
    expect((await app.request(sessionRequest())).status).toBe(502);
    expect(calls).toContainEqual({
      url: "https://tavusapi.com/v2/conversations/cBad",
      method: "DELETE",
    });
  });

  test("flags off: session and persona never fetch Tavus", async () => {
    let calls = 0;
    const fetchStub = (async () => {
      calls += 1;
      return Response.json({});
    }) as typeof fetch;
    const app = createLiveAvatarRoutes(requireUser, {
      env: { ...ARCH_A_ENV, LIVE_AVATAR_ENABLED: "false" },
      fetch: fetchStub,
      store: new MemoryBudgetStore(),
    });
    expect((await app.request(sessionRequest())).status).toBe(503);
    const persona = await app.request(
      new Request("http://localhost/persona/tavus", {
        method: "POST",
        headers: { "x-openbot-voice": "1" },
      }),
    );
    expect(persona.status).toBe(503);
    expect(calls).toBe(0);
  });

  test("idempotency replay returns same session without a second create", async () => {
    const calls: { url: string; method: string }[] = [];
    const app = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: okFetch(calls),
      store: new MemoryBudgetStore(),
    });
    const first = await app.request(
      sessionRequest({ "idempotency-key": "key-1" }),
    );
    const second = await app.request(
      sessionRequest({ "idempotency-key": "key-1" }),
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await second.json()).idempotentReplay).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  test("restart persistence: file store carries budget, owner and rate window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loy-budget-"));
    const path = join(dir, "state.json");
    const calls: { url: string; method: string }[] = [];
    const first = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: okFetch(calls),
      store: new FileBudgetStore(path),
      rateLimit: { max: 1, windowMs: 60_000 },
    });
    expect((await first.request(sessionRequest())).status).toBe(200);
    // Simulated restart: brand-new routes + store over the same file.
    const second = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: okFetch(calls),
      store: new FileBudgetStore(path),
      rateLimit: { max: 1, windowMs: 60_000 },
    });
    const state = await new FileBudgetStore(path).load();
    expect(state.monthReservedSeconds).toBe(120);
    expect(state.sessions.c1?.ownerHash).toBeDefined();
    // Rate window survived: a new start is throttled after restart.
    expect((await second.request(sessionRequest())).status).toBe(429);
    // Owner check survived: creator can still end it after restart.
    const end = await second.request(
      new Request("http://localhost/session/tavus/c1", {
        method: "DELETE",
        headers: { "x-openbot-voice": "1" },
      }),
    );
    expect(end.status).toBe(200);
  });

  test("orphan reaper ends stale sessions and settles budget", async () => {
    const calls: { url: string; method: string }[] = [];
    const store = new MemoryBudgetStore();
    let at = 1_000_000_000_000;
    const app = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: okFetch(calls),
      store,
      now: () => at,
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    at += 121_000 + 61_000; // past 120s cap + 60s grace
    const result = await reapOrphanTavusSessions({
      store,
      env: ARCH_A_ENV,
      fetch: okFetch(calls),
      now: at,
    });
    expect(result.reaped).toEqual(["c1"]);
    const state = await store.load();
    expect(state.sessions.c1?.endedAt).toBe(at);
    expect(state.sessions.c1?.chargedSeconds).toBe(120);
  });

  test("end-call bypasses the rate limiter", async () => {
    const calls: { url: string; method: string }[] = [];
    const app = createLiveAvatarRoutes(requireUser, {
      env: ARCH_A_ENV,
      fetch: okFetch(calls),
      store: new MemoryBudgetStore(),
      rateLimit: { max: 1, windowMs: 60_000 },
    });
    expect((await app.request(sessionRequest())).status).toBe(200);
    expect((await app.request(sessionRequest())).status).toBe(429);
    for (let i = 0; i < 3; i += 1) {
      const end = await app.request(
        new Request("http://localhost/session/tavus/c1", {
          method: "DELETE",
          headers: { "x-openbot-voice": "1" },
        }),
      );
      expect(end.status).toBe(200);
    }
  });
});

describe("brain webhook", () => {
  const brainEnv = ARCH_A_ENV;
  function brainRequest(
    headers: Record<string, string>,
    body: unknown = {
      model: "loy-duet-brain",
      messages: [{ role: "user", content: "brief me" }],
    },
  ) {
    return new Request("http://localhost/brain/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  test("unauthenticated webhook is rejected; wrong secret too", async () => {
    const app = createLiveAvatarRoutes(requireUser, {
      env: brainEnv,
      store: new MemoryBudgetStore(),
      brain: async () => ({ content: "hello" }),
    });
    expect((await app.request(brainRequest({}))).status).toBe(401);
    expect(
      (
        await app.request(
          brainRequest({ authorization: "Bearer wrong-secret" }),
        )
      ).status,
    ).toBe(401);
  });

  test("bearer secret answers; HMAC signature answers; disclosure leads prompt", async () => {
    let seenSystem = "";
    const app = createLiveAvatarRoutes(requireUser, {
      env: brainEnv,
      store: new MemoryBudgetStore(),
      brain: async ({ messages }) => {
        seenSystem = messages[0]?.content ?? "";
        return { content: "Yo. Brief is clear." };
      },
    });
    const ok = await app.request(
      brainRequest({ authorization: "Bearer brain-secret-value" }),
    );
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.choices[0].message.content).toContain("Brief is clear");
    expect(seenSystem).toContain(LOY_AI_DISCLOSURE);

    const raw = JSON.stringify({
      messages: [{ role: "user", content: "hi" }],
    });
    const signature = createHmac("sha256", "brain-secret-value")
      .update(raw)
      .digest("hex");
    const signed = await app.request(
      new Request("http://localhost/brain/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-loy-tavus-signature": `sha256=${signature}`,
        },
        body: raw,
      }),
    );
    expect(signed.status).toBe(200);
  });

  test("flags off brain webhook fails closed even with the secret", async () => {
    const app = createLiveAvatarRoutes(requireUser, {
      env: { ...brainEnv, LIVE_AVATAR_ENABLED: "false" },
      store: new MemoryBudgetStore(),
      brain: async () => ({ content: "hello" }),
    });
    const response = await app.request(
      brainRequest({ authorization: "Bearer brain-secret-value" }),
    );
    expect(response.status).toBe(503);
  });

  test("tool loop runs read tools; approval tool can only request", async () => {
    let round = 0;
    const app = createLiveAvatarRoutes(requireUser, {
      env: brainEnv,
      store: new MemoryBudgetStore(),
      brain: async () => {
        round += 1;
        if (round === 1) {
          return {
            toolCalls: [
              {
                id: "t1",
                name: "loy_request_approval",
                arguments: {
                  action: "send email",
                  recipient: "rai@example.com",
                  content_summary: "intro",
                },
              },
            ],
          };
        }
        return { content: "Approval requested, not approved." };
      },
      executors: {
        requestApproval: async () => "approval card created",
      },
    });
    const response = await app.request(
      brainRequest({ authorization: "Bearer brain-secret-value" }),
    );
    expect(response.status).toBe(200);
    expect(round).toBe(2);
  });

  test("Class 3 tool names are refused in-band, never executed", async () => {
    const result = await executeLoyTool(
      { id: "x", name: "send_email", arguments: {} },
      {},
    );
    expect(JSON.parse(result).refused).toBe(true);
    const approval = await executeLoyTool(
      {
        id: "y",
        name: "loy_request_approval",
        arguments: {
          action: "publish",
          recipient: "site",
          content_summary: "post",
        },
      },
      { requestApproval: async () => "card" },
    );
    const parsed = JSON.parse(approval);
    expect(parsed.approved).toBe(false);
    expect(parsed.executed).toBe(false);
  });
});

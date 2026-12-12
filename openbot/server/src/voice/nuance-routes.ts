import { createHash } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";

/**
 * Nuance Live persona trial (local, 2026-12-11). Feature-flagged off by default:
 * nothing here activates until NUANCE_LIVE_ENABLED=true and NUANCE_API_KEY are set
 * on the server. The secret key (nk_...) never leaves the server; the browser only
 * receives a short-lived session token minted from POST /session-tokens.
 * Personas are Nuance's own (sam/sonia/mira); identity is set via system_prompt.
 * No key exists yet: first key needs mobile verification from an offered country.
 */
const PERSONAS = ["sam", "sonia", "mira"] as const;

function nuanceConfig(env: NodeJS.ProcessEnv = process.env) {
  const persona = PERSONAS.includes(env.NUANCE_PERSONA as never)
    ? (env.NUANCE_PERSONA as string)
    : "sam";
  return {
    enabled: env.NUANCE_LIVE_ENABLED === "true",
    apiKey: env.NUANCE_API_KEY?.trim() || undefined,
    persona,
    apiBase: env.NUANCE_API_BASE?.trim() || "https://api.nuancelabs.ai",
  };
}

export function createNuanceRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser);

  app.get("/config", (context) => {
    context.header("Cache-Control", "no-store");
    const config = nuanceConfig();
    return context.json({
      enabled: config.enabled,
      configured: Boolean(config.enabled && config.apiKey),
      persona: config.persona,
    });
  });

  app.post("/session-token", async (context) => {
    context.header("Cache-Control", "no-store");
    if (context.req.header("x-openbot-voice") !== "1") {
      return context.json({ error: "Invalid voice request." }, 403);
    }
    const config = nuanceConfig();
    if (!config.enabled || !config.apiKey) {
      return context.json(
        {
          error:
            "Nuance Live isn't configured yet. Set NUANCE_LIVE_ENABLED=true and NUANCE_API_KEY on the server.",
          configured: false,
        },
        503,
      );
    }
    const endUserId = createHash("sha256")
      .update(context.var.actor.id)
      .digest("hex")
      .slice(0, 32);
    let upstream: Response;
    try {
      upstream = await fetch(`${config.apiBase}/session-tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          personality: {
            persona_id: config.persona,
            system_prompt:
              "You are Loy, Taz's chief of staff. Direct, rigorous, concise. " +
              "You coordinate his work, surface blockers plainly, and never claim " +
              "something is verified when it is only reported.",
          },
          end_user_id: endUserId,
        }),
      });
    } catch {
      return context.json({ error: "Nuance Live is unreachable." }, 502);
    }
    if (!upstream.ok) {
      return context.json(
        {
          error: `Nuance Live refused the session token (${upstream.status}).`,
        },
        502,
      );
    }
    const body = (await upstream.json()) as {
      token?: string;
      expires_at?: string;
    };
    if (!body.token) {
      return context.json({ error: "Nuance Live returned no token." }, 502);
    }
    return context.json({ token: body.token, expires_at: body.expires_at });
  });

  return app;
}

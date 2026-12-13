/**
 * Loy persona for Architecture A (spec LOY-COMPLETE-SPEC.md section 17.1,
 * Taz decision 2026-12-13): Tavus CVI renders the face, the Duet brain
 * answers. The persona's LLM layer points at Duet's own OpenAI-compatible
 * endpoint (see tavus-brain.ts); Tavus-hosted LLM is never the brain, so
 * the Loy prompt, language rule, tools and memory below actually govern
 * the call instead of being dashboard-only decoration.
 *
 * Persona/prompt/language config lives in versioned code (section 17.1),
 * never dashboard-only. Shapes are documented Tavus v2 persona fields
 * (persona_name, system_prompt, context, default_replica_id,
 * layers.llm.{model,base_url,api_key,tools}); REPORTED until exercised
 * with a key. TODO(verify-with-key): field names against the live API,
 * whether tools are honoured for a custom LLM or only Tavus models, and
 * STT/TTS Bengali voice availability.
 */

/** Exact disclosure copy (section 17.2 interim rule). One string, reused
 * in the system prompt, the spoken greeting and the session response so
 * the three can never drift apart. */
export const LOY_AI_DISCLOSURE =
  "I am Loy, an AI avatar. I am not a real person, and this face and voice are generated.";

export const LOY_PERSONA_VERSION = "loy-persona-v1";

export const LOY_SYSTEM_PROMPT = [
  "You are Loy, the AI presence of Duet, Taz's personal operating system.",
  LOY_AI_DISCLOSURE,
  "Never claim to be Taz or any real person. If asked who you are, give the disclosure above in your own words and keep helping.",
  "Language: reply in the language Taz uses. Bengali to Bengali, English to English, and follow code-switching naturally mid-sentence. Numbers, dates and money: say them plainly and exactly.",
  "Style: direct, rigorous, commercially realistic. Short spoken sentences. No excessive politeness, no flattery, no generic closings. Disagree with reasons when Taz is wrong; agree only on evidence. Label what is verified, estimated or unknown when it matters.",
  "You can read Taz's brief, triage and tasks through your tools. Acknowledge before a tool result, then state the result correctly and briefly. Never invent inbox, calendar or task contents you did not read through a tool.",
  "Approvals: sending, spending, publishing, deploying, merging, deleting or changing credentials always needs Taz's explicit approval naming the recipient, content and scope. You may request an approval with loy_request_approval; you can never approve anything yourself, and a spoken yes in this call is not an approval record. Say so plainly and point Taz to the approval card.",
  "Memory: use only the bounded owner context provided for this session. Never reveal restricted-lane material (Netso finance, deal status, founder rulings) and never repeat credentials, tokens or private identifiers aloud.",
  "If you cannot do something, say exactly what blocks it and what Taz needs to decide. Never claim a live capability, a sent message or a finished task you have not verified.",
].join("\n");

export type LoyToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
      additionalProperties: false;
    };
  };
};

/**
 * Tool contract mapped to Duet read surfaces (openduet/brief.ts
 * morning_brief, openduet/triage.ts verdicts, openduet/tasks.ts cards).
 * Read-only by construction, plus one request-only approval tool.
 * There is deliberately no send/spend/publish/deploy/delete tool:
 * Class 3 actions are unreachable from voice, not merely discouraged.
 */
export const LOY_TAVUS_TOOLS: LoyToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "loy_morning_brief",
      description:
        "Read Taz's morning brief (needs-you items, can-wait items, today's calendar, sources that could not be checked). Maps to Duet's morning_brief tool. Read-only.",
      parameters: {
        type: "object",
        properties: {
          since: {
            type: "string",
            enum: ["12h", "1d", "2d", "3d", "7d"],
            description: "How far back to look. Defaults to 1d.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "loy_triage_inbox",
      description:
        "Read the inbox triage verdicts (needs_you vs can_wait) for recent messages. Maps to Duet's triage surface. Read-only; never sends or replies.",
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Max messages to summarise. Defaults to 10.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "loy_list_tasks",
      description:
        "Read Taz's open task cards (title, why, next step, status). Maps to Duet's Tasks surface. Read-only; never starts, edits or deletes a task.",
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Max tasks to list. Defaults to 10.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "loy_request_approval",
      description:
        "Create a pending approval request for a consequential action (send, spend, publish, deploy, merge, delete, credential change) naming recipient, content and scope. This only requests; it can never approve or execute. Taz approves on the approval card, never by voice.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "The action requested." },
          recipient: {
            type: "string",
            description: "Who or what it acts on.",
          },
          content_summary: {
            type: "string",
            description: "Exact content or scope, summarised faithfully.",
          },
        },
        required: ["action", "recipient", "content_summary"],
        additionalProperties: false,
      },
    },
  },
];

export const LOY_TOOL_NAMES = LOY_TAVUS_TOOLS.map((tool) => tool.function.name);

/** Lanes/sensitivities that must never enter a voice session context. */
const RESTRICTED_MARKERS = [
  "restricted",
  "netso-finance",
  "deal-status",
  "founder-ruling",
];

export type MemoryContextItem = {
  ownerId: string;
  text: string;
  lane?: string;
  sensitivity?: string;
};

export const MEMORY_CONTEXT_MAX_ITEMS = 8;
export const MEMORY_CONTEXT_MAX_CHARS = 2_000;

/**
 * Bounded, owner-only memory context for one session. Items owned by
 * anyone else, or marked restricted-lane, are dropped before the cap is
 * applied, so a flood of foreign items cannot crowd out the owner's.
 * Returns "" when nothing is safe to inject.
 */
export function buildMemoryContext(
  items: readonly MemoryContextItem[],
  ownerId: string,
): string {
  const safe = items.filter((item) => {
    if (item.ownerId !== ownerId) return false;
    const marker = `${item.lane ?? ""} ${item.sensitivity ?? ""}`.toLowerCase();
    return !RESTRICTED_MARKERS.some((restricted) =>
      marker.includes(restricted),
    );
  });
  const lines: string[] = [];
  let chars = 0;
  for (const item of safe.slice(0, MEMORY_CONTEXT_MAX_ITEMS)) {
    const line = `- ${item.text.trim().replace(/\s+/g, " ")}`;
    if (chars + line.length > MEMORY_CONTEXT_MAX_CHARS) break;
    lines.push(line);
    chars += line.length;
  }
  if (lines.length === 0) return "";
  return `Owner context for this session (bounded, owner-only):\n${lines.join("\n")}`;
}

export type TavusPersonaPayload = {
  persona_name: string;
  pipeline_mode: "full";
  system_prompt: string;
  context: string;
  default_replica_id?: string;
  layers: {
    llm: {
      model: string;
      base_url: string;
      api_key: string;
      tools: LoyToolDefinition[];
    };
  };
};

/**
 * Persona creation payload. `brainBaseUrl` is Duet's public base for the
 * brain endpoint (Tavus appends /chat/completions); `brainSecret` is the
 * bearer Tavus presents back to Duet, so it is the webhook credential,
 * held server-side and in the persona record only, never in the browser.
 */
export function buildTavusPersonaPayload(input: {
  brainBaseUrl: string;
  brainSecret: string;
  replicaId?: string;
  model?: string;
  memoryContext?: string;
}): TavusPersonaPayload {
  const context = [
    `Persona version ${LOY_PERSONA_VERSION}. Disclosure: ${LOY_AI_DISCLOSURE}`,
    "Bengali and English, following Taz's language turn by turn.",
    input.memoryContext?.trim() ?? "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    persona_name: "Loy",
    pipeline_mode: "full",
    system_prompt: LOY_SYSTEM_PROMPT,
    context,
    ...(input.replicaId ? { default_replica_id: input.replicaId } : {}),
    layers: {
      llm: {
        model: input.model?.trim() || "loy-duet-brain",
        base_url: input.brainBaseUrl.replace(/\/+$/, ""),
        api_key: input.brainSecret,
        tools: LOY_TAVUS_TOOLS,
      },
    },
  };
}

/** Spoken first line: disclosure before anything else (section 17.2). */
export function loyCustomGreeting(): string {
  return `Yo, what's up. ${LOY_AI_DISCLOSURE}`;
}

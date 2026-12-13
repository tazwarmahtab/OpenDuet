import { createHmac, timingSafeEqual } from "node:crypto";
import { LOY_SYSTEM_PROMPT, LOY_TAVUS_TOOLS } from "./tavus-persona";

/**
 * Duet brain webhook for Architecture A. Tavus calls this as its custom
 * LLM: an OpenAI-compatible POST /chat/completions under the persona's
 * layers.llm.base_url, presenting layers.llm.api_key as a bearer token.
 * That bearer is LOY_TAVUS_BRAIN_SECRET; an HMAC-SHA256 signature of the
 * raw body in x-loy-tavus-signature is also accepted for callers that
 * sign (lifecycle callback). No secret configured, or the master flag
 * off, means fail closed: the endpoint never answers unauthenticated.
 *
 * The model itself is injected (`complete`): wiring it to Duet's real
 * agent/model stack is the activation step, named in the unit I doc.
 * Tool execution is likewise injected executors mapped to the brief /
 * triage / tasks read surfaces. What is NOT injectable is the safety
 * shape: only the four Loy tools can run, the approval tool can only
 * create a pending request, and Class 3 verbs have no executor at all.
 */

export type BrainMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: BrainToolCall[];
};

export type BrainToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type BrainCompletion =
  | { content: string }
  | { toolCalls: BrainToolCall[] };

export type BrainComplete = (input: {
  messages: BrainMessage[];
  tools: typeof LOY_TAVUS_TOOLS;
}) => Promise<BrainCompletion>;

/** Read-surface executors; each returns speakable/JSON text. */
export type LoyToolExecutors = {
  morningBrief?: (args: { since?: string }) => Promise<string>;
  triageInbox?: (args: { limit?: number }) => Promise<string>;
  listTasks?: (args: { limit?: number }) => Promise<string>;
  /** Creates a PENDING approval only. There is no approve executor. */
  requestApproval?: (args: {
    action: string;
    recipient: string;
    contentSummary: string;
  }) => Promise<string>;
};

const CLASS3_VERBS = [
  "send",
  "spend",
  "publish",
  "deploy",
  "merge",
  "delete",
  "approve",
  "pay",
  "transfer",
];

/**
 * Execute one Loy tool call. Unknown tools and any Class 3-shaped name
 * are refused in-band (the model hears the refusal and can explain it);
 * a missing executor is an honest not-wired result, never invented data.
 */
export async function executeLoyTool(
  call: BrainToolCall,
  executors: LoyToolExecutors,
): Promise<string> {
  const name = call.name.toLowerCase();
  if (
    CLASS3_VERBS.some((verb) => name.includes(verb)) &&
    name !== "loy_request_approval"
  ) {
    return JSON.stringify({
      refused: true,
      reason:
        "Consequential actions cannot run from voice. Use loy_request_approval; Taz approves on the approval card.",
    });
  }
  switch (call.name) {
    case "loy_morning_brief":
      if (!executors.morningBrief) return notWired("morning brief");
      return executors.morningBrief({
        ...(typeof call.arguments.since === "string"
          ? { since: call.arguments.since }
          : {}),
      });
    case "loy_triage_inbox":
      if (!executors.triageInbox) return notWired("inbox triage");
      return executors.triageInbox({
        ...(typeof call.arguments.limit === "number"
          ? { limit: call.arguments.limit }
          : {}),
      });
    case "loy_list_tasks":
      if (!executors.listTasks) return notWired("task list");
      return executors.listTasks({
        ...(typeof call.arguments.limit === "number"
          ? { limit: call.arguments.limit }
          : {}),
      });
    case "loy_request_approval": {
      const {
        action,
        recipient,
        content_summary: contentSummary,
      } = call.arguments;
      if (
        typeof action !== "string" ||
        typeof recipient !== "string" ||
        typeof contentSummary !== "string" ||
        !action.trim() ||
        !recipient.trim() ||
        !contentSummary.trim()
      ) {
        return JSON.stringify({
          refused: true,
          reason:
            "Approval request needs action, recipient and content_summary, all named.",
        });
      }
      if (!executors.requestApproval) return notWired("approval requests");
      const result = await executors.requestApproval({
        action,
        recipient,
        contentSummary,
      });
      // Whatever the executor returns, the voice layer restates the
      // invariant so the model cannot narrate an approval that the
      // record does not contain.
      return JSON.stringify({
        approvalRequested: true,
        approved: false,
        executed: false,
        note: "Pending only. Taz approves on the approval card; a spoken yes is not an approval.",
        detail: result,
      });
    }
    default:
      return JSON.stringify({
        refused: true,
        reason: `Unknown tool "${call.name}". Only the Loy read tools and loy_request_approval exist.`,
      });
  }
}

function notWired(surface: string): string {
  return JSON.stringify({
    unavailable: true,
    reason: `The ${surface} surface is not wired to voice yet. Say so plainly; do not invent its contents.`,
  });
}

function secretMatches(presented: string, secret: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Authenticate a brain/callback request: bearer secret (what Tavus
 * sends for a custom LLM) or HMAC-SHA256 hex of the raw body.
 * Fail closed when no secret is configured.
 */
export function verifyBrainRequest(input: {
  authorization: string | undefined;
  signature: string | undefined;
  rawBody: string;
  secret: string | undefined;
}): boolean {
  const secret = input.secret?.trim();
  if (!secret) return false;
  const bearer = input.authorization?.startsWith("Bearer ")
    ? input.authorization.slice("Bearer ".length).trim()
    : "";
  if (bearer && secretMatches(bearer, secret)) return true;
  if (input.signature) {
    const expected = createHmac("sha256", secret)
      .update(input.rawBody)
      .digest("hex");
    const presented = input.signature.replace(/^sha256=/, "").trim();
    if (secretMatches(presented, expected)) return true;
  }
  return false;
}

const MAX_TOOL_ROUNDS = 3;
const MAX_MESSAGES = 40;

/** Parse an OpenAI-shaped chat body into bounded brain messages. */
export function parseBrainMessages(body: unknown): BrainMessage[] | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { messages?: unknown }).messages;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const messages: BrainMessage[] = [];
  for (const entry of raw.slice(-MAX_MESSAGES)) {
    if (!entry || typeof entry !== "object") continue;
    const { role, content } = entry as { role?: unknown; content?: unknown };
    if (
      role !== "system" &&
      role !== "user" &&
      role !== "assistant" &&
      role !== "tool"
    ) {
      continue;
    }
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                part && typeof part === "object" && "text" in part
                  ? String((part as { text: unknown }).text ?? "")
                  : "",
              )
              .join("")
          : "";
    messages.push({ role, content: text.slice(0, 8_000) });
  }
  return messages.length > 0 ? messages : null;
}

/**
 * Run the brain: Duet system prompt always leads (a caller-supplied
 * system message cannot replace Loy's disclosure/language/approval
 * rules), then up to MAX_TOOL_ROUNDS of tool execution, then a final
 * spoken answer. Returns plain content; transport shaping is the
 * route's job.
 */
export async function runBrain(input: {
  messages: BrainMessage[];
  complete: BrainComplete;
  executors: LoyToolExecutors;
  memoryContext?: string;
}): Promise<string> {
  const messages: BrainMessage[] = [
    {
      role: "system",
      content: input.memoryContext?.trim()
        ? `${LOY_SYSTEM_PROMPT}\n${input.memoryContext.trim()}`
        : LOY_SYSTEM_PROMPT,
    },
    ...input.messages.filter((message) => message.role !== "system"),
  ];
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const completion = await input.complete({
      messages,
      tools: LOY_TAVUS_TOOLS,
    });
    if ("content" in completion) return completion.content;
    if (round === MAX_TOOL_ROUNDS) break;
    messages.push({
      role: "assistant",
      content: "",
      toolCalls: completion.toolCalls,
    });
    for (const call of completion.toolCalls) {
      const result = await executeLoyTool(call, input.executors);
      messages.push({ role: "tool", content: result, toolCallId: call.id });
    }
  }
  return "I could not finish that lookup. Ask me again, or check Duet directly.";
}

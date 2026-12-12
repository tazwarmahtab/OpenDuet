import { useEffect, useState } from "react";
import tazAvatarFull from "@/assets/taz-avatar-full.webp";
import { Button } from "@/components/ui/button";
import { isAllowedTavusConversationUrl } from "./live-avatar-url";

/**
 * Own-stack live avatar panel (D-3: Tavus face, Gemini Live core, LiveKit
 * transport), 2026-12-11. Off by default: renders nothing unless
 * VITE_LIVE_AVATAR=true. Server contract:
 * GET /api/voice/live-avatar/config, POST /api/voice/live-avatar/session.
 * No provider secret reaches the browser. Unconfigured providers show the
 * static photorealistic poster and name exactly what is missing.
 */
const FLAG_ON = import.meta.env.VITE_LIVE_AVATAR === "true";
type Provider = "tavus" | "gemini" | "livekit";
type Phase =
  | "checking"
  | "not-configured"
  | "idle"
  | "connecting"
  | "connected"
  | "failed";
type Config = {
  enabled?: boolean;
  providers?: Record<Provider, { configured: boolean; missing: string[] }>;
};

export function LiveAvatarPanel({ name }: { name: string }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [provider, setProvider] = useState<Provider>("tavus");
  const [config, setConfig] = useState<Config | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionUrl, setSessionUrl] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);

  useEffect(() => {
    if (!FLAG_ON) return;
    let cancelled = false;
    fetch("/api/voice/live-avatar/config")
      .then(async (r) => {
        const body = (await r.json()) as Config;
        if (cancelled) return;
        setConfig(body);
        const anyConfigured =
          body.providers &&
          Object.values(body.providers).some((p) => p.configured);
        setPhase(anyConfigured ? "idle" : "not-configured");
      })
      .catch(() => {
        if (!cancelled) setPhase("not-configured");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!FLAG_ON) return null;
  const missing = config?.providers?.[provider]?.missing ?? [];
  const configured = config?.providers?.[provider]?.configured ?? false;

  async function start() {
    setError(null);
    setPhase("connecting");
    try {
      const r = await fetch("/api/voice/live-avatar/session", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openbot-voice": "1" },
        body: JSON.stringify({ provider }),
      });
      const body = (await r.json()) as {
        error?: string;
        session?: { conversationId?: string; conversationUrl?: string };
      };
      if (!r.ok) throw new Error(body.error ?? "Session failed.");
      const url = body.session?.conversationUrl;
      // Never put an unvalidated URL in the camera/mic iframe, even
      // though the server already allowlists it. Do not echo the URL.
      if (url && !isAllowedTavusConversationUrl(url))
        throw new Error("Session returned an untrusted call URL. Not joining.");
      if (url) {
        setSessionUrl(url);
        setConversationId(body.session?.conversationId ?? null);
      }
      setPhase(url ? "connected" : "idle");
      if (!url)
        setError(
          "Session token created. Joining for this provider is not wired yet.",
        );
    } catch (caught) {
      setPhase("failed");
      setError(caught instanceof Error ? caught.message : "Session failed.");
    }
  }

  async function end() {
    // End server-side first: unmounting the iframe alone leaves the
    // Tavus conversation running (and billing). On failure keep the
    // session visible so End can be retried.
    if (!conversationId) {
      setSessionUrl(null);
      setPhase("idle");
      return;
    }
    setEnding(true);
    setError(null);
    try {
      const r = await fetch(
        `/api/voice/live-avatar/session/tavus/${encodeURIComponent(conversationId)}`,
        {
          method: "DELETE",
          headers: { "x-openbot-voice": "1" },
        },
      );
      const body = (await r.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!r.ok) throw new Error(body?.error ?? "Ending the call failed.");
      setSessionUrl(null);
      setConversationId(null);
      setPhase("idle");
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Ending the call failed.",
      );
    } finally {
      setEnding(false);
    }
  }

  return (
    <section
      aria-label={`${name} live avatar`}
      className="mx-auto w-full max-w-sm p-4"
    >
      <div className="relative overflow-hidden rounded-2xl bg-black">
        {phase === "connected" &&
        sessionUrl &&
        isAllowedTavusConversationUrl(sessionUrl) ? (
          <iframe
            title={`${name} live avatar`}
            src={sessionUrl}
            allow="camera; microphone; autoplay"
            className="aspect-[3/4] w-full"
          />
        ) : (
          <img
            alt=""
            src={tazAvatarFull}
            className="aspect-[3/4] w-full object-cover"
          />
        )}
      </div>
      <fieldset className="mt-3 flex gap-2">
        <legend className="sr-only">Provider</legend>
        {(["tavus", "gemini", "livekit"] as Provider[]).map((p) => (
          <Button
            key={p}
            variant={p === provider ? "default" : "outline"}
            onClick={() => setProvider(p)}
          >
            {p}
          </Button>
        ))}
      </fieldset>
      <p className="mt-3 text-sm" role="status">
        {phase === "checking" && "Checking live avatar…"}
        {phase === "not-configured" &&
          `Live avatar not configured. Missing: ${missing.join(", ") || "server enable flag"}. Static avatar shown.`}
        {phase === "idle" &&
          (configured
            ? `${name} live avatar ready via ${provider}.`
            : `${provider} not configured. Missing: ${missing.join(", ")}.`)}
        {phase === "connecting" && "Connecting…"}
        {phase === "connected" && (error ?? "Live session created.")}
        {phase === "failed" && (error ?? "Session failed.")}
      </p>
      <div className="mt-2 flex gap-2">
        {phase === "connected" ? (
          <Button disabled={ending} onClick={() => void end()}>
            {ending ? "Ending…" : "End call"}
          </Button>
        ) : (
          <Button
            disabled={
              !configured || phase === "checking" || phase === "connecting"
            }
            onClick={() => void start()}
          >
            Start live call
          </Button>
        )}
      </div>
    </section>
  );
}

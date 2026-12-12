import { useEffect, useRef, useState } from "react";
import tazAvatarFull from "@/assets/taz-avatar-full.webp";
import { Button } from "@/components/ui/button";
import {
  loadNuanceSdk,
  type NuanceConversation,
  type NuanceState,
} from "@/lib/voice/nuance-sdk";

/**
 * Nuance Live persona trial panel (local, 2026-12-11). Off by default:
 * renders nothing unless VITE_NUANCE_LIVE=true at build time. When the server
 * has no NUANCE_API_KEY, shows the static photorealistic avatar as poster with
 * a not-configured note. The secret key never reaches the browser; the SDK
 * gets a session token from POST /api/voice/nuance/session-token.
 */
const FLAG_ON = import.meta.env.VITE_NUANCE_LIVE === "true";

type Phase = NuanceState | "not-configured" | "checking";

export function NuanceLivePanel({ name }: { name: string }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const conversationRef = useRef<NuanceConversation | null>(null);

  useEffect(() => {
    if (!FLAG_ON) return;
    let cancelled = false;
    fetch("/api/voice/nuance/config")
      .then(async (response) => {
        const body = (await response.json()) as { configured?: boolean };
        if (!cancelled) {
          setPhase(body.configured ? "idle" : "not-configured");
        }
      })
      .catch(() => {
        if (!cancelled) setPhase("not-configured");
      });
    return () => {
      cancelled = true;
      void conversationRef.current?.disconnect().catch(() => undefined);
    };
  }, []);

  if (!FLAG_ON) return null;

  async function start() {
    setError(null);
    setPhase("connecting");
    try {
      const sdk = await loadNuanceSdk();
      const conversation = sdk.createNuanceConversation({
        token: async () => {
          const response = await fetch("/api/voice/nuance/session-token", {
            method: "POST",
            headers: { "x-openbot-voice": "1" },
          });
          const body = (await response.json()) as {
            token?: string;
            error?: string;
          };
          if (!response.ok || !body.token) {
            throw new Error(body.error ?? "No session token.");
          }
          return body.token;
        },
      });
      conversationRef.current = conversation;
      conversation.onChange((event) => {
        if (event.type === "state-changed" && event.state) {
          setPhase(event.state);
        }
        if (event.type === "tracks-changed" || event.type === "avatar-ready") {
          if (videoRef.current) {
            conversation.avatar.videoTrack?.attach(videoRef.current);
          }
          if (audioRef.current) {
            conversation.avatar.audioTrack?.attach(audioRef.current);
          }
        }
      });
      await conversation.connect();
    } catch (caught) {
      setPhase("failed");
      setError(caught instanceof Error ? caught.message : "Call failed.");
    }
  }

  async function stop() {
    await conversationRef.current?.disconnect().catch(() => undefined);
    conversationRef.current = null;
    setPhase("idle");
  }

  const live =
    phase === "connected" || phase === "connecting" || phase === "queued";

  return (
    <section
      aria-label={`${name} live persona`}
      className="mx-auto w-full max-w-sm p-4"
    >
      <div className="relative overflow-hidden rounded-2xl bg-black">
        {live ? (
          // biome-ignore lint/a11y/useMediaCaption: live WebRTC persona stream has no caption track; status text below announces state
          <video
            ref={videoRef}
            autoPlay
            playsInline
            className="aspect-[3/4] w-full object-cover"
          />
        ) : (
          <img
            alt=""
            src={tazAvatarFull}
            className="aspect-[3/4] w-full object-cover"
          />
        )}
        {/* biome-ignore lint/a11y/useMediaCaption: live WebRTC persona audio has no caption track; status text below announces state */}
        <audio ref={audioRef} autoPlay />
      </div>
      <p className="mt-3 text-sm" role="status">
        {phase === "checking" && "Checking live persona…"}
        {phase === "not-configured" &&
          "Live persona not configured yet. Static avatar shown."}
        {phase === "idle" && `${name} live persona ready.`}
        {phase === "connecting" && "Connecting…"}
        {phase === "queued" && "Queued for a live slot…"}
        {phase === "connected" && "Live."}
        {phase === "disconnected" && "Call ended."}
        {phase === "failed" && (error ?? "Call failed.")}
      </p>
      <div className="mt-2 flex gap-2">
        {live ? (
          <Button onClick={() => void stop()}>End call</Button>
        ) : (
          <Button
            disabled={phase === "checking" || phase === "not-configured"}
            onClick={() => void start()}
          >
            Start live call
          </Button>
        )}
      </div>
    </section>
  );
}

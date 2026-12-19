import {
  IconLoader2,
  IconMessageCircle,
  IconMicrophone,
  IconMicrophoneOff,
  IconSettings,
  IconX,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import {
  AbstractAvatar,
  PhotorealAvatar,
} from "@/components/agents/abstract-avatar";
import { HeyGenLiveAvatar } from "@/components/channels/heygen-live-avatar";
import { IconWaveform } from "@/components/icons/waveform";
import { safeErrorMessage } from "@/components/shell/route-states";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LiveWaveform } from "@/components/ui/live-waveform";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { useReplySpeech } from "@/lib/avatar/speech";
import { EASE_OUT, ENTRANCE_SECONDS } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { float32ToPcm16, resampleTo24k } from "@/lib/voice/heygen-avatar";
import {
  emitHeyGenPresence,
  HEYGEN_AVATAR_ON,
  type HeyGenPresencePhase,
  type HeyGenPresenceState,
  heyGenPresenceForExpandedCall,
  isHeyGenPresenceState,
  resetHeyGenPresence,
} from "@/lib/voice/heygen-presence";
import type { useVoiceCall } from "@/lib/voice/use-voice-call";
import { queryClient } from "@/query-client";

/**
 * The character's state for a call. A failed call is `concerned`, never
 * idle, and outranks a stale speaking/listening flag; interruption still
 * wins its brief beat. Exported pure so the mapping is test-proven.
 */
export function voiceCallAvatarState(input: {
  failed: boolean;
  interrupted: boolean;
  speaking: boolean;
  taskRunning: boolean;
  listening: boolean;
  muted: boolean;
}):
  | "concerned"
  | "interrupted"
  | "speaking"
  | "thinking"
  | "listening"
  | "idle" {
  if (input.failed) return "concerned";
  if (input.interrupted) return "interrupted";
  if (input.speaking) return "speaking";
  if (input.taskRunning) return "thinking";
  if (input.listening && !input.muted) return "listening";
  return "idle";
}

/**
 * The live avatar's imperative handle (contract with
 * heygen-live-avatar.tsx). The call's own output audio (English or
 * Bengali, as spoken) is streamed to the avatar as PCM16 audio-in so
 * its mouth follows the real voice; the avatar's own audio is muted
 * so it never doubles the call. `speakText` (server TTS) stays for
 * text-only surfaces, not this call.
 */
type HeyGenLiveAvatarHandle = {
  speakText: (text: string) => unknown;
  speakPcmChunk: (pcm: ArrayBuffer | Uint8Array) => boolean;
  endSpeak: () => boolean;
  interrupt: () => unknown;
  setListening: (listening: boolean) => unknown;
  start: () => unknown;
  stop: () => unknown;
};

export function VoiceCallWidget({
  call,
  agentId,
  name,
  avatarSeed,
  taskRunning,
}: {
  call: ReturnType<typeof useVoiceCall>;
  agentId: string;
  name: string;
  avatarSeed: string;
  taskRunning: boolean;
}) {
  const { state, session, minimized, setMinimized } = call;
  const { data: user } = useQuery(currentUserQueryOptions(), queryClient);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const [captions, setCaptions] = useState(false);
  const reduceMotion = useReducedMotion();
  // Real interruption: the Bot was speaking and the person started talking
  // (session clears `speaking` and sets `listening` on user speech). The
  // character reacts for a beat — mouth shuts, head pulls back — then listens.
  const [interrupted, setInterrupted] = useState(false);
  const wasSpeaking = useRef(false);
  // HeyGen live avatar (flag-gated, expanded call only; minimized stays
  // the character). With the flag off none of these effects emit, call
  // the provider, or change what renders.
  const heygenRef = useRef<HeyGenLiveAvatarHandle | null>(null);
  // Barge-in tail suppression: the feed effect's cleanup runs before
  // the interrupt effect in the same commit, so cleanup cannot rely
  // on the interrupt having fired. It reads the latest call state
  // (updated every render): listening while no longer speaking is
  // the person talking over the avatar, and the pending tail must
  // be dropped, not flushed after agent.interrupt. bargeInRef also
  // guards any flush landing after the interrupt effect itself.
  const bargeInRef = useRef(false);
  const callStateRef = useRef({ listening: false, speaking: false });
  callStateRef.current = {
    listening: state.listening,
    speaking: state.speaking,
  };
  // Real session phase/state as reported by the live component.
  // Presence is live only when phase is live; idle/connecting/
  // failed/stopped publish fallback, never a phantom live session.
  const [heygenPhase, setHeygenPhase] = useState<HeyGenPresencePhase>("idle");
  const [heygenReportedState, setHeygenReportedState] =
    useState<HeyGenPresenceState>("idle");
  const visible = state.phase !== "idle";
  const expanded = visible && !minimized;
  const heygenLive = HEYGEN_AVATAR_ON && expanded;
  const avatarState = voiceCallAvatarState({
    failed: state.phase === "error",
    interrupted,
    speaking: state.speaking,
    taskRunning,
    listening: state.listening,
    muted: state.muted,
  });
  useEffect(() => {
    if (wasSpeaking.current && state.listening && !state.speaking) {
      bargeInRef.current = true;
      setInterrupted(true);
      // The person started talking over the avatar: stop its speech now,
      // not at the end of its sentence.
      // No-op unless a session is live; never throws into the effect.
      try {
        if (heygenLive) void heygenRef.current?.interrupt();
      } catch {
        /* avatar not live: interruption is call-only */
      }
      const timer = setTimeout(() => setInterrupted(false), 950);
      wasSpeaking.current = state.speaking;
      return () => clearTimeout(timer);
    }
    wasSpeaking.current = state.speaking;
  }, [heygenLive, state.listening, state.speaking]);
  // Session start is the person's explicit tap on the component's
  // "Start live avatar" button (a credit-spending act is never
  // auto-started by expanding a call). Stop follows the expanded call:
  // minimize/end/unmount stops it so a hidden session never keeps
  // billing.
  useEffect(() => {
    if (!heygenLive) return;
    return () => {
      void heygenRef.current?.stop();
    };
  }, [heygenLive]);
  // Listening pose follows the real call state (muted is not listening).
  useEffect(() => {
    if (!heygenLive) return;
    // No-op unless a session is live; never throws into the effect.
    try {
      void heygenRef.current?.setListening(state.listening && !state.muted);
    } catch {
      /* avatar not live: listening pose is call-only */
    }
  }, [heygenLive, state.listening, state.muted]);
  // Audio-in feed: stream the call's real output to the avatar while
  // it speaks, 24 kHz PCM16 in ~0.25 s chunks, speak_end at utterance
  // end. Capture is best-effort: any failure leaves the call untouched
  // and the avatar in listening/idle, never a broken call.
  const outputStream = state.output;
  const callSpeaking = state.speaking;
  useEffect(() => {
    if (!heygenLive || !outputStream || !callSpeaking) return;
    // A new utterance re-arms the feed after any earlier barge-in.
    bargeInRef.current = false;
    let context: AudioContext | null = null;
    let processor: ScriptProcessorNode | null = null;
    let pending: Float32Array[] = [];
    let pendingSamples = 0;
    const flushPending = () => {
      if (bargeInRef.current) {
        // Interrupted: drop the tail, never flush it after
        // agent.interrupt.
        pending = [];
        pendingSamples = 0;
        return;
      }
      if (!context || pendingSamples === 0) return;
      const merged = new Float32Array(pendingSamples);
      let offset = 0;
      for (const part of pending) {
        merged.set(part, offset);
        offset += part.length;
      }
      pending = [];
      pendingSamples = 0;
      heygenRef.current?.speakPcmChunk(
        float32ToPcm16(resampleTo24k(merged, context.sampleRate)),
      );
    };
    try {
      context = new AudioContext();
      // Autoplay policy can leave a fresh context suspended, which
      // would silently starve the avatar of audio-in.
      void context.resume().catch(() => undefined);
      const source = context.createMediaStreamSource(outputStream);
      processor = context.createScriptProcessor(4096, 1, 1);
      const rate = context.sampleRate;
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        pending.push(new Float32Array(channel));
        pendingSamples += channel.length;
        if (pendingSamples >= rate / 4) flushPending();
      };
      source.connect(processor);
      processor.connect(context.destination);
    } catch {
      // No capture in this browser: avatar stays visual-idle.
    }
    return () => {
      // Flush the pending tail (<0.25 s) before speak_end so the
      // last syllable reaches the avatar instead of being dropped.
      // Barge-in exception: this cleanup runs before the interrupt
      // effect, so read the latest call state directly. Listening
      // while no longer speaking means the person talked over the
      // avatar; suppress the flush so no tail lands after
      // agent.interrupt. endSpeak still runs: after an interrupt
      // the client suppresses its frame and only re-arms the feed.
      const bargedIn =
        bargeInRef.current ||
        (callStateRef.current.listening && !callStateRef.current.speaking);
      if (!bargedIn) flushPending();
      heygenRef.current?.endSpeak();
      processor?.disconnect();
      void context?.close().catch(() => undefined);
    };
  }, [heygenLive, outputStream, callSpeaking]);
  // Publish presence for the header character. Mode is live only
  // while the component reports a real live session; idle,
  // connecting, failed and stopped publish fallback. State merges
  // the call-derived state (thinking from taskRunning, concerned on
  // call failure) with the session report so neither overwrites
  // the other with a stale value. Reset on minimize/end/unmount.
  useEffect(() => {
    if (!heygenLive) return;
    return () => {
      setHeygenPhase("idle");
      setHeygenReportedState("idle");
      resetHeyGenPresence();
    };
  }, [heygenLive]);
  useEffect(() => {
    if (!heygenLive) return;
    emitHeyGenPresence(
      heyGenPresenceForExpandedCall({
        phase: heygenPhase,
        callState: avatarState,
        reportedState: heygenReportedState,
      }),
    );
  }, [avatarState, heygenLive, heygenPhase, heygenReportedState]);
  // Phoneme caller: the reply transcript is the only utterance text this
  // realtime call exposes (no TTS duration/word marks), so the timeline is
  // anchored at speaking-start with estimated duration and blended with
  // the real output envelope. Labelled reply-transcript/estimated-duration
  // on the avatar; envelope alone when no reply text has arrived.
  const speech = useReplySpeech(state.reply, state.speaking);
  // No autofocus on hangup: opening a call must not steal focus (C-D7).
  if (!visible) return null;
  const connecting = state.phase === "connecting";
  const failed = state.phase === "error";
  const status = failed
    ? "Call unavailable"
    : connecting
      ? "Connecting…"
      : state.speaking
        ? `${name} is speaking`
        : taskRunning
          ? "Working on your request"
          : state.muted
            ? "Your microphone is muted"
            : state.listening
              ? "Listening to you"
              : "Ready when you are";
  const duration = `${Math.floor(state.seconds / 60)}:${String(state.seconds % 60).padStart(2, "0")}`;
  const transition = {
    duration: reduceMotion ? 0 : ENTRANCE_SECONDS,
    ease: EASE_OUT,
  };
  return (
    <motion.section
      aria-label={`Voice call with ${name}`}
      initial={{ opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : -8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transition}
      className="absolute top-4 right-4 z-20 w-[min(22.95rem,calc(100%-2rem))] rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-lg dark:border-transparent"
    >
      <div className="mb-3 flex items-center justify-between gap-3 px-1 text-[0.65rem] text-muted-foreground">
        <span className="truncate" role="status" title={status}>
          {status}
        </span>
        <span aria-hidden className="shrink-0 tabular-nums">
          {duration}
        </span>
        <span className="sr-only">Call in progress</span>
      </div>
      {minimized ? (
        <div className="flex items-center gap-3">
          <AbstractAvatar
            id={agentId}
            name={name}
            seed={avatarSeed}
            size={32}
            state={avatarState}
          />
          <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
          <Button
            aria-label={
              state.muted ? "Unmute your microphone" : "Mute your microphone"
            }
            aria-pressed={state.muted}
            className="size-11 rounded-full"
            disabled={connecting || failed}
            onClick={session.mute}
            size="icon-sm"
            title={state.muted ? "Unmute" : "Mute"}
            variant="ghost"
          >
            {state.muted ? (
              <IconMicrophoneOff className="size-4" />
            ) : (
              <IconMicrophone className="size-4" />
            )}
          </Button>
          <Button
            aria-label="Expand voice call"
            className="size-11 rounded-full"
            title="Expand call"
            variant="ghost"
            size="icon-sm"
            onClick={() => setMinimized(false)}
          >
            <IconWaveform className="size-4" />
          </Button>
          <Button
            aria-label="End voice call"
            title="End call"
            variant="destructive"
            size="icon-sm"
            className="size-11 rounded-full"
            onClick={session.end}
          >
            <IconX className="size-4" />
          </Button>
        </div>
      ) : (
        <>
          {/* Expanded call: the transparent living character, large, lip-synced
              to the real call output stream. No disc, ring or plate behind it. */}
          <div className="flex flex-col items-center gap-1 px-4">
            <div title={name}>
              {HEYGEN_AVATAR_ON ? (
                <HeyGenLiveAvatar
                  muteRemoteAudio
                  fallback={
                    <AbstractAvatar
                      audio={state.output ?? null}
                      id={agentId}
                      name={name}
                      seed={avatarSeed}
                      size={208}
                      speech={speech}
                      state={avatarState}
                    />
                  }
                  onModeChange={(phase: HeyGenPresencePhase) => {
                    setHeygenPhase(phase);
                  }}
                  onStateChange={(reported: unknown) => {
                    // The session's own report refines presence; an
                    // unrecognised report never corrupts the store.
                    // Presence itself is emitted by the effect above,
                    // merged with the call state, live only on a
                    // real live phase.
                    if (isHeyGenPresenceState(reported)) {
                      setHeygenReportedState(reported);
                    }
                  }}
                  ref={(handle: HeyGenLiveAvatarHandle | null) => {
                    heygenRef.current = handle;
                  }}
                  size={208}
                  state={avatarState}
                />
              ) : (
                <AbstractAvatar
                  audio={state.output ?? null}
                  id={agentId}
                  name={name}
                  seed={avatarSeed}
                  size={208}
                  speech={speech}
                  state={avatarState}
                />
              )}
              {/* Disclosure line: rendered by HeyGenLiveAvatar itself
                  whenever the flag is on ("Live mode uses an AI stock
                  avatar. It is not Taz and not a human."); not
                  duplicated here. Presence carries disclosure:true. */}
            </div>
            <div className="flex h-9 w-full items-center gap-3">
              <div className="min-w-0 flex-1">
                {connecting ? (
                  <IconLoader2 className="mx-auto size-4 text-muted-foreground motion-safe:animate-spin" />
                ) : (
                  <LiveWaveform
                    stream={
                      state.speaking
                        ? state.output
                        : state.muted
                          ? undefined
                          : state.stream
                    }
                    className="w-full text-muted-foreground"
                    height={28}
                  />
                )}
              </div>
              <div
                title={state.muted ? "You · microphone muted" : "You"}
                className="relative flex size-[40px] shrink-0 items-center justify-center"
              >
                {user?.image && user.image !== failedImage ? (
                  <img
                    src={user.image}
                    alt="You"
                    className="size-full rounded-full object-cover"
                    onError={() => setFailedImage(user.image ?? null)}
                  />
                ) : (
                  <span
                    role="img"
                    aria-label={user?.name ? `${user.name} (you)` : "You"}
                  >
                    <PhotorealAvatar phaseMs={-1700} size={40} />
                  </span>
                )}
                {state.muted && (
                  <span className="absolute -bottom-1 -right-1 rounded-full bg-card p-1">
                    <IconMicrophoneOff className="size-2.5" />
                    <span className="sr-only">Your microphone is muted</span>
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="mt-4 flex items-center justify-between gap-4 px-4">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label="Call settings"
                    title="Call settings"
                    variant="secondary"
                    size="icon"
                    className="size-12 rounded-full"
                  />
                }
              >
                <IconSettings className="size-5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="bottom" align="start" className="w-48">
                <DropdownMenuCheckboxItem
                  checked={captions}
                  onCheckedChange={setCaptions}
                >
                  Show live captions
                </DropdownMenuCheckboxItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              aria-label="Return to chat"
              title="Return to chat · keep call open"
              variant="secondary"
              size="icon"
              className="size-12 rounded-full"
              onClick={() => setMinimized(true)}
            >
              <IconMessageCircle className="size-5" />
            </Button>
            <Button
              aria-label={
                state.muted ? "Unmute your microphone" : "Mute your microphone"
              }
              aria-pressed={state.muted}
              disabled={connecting || failed}
              title={
                state.muted
                  ? "Unmute your microphone"
                  : "Mute your microphone · you’ll still hear the Bot"
              }
              variant="secondary"
              size="icon"
              className={cn(
                "size-12 rounded-full",
                state.muted && "bg-foreground/15 ring-1 ring-foreground/10",
              )}
              onClick={session.mute}
            >
              {state.muted ? (
                <IconMicrophoneOff className="size-5" />
              ) : (
                <IconMicrophone className="size-5" />
              )}
            </Button>
            <Button
              variant="destructive"
              size="icon"
              className="size-12 rounded-full bg-rose-500 text-white hover:bg-rose-600 dark:bg-rose-500 dark:hover:bg-rose-600"
              onClick={session.end}
              aria-label="End voice call"
              title="End call"
            >
              <IconX className="size-5" />
            </Button>
          </div>
          <AnimatePresence initial={false}>
            {captions && !failed && (
              <motion.div
                key="captions"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={transition}
                className="overflow-hidden"
              >
                <div className="mt-3 h-16 overflow-y-auto rounded-xl bg-muted/40 p-2 text-xs leading-relaxed text-muted-foreground">
                  {state.reply ||
                    state.transcript ||
                    "Speak when you’re ready. This call is part of this conversation."}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          {failed && (
            <div className="mt-3 text-xs">
              <p className="text-destructive" role="alert">
                {safeErrorMessage(
                  state.error,
                  "The call could not connect. Try again.",
                )}
              </p>
              <Button
                variant="ghost"
                size="sm"
                className="mt-2 min-h-11"
                onClick={() => void session.start()}
              >
                Try again
              </Button>
            </div>
          )}
        </>
      )}
    </motion.section>
  );
}

/**
 * HeyGen LiveAvatar client core (Specialist B, client only).
 *
 * INTEGRATOR API
 * --------------
 * Flag: build-time `VITE_HEYGEN_LIVEAVATAR=true`, default OFF. Flag off,
 * nothing in this module fetches, opens a socket, or loads LiveKit; the
 * component (`@/components/channels/heygen-live-avatar`) renders its
 * fallback children only. That guarantee is pinned by a should-fail test
 * (app/tests/heygen-avatar.test.tsx, fetch counter must stay 0).
 *
 * Server contract (no provider secret ever reaches the browser):
 *   GET  /api/voice/heygen/config
 *   POST /api/voice/heygen/session        header `x-openbot-voice: 1`
 *        -> { sessionId, livekitUrl, livekitClientToken, wsUrl, mode,
 *             avatarLabel, maxSessionDuration, creditsBefore, disclosure }
 *   POST /api/voice/heygen/session/stop   { sessionId }
 *   POST /api/voice/heygen/tts            { text, lang }
 *        -> { audioBase64, sampleRate: 24000, lang }
 *
 * `livekit-client` is loaded with a dynamic import and typed locally
 * (minimal surface below). It is currently only a transitive dependency
 * via @nuancelabs/js-sdk; the coordinator adds it as a direct dependency
 * before the flag is ever turned on. Do not add it to package.json here.
 *
 * Disclosure: live mode is an AI stock avatar. It is not Taz and not a
 * human. `HEYGEN_DISCLOSURE` is the default copy; the server may override
 * it per session via `disclosure`.
 */

export const HEYGEN_DISCLOSURE =
  "Live mode uses an AI stock avatar. It is not Taz and not a human.";

export function isHeyGenEnabled(
  env: Record<string, string | boolean | undefined> | undefined,
): boolean {
  return env?.VITE_HEYGEN_LIVEAVATAR === "true";
}

/** Build-time flag. `import.meta.env` is replaced by Vite at build. */
export const HEYGEN_LIVEAVATAR_ENABLED: boolean = isHeyGenEnabled(
  typeof import.meta !== "undefined"
    ? (import.meta as { env?: Record<string, string | boolean | undefined> })
        .env
    : undefined,
);

/* ------------------------------------------------------------------ */
/* Language detection                                                  */
/* ------------------------------------------------------------------ */

export type HeyGenLang = "bn" | "en";

const BENGALI = /[\u0980-\u09FF]/g;
const LATIN = /[A-Za-z]/g;

/**
 * Bengali script wins unless Latin letters outnumber it more than 4:1
 * (e.g. an English sentence quoting one Bengali word stays English;
 * a Bengali sentence with an English loanword stays Bengali).
 */
export function detectLanguage(text: string): HeyGenLang {
  const bengali = text.match(BENGALI)?.length ?? 0;
  if (bengali === 0) return "en";
  const latin = text.match(LATIN)?.length ?? 0;
  return latin > bengali * 4 ? "en" : "bn";
}

/* ------------------------------------------------------------------ */
/* PCM16 helpers (24 kHz mono, the LiveAvatar speak format)            */
/* ------------------------------------------------------------------ */

export const PCM_SAMPLE_RATE = 24000;
/** 1 second of PCM16 mono at 24 kHz. */
export const PCM_CHUNK_BYTES = PCM_SAMPLE_RATE * 2;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP)
    binary += String.fromCharCode(...bytes.subarray(i, i + STEP));
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Split PCM16 audio into 1-second chunks. A trailing odd byte (half a
 * sample) is dropped rather than sent as a corrupt frame.
 */
export function chunkPcm16(
  pcm: ArrayBuffer | Uint8Array,
  chunkBytes: number = PCM_CHUNK_BYTES,
): Uint8Array[] {
  const bytes = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const usable = bytes.length - (bytes.length % 2);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < usable; offset += chunkBytes)
    chunks.push(bytes.subarray(offset, Math.min(offset + chunkBytes, usable)));
  return chunks;
}

/** Exactly the frame shape proven live in the 2026-12-17 harness:
 * {type:"agent.speak", audio:<base64 PCM16 24kHz mono>} then speak_end.
 * No extra fields: unproven fields risk provider rejection. */
/** Float32 [-1,1] samples -> PCM16 little-endian bytes, clamped. */
export function float32ToPcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, Math.round(clamped * 32767), true);
  }
  return out;
}

/** Linear resample mono Float32 to the avatar's 24 kHz. Identity at 24k. */
export function resampleTo24k(
  samples: Float32Array,
  fromRate: number,
): Float32Array {
  if (fromRate === PCM_SAMPLE_RATE || samples.length === 0) return samples;
  const ratio = fromRate / PCM_SAMPLE_RATE;
  const length = Math.floor(samples.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(lo + 1, samples.length - 1);
    out[i] =
      (samples[lo] ?? 0) * (1 - (pos - lo)) + (samples[hi] ?? 0) * (pos - lo);
  }
  return out;
}

export type SpeakMessage =
  | { type: "agent.speak"; audio: string }
  | { type: "agent.speak_end" };

export function buildSpeakMessages(
  pcm: ArrayBuffer | Uint8Array,
): SpeakMessage[] {
  const messages: SpeakMessage[] = chunkPcm16(pcm).map((chunk) => ({
    type: "agent.speak",
    audio: bytesToBase64(chunk),
  }));
  messages.push({ type: "agent.speak_end" });
  return messages;
}

/* ------------------------------------------------------------------ */
/* Chroma key: green screen -> transparent, feathered + despilled      */
/* ------------------------------------------------------------------ */

export type ChromaKeyOptions = {
  /** Green dominance at/below which a pixel is fully opaque. */
  low?: number;
  /** Green dominance at/above which a pixel is fully transparent. */
  high?: number;
  /** 0..1, how hard residual green fringe is pulled down on kept pixels. */
  despill?: number;
};

/**
 * In-place green-screen key over RGBA pixels. Dominance is
 * `g - max(r, b)`: skin, hair and clothing sit near or below zero, the
 * screen sits far above. Alpha feathers smoothly between `low` and
 * `high`; kept pixels are despilled so edges do not glow green.
 * Pure and exported for tests; the component feeds it canvas ImageData.
 */
export function chromaKeyPixels(
  data: Uint8ClampedArray,
  options: ChromaKeyOptions = {},
): Uint8ClampedArray {
  const low = options.low ?? 18;
  const high = options.high ?? 90;
  const despill = options.despill ?? 0.9;
  const span = Math.max(1, high - low);
  for (let i = 0; i + 3 < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const dominance = g - Math.max(r, b);
    if (dominance <= low) {
      if (dominance > 0) data[i + 1] = Math.round(g - dominance * despill);
      continue;
    }
    if (dominance >= high) {
      data[i + 3] = 0;
      continue;
    }
    const t = (dominance - low) / span;
    const feather = t * t * (3 - 2 * t); // smoothstep
    data[i + 3] = Math.round(data[i + 3] * (1 - feather));
    data[i + 1] = Math.round(g - dominance * despill);
  }
  return data;
}

/** Contain-fit `srcAspect` (w/h) inside a square-ish box, aspect preserved. */
export function containFit(
  boxWidth: number,
  boxHeight: number,
  srcAspect: number,
): { width: number; height: number; x: number; y: number } {
  if (!(srcAspect > 0) || boxWidth <= 0 || boxHeight <= 0)
    return { width: boxWidth, height: boxHeight, x: 0, y: 0 };
  const boxAspect = boxWidth / boxHeight;
  const width = srcAspect > boxAspect ? boxWidth : boxHeight * srcAspect;
  const height = srcAspect > boxAspect ? boxWidth / srcAspect : boxHeight;
  return {
    width,
    height,
    x: (boxWidth - width) / 2,
    y: (boxHeight - height) / 2,
  };
}

/** Backing-store size for a CSS size, DPR capped (default cap 2). */
export function canvasBackingSize(
  cssSize: number,
  devicePixelRatio: number,
  dprCap = 2,
): number {
  const dpr = Math.min(Math.max(devicePixelRatio || 1, 1), dprCap);
  return Math.max(1, Math.round(cssSize * dpr));
}

/* ------------------------------------------------------------------ */
/* Avatar state reducer (pure)                                         */
/* ------------------------------------------------------------------ */

export type HeyGenAvatarState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "concerned";

export type HeyGenAvatarEvent =
  | { type: "speak_started" }
  | { type: "speak_ended" }
  | { type: "speak_interrupted" }
  | { type: "interrupt_requested" }
  | { type: "listening_started" }
  | { type: "listening_stopped" }
  | { type: "thinking" }
  | { type: "error" }
  | { type: "reset" };

export function heyGenAvatarReducer(
  state: HeyGenAvatarState,
  event: HeyGenAvatarEvent,
): HeyGenAvatarState {
  switch (event.type) {
    case "speak_started":
      return "speaking";
    case "speak_ended":
      return state === "speaking" || state === "thinking" ? "idle" : state;
    case "speak_interrupted":
    case "interrupt_requested":
      return state === "speaking" || state === "thinking"
        ? "interrupted"
        : state;
    case "listening_started":
      // Listening never masks speech; barge-in arrives as an interrupt.
      return state === "speaking" ? state : "listening";
    case "listening_stopped":
      return state === "listening" ? "idle" : state;
    case "thinking":
      return state === "speaking" ? state : "thinking";
    case "error":
      return "concerned";
    case "reset":
      return "idle";
  }
}

/** Map a raw control-WS frame to a reducer event, or null if unknown. */
export function parseControlEvent(
  raw: string | Record<string, unknown>,
): HeyGenAvatarEvent | null {
  let frame: Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else frame = raw;
  const name = String(frame.type ?? frame.event ?? "")
    .toLowerCase()
    .replace(/^agent\./, "");
  switch (name) {
    case "speak_started":
    case "speaking_started":
      return { type: "speak_started" };
    case "speak_ended":
    case "speaking_ended":
    case "speak_end":
      return { type: "speak_ended" };
    case "speak_interrupted":
    case "interrupted":
      return { type: "speak_interrupted" };
    case "listening_started":
    case "start_listening":
      return { type: "listening_started" };
    case "listening_stopped":
    case "stop_listening":
      return { type: "listening_stopped" };
    case "thinking":
      return { type: "thinking" };
    case "error":
      return { type: "error" };
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Session client                                                      */
/* ------------------------------------------------------------------ */

export type HeyGenPhase = "idle" | "connecting" | "live" | "failed" | "stopped";

export type HeyGenSession = {
  sessionId: string;
  livekitUrl: string;
  livekitClientToken: string;
  wsUrl: string;
  mode?: string;
  avatarLabel?: string;
  maxSessionDuration?: number;
  creditsBefore?: number;
  disclosure?: string;
};

export type HeyGenConfig = {
  enabled?: boolean;
  disclosure?: string;
  avatarLabel?: string;
  mode?: string;
  [key: string]: unknown;
};

/* Minimal local LiveKit surface; the real types arrive with the dep. */
export type LiveKitTrackLike = {
  kind: string;
  attach(element: HTMLMediaElement): HTMLMediaElement;
  detach(element?: HTMLMediaElement): HTMLMediaElement[];
};
export type LiveKitRoomLike = {
  on(event: string, handler: (...args: never[]) => void): unknown;
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void> | void;
  remoteParticipants?: Map<
    string,
    {
      trackPublications?: Map<
        string,
        { track?: LiveKitTrackLike | null; kind?: string }
      >;
    }
  >;
};
export type LiveKitModuleLike = {
  Room: new (options?: Record<string, unknown>) => LiveKitRoomLike;
  RoomEvent?: Record<string, string>;
};

export type HeyGenMedia = {
  video: HTMLVideoElement;
  audio: HTMLAudioElement;
};

/** Structural fetch type (avoids Bun/DOM `typeof fetch` mismatch). */
export type HeyGenFetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type HeyGenClientOptions = {
  onState?: (event: HeyGenAvatarEvent) => void;
  onPhase?: (phase: HeyGenPhase) => void;
  onError?: (error: Error) => void;
  onSession?: (session: HeyGenSession) => void;
  /** Called when TTS is unavailable so the caller can speak another way. */
  onSpeakFallback?: (text: string, error: Error) => void;
  fetchFn?: HeyGenFetchFn;
  webSocketFactory?: (url: string) => WebSocket;
  loadLiveKit?: () => Promise<LiveKitModuleLike>;
  basePath?: string;
  /** Bound on LiveKit disconnect during teardown (tests inject small). */
  roomDisconnectTimeoutMs?: number;
  /** Bound on LiveKit connect during start (tests inject small). */
  roomConnectTimeoutMs?: number;
};

const VOICE_HEADER = { "x-openbot-voice": "1" } as const;

async function defaultLoadLiveKit(): Promise<LiveKitModuleLike> {
  // Coordinator adds `livekit-client` as a direct dependency before the
  // flag is enabled; until then it exists only transitively via the
  // Nuance SDK and is not resolvable from this package, hence ts-ignore
  // (not ts-expect-error: it must stay valid once the dep lands).
  // biome-ignore lint/suspicious/noTsIgnore: dep lands via coordinator, see above
  // @ts-ignore -- see above
  const mod = await import("livekit-client");
  return mod as LiveKitModuleLike;
}

/** Internal: a start superseded by stop/disconnect. Never surfaced. */
class HeyGenStartCancelledError extends Error {
  constructor() {
    super("Live avatar start was stopped.");
    this.name = "HeyGenStartCancelledError";
  }
}

/** Internal: retrying a retained server-session stop failed again. */
class HeyGenPendingStopError extends Error {
  constructor(cause: Error) {
    super(cause.message);
    this.name = "HeyGenPendingStopError";
  }
}

const DEFAULT_ROOM_DISCONNECT_TIMEOUT_MS = 3000;
const DEFAULT_ROOM_CONNECT_TIMEOUT_MS = 20_000;

async function withTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  label = "disconnect",
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`LiveKit ${label} timed out.`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class HeyGenAvatarClient {
  session: HeyGenSession | null = null;
  phase: HeyGenPhase = "idle";

  private readonly options: HeyGenClientOptions;
  private readonly fetchFn: HeyGenFetchFn;
  private readonly basePath: string;
  private room: LiveKitRoomLike | null = null;
  private socket: WebSocket | null = null;
  private media: HeyGenMedia | null = null;
  private attached: LiveKitTrackLike[] = [];
  private startPromise: Promise<HeyGenSession> | null = null;
  private stopPromise: Promise<void> | null = null;
  /**
   * A start tapped while a stop is still in flight (D2). It queues
   * behind that stop and mints a genuinely new session once the stop
   * settles, instead of false-succeeding on the old session's already
   * resolved start promise. A later stop() cancels the queued start
   * (latest intent wins, e.g. unmount/minimize); a later start()
   * un-cancels it. Null once the queued start begins minting.
   */
  private queuedStart: { cancelled: boolean } | null = null;
  /** Avatar is voicing audio we sent (chunk or whole utterance). */
  private speaking = false;
  /**
   * Barge-in: interrupt() while speaking suppresses the audio feed's
   * tail. Any speakPcmChunk arriving after agent.interrupt (the feed
   * cleanup flush) is dropped, and the following endSpeak sends no
   * agent.speak_end frame; it only clears this suppression so the
   * next utterance flows.
   */
  private suppressSpeakTail = false;
  private teardownPromise: Promise<void> | null = null;
  /** Gate a retry start waits on after an unexpected disconnect. */
  private settlingPromise: Promise<void> | null = null;
  /**
   * Session id whose server stop has not succeeded yet (stop POST
   * failed, or a session response was incomplete). Retained so the
   * stop is retryable and a new session never orphans the old one:
   * start() retries this stop before minting anything new.
   */
  private pendingStopSessionId: string | null = null;
  /**
   * Generation/cancellation token. Every start captures the current
   * generation; stop and unexpected disconnect increment it. A start
   * that resumes under a stale generation throws cancelled instead
   * of resurrecting a session the user already stopped, and stale
   * room/socket handlers can never touch a newer session.
   */
  private generation = 0;
  private stopping = false;
  private tearingDown = false;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: HeyGenClientOptions = {}) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.basePath = options.basePath ?? "/api/voice/heygen";
  }

  private setPhase(phase: HeyGenPhase) {
    this.phase = phase;
    this.options.onPhase?.(phase);
  }

  private dispatch(event: HeyGenAvatarEvent) {
    this.options.onState?.(event);
  }

  private fail(error: Error): Error {
    this.dispatch({ type: "error" });
    this.options.onError?.(error);
    return error;
  }

  private assertCurrent(generation: number) {
    if (generation !== this.generation) throw new HeyGenStartCancelledError();
  }

  async fetchConfig(): Promise<HeyGenConfig> {
    const response = await this.fetchFn(`${this.basePath}/config`);
    if (!response.ok)
      throw new Error(`Live avatar config failed (${response.status}).`);
    return (await response.json()) as HeyGenConfig;
  }

  /**
   * Idempotent while connecting/live: concurrent starts share one
   * session. A start tapped while a stop is still in flight queues
   * behind that stop and then mints a new session (D2); it never
   * resolves with the old, already-stopped session.
   */
  start(media: HeyGenMedia): Promise<HeyGenSession> {
    if (this.startPromise && (!this.stopPromise || this.queuedStart)) {
      // Latest intent wins: re-tapping Start un-cancels a queued start
      // that a stop() after it had cancelled.
      if (this.queuedStart) this.queuedStart.cancelled = false;
      return this.startPromise;
    }
    this.media = media;
    const gate = this.settlingPromise;
    const stopGate = this.stopPromise;
    const queued = stopGate ? { cancelled: false } : null;
    if (queued) this.queuedStart = queued;
    // A queued start does not bump the generation yet: the in-flight
    // stop keeps owning phase/error surfacing until it settles. The
    // generation is claimed only when minting actually begins, so a
    // stop() landing in between cancels via `queued.cancelled`.
    let generation = this.generation;
    if (!queued) {
      generation = ++this.generation;
      this.stopping = false;
    }
    const promise = (async () => {
      if (stopGate) {
        // Wait out the stop (success or failure: a failed stop leaves
        // the id retained and startInner retries it before minting).
        await stopGate.catch(() => undefined);
        if (this.queuedStart === queued) this.queuedStart = null;
        if (queued?.cancelled) throw new HeyGenStartCancelledError();
        generation = ++this.generation;
        this.stopping = false;
      }
      // After an unexpected disconnect the old teardown must settle
      // first, so a retry never races the old session's stop.
      if (gate) await gate;
      this.assertCurrent(generation);
      return this.startInner(generation);
    })().catch(async (caught) => {
      if (
        generation !== this.generation ||
        caught instanceof HeyGenStartCancelledError
      ) {
        // Stop/disconnect owns teardown and phase; never resurrect,
        // never report a failure the user asked for. Clear our own
        // promise so the next start is fresh, never this rejection.
        if (this.startPromise === promise) this.startPromise = null;
        throw new HeyGenStartCancelledError();
      }
      const error =
        caught instanceof Error ? caught : new Error("Live avatar failed.");
      if (!(caught instanceof HeyGenPendingStopError)) {
        // A session may exist server-side even though start failed:
        // stop it. If that stop fails the id stays retained and the
        // next start/stop retries it before anything new is minted.
        await this.teardownAndStop().catch((stopCaught) => {
          this.options.onError?.(
            stopCaught instanceof Error
              ? stopCaught
              : new Error("Stopping the live avatar session failed."),
          );
        });
      }
      if (this.startPromise === promise) this.startPromise = null;
      if (generation !== this.generation) throw new HeyGenStartCancelledError();
      this.setPhase("failed");
      throw this.fail(error);
    });
    this.startPromise = promise;
    return promise;
  }

  private async startInner(generation: number): Promise<HeyGenSession> {
    this.setPhase("connecting");
    if (this.session || this.pendingStopSessionId) {
      // A previous session's stop never succeeded. Retry it before
      // minting a new (billing) session; failure keeps the id and
      // fails this start without a second automatic stop attempt.
      try {
        await this.teardownAndStop();
      } catch (caught) {
        throw new HeyGenPendingStopError(
          caught instanceof Error
            ? caught
            : new Error("Stopping the live avatar session failed."),
        );
      }
      this.assertCurrent(generation);
    }
    const config = await this.fetchConfig();
    this.assertCurrent(generation);
    if (config.enabled === false)
      throw new Error("Live avatar is not enabled on the server.");

    const response = await this.fetchFn(`${this.basePath}/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...VOICE_HEADER },
      body: JSON.stringify({}),
    });
    const body = (await response.json().catch(() => null)) as
      | (Partial<HeyGenSession> & { error?: string })
      | null;
    // Record the id before any cancellation check: once known, a
    // stop that raced this response can stop the server session.
    if (body?.sessionId) this.pendingStopSessionId = body.sessionId;
    this.assertCurrent(generation);
    if (!response.ok || !body)
      throw new Error(
        body?.error ?? `Live avatar session failed (${response.status}).`,
      );
    const { sessionId, livekitUrl, livekitClientToken, wsUrl } = body;
    if (!sessionId || !livekitUrl || !livekitClientToken || !wsUrl)
      throw new Error("Live avatar session response was incomplete.");
    this.session = {
      ...body,
      sessionId,
      livekitUrl,
      livekitClientToken,
      wsUrl,
    };
    this.options.onSession?.(this.session);

    const livekit = await (this.options.loadLiveKit ?? defaultLoadLiveKit)();
    this.assertCurrent(generation);
    const room = new livekit.Room({ adaptiveStream: true, dynacast: true });
    this.room = room;
    const trackSubscribed =
      livekit.RoomEvent?.TrackSubscribed ?? "trackSubscribed";
    const disconnected = livekit.RoomEvent?.Disconnected ?? "disconnected";
    room.on(trackSubscribed, ((track: LiveKitTrackLike) => {
      if (generation === this.generation) this.attachTrack(track);
    }) as never);
    room.on(disconnected, (() =>
      this.handleUnexpectedDisconnect(
        generation,
        new Error("Live avatar connection ended."),
      )) as never);
    try {
      // Bounded (D3): a never-settling connect must not gate retry
      // forever. On timeout start fails, its catch tears down and
      // stops the server session, and Retry mints a new one.
      await withTimeout(
        room.connect(livekitUrl, livekitClientToken),
        this.options.roomConnectTimeoutMs ?? DEFAULT_ROOM_CONNECT_TIMEOUT_MS,
        "connect",
      );
    } catch (caught) {
      this.assertCurrent(generation);
      throw caught;
    }
    this.assertCurrent(generation);
    // Tracks published before our handler landed.
    for (const participant of room.remoteParticipants?.values() ?? [])
      for (const publication of participant.trackPublications?.values() ?? [])
        if (publication.track) this.attachTrack(publication.track);

    await this.openSocket(wsUrl, generation);
    this.assertCurrent(generation);

    if (
      typeof this.session.maxSessionDuration === "number" &&
      this.session.maxSessionDuration > 0
    ) {
      this.maxTimer = setTimeout(
        () => void this.stop().catch(() => undefined),
        this.session.maxSessionDuration * 1000,
      );
    }
    this.setPhase("live");
    this.dispatch({ type: "reset" });
    return this.session;
  }

  /**
   * LiveKit disconnected or the control WS closed under a live (or
   * connecting) session: tear down locally, stop the server session,
   * clear the start promise so Retry mints a genuinely new session.
   * A failed server stop retains the id; the retry start stops the
   * old session first (see startInner).
   */
  private handleUnexpectedDisconnect(generation: number, error: Error) {
    if (
      generation !== this.generation ||
      this.stopping ||
      this.tearingDown ||
      this.phase === "failed" ||
      this.phase === "stopped"
    )
      return;
    const disconnectGeneration = ++this.generation;
    this.setPhase("failed");
    this.dispatch({ type: "error" });
    this.options.onError?.(error);
    this.startPromise = null;
    const teardown = this.teardownAndStop().catch((caught) => {
      // If stop/a retry superseded this disconnect, that owner
      // surfaces the stop failure; do not double-report or flip
      // its phase back to failed.
      if (this.generation !== disconnectGeneration) return;
      this.setPhase("failed");
      this.options.onError?.(
        caught instanceof Error
          ? caught
          : new Error("Stopping the live avatar session failed."),
      );
    });
    // The settling gate is the teardown only, never the superseded
    // start (D3): that start is generation-cancelled and checkpoints
    // before mutating anything, but it may be parked in a hung
    // room.connect (bounded separately) or socket open. Gating retry
    // on it would strand Retry behind a promise that may not settle
    // for the full connect timeout. Teardown still gates retry, so
    // the old session's server stop always lands before a new mint.
    const settling = teardown.then(() => undefined);
    this.settlingPromise = settling;
    void settling.finally(() => {
      if (this.settlingPromise === settling) this.settlingPromise = null;
    });
  }

  private attachTrack(track: LiveKitTrackLike) {
    if (!this.media || this.attached.includes(track)) return;
    const element =
      track.kind === "video" ? this.media.video : this.media.audio;
    track.attach(element);
    this.attached.push(track);
    void element.play?.().catch(() => undefined);
  }

  private openSocket(url: string, generation: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.options.webSocketFactory
        ? this.options.webSocketFactory(url)
        : new WebSocket(url);
      this.socket = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Live avatar control channel timed out."));
      }, 15_000);
      socket.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("Live avatar control channel failed."));
      };
      socket.onmessage = (message: MessageEvent) => {
        if (generation !== this.generation) return;
        if (typeof message.data !== "string") return;
        const event = parseControlEvent(message.data);
        if (event) {
          if (event.type === "speak_started") this.speaking = true;
          if (
            event.type === "speak_ended" ||
            event.type === "speak_interrupted"
          )
            this.speaking = false;
          this.dispatch(event);
        }
      };
      socket.onclose = () => {
        if (!settled) {
          // Closed before open: start fails, its catch tears down
          // and stops the server session.
          settled = true;
          clearTimeout(timer);
          reject(new Error("Live avatar control channel closed."));
          return;
        }
        this.handleUnexpectedDisconnect(
          generation,
          new Error("Live avatar control channel closed."),
        );
      };
    });
  }

  private send(frame: Record<string, unknown>) {
    if (this.socket?.readyState !== 1 /* OPEN */)
      throw new Error("Live avatar is not connected.");
    this.socket.send(JSON.stringify(frame));
  }

  /** Send raw PCM16 24 kHz mono audio to the avatar, 1 s chunks. */
  speakPcm16(pcm: ArrayBuffer | Uint8Array): void {
    const messages = buildSpeakMessages(pcm);
    if (messages.length <= 1) throw new Error("No audio to speak.");
    if (this.phase !== "live" || this.socket?.readyState !== 1)
      throw new Error("Live avatar is not connected.");
    this.dispatch({ type: "thinking" });
    // An explicit whole utterance is a new utterance, never the
    // interrupted one's tail.
    this.suppressSpeakTail = false;
    this.speaking = true;
    for (const message of messages) this.send({ ...message });
  }

  /**
   * Streaming audio-in: send one PCM16 chunk without ending the
   * utterance (live call output feed). Call endSpeak() when the
   * utterance finishes. Silent no-op when not live, so a feed
   * racing session start/stop never throws into the call. A sent
   * chunk dispatches speaking: the avatar is voicing real audio.
   */
  speakPcmChunk(pcm: ArrayBuffer | Uint8Array): boolean {
    if (this.phase !== "live" || this.socket?.readyState !== 1) return false;
    // Barge-in tail: after agent.interrupt the feed's pending flush
    // must not re-voice the interrupted utterance. Dropped until
    // endSpeak clears the suppression.
    if (this.suppressSpeakTail) return false;
    const chunks = chunkPcm16(pcm);
    if (chunks.length === 0) return false;
    for (const chunk of chunks)
      this.send({ type: "agent.speak", audio: bytesToBase64(chunk) });
    this.speaking = true;
    this.dispatch({ type: "speak_started" });
    return true;
  }

  endSpeak(): boolean {
    if (this.suppressSpeakTail) {
      // Utterance already interrupted: no agent.speak_end frame after
      // agent.interrupt. This call only re-arms the feed.
      this.suppressSpeakTail = false;
      this.speaking = false;
      return false;
    }
    if (this.phase !== "live" || this.socket?.readyState !== 1) return false;
    this.send({ type: "agent.speak_end" });
    this.speaking = false;
    return true;
  }

  /**
   * Speak text via the server TTS route (Bengali/English auto-detected).
   * If TTS is unavailable this throws and calls `onSpeakFallback`; it
   * never pretends the avatar spoke.
   */
  async speakText(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const lang = detectLanguage(trimmed);
    if (this.phase !== "live" || this.socket?.readyState !== 1 /* OPEN */) {
      const error = new Error("Live avatar is not connected.");
      this.options.onSpeakFallback?.(trimmed, error);
      throw this.fail(error);
    }
    this.dispatch({ type: "thinking" });
    try {
      const response = await this.fetchFn(`${this.basePath}/tts`, {
        method: "POST",
        headers: { "content-type": "application/json", ...VOICE_HEADER },
        body: JSON.stringify({ text: trimmed, lang }),
      });
      const body = (await response.json().catch(() => null)) as {
        audioBase64?: string;
        sampleRate?: number;
        error?: string;
      } | null;
      if (!response.ok || !body?.audioBase64)
        throw new Error(
          body?.error ?? `Text-to-speech unavailable (${response.status}).`,
        );
      if (body.sampleRate !== undefined && body.sampleRate !== PCM_SAMPLE_RATE)
        throw new Error(
          `Text-to-speech returned ${body.sampleRate} Hz, expected ${PCM_SAMPLE_RATE} Hz.`,
        );
      this.speakPcm16(base64ToBytes(body.audioBase64));
    } catch (caught) {
      const error =
        caught instanceof Error ? caught : new Error("Text-to-speech failed.");
      this.options.onSpeakFallback?.(trimmed, error);
      throw this.fail(error);
    }
  }

  /**
   * Interrupt avatar speech. No-op (false) unless live: callers run
   * this from effects that fire before start and after stop, and it
   * must never throw into them.
   */
  interrupt(): boolean {
    if (this.phase !== "live" || this.socket?.readyState !== 1) return false;
    try {
      this.send({ type: "agent.interrupt" });
    } catch {
      return false;
    }
    // Suppress the interrupted utterance's tail: the audio feed's
    // cleanup flush lands after this frame and must be dropped, not
    // voiced. Only when actually speaking, so an idle interrupt
    // never mutes the next utterance.
    if (this.speaking) this.suppressSpeakTail = true;
    this.speaking = false;
    this.dispatch({ type: "interrupt_requested" });
    return true;
  }

  /** Listening pose. Same no-op contract as interrupt(). */
  setListening(listening: boolean): boolean {
    if (this.phase !== "live" || this.socket?.readyState !== 1) return false;
    try {
      this.send({
        type: listening ? "agent.start_listening" : "agent.stop_listening",
      });
    } catch {
      return false;
    }
    this.dispatch({
      type: listening ? "listening_started" : "listening_stopped",
    });
    return true;
  }

  /**
   * Idempotent stop. Safe during connecting: the generation token
   * cancels the in-flight start, and once the session id is known
   * the server session is stopped instead of resurrecting as live.
   * Final phase is stopped on success. If the stop POST fails
   * (non-2xx or network) the error is surfaced, phase is failed
   * (never stopped), the session id is retained, and calling stop()
   * again (or start(), which stops the old session first) retries.
   * `keepalive` is for pagehide/unmount so the stop POST survives.
   */
  stop(options: { keepalive?: boolean } = {}): Promise<void> {
    if (this.stopPromise) {
      // A start queued behind this stop (D2) is cancelled by a later
      // stop: latest intent wins, so minimize/unmount after a queued
      // Start tap never mints a hidden billing session.
      if (this.queuedStart) this.queuedStart.cancelled = true;
      return this.stopPromise;
    }
    const generation = ++this.generation;
    this.stopping = true;
    const startAtStop = this.startPromise;
    const sessionKnown = Boolean(this.session || this.pendingStopSessionId);
    this.setPhase("stopped");
    const promise = (async () => {
      try {
        if (startAtStop && !sessionKnown) {
          // Session id not known yet: wait for the start to settle
          // (its cancellation checkpoint fires once the session
          // response lands), then stop whatever it created.
          await startAtStop.catch(() => undefined);
        }
        await this.teardownAndStop(options.keepalive ?? false);
        if (generation === this.generation) {
          if (this.startPromise === startAtStop) this.startPromise = null;
          this.setPhase("stopped");
          this.dispatch({ type: "reset" });
        }
      } catch (caught) {
        const error =
          caught instanceof Error
            ? caught
            : new Error("Stopping the live avatar session failed.");
        if (generation === this.generation) {
          if (this.startPromise === startAtStop) this.startPromise = null;
          this.setPhase("failed");
          this.dispatch({ type: "error" });
          this.options.onError?.(error);
        }
        throw error;
      }
    })().finally(() => {
      if (this.stopPromise === promise) this.stopPromise = null;
    });
    this.stopPromise = promise;
    return promise;
  }

  /** Shared in-flight teardown; sequential calls after a failure retry. */
  private teardownAndStop(keepalive = false): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    const promise = this.teardownInner(keepalive).finally(() => {
      if (this.teardownPromise === promise) this.teardownPromise = null;
    });
    this.teardownPromise = promise;
    return promise;
  }

  private async postStop(sessionId: string, keepalive: boolean) {
    const response = await this.fetchFn(`${this.basePath}/session/stop`, {
      method: "POST",
      headers: { "content-type": "application/json", ...VOICE_HEADER },
      body: JSON.stringify({ sessionId }),
      keepalive,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      throw new Error(
        body?.error
          ? `${body.error} (${response.status})`
          : `Stopping the live avatar session failed (${response.status}).`,
      );
    }
  }

  private async teardownInner(keepalive: boolean): Promise<void> {
    this.tearingDown = true;
    // A torn-down session carries no speech state into the next one.
    this.speaking = false;
    this.suppressSpeakTail = false;
    try {
      if (this.maxTimer) clearTimeout(this.maxTimer);
      this.maxTimer = null;
      const sessionId =
        this.session?.sessionId ?? this.pendingStopSessionId ?? null;
      if (sessionId) this.pendingStopSessionId = sessionId;

      if (this.socket) {
        this.socket.onclose = null;
        this.socket.onerror = null;
        try {
          this.socket.close();
        } catch {
          /* already closed */
        }
        this.socket = null;
      }
      for (const track of this.attached) {
        try {
          track.detach();
        } catch {
          /* already detached */
        }
      }
      this.attached = [];
      const room = this.room;
      this.room = null;

      // The stop POST is issued BEFORE and independently of
      // room.disconnect: a hung disconnect (bounded by timeout
      // below) can never delay or swallow the billing stop.
      const stopResult = sessionId
        ? this.postStop(sessionId, keepalive).then(
            () => null,
            (caught: unknown) => caught,
          )
        : null;

      if (room) {
        try {
          await withTimeout(
            Promise.resolve().then(() => room.disconnect()),
            this.options.roomDisconnectTimeoutMs ??
              DEFAULT_ROOM_DISCONNECT_TIMEOUT_MS,
          );
        } catch {
          /* disconnect is best-effort; server stop is authoritative */
        }
      }

      if (stopResult) {
        const failure = await stopResult;
        if (failure) {
          // Retain session + id: the stop stays retryable and the
          // caller surfaces the failure with phase failed.
          throw failure instanceof Error
            ? failure
            : new Error("Stopping the live avatar session failed.");
        }
        if (this.session?.sessionId === sessionId) this.session = null;
        if (this.pendingStopSessionId === sessionId)
          this.pendingStopSessionId = null;
      }
    } finally {
      this.tearingDown = false;
    }
  }
}

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import {
  HeyGenLiveAvatar,
  type HeyGenLiveAvatarHandle,
} from "@/components/channels/heygen-live-avatar";
import {
  base64ToBytes,
  buildSpeakMessages,
  bytesToBase64,
  canvasBackingSize,
  chromaKeyPixels,
  chunkPcm16,
  containFit,
  detectLanguage,
  float32ToPcm16,
  HEYGEN_LIVEAVATAR_ENABLED,
  HeyGenAvatarClient,
  type HeyGenFetchFn,
  heyGenAvatarReducer,
  isHeyGenEnabled,
  PCM_CHUNK_BYTES,
  parseControlEvent,
  resampleTo24k,
} from "@/lib/voice/heygen-avatar";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => cleanup());
afterAll(() => GlobalRegistrator.unregister());

describe("chroma key", () => {
  test("pure green screen becomes fully transparent", () => {
    const px = new Uint8ClampedArray([0, 255, 0, 255]);
    chromaKeyPixels(px);
    expect(px[3]).toBe(0);
  });

  test("skin tone stays opaque and is not despilled away", () => {
    const px = new Uint8ClampedArray([200, 150, 120, 255]);
    chromaKeyPixels(px);
    expect(px[3]).toBe(255);
    expect(px[1]).toBe(150);
  });

  test("edge pixel feathers alpha and despills green fringe", () => {
    // Dominance 100-40=60, between low 18 and high 90.
    const px = new Uint8ClampedArray([40, 100, 40, 255]);
    chromaKeyPixels(px);
    expect(px[3]).toBeGreaterThan(0);
    expect(px[3]).toBeLessThan(255);
    expect(px[1]).toBeLessThan(100); // fringe pulled down
    expect(px[1]).toBeLessThanOrEqual(40 + 60 * 0.2);
  });

  test("slight green cast on kept pixel is despilled, alpha kept", () => {
    const px = new Uint8ClampedArray([100, 112, 100, 255]);
    chromaKeyPixels(px);
    expect(px[3]).toBe(255);
    expect(px[1]).toBeLessThan(112);
  });

  test("contain fit preserves aspect and centres", () => {
    const fit = containFit(200, 200, 16 / 9);
    expect(fit.width).toBe(200);
    expect(fit.height).toBeCloseTo(112.5);
    expect(fit.y).toBeCloseTo(43.75);
    expect(containFit(200, 100, 0)).toEqual({
      width: 200,
      height: 100,
      x: 0,
      y: 0,
    });
  });

  test("canvas backing size caps DPR at 2", () => {
    expect(canvasBackingSize(208, 3)).toBe(416);
    expect(canvasBackingSize(208, 1)).toBe(208);
    expect(canvasBackingSize(208, 0)).toBe(208);
  });
});

describe("PCM chunking and base64", () => {
  test("2.5s of PCM16 splits into 1s, 1s, 0.5s chunks", () => {
    const pcm = new Uint8Array(PCM_CHUNK_BYTES * 2.5);
    const chunks = chunkPcm16(pcm);
    expect(chunks.map((c) => c.length)).toEqual([
      PCM_CHUNK_BYTES,
      PCM_CHUNK_BYTES,
      PCM_CHUNK_BYTES / 2,
    ]);
  });

  test("trailing odd byte is dropped, never sent as half a sample", () => {
    expect(chunkPcm16(new Uint8Array(5))[0].length).toBe(4);
    expect(chunkPcm16(new Uint8Array(1))).toEqual([]);
  });

  test("base64 round-trips arbitrary bytes", () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => i % 251);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  test("float32 to PCM16 clamps and resample halves 48k", () => {
    const pcm = float32ToPcm16(new Float32Array([0, 1, -1, 2]));
    const view = new DataView(pcm.buffer);
    expect(view.getInt16(0, true)).toBe(0);
    expect(view.getInt16(2, true)).toBe(32767);
    expect(view.getInt16(4, true)).toBe(-32767);
    expect(view.getInt16(6, true)).toBe(32767);
    expect(resampleTo24k(new Float32Array(4800), 48000)).toHaveLength(2400);
    const same = new Float32Array(10);
    expect(resampleTo24k(same, 24000)).toBe(same);
  });

  test("speak messages end with agent.speak_end", () => {
    const messages = buildSpeakMessages(new Uint8Array(PCM_CHUNK_BYTES + 2));
    expect(messages).toHaveLength(3);
    // Exactly the harness-proven frame: no extra fields.
    expect(Object.keys(messages[0] ?? {}).sort()).toEqual(["audio", "type"]);
    expect(messages[0]?.type).toBe("agent.speak");
    expect(messages[2]).toEqual({ type: "agent.speak_end" });
    const first = messages[0];
    if (first.type === "agent.speak")
      expect(base64ToBytes(first.audio).length).toBe(PCM_CHUNK_BYTES);
  });
});

describe("language detection", () => {
  test("Bengali script is bn, Latin is en", () => {
    expect(detectLanguage("আসসালামু আলাইকুম, কেমন আছেন?")).toBe("bn");
    expect(detectLanguage("Hello, how are you?")).toBe("en");
    expect(detectLanguage("")).toBe("en");
    expect(detectLanguage("12345")).toBe("en");
  });

  test("mixed text follows the dominant script", () => {
    expect(detectLanguage("আমি আজ solar panel নিয়ে কথা বলব")).toBe("bn");
    expect(
      detectLanguage("The Bengali word for water is পানি, remember that"),
    ).toBe("en");
  });
});

describe("state reducer and control events", () => {
  test("speak lifecycle", () => {
    let s = heyGenAvatarReducer("idle", { type: "thinking" });
    expect(s).toBe("thinking");
    s = heyGenAvatarReducer(s, { type: "speak_started" });
    expect(s).toBe("speaking");
    s = heyGenAvatarReducer(s, { type: "speak_ended" });
    expect(s).toBe("idle");
  });

  test("interrupt only from speaking/thinking", () => {
    expect(
      heyGenAvatarReducer("speaking", { type: "interrupt_requested" }),
    ).toBe("interrupted");
    expect(heyGenAvatarReducer("idle", { type: "speak_interrupted" })).toBe(
      "idle",
    );
  });

  test("listening never masks speaking; error is concerned; reset idles", () => {
    expect(heyGenAvatarReducer("speaking", { type: "listening_started" })).toBe(
      "speaking",
    );
    expect(heyGenAvatarReducer("idle", { type: "listening_started" })).toBe(
      "listening",
    );
    expect(
      heyGenAvatarReducer("listening", { type: "listening_stopped" }),
    ).toBe("idle");
    expect(heyGenAvatarReducer("speaking", { type: "error" })).toBe(
      "concerned",
    );
    expect(heyGenAvatarReducer("concerned", { type: "reset" })).toBe("idle");
  });

  test("parses server event names, ignores junk", () => {
    expect(parseControlEvent('{"type":"agent.speak_started"}')).toEqual({
      type: "speak_started",
    });
    expect(parseControlEvent({ type: "speak_ended" })).toEqual({
      type: "speak_ended",
    });
    expect(parseControlEvent('{"type":"agent.speak_interrupted"}')).toEqual({
      type: "speak_interrupted",
    });
    expect(parseControlEvent("not json")).toBeNull();
    expect(parseControlEvent('{"type":"agent.unknown"}')).toBeNull();
  });
});

describe("flag", () => {
  test("only the exact string 'true' enables", () => {
    expect(isHeyGenEnabled(undefined)).toBe(false);
    expect(isHeyGenEnabled({})).toBe(false);
    expect(isHeyGenEnabled({ VITE_HEYGEN_LIVEAVATAR: "1" })).toBe(false);
    expect(isHeyGenEnabled({ VITE_HEYGEN_LIVEAVATAR: true })).toBe(false);
    expect(isHeyGenEnabled({ VITE_HEYGEN_LIVEAVATAR: "true" })).toBe(true);
  });

  test("SHOULD-FAIL: flag off renders fallback only, ZERO fetches", async () => {
    // If anyone wires a config fetch, prefetch, or provider call into the
    // flag-off path, this counter moves and the test fails. That is the
    // point: flag off must mean no network at all.
    expect(HEYGEN_LIVEAVATAR_ENABLED).toBe(false);
    let fetchCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount++;
      throw new Error("fetch must not be called with the flag off");
    }) as unknown as typeof fetch;
    try {
      const { container, getByText } = render(
        <HeyGenLiveAvatar
          size={120}
          autoStart
          fallback={<div>fallback-char</div>}
        />,
      );
      expect(getByText("fallback-char")).toBeTruthy();
      // No live chrome at all: no canvas/video/button/disclosure.
      expect(container.querySelector("canvas")).toBeNull();
      expect(container.querySelector("video")).toBeNull();
      expect(container.querySelector("button")).toBeNull();
      expect(container.textContent).not.toContain("AI stock avatar");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchCount).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/* Fake transport for client tests: no network, no LiveKit, no provider. */
type HarnessOptions = {
  /** Hold the session POST until releaseSession() is called. */
  deferSession?: boolean;
  /** Hold each stop POST until releaseStop() is called. */
  deferStop?: boolean;
  /** Status codes for successive stop POSTs (default all 200). */
  stopStatuses?: number[];
  /** Room disconnect never resolves (teardown timeout must bound it). */
  hangDisconnect?: boolean;
  /** First room.connect never settles; later connects succeed. */
  hangConnectOnce?: boolean;
  roomDisconnectTimeoutMs?: number;
  roomConnectTimeoutMs?: number;
};

function fakeClientHarness(
  tts: "ok" | "unavailable",
  options: HarnessOptions = {},
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const sent: Record<string, unknown>[] = [];
  const states: string[] = [];
  const phases: string[] = [];
  const errors: string[] = [];
  const fallbacks: string[] = [];
  const order: string[] = [];
  let sessionCount = 0;
  let stopCount = 0;
  let connectCount = 0;
  let releaseSession: (() => void) | null = null;
  let releaseStop: (() => void) | null = null;

  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const json = (body: unknown, ok = true, status = 200) =>
      ({ ok, status, json: async () => body }) as Response;
    if (String(url).endsWith("/config")) return json({ enabled: true });
    if (String(url).endsWith("/session")) {
      sessionCount++;
      const body = {
        sessionId: `sess-${sessionCount}`,
        livekitUrl: "wss://example.invalid",
        livekitClientToken: "token",
        wsUrl: "wss://example.invalid/ws",
        avatarLabel: "Stock avatar",
        disclosure: "AI stock avatar disclosure.",
      };
      if (options.deferSession)
        await new Promise<void>((resolve) => {
          releaseSession = resolve;
        });
      return json(body);
    }
    if (String(url).endsWith("/tts")) {
      if (tts === "unavailable")
        return json({ error: "TTS not configured" }, false, 503);
      return json({
        audioBase64: bytesToBase64(new Uint8Array(PCM_CHUNK_BYTES + 4)),
        sampleRate: 24000,
        lang: "bn",
      });
    }
    if (String(url).endsWith("/session/stop")) {
      order.push("stop-post");
      if (options.deferStop)
        await new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
      const status = options.stopStatuses?.[stopCount++] ?? 200;
      return json(
        status === 200 ? { ok: true } : { error: "stop exploded" },
        status === 200,
        status,
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as HeyGenFetchFn;

  const roomHandlers = new Map<string, () => void>();
  class FakeRoom {
    remoteParticipants = new Map();
    on(event: string, handler: () => void) {
      roomHandlers.set(event, handler);
    }
    async connect() {
      connectCount++;
      if (options.hangConnectOnce && connectCount === 1)
        await new Promise(() => undefined);
    }
    async disconnect() {
      order.push("room-disconnect");
      if (options.hangDisconnect) await new Promise(() => undefined);
    }
  }
  const makeSocket = () => ({
    readyState: 1,
    onopen: null as null | (() => void),
    onerror: null as null | (() => void),
    onmessage: null as null | ((m: MessageEvent) => void),
    onclose: null as null | (() => void),
    send(data: string) {
      sent.push(JSON.parse(data));
    },
    close() {
      this.readyState = 3;
    },
  });
  let socket = makeSocket();

  const clientOptions = {
    fetchFn,
    loadLiveKit: async () => ({ Room: FakeRoom as never }),
    webSocketFactory: () => {
      socket = makeSocket();
      const current = socket;
      queueMicrotask(() => current.onopen?.());
      return current as unknown as WebSocket;
    },
    roomDisconnectTimeoutMs: options.roomDisconnectTimeoutMs,
    roomConnectTimeoutMs: options.roomConnectTimeoutMs,
  };
  const client = new HeyGenAvatarClient({
    ...clientOptions,
    onState: (event) => states.push(event.type),
    onPhase: (phase) => phases.push(phase),
    onError: (error) => errors.push(error.message),
    onSpeakFallback: (text) => fallbacks.push(text),
  });
  const media = {
    video: document.createElement("video"),
    audio: document.createElement("audio"),
  };
  return {
    client,
    media,
    calls,
    sent,
    states,
    phases,
    errors,
    fallbacks,
    order,
    roomHandlers,
    get socket() {
      return socket;
    },
    clientOptions,
    releaseSession: () => releaseSession?.(),
    releaseStop: () => releaseStop?.(),
    sessionCount: () => sessionCount,
    stopCalls: () => calls.filter((c) => c.url.endsWith("/session/stop")),
  };
}

describe("client session", () => {
  test("start posts session with voice header; speakText chunks over WS; stop is idempotent", async () => {
    const h = fakeClientHarness("ok");
    const session = await h.client.start(h.media);
    expect(session.sessionId).toBe("sess-1");
    const sessionCall = h.calls.find((c) => c.url.endsWith("/session"));
    const sessionHeaders = sessionCall?.init?.headers as
      | Record<string, string>
      | undefined;
    expect(sessionHeaders?.["x-openbot-voice"]).toBe("1");

    await h.client.speakText("আসসালামু আলাইকুম");
    const ttsCall = h.calls.find((c) => c.url.endsWith("/tts"));
    expect(JSON.parse(String(ttsCall?.init?.body))).toEqual({
      text: "আসসালামু আলাইকুম",
      lang: "bn",
    });
    expect(h.sent.map((m) => m.type)).toEqual([
      "agent.speak",
      "agent.speak",
      "agent.speak_end",
    ]);

    h.client.interrupt();
    h.client.setListening(true);
    expect(h.sent.slice(3).map((m) => m.type)).toEqual([
      "agent.interrupt",
      "agent.start_listening",
    ]);

    await Promise.all([h.client.stop(), h.client.stop()]);
    const stops = h.calls.filter((c) => c.url.endsWith("/session/stop"));
    expect(stops).toHaveLength(1);
    expect(stops[0]?.init?.body).toBe(JSON.stringify({ sessionId: "sess-1" }));
  });

  test("TTS unavailable: throws, calls fallback, sends nothing, never fakes speech", async () => {
    const h = fakeClientHarness("unavailable");
    await h.client.start(h.media);
    await expect(h.client.speakText("hello")).rejects.toThrow(
      "TTS not configured",
    );
    expect(h.fallbacks).toEqual(["hello"]);
    expect(h.sent).toEqual([]);
    await h.client.stop();
  });

  test("enabled component failure shows fallback, calm error, retry", async () => {
    let fetchCount = 0;
    const fetchFn = (async () => {
      fetchCount++;
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: "not configured" }),
      } as Response;
    }) as HeyGenFetchFn;
    const { container, getByText } = render(
      <HeyGenLiveAvatar
        enabled
        size={120}
        fallback={<div>fallback-char</div>}
        clientOptions={{ fetchFn }}
      />,
    );
    // Disclosure is visible before starting live mode.
    expect(container.textContent).toContain("AI stock avatar");
    expect(container.textContent).toContain("not Taz");
    fireEvent.click(getByText("Start live avatar"));
    await waitFor(() => expect(getByText("Retry live avatar")).toBeTruthy());
    expect(getByText("fallback-char")).toBeTruthy();
    expect(container.textContent).toContain("unavailable");
    expect(fetchCount).toBeGreaterThan(0);
  });
});

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

describe("client lifecycle defects", () => {
  test("stop during connecting stops the server session once known, never resurrects", async () => {
    const h = fakeClientHarness("ok", { deferSession: true });
    const startPromise = h.client.start(h.media);
    const startOutcome = startPromise.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    // Let config + session POST get in flight, then stop mid-connect.
    await until(() => h.calls.some((c) => c.url.endsWith("/session")));
    const stopPromise = h.client.stop();
    h.releaseSession();
    await stopPromise;
    expect(await startOutcome).toContain("start was stopped");
    expect(h.client.phase).toBe("stopped");
    expect(h.phases).not.toContain("live");
    const stops = h.stopCalls();
    expect(stops).toHaveLength(1);
    expect(stops[0]?.init?.body).toBe(JSON.stringify({ sessionId: "sess-1" }));
    expect(h.client.session).toBeNull();
  });

  test("LiveKit disconnect tears down, stops server, retry mints a new session", async () => {
    const h = fakeClientHarness("ok");
    await h.client.start(h.media);
    expect(h.client.phase).toBe("live");
    h.roomHandlers.get("disconnected")?.();
    await until(() => h.client.phase === "failed");
    await until(() => h.stopCalls().length === 1);
    expect(h.stopCalls()[0]?.init?.body).toBe(
      JSON.stringify({ sessionId: "sess-1" }),
    );
    const retry = await h.client.start(h.media);
    expect(retry.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    await h.client.stop();
    expect(h.client.phase).toBe("stopped");
  });

  test("control WS close tears down, stops server, retry mints a new session", async () => {
    const h = fakeClientHarness("ok");
    await h.client.start(h.media);
    expect(h.client.phase).toBe("live");
    h.socket.readyState = 3;
    h.socket.onclose?.();
    await until(() => h.client.phase === "failed");
    await until(() => h.stopCalls().length === 1);
    const retry = await h.client.start(h.media);
    expect(retry.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    await h.client.stop();
  });

  test("stop 502 surfaces, phase is failed not stopped, id retained and retryable", async () => {
    const h = fakeClientHarness("ok", { stopStatuses: [502, 200] });
    await h.client.start(h.media);
    await expect(h.client.stop()).rejects.toThrow("502");
    expect(h.client.phase).toBe("failed");
    expect(h.client.session?.sessionId).toBe("sess-1");
    expect(h.errors.some((e) => e.includes("502"))).toBe(true);
    await h.client.stop();
    expect(h.client.phase).toBe("stopped");
    expect(h.client.session).toBeNull();
    const stops = h.stopCalls();
    expect(stops).toHaveLength(2);
    expect(stops[1]?.init?.body).toBe(JSON.stringify({ sessionId: "sess-1" }));
  });

  test("stop POST is issued before a hung room.disconnect and bounded by timeout", async () => {
    const h = fakeClientHarness("ok", {
      hangDisconnect: true,
      roomDisconnectTimeoutMs: 20,
    });
    await h.client.start(h.media);
    await h.client.stop();
    expect(h.client.phase).toBe("stopped");
    expect(h.order).toEqual(["stop-post", "room-disconnect"]);
  });

  test("interrupt/setListening are no-ops before start and after stop, never throw", async () => {
    const h = fakeClientHarness("ok");
    expect(() => h.client.interrupt()).not.toThrow();
    expect(h.client.interrupt()).toBe(false);
    expect(h.client.setListening(true)).toBe(false);
    expect(h.client.setListening(false)).toBe(false);
    expect(h.sent).toEqual([]);

    await h.client.start(h.media);
    expect(h.client.interrupt()).toBe(true);
    expect(h.client.setListening(true)).toBe(true);
    await h.client.stop();

    const sentBefore = h.sent.length;
    expect(() => h.client.interrupt()).not.toThrow();
    expect(h.client.interrupt()).toBe(false);
    expect(h.client.setListening(true)).toBe(false);
    expect(h.sent).toHaveLength(sentBefore);
  });

  test("component handle interrupt/setListening before start never throw", () => {
    const ref = createRef<HeyGenLiveAvatarHandle>();
    render(
      <HeyGenLiveAvatar
        enabled
        ref={ref}
        size={120}
        fallback={<div>fallback-char</div>}
        clientOptions={{
          fetchFn: (async () => {
            throw new Error("must not fetch before start");
          }) as HeyGenFetchFn,
        }}
      />,
    );
    expect(() => ref.current?.interrupt()).not.toThrow();
    expect(ref.current?.interrupt()).toBe(false);
    expect(ref.current?.setListening(true)).toBe(false);
  });

  test("speakPcmChunk dispatches speaking and sends the exact frame", async () => {
    const h = fakeClientHarness("ok");
    await h.client.start(h.media);
    expect(h.client.speakPcmChunk(new Uint8Array(4800))).toBe(true);
    expect(h.states).toContain("speak_started");
    expect(h.sent).toHaveLength(1);
    expect(Object.keys(h.sent[0] ?? {}).sort()).toEqual(["audio", "type"]);
    expect(h.sent[0]?.type).toBe("agent.speak");
    expect(h.client.endSpeak()).toBe(true);
    expect(h.sent[1]).toEqual({ type: "agent.speak_end" });
    await h.client.stop();
    expect(h.client.speakPcmChunk(new Uint8Array(4800))).toBe(false);
  });

  test("component reports phase via onModeChange, never live on failure", async () => {
    const modes: string[] = [];
    const fetchFn = (async () =>
      ({
        ok: false,
        status: 503,
        json: async () => ({ error: "not configured" }),
      }) as Response) as HeyGenFetchFn;
    const { getByText } = render(
      <HeyGenLiveAvatar
        enabled
        size={120}
        fallback={<div>fallback-char</div>}
        clientOptions={{ fetchFn }}
        onModeChange={(phase) => modes.push(phase)}
      />,
    );
    fireEvent.click(getByText("Start live avatar"));
    await waitFor(() => expect(getByText("Retry live avatar")).toBeTruthy());
    expect(modes).toContain("connecting");
    expect(modes).toContain("failed");
    expect(modes).not.toContain("live");
  });

  test("D2: start during in-flight stop queues, then mints sess-2, never false-succeeds sess-1", async () => {
    const h = fakeClientHarness("ok", { deferStop: true });
    await h.client.start(h.media);
    expect(h.client.phase).toBe("live");
    const stopPromise = h.client.stop();
    // Tap Start while the stop POST is still held.
    let startSettled = false;
    const startPromise = h.client.start(h.media).then((session) => {
      startSettled = true;
      return session;
    });
    await until(() => h.stopCalls().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Queued behind the stop: not resolved with the old session,
    // and no new session minted yet.
    expect(startSettled).toBe(false);
    expect(h.sessionCount()).toBe(1);
    h.releaseStop();
    await stopPromise;
    const session = await startPromise;
    expect(session.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    expect(h.client.session?.sessionId).toBe("sess-2");
    expect(h.stopCalls()).toHaveLength(1);
    expect(h.stopCalls()[0]?.init?.body).toBe(
      JSON.stringify({ sessionId: "sess-1" }),
    );
    const finalStop = h.client.stop();
    h.releaseStop();
    await finalStop;
    expect(h.client.phase).toBe("stopped");
  });

  test("D2: component tap Start during in-flight stop mints sess-2", async () => {
    const h = fakeClientHarness("ok", { deferStop: true });
    const { getByText } = render(
      <HeyGenLiveAvatar
        enabled
        size={120}
        fallback={<div>fallback-char</div>}
        clientOptions={h.clientOptions}
      />,
    );
    fireEvent.click(getByText("Start live avatar"));
    await waitFor(() => expect(getByText("Stop live avatar")).toBeTruthy());
    expect(h.sessionCount()).toBe(1);
    fireEvent.click(getByText("Stop live avatar"));
    // Stop POST is held, but phase is already stopped, so Start is
    // tappable mid-stop: the D2 false-success window.
    await waitFor(() => expect(getByText("Start live avatar")).toBeTruthy());
    fireEvent.click(getByText("Start live avatar"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.sessionCount()).toBe(1);
    h.releaseStop();
    await waitFor(() => expect(getByText("Stop live avatar")).toBeTruthy());
    expect(h.sessionCount()).toBe(2);
    expect(h.stopCalls()).toHaveLength(1);
    expect(h.stopCalls()[0]?.init?.body).toBe(
      JSON.stringify({ sessionId: "sess-1" }),
    );
  });

  test("D2: stop after a queued start cancels it, no hidden mint", async () => {
    const h = fakeClientHarness("ok", { deferStop: true });
    await h.client.start(h.media);
    const stopPromise = h.client.stop();
    const startOutcome = h.client.start(h.media).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    // Minimize/unmount lands after the queued Start tap. (Not
    // awaited: it returns the same held stop promise.)
    void h.client.stop();
    h.releaseStop();
    await stopPromise;
    expect(await startOutcome).toContain("start was stopped");
    expect(h.sessionCount()).toBe(1);
    expect(h.client.phase).toBe("stopped");
    // And a fresh start afterwards still works.
    const session = await h.client.start(h.media);
    expect(session.sessionId).toBe("sess-2");
    const finalStop = h.client.stop();
    h.releaseStop();
    await finalStop;
  });

  test("D2: queued start after a failed stop retries the old stop, then mints sess-2", async () => {
    const h = fakeClientHarness("ok", {
      deferStop: true,
      stopStatuses: [502, 200, 200],
    });
    await h.client.start(h.media);
    const stopOutcome = h.client.stop().then(
      () => "resolved",
      (error: Error) => error.message,
    );
    const startPromise = h.client.start(h.media);
    await until(() => h.stopCalls().length === 1);
    h.releaseStop();
    expect(await stopOutcome).toContain("502");
    // Queued start retries the retained sess-1 stop before minting.
    await until(() => h.stopCalls().length === 2);
    expect(h.sessionCount()).toBe(1);
    h.releaseStop();
    const session = await startPromise;
    expect(session.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    const finalStop = h.client.stop();
    await until(() => h.stopCalls().length === 3);
    h.releaseStop();
    await finalStop;
  });

  test("D2: start during stop-during-connecting mints sess-2 after sess-1 is stopped", async () => {
    const h = fakeClientHarness("ok", { deferSession: true });
    const firstOutcome = h.client.start(h.media).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await until(() => h.calls.some((c) => c.url.endsWith("/session")));
    const stopPromise = h.client.stop();
    const startPromise = h.client.start(h.media);
    h.releaseSession();
    expect(await firstOutcome).toContain("start was stopped");
    await stopPromise;
    // Queued start now mints; its session POST is deferred too.
    await until(() => h.sessionCount() === 2);
    h.releaseSession();
    const session = await startPromise;
    expect(session.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    expect(h.stopCalls()).toHaveLength(1);
    expect(h.stopCalls()[0]?.init?.body).toBe(
      JSON.stringify({ sessionId: "sess-1" }),
    );
    await h.client.stop();
  });

  test("D3: disconnect during never-settling connect, retry mints sess-2 without waiting on the hung start", async () => {
    const h = fakeClientHarness("ok", {
      hangConnectOnce: true,
      roomConnectTimeoutMs: 30,
    });
    const startOutcome = h.client.start(h.media).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await until(() => h.roomHandlers.has("disconnected"));
    await until(() => h.sessionCount() === 1);
    // Room disconnects while connect() never settles.
    h.roomHandlers.get("disconnected")?.();
    await until(() => h.client.phase === "failed");
    const retry = await h.client.start(h.media);
    expect(retry.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    expect(h.stopCalls()).toHaveLength(1);
    expect(h.stopCalls()[0]?.init?.body).toBe(
      JSON.stringify({ sessionId: "sess-1" }),
    );
    // The hung first start is bounded by the connect timeout and
    // settles cancelled; it must not resurrect over sess-2.
    expect(await startOutcome).toContain("start was stopped");
    expect(h.client.phase).toBe("live");
    expect(h.client.session?.sessionId).toBe("sess-2");
    await h.client.stop();
    expect(h.client.phase).toBe("stopped");
  });

  test("D3: hung room.connect alone times out, stops server, retry mints sess-2", async () => {
    const h = fakeClientHarness("ok", {
      hangConnectOnce: true,
      roomConnectTimeoutMs: 20,
    });
    await expect(h.client.start(h.media)).rejects.toThrow(
      "LiveKit connect timed out.",
    );
    expect(h.client.phase).toBe("failed");
    expect(h.stopCalls()).toHaveLength(1);
    expect(h.stopCalls()[0]?.init?.body).toBe(
      JSON.stringify({ sessionId: "sess-1" }),
    );
    const retry = await h.client.start(h.media);
    expect(retry.sessionId).toBe("sess-2");
    expect(h.client.phase).toBe("live");
    await h.client.stop();
  });

  test("barge-in: feed tail after agent.interrupt is dropped, endSpeak sends no frame and re-arms", async () => {
    const h = fakeClientHarness("ok");
    await h.client.start(h.media);
    expect(h.client.speakPcmChunk(new Uint8Array(4800))).toBe(true);
    expect(h.client.interrupt()).toBe(true);
    // The feed cleanup flush lands after the interrupt frame.
    expect(h.client.speakPcmChunk(new Uint8Array(4800))).toBe(false);
    expect(h.client.endSpeak()).toBe(false);
    expect(h.sent.map((m) => m.type)).toEqual([
      "agent.speak",
      "agent.interrupt",
    ]);
    // Next utterance flows again.
    expect(h.client.speakPcmChunk(new Uint8Array(4800))).toBe(true);
    expect(h.client.endSpeak()).toBe(true);
    expect(h.sent.map((m) => m.type)).toEqual([
      "agent.speak",
      "agent.interrupt",
      "agent.speak",
      "agent.speak_end",
    ]);
    await h.client.stop();
  });

  test("barge-in: idle interrupt does not mute the next utterance", async () => {
    const h = fakeClientHarness("ok");
    await h.client.start(h.media);
    expect(h.client.interrupt()).toBe(true);
    expect(h.client.speakPcmChunk(new Uint8Array(4800))).toBe(true);
    expect(h.client.endSpeak()).toBe(true);
    expect(h.sent.map((m) => m.type)).toEqual([
      "agent.interrupt",
      "agent.speak",
      "agent.speak_end",
    ]);
    await h.client.stop();
  });
});

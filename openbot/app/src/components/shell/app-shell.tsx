import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  type ReactNode,
  type RefObject,
  type TouchEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AttentionNotifier } from "@/components/bot-profile/attention";
import { SelfHostBanner } from "@/components/layout/self-host-banner";
import { useChannelEvents } from "@/lib/channels/use-channel-events";
import { useDuetChannels } from "@/lib/duet-channels/use-channel";
import { tabForPath } from "@/lib/loy-presence/dock-nav";
import { ChannelSheet } from "./channel-sheet";
import {
  ChatPresenceProvider,
  useChatServerBusy,
  useServerWork,
} from "./chat-presence";
import { FinishedForYou } from "./finished-for-you";
import { PageHeader, useBack } from "./header";
import { LoyDock } from "./loy-dock";
import { PageChromeProvider, usePageChromeState } from "./page-chrome";

/**
 * The signed-in app: one column the width of a phone, centred on a wide screen, with the Loy
 * glass dock at its foot as the one navigation surface (unit J, replacing the floating header,
 * menu drawer and tab bar). The dock is present on every authenticated shell route; sign-in,
 * onboarding and credential-entry routes never mount this shell, so they never show it.
 *
 * Everything that is not a tab is a page pushed over the app, in one chrome (parity-spec 2.9): a
 * back disc and the page's title in a pill. Bots, Connections, Settings and a conversation opened
 * from the dock all draw it; none draws its own.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const tab = tabForPath(pathname);
  // New channel, pressed in the dock: the sheet stands on its own once the panel has closed.
  const [newChannel, setNewChannel] = useState(false);
  const { bot } = useDuetChannels();
  const navigate = useNavigate();
  // One socket for the app: it keeps the conversation list and its working dots live.
  useChannelEvents();
  // Work the server runs in Chat that this screen did not start, for the dock pill and ring.
  const chat = useChatServerBusy(tab === "chat");
  const chatServerWork = useServerWork(chat.busy, chat.threadId);
  const shellRef = useRef<HTMLDivElement>(null);
  useDockSpace(shellRef);

  return (
    <ChatPresenceProvider serverWork={chatServerWork}>
      {/* `duet-touch`: every control drawn in the shell is a 44px target (styles.css). */}
      <div
        className="duet-touch flex h-svh flex-col overflow-hidden bg-duet-surface [--duet-tab-space:88px]"
        ref={shellRef}
      >
        <AttentionNotifier />
        <FinishedForYou />
        <SelfHostBanner />
        {tab ? (
          <TabColumn>
            <main className="flex min-h-0 flex-1 flex-col">{children}</main>
          </TabColumn>
        ) : (
          <PageChromeProvider>
            <PageColumn>{children}</PageColumn>
          </PageChromeProvider>
        )}
        <LoyDock onNewChannel={() => setNewChannel(true)} />
        {newChannel && bot ? (
          <ChannelSheet
            botId={bot.id}
            onClose={() => setNewChannel(false)}
            onSaved={(channel) => {
              setNewChannel(false);
              void navigate({
                to: "/channels/$channelId",
                params: { channelId: channel.id },
              });
            }}
          />
        ) : null}
      </div>
    </ChatPresenceProvider>
  );
}

/**
 * A tab's column. The dock floats over its foot, frosted, so what scrolls reaches the bottom of
 * the screen. `--duet-tab-space` (set on the shell root by `useDockSpace`) is the height the dock
 * covers there: a screen pads its end by it, and Chat docks its composer above it.
 */
function TabColumn({ children }: { children: ReactNode }) {
  return (
    <div className="duet-face relative mx-auto flex min-h-0 w-full max-w-[430px] flex-1 flex-col text-duet-ink">
      {children}
    </div>
  );
}

/**
 * Keep `--duet-tab-space` at the dock bar's real footprint: its height plus its distance from the
 * foot of the screen (safe-area inset + gap), measured from the bar's own top edge to the bottom
 * of the viewport.
 *
 * MEASURED, NOT WRITTEN DOWN. The bar's height follows the person's text size and its form
 * (bar vs avatar-only), and the safe-area inset varies by device; a fixed inset would leave the
 * dock lying over Chat's composer or floating with dead space under it. The expanded panel is an
 * overlay and is deliberately not measured, so opening it never moves the screen under it. The
 * 88px in the shell root's class is only the first paint, before the bar has been measured.
 */
export function useDockSpace(shell: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const host = shell.current;
    if (!host) return;
    const apply = () => {
      const bar = host.querySelector<HTMLElement>("[data-loy-dock-bar]");
      if (!bar) return;
      const covered = window.innerHeight - bar.getBoundingClientRect().top;
      host.style.setProperty("--duet-tab-space", `${Math.ceil(covered)}px`);
    };
    apply();
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
    const bar = host.querySelector<HTMLElement>("[data-loy-dock-bar]");
    if (bar) observer?.observe(bar);
    // The bar element is replaced when the form changes; watch the subtree for it.
    const mutations = new MutationObserver(apply);
    const dockRoot = host.querySelector<HTMLElement>("[data-loy-dock-root]");
    if (dockRoot)
      mutations.observe(dockRoot, { childList: true, subtree: true });
    window.addEventListener("resize", apply);
    return () => {
      observer?.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, [shell]);
}

/**
 * A page under the page chrome. A conversation keeps to Chat's column; a configuration page keeps
 * the width it was built for. `--duet-tab-space` comes from the shell root (the dock's measured
 * footprint), so a conversation docks its reply box above the dock with Chat's margins.
 */
function PageColumn({ children }: { children: ReactNode }) {
  const chrome = usePageChromeState();
  const swipe = useEdgeSwipeBack();
  return (
    <div
      onTouchEnd={swipe.onTouchEnd}
      onTouchStart={swipe.onTouchStart}
      className={
        chrome?.column === "phone"
          ? "duet-face relative mx-auto flex min-h-0 w-full max-w-[430px] flex-1 flex-col text-duet-ink"
          : "duet-face relative flex min-h-0 w-full flex-1 flex-col text-duet-ink"
      }
    >
      <PageHeader />
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {children}
      </main>
    </div>
  );
}

/** How near the left edge a swipe has to start, and how far right it has to travel, to go back. */
const EDGE_PX = 24;
const SWIPE_PX = 64;

/**
 * Back on a swipe in from the left edge (parity-spec 2.9), as the back disc does: a touch that starts
 * within 24px of the page's left edge and travels at least 64px right, more across than down.
 */
export function useEdgeSwipeBack() {
  const back = useBack();
  const start = useRef<{ x: number; y: number } | null>(null);
  return {
    onTouchStart: (event: TouchEvent<HTMLElement>) => {
      const touch = event.touches[0];
      const left = event.currentTarget.getBoundingClientRect().left;
      start.current =
        touch && event.touches.length === 1 && touch.clientX - left <= EDGE_PX
          ? { x: touch.clientX, y: touch.clientY }
          : null;
    },
    onTouchEnd: (event: TouchEvent<HTMLElement>) => {
      const from = start.current;
      start.current = null;
      const touch = event.changedTouches[0];
      if (!from || !touch) return;
      const across = touch.clientX - from.x;
      const down = Math.abs(touch.clientY - from.y);
      if (across >= SWIPE_PX && down < across / 2) back();
    },
  };
}

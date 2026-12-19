import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  type ReactNode,
  type RefObject,
  type TouchEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AttentionNotifier } from "@/components/bot-profile/attention";
import { DuetIcon } from "@/components/duet/icons";
import { appConfig } from "@/lib/generated/application-config";
import { cn } from "@/lib/utils";
import { SelfHostBanner } from "@/components/layout/self-host-banner";
import { useChannelEvents } from "@/lib/channels/use-channel-events";
import { useDuetChannels } from "@/lib/duet-channels/use-channel";
import { ChannelSheet } from "./channel-sheet";
import {
  ChatPresenceProvider,
  useChatServerBusy,
  useServerWork,
} from "./chat-presence";
import { FinishedForYou } from "./finished-for-you";
import { PageHeader, ShellHeader, useBack } from "./header";
import { MenuSheet } from "./menu-sheet";
import { PageChromeProvider, usePageChromeState } from "./page-chrome";
import { TabBar, tabForPath } from "./tab-bar";

/**
 * The signed-in app, as the launch film shows it: one column the width of a phone, centred on a
 * wide screen, with the header floating over it and Chat, Tasks and Make at its foot.
 *
 * Everything that is not a tab is a page pushed over the app, in one chrome (parity-spec 2.9): a
 * back disc, the page's title in a pill, and no menu disc, avatar or tab bar. Bots, Connections,
 * Settings and a conversation opened from the menu all draw it; none draws its own.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const tab = tabForPath(pathname);
  const [menuOpen, setMenuOpen] = useState(false);
  // New channel, pressed in the menu: the sheet stands on its own once the menu has closed.
  const [newChannel, setNewChannel] = useState(false);
  const { bot } = useDuetChannels();
  const navigate = useNavigate();
  // Any navigation closes the menu, including a conversation picked from inside it.
  const [shownPath, setShownPath] = useState(pathname);
  if (shownPath !== pathname) {
    setShownPath(pathname);
    setMenuOpen(false);
  }
  // One socket for the app: it keeps the conversation list and its working dots live.
  useChannelEvents();
  // Work the server runs in Chat that this screen did not start, for the pill and the orb.
  const chat = useChatServerBusy(tab === "chat");
  const chatServerWork = useServerWork(chat.busy, chat.threadId);

  return (
    <ChatPresenceProvider serverWork={chatServerWork}>
      {/* `duet-touch`: every control drawn in the shell is a 44px target (styles.css). */}
      <div className="duet-touch flex h-svh flex-col overflow-hidden bg-duet-surface">
        <AttentionNotifier />
        <FinishedForYou />
        <SelfHostBanner />
        {tab ? (
          <TabColumn tab={tab}>
            <ShellHeader
              floating
              menuOpen={menuOpen}
              onMenu={() => setMenuOpen(true)}
            />
            <main className="flex min-h-0 flex-1 flex-col">{children}</main>
          </TabColumn>
        ) : (
          <PageChromeProvider>
            <PageColumn>{children}</PageColumn>
          </PageChromeProvider>
        )}
        <PwaBanner aboveTabBar={tab !== null} />
        <MenuSheet
          onNewChannel={() => {
            setMenuOpen(false);
            setNewChannel(true);
          }}
          onOpenChange={setMenuOpen}
          open={menuOpen}
        />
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
 * A tab's column. The tab bar floats over its foot, frosted, so what scrolls reaches the bottom of
 * the screen. `--duet-tab-space` is the height the bar covers there: a screen pads its end by it,
 * and Chat docks its composer above it.
 */
function TabColumn({
  tab,
  children,
}: {
  tab: NonNullable<ReturnType<typeof tabForPath>>;
  children: ReactNode;
}) {
  const column = useRef<HTMLDivElement>(null);
  useTabSpace(column);
  return (
    <div
      className="duet-face relative mx-auto flex min-h-0 w-full max-w-[430px] flex-1 flex-col text-duet-ink [--duet-tab-space:86px]"
      ref={column}
    >
      {children}
      <TabBar current={tab} />
    </div>
  );
}

/**
 * Keep `--duet-tab-space` at the tab bar's real height plus its gap from the edge.
 *
 * MEASURED, NOT WRITTEN DOWN. It was a fixed 86px (a 64px bar and its 22px gap), but the bar's
 * height is in rem and follows the person's text size: at 200% it is 128px tall, and a fixed inset
 * left it lying over Chat's composer, so nobody could type. The 86px in the class is only the first
 * paint, before the bar has been measured.
 */
export function useTabSpace(column: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const host = column.current;
    const bar = host?.querySelector<HTMLElement>('nav[aria-label="Main"]');
    if (!host || !bar) return;
    const apply = () =>
      host.style.setProperty(
        "--duet-tab-space",
        // Measured from the bar's top edge to the column's foot, so the
        // safe-area lift under the bar (PWA) is covered too.
        `${Math.ceil(host.getBoundingClientRect().bottom - bar.getBoundingClientRect().top)}px`,
      );
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(apply);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [column]);
}

/**
 * A page under the page chrome. A conversation keeps to Chat's column; a configuration page keeps
 * the width it was built for. `--duet-tab-space` is the bottom inset with no tab bar to clear, so a
 * conversation docks its reply box at the foot of the screen with Chat's margins.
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
          ? "duet-face relative mx-auto flex min-h-0 w-full max-w-[430px] flex-1 flex-col text-duet-ink [--duet-tab-space:max(env(safe-area-inset-bottom),12px)]"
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

/**
 * The PWA install/update prompt (preserved from the dock era, where it was
 * that surface's banner): index.html dispatches `loy:install-available` /
 * `loy:installed` / `loy:update-available` and exposes `loyInstall` /
 * `loyApplyUpdate`. It floats above the tab bar on a tab, and above the
 * safe-area foot on a page. Update has no dismiss; install dismisses for
 * the session, and an "unavailable" outcome keeps the prompt.
 */
function PwaBanner({ aboveTabBar }: { aboveTabBar: boolean }) {
  const [installAvailable, setInstallAvailable] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [installDismissed, setInstallDismissed] = useState(false);
  useEffect(() => {
    const onInstall = () => setInstallAvailable(true);
    const onInstalled = () => setInstallAvailable(false);
    const onUpdate = () => setUpdateAvailable(true);
    window.addEventListener("loy:install-available", onInstall);
    window.addEventListener("loy:installed", onInstalled);
    window.addEventListener("loy:update-available", onUpdate);
    return () => {
      window.removeEventListener("loy:install-available", onInstall);
      window.removeEventListener("loy:installed", onInstalled);
      window.removeEventListener("loy:update-available", onUpdate);
    };
  }, []);
  const installApp = async () => {
    const install = (
      window as unknown as { loyInstall?: () => Promise<string> }
    ).loyInstall;
    if (!install) return;
    const outcome = await install().catch(() => "dismissed");
    if (outcome !== "unavailable") setInstallAvailable(false);
  };
  const applyUpdate = () => {
    (window as unknown as { loyApplyUpdate?: () => void }).loyApplyUpdate?.();
  };
  if (!updateAvailable && !(installAvailable && !installDismissed)) {
    return null;
  }
  const action =
    "min-h-11 rounded-full bg-duet-ink px-4 font-semibold text-duet-surface focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40";
  return (
    <div
      className={cn(
        "duet-face duet-glass fixed left-1/2 z-30 flex min-h-11 w-max max-w-[calc(100%-32px)] -translate-x-1/2 items-center gap-1 rounded-full py-1 pr-1 pl-3 text-[13px] font-semibold text-duet-ink shadow-duet-glass",
        aboveTabBar
          ? "bottom-[calc(98px+env(safe-area-inset-bottom))]"
          : "bottom-[max(env(safe-area-inset-bottom),12px)]",
      )}
      role="status"
    >
      {updateAvailable ? (
        <>
          <span>A new version is ready.</span>
          <button className={action} onClick={applyUpdate} type="button">
            Update
          </button>
        </>
      ) : (
        <>
          <span>Install {appConfig.brand.productName} as an app.</span>
          <button
            className={action}
            onClick={() => void installApp()}
            type="button"
          >
            Install
          </button>
          <button
            aria-label="Dismiss install prompt"
            className="grid size-11 place-items-center rounded-full text-duet-ink-2 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
            onClick={() => setInstallDismissed(true)}
            type="button"
          >
            <DuetIcon name="x" size={16} />
          </button>
        </>
      )}
    </div>
  );
}

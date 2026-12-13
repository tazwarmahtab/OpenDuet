import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { PhotorealAvatar } from "@/components/agents/abstract-avatar";
import { DuetIcon, type DuetIconName } from "@/components/duet/icons";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { approvalInboxOptions, waitingOnYou } from "@/lib/approvals";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { useDuetChannels } from "@/lib/duet-channels/use-channel";
import { appConfig } from "@/lib/generated/application-config";
import {
  currentVoicePresence,
  requestVoiceOpen,
  VOICE_PRESENCE_EVENT,
  type VoicePresence,
} from "@/lib/loy-presence/dock-bridge";
import {
  DOCK_FOOTPRINT,
  DOCK_FORM_STORAGE_KEY,
  DOCK_STATE_LABEL,
  type DockForm,
  type DockPresenceState,
  type DockSearchItem,
  dockPresenceState,
  isCurrentDestination,
  readDockForm,
  searchDockItems,
} from "@/lib/loy-presence/dock-nav";
import { useReducedMotionPreference } from "@/lib/reduced-motion";
import { needsInputCount } from "@/lib/tasks/groups";
import { taskListQueryOptions } from "@/lib/tasks/queries";
import { cn } from "@/lib/utils";
import { useChatOrb, useChatStep } from "./chat-presence";
import { MenuNav } from "./menu-sheet";

/**
 * The Loy glass dock (unit J): the app's one navigation surface, replacing the
 * floating header (menu disc + mic orb + settings disc), the menu drawer and
 * the Chat/Tasks/Make tab bar. Appllama-style liquid glass, mobile-first,
 * bottom-centre on desktop too (the app is one phone-width column by design).
 *
 * Three forms, one component:
 * - bar (default): avatar anchor + Chat, Tasks, Make, Search, Voice.
 * - expanded: tapping the avatar opens the navigation panel above the bar
 *   (destinations, search, channels, Manage, Settings, Sign out).
 * - avatar-only: collapsed from the panel, persisted per device, so the dock
 *   never eats viewing space when the person wants it out of the way.
 *
 * Footprint (spec v1.1 §17.4): bar 64px, avatar-only 56px, width at most
 * 398px and never wider than the viewport minus 24px, panel at most
 * min(560px, 70svh), bottom offset is the safe-area inset plus 12px. The
 * shell measures the bar into `--duet-tab-space` so composers and screens
 * clear it exactly; the expanded panel overlays and never moves content.
 *
 * Presence: the photorealistic tenant avatar (poster, labelled as such) in an
 * amber beat ring whose state comes only from real events — Chat's reported
 * orb state, the voice widget's published state, and the approvals inbox
 * folded through the loy-presence reducer. No event, no state.
 */

type Destination = {
  label: string;
  to: "/" | "/tasks" | "/make";
  icon: DuetIconName;
};

const PRIMARY: Destination[] = [
  { label: "Chat", to: "/", icon: "chat" },
  { label: "Tasks", to: "/tasks", icon: "tasks" },
  { label: "Make", to: "/make", icon: "sparkle" },
];

/** Searchable destinations: every place the old header, drawer and tab bar reached. */
const SEARCH_DESTINATIONS: DockSearchItem[] = [
  {
    id: "d-chat",
    kind: "destination",
    label: "Chat",
    detail: "Everything, one thread",
    to: "/",
  },
  {
    id: "d-tasks",
    kind: "destination",
    label: "Tasks",
    detail: "Work and what waits on you",
    to: "/tasks",
  },
  {
    id: "d-make",
    kind: "destination",
    label: "Make",
    detail: "Pages Loy made",
    to: "/make",
  },
  {
    id: "d-bots",
    kind: "destination",
    label: "Bots",
    detail: "Your roster",
    to: "/bots",
  },
  {
    id: "d-routines",
    kind: "destination",
    label: "Routines",
    detail: "Scheduled work",
    to: "/routines",
  },
  {
    id: "d-connections",
    kind: "destination",
    label: "Connections",
    detail: "Connected accounts and tools",
    to: "/connections",
  },
  {
    id: "d-capabilities",
    kind: "destination",
    label: "Capabilities",
    detail: "Skills and memory",
    to: "/capabilities",
  },
  {
    id: "d-approvals",
    kind: "destination",
    label: "Approval rules",
    detail: "What Loy may do without asking",
    to: "/settings/approvals",
  },
  {
    id: "d-settings",
    kind: "destination",
    label: "Settings",
    detail: "Your account and preferences",
    to: "/settings",
  },
];

const RING: Record<DockPresenceState, string> = {
  idle: "border-amber-500/50",
  listening: "border-amber-500",
  thinking: "border-amber-500/80 border-dashed",
  speaking: "border-amber-400",
  approval: "border-amber-600",
  alert: "border-red-500",
};

export function LoyDock({ onNewChannel }: { onNewChannel: () => void }) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const navigate = useNavigate();
  const [form, setForm] = useState<DockForm>(() =>
    typeof window === "undefined" ? "bar" : readDockForm(window.localStorage),
  );
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [voice, setVoice] = useState<VoicePresence>(() =>
    typeof window === "undefined"
      ? { phase: "idle", listening: false, speaking: false }
      : currentVoicePresence(),
  );
  const [installAvailable, setInstallAvailable] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [installDismissed, setInstallDismissed] = useState(false);
  const panelId = useId();
  const dockRef = useRef<HTMLDivElement>(null);
  const avatarRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const reduced = useReducedMotionPreference();

  const inbox = useQuery(approvalInboxOptions());
  const tasks = useQuery(taskListQueryOptions());
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const orb = useChatOrb();
  const step = useChatStep();

  const waiting = waitingOnYou(inbox.data);
  const tasksWaiting = needsInputCount(tasks.data, inbox.data);
  const presence = dockPresenceState({
    orbState: orb.state,
    pendingApprovalIds: waiting.requests.map((request) => request.id),
    pendingQuestions: waiting.questions.length,
    voice,
  });

  // The voice widget publishes its real state; the ring follows it.
  useEffect(() => {
    const onPresence = (event: Event) => {
      setVoice((event as CustomEvent<VoicePresence>).detail);
    };
    window.addEventListener(VOICE_PRESENCE_EVENT, onPresence);
    return () => window.removeEventListener(VOICE_PRESENCE_EVENT, onPresence);
  }, []);

  // PWA install/update (unit K, C-D2/E-E3): index.html dispatches these and
  // exposes loyInstall/loyApplyUpdate; the dock is the shell surface that
  // finally consumes them, so the swallowed install prompt has a way in and
  // a waiting service worker can be activated by the person.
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

  // Any navigation closes the panel, including a row chosen inside it.
  const [shownPath, setShownPath] = useState(pathname);
  if (shownPath !== pathname) {
    setShownPath(pathname);
    setExpanded(false);
    setQuery("");
  }

  const persistForm = useCallback((next: DockForm) => {
    setForm(next);
    try {
      window.localStorage.setItem(DOCK_FORM_STORAGE_KEY, next);
    } catch {
      // Storage unavailable: the form still applies for this session.
    }
  }, []);

  const closePanel = useCallback((refocus = true) => {
    setExpanded(false);
    setQuery("");
    if (refocus) avatarRef.current?.focus();
  }, []);

  // Click/tap outside the dock closes the panel; Escape does too (below).
  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!dockRef.current?.contains(event.target as Node)) {
        setExpanded(false);
        setQuery("");
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [expanded]);

  const openSearch = () => {
    setExpanded(true);
    // Focus after the panel renders.
    requestAnimationFrame(() => searchRef.current?.focus());
  };

  const openVoice = () => {
    setExpanded(false);
    requestVoiceOpen();
    if (pathname !== "/" && !/^\/channels\/[^/]+$/.test(pathname)) {
      void navigate({ to: "/" });
    }
  };

  const voiceAvailable = capabilities.data?.voice === true;

  /** Focus trap + Escape while the panel is expanded. */
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePanel();
        return;
      }
      if (event.key !== "Tab" || !dockRef.current) return;
      const focusables = [
        ...dockRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded, closePanel]);

  const avatarButton = (size: number) => (
    <button
      aria-controls={form === "bar" ? panelId : undefined}
      aria-expanded={form === "bar" ? expanded : undefined}
      aria-label={
        form === "avatar"
          ? `Show ${appConfig.brand.productName} navigation, ${DOCK_STATE_LABEL[presence].toLowerCase()}`
          : `${appConfig.brand.productName} navigation, ${DOCK_STATE_LABEL[presence].toLowerCase()}`
      }
      className="relative grid shrink-0 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
      data-loy-avatar=""
      data-presence={presence}
      onClick={() => {
        if (form === "avatar") persistForm("bar");
        else setExpanded((open) => !open);
      }}
      ref={avatarRef}
      style={{ width: size, height: size }}
      title={`${appConfig.brand.productName} — ${DOCK_STATE_LABEL[presence]} (poster avatar)`}
      type="button"
    >
      <span
        aria-hidden
        className={cn(
          "absolute inset-0 rounded-full border-2",
          RING[presence],
          !reduced &&
            (presence === "thinking" || presence === "speaking") &&
            "animate-pulse",
        )}
      />
      <PhotorealAvatar size={size - 8} />
      {/* Loy flat-eye mark, everyday form, at the avatar's shoulder. */}
      <span
        aria-hidden
        className="absolute -right-0.5 -bottom-0.5 grid size-[18px] place-items-center rounded-full bg-duet-black"
      >
        <svg aria-hidden height="10" viewBox="0 0 24 14" width="14">
          <ellipse
            cx="12"
            cy="7"
            fill="none"
            rx="10"
            ry="5.5"
            stroke="#f5b53f"
            strokeWidth="2"
          />
          <circle cx="12" cy="7" fill="#f5b53f" r="2.6" />
        </svg>
      </span>
      {waiting.count > 0 ? (
        <span
          aria-hidden
          className="type-caption absolute -top-1 -right-1 grid h-5 min-w-5 place-items-center rounded-full bg-duet-accent px-1 font-semibold text-duet-on-accent tabular-nums"
          data-dock-approval-badge=""
        >
          {waiting.count}
        </span>
      ) : null}
    </button>
  );

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center"
      data-loy-dock-root=""
      style={{
        paddingBottom: `calc(env(safe-area-inset-bottom) + ${DOCK_FOOTPRINT.edgeGap}px)`,
        paddingLeft: DOCK_FOOTPRINT.viewportMargin / 2,
        paddingRight: DOCK_FOOTPRINT.viewportMargin / 2,
      }}
    >
      <div
        className="pointer-events-auto relative flex flex-col items-center"
        ref={dockRef}
        style={{ width: "100%", maxWidth: DOCK_FOOTPRINT.maxWidth }}
      >
        {updateAvailable ? (
          <div
            className="duet-glass type-caption mb-2 flex min-h-11 items-center gap-2 rounded-full py-1 pr-1 pl-3 font-semibold text-duet-ink shadow-duet-glass"
            role="status"
          >
            <span>A new version is ready.</span>
            <button
              className="min-h-11 rounded-full bg-duet-accent px-4 font-semibold text-duet-on-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
              onClick={applyUpdate}
              type="button"
            >
              Update
            </button>
          </div>
        ) : installAvailable && !installDismissed && !expanded ? (
          <div
            className="duet-glass type-caption mb-2 flex min-h-11 items-center gap-1 rounded-full py-1 pr-1 pl-3 font-semibold text-duet-ink shadow-duet-glass"
            role="status"
          >
            <span>Install {appConfig.brand.productName} as an app.</span>
            <button
              className="min-h-11 rounded-full bg-duet-accent px-4 font-semibold text-duet-on-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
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
          </div>
        ) : null}
        {step && !expanded ? (
          <p
            aria-live="polite"
            className="duet-glass type-caption mb-2 flex h-6 max-w-full items-center rounded-full px-2.5 font-semibold text-duet-ink shadow-duet-glass"
          >
            <span className="tool-line-running truncate">{step}</span>
          </p>
        ) : null}

        {expanded && form === "bar" ? (
          <DockPanel
            onClose={() => closePanel()}
            onCollapse={() => {
              setExpanded(false);
              setQuery("");
              persistForm("avatar");
            }}
            onNavigate={() => closePanel(false)}
            onNewChannel={() => {
              setExpanded(false);
              onNewChannel();
            }}
            onQueryChange={setQuery}
            panelId={panelId}
            presence={presence}
            query={query}
            searchRef={searchRef}
            step={step}
            approvalsWaitingCount={waiting.count}
            tasksWaitingCount={tasksWaiting}
          />
        ) : null}

        {form === "avatar" ? (
          <div
            className="duet-glass rounded-full p-1 shadow-duet-glass"
            data-loy-dock-bar=""
          >
            {avatarButton(DOCK_FOOTPRINT.avatarOnlySize - 8)}
          </div>
        ) : (
          <nav
            aria-label="Main"
            className="duet-face duet-glass flex w-full items-stretch gap-0.5 rounded-[32px] p-[5px] shadow-duet-glass"
            data-loy-dock-bar=""
            style={{ height: DOCK_FOOTPRINT.barHeight }}
          >
            <div className="flex items-center pl-1">{avatarButton(52)}</div>
            {PRIMARY.map((item) => {
              const on = isCurrentDestination(pathname, item.to);
              const badge = item.to === "/tasks" ? tasksWaiting : 0;
              return (
                <Link
                  activeOptions={{ exact: item.to === "/" }}
                  aria-current={on ? "page" : undefined}
                  aria-label={
                    badge ? `${item.label}, ${badge} waiting` : item.label
                  }
                  className={cn(
                    "relative flex flex-1 flex-col items-center justify-center gap-px rounded-[27px] transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40",
                    on
                      ? "bg-duet-tile text-duet-ink"
                      : "text-duet-ink-2 hover:text-duet-ink",
                  )}
                  key={item.to}
                  onClick={() => setExpanded(false)}
                  to={item.to}
                >
                  <DuetIcon
                    name={item.icon}
                    size={20}
                    stroke={on ? 2.1 : 1.9}
                  />
                  <span
                    className={cn(
                      "type-caption",
                      on ? "font-semibold" : "font-medium",
                    )}
                  >
                    {item.label}
                  </span>
                  {badge > 0 ? (
                    <span
                      aria-hidden
                      className="type-caption absolute top-1 left-1/2 ml-[7px] grid h-5 min-w-5 place-items-center rounded-full bg-duet-accent px-1 font-semibold text-duet-on-accent tabular-nums"
                      data-dock-badge=""
                    >
                      {badge}
                    </span>
                  ) : null}
                </Link>
              );
            })}
            <button
              aria-label="Search"
              className="relative flex flex-1 flex-col items-center justify-center gap-px rounded-[27px] text-duet-ink-2 transition-colors hover:text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
              onClick={openSearch}
              type="button"
            >
              <DuetIcon name="search" size={20} stroke={1.9} />
              <span className="type-caption font-medium">Search</span>
            </button>
            <button
              aria-label={
                voiceAvailable
                  ? "Voice"
                  : "Voice, not available on this deployment"
              }
              className="relative flex flex-1 flex-col items-center justify-center gap-px rounded-[27px] text-duet-ink-2 transition-colors hover:text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40 disabled:opacity-40"
              disabled={!voiceAvailable}
              onClick={openVoice}
              title={
                voiceAvailable
                  ? `Talk to ${appConfig.brand.productName}`
                  : "Voice calls are not available on this deployment"
              }
              type="button"
            >
              <DuetIcon name="waveform" size={20} stroke={1.9} />
              <span className="type-caption font-medium">Voice</span>
            </button>
          </nav>
        )}
      </div>
    </div>
  );
}

function DockPanel({
  panelId,
  presence,
  step,
  approvalsWaitingCount,
  tasksWaitingCount,
  query,
  onQueryChange,
  searchRef,
  onClose,
  onCollapse,
  onNavigate,
  onNewChannel,
}: {
  panelId: string;
  presence: DockPresenceState;
  step: string | null;
  /**
   * Badge semantics, one count per label everywhere it appears:
   * Tasks = needsInputCount (tasks waiting on the person plus loose
   * approvals/questions), the same number the bar's Tasks badge shows.
   * Approvals = waitingOnYou count (pending approvals/questions only),
   * the same number the avatar approval badge shows.
   */
  approvalsWaitingCount: number;
  tasksWaitingCount: number;
  query: string;
  onQueryChange: (query: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onCollapse: () => void;
  onNavigate: () => void;
  onNewChannel: () => void;
}) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const navigate = useNavigate();
  const { list } = useDuetChannels();
  const tasks = useQuery(taskListQueryOptions());
  const agents = useQuery(agentListQueryOptions());
  const searching = query.trim().length > 0;

  const items = useMemo<DockSearchItem[]>(() => {
    const channels = (list.data?.channels ?? [])
      .filter((channel) => channel.dressed && channel.archivedAt === null)
      .map<DockSearchItem>((channel) => ({
        id: `c-${channel.id}`,
        kind: "channel",
        label: channel.name,
        detail: channel.purpose,
        to:
          channel.agentIds.length > 1
            ? "/group/$channelId"
            : "/channels/$channelId",
        params: { channelId: channel.id },
      }));
    const taskItems = (tasks.data ?? []).map<DockSearchItem>((task) => ({
      id: `t-${task.id}`,
      kind: "task",
      label: task.title,
      detail: task.why,
      to: "/tasks/$taskId",
      params: { taskId: task.id },
    }));
    const bots = (agents.data ?? [])
      .filter((agent) => !agent.hidden)
      .map<DockSearchItem>((agent) => ({
        id: `b-${agent.id}`,
        kind: "bot",
        label: agent.name,
        detail: agent.title,
        to: "/bots/$agentId",
        params: { agentId: agent.id },
      }));
    return [...SEARCH_DESTINATIONS, ...channels, ...taskItems, ...bots];
  }, [list.data, tasks.data, agents.data]);

  const results = searchDockItems(items, query);
  const searchLoading = list.isPending || tasks.isPending || agents.isPending;
  const searchError = list.error || tasks.error || agents.error;

  const go = (item: DockSearchItem) => {
    onNavigate();
    void navigate({
      to: item.to as never,
      params: item.params as never,
    });
  };

  const grid: (DockSearchItem & { icon: DuetIconName; badge?: number })[] = [
    {
      id: "g-chat",
      kind: "destination",
      label: "Chat",
      detail: null,
      to: "/",
      icon: "chat",
    },
    {
      id: "g-tasks",
      kind: "destination",
      label: "Tasks",
      detail: null,
      to: "/tasks",
      icon: "tasks",
      badge: tasksWaitingCount,
    },
    {
      id: "g-make",
      kind: "destination",
      label: "Make",
      detail: null,
      to: "/make",
      icon: "sparkle",
    },
    {
      id: "g-approvals",
      kind: "destination",
      label: "Approvals",
      detail: null,
      to: "/tasks",
      icon: "shieldCheck",
      badge: approvalsWaitingCount,
    },
  ];

  return (
    <section
      aria-label={`${appConfig.brand.productName} navigation`}
      className="duet-face duet-glass mb-2 flex w-full flex-col overflow-hidden rounded-[28px] shadow-duet-glass motion-safe:transition-[opacity,translate] motion-safe:duration-[var(--duet-dur-enter)]"
      id={panelId}
      role="dialog"
      style={{
        maxHeight: `min(${DOCK_FOOTPRINT.panelMaxHeightPx}px, ${DOCK_FOOTPRINT.panelMaxHeightVh}svh)`,
      }}
    >
      <header className="flex items-center gap-3 px-4 pt-4 pb-2">
        <span className="relative grid shrink-0 place-items-center">
          <span
            aria-hidden
            className={cn(
              "absolute inset-0 rounded-full border-2",
              RING[presence],
            )}
          />
          <PhotorealAvatar size={44} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="type-nav block truncate font-semibold text-duet-ink">
            {appConfig.brand.productName}
            <span className="font-medium text-duet-ink-2"> · AI companion</span>
          </span>
          <span className="type-caption block truncate text-duet-ink-2">
            {step ?? `${DOCK_STATE_LABEL[presence]} · poster`}
          </span>
        </span>
        <button
          aria-label="Collapse to avatar only"
          className="grid size-11 shrink-0 place-items-center rounded-full text-duet-ink-2 transition-colors hover:bg-duet-tile hover:text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
          onClick={onCollapse}
          title="Collapse to avatar only"
          type="button"
        >
          <DuetIcon name="chevronRight" size={20} />
        </button>
        <button
          aria-label="Close navigation"
          className="grid size-11 shrink-0 place-items-center rounded-full text-duet-ink-2 transition-colors hover:bg-duet-tile hover:text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
          onClick={onClose}
          type="button"
        >
          <DuetIcon name="x" size={20} />
        </button>
      </header>

      <div className="px-3 pb-2">
        <label className="sr-only" htmlFor={`${panelId}-search`}>
          Search channels, tasks, bots and places
        </label>
        <span className="flex items-center gap-2 rounded-full bg-duet-tile px-3">
          <DuetIcon className="text-duet-ink-3" name="search" size={18} />
          <input
            aria-label="Search channels, tasks, bots and places"
            className="h-11 min-w-0 flex-1 bg-transparent text-duet-ink outline-none placeholder:text-duet-ink-3"
            id={`${panelId}-search`}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search channels, tasks, bots…"
            ref={searchRef}
            type="search"
            value={query}
          />
          {searching ? (
            <button
              aria-label="Clear search"
              className="grid size-11 shrink-0 place-items-center rounded-full text-duet-ink-2 hover:text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
              onClick={() => onQueryChange("")}
              type="button"
            >
              <DuetIcon name="x" size={16} />
            </button>
          ) : null}
        </span>
      </div>

      {searching ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
          {searchError ? (
            <p className="type-sub px-2 py-2 text-duet-red" role="alert">
              Some results could not be loaded. Destinations below still work.
            </p>
          ) : null}
          {results.length === 0 ? (
            <p className="type-sub px-2 py-3 text-duet-ink-2" role="status">
              {searchLoading
                ? "Searching…"
                : `No matches for “${query.trim()}”.`}
            </p>
          ) : (
            <ul aria-label="Search results" className="flex flex-col">
              {results.map((item) => (
                <li key={item.id}>
                  <button
                    className="flex min-h-12 w-full items-center gap-3 rounded-[20px] px-3 text-left transition-colors hover:bg-duet-tile focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
                    onClick={() => go(item)}
                    type="button"
                  >
                    <span className="type-caption shrink-0 rounded-full bg-duet-tile px-2 py-0.5 font-semibold text-duet-ink-2 capitalize">
                      {item.kind}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="type-nav block truncate font-medium text-duet-ink">
                        {item.label}
                      </span>
                      {item.detail ? (
                        <span className="type-caption block truncate text-duet-ink-2">
                          {item.detail}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <>
          <nav aria-label="Places" className="grid grid-cols-4 gap-1 px-3 pb-1">
            {grid.map((item) => {
              const on =
                item.id === "g-approvals"
                  ? false
                  : isCurrentDestination(pathname, item.to);
              return (
                <button
                  aria-current={on ? "page" : undefined}
                  aria-label={
                    item.badge
                      ? `${item.label}, ${item.badge} waiting`
                      : item.label
                  }
                  className={cn(
                    "relative flex min-h-14 flex-col items-center justify-center gap-1 rounded-[20px] transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40",
                    on
                      ? "bg-duet-tile text-duet-ink"
                      : "text-duet-ink-2 hover:bg-duet-tile hover:text-duet-ink",
                  )}
                  key={item.id}
                  onClick={() => go(item)}
                  type="button"
                >
                  <DuetIcon
                    name={item.icon}
                    size={21}
                    stroke={on ? 2.1 : 1.9}
                  />
                  <span className="type-caption font-medium">{item.label}</span>
                  {item.badge ? (
                    <span
                      aria-hidden
                      className="type-caption absolute top-1 right-2 grid h-5 min-w-5 place-items-center rounded-full bg-duet-accent px-1 font-semibold text-duet-on-accent tabular-nums"
                      data-dock-panel-badge={item.id}
                    >
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
          <MenuNav onNavigate={onNavigate} onNewChannel={onNewChannel} />
        </>
      )}
    </section>
  );
}

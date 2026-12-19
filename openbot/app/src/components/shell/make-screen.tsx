import { PAGE_KIND_COLOURS, type PageKind } from "@openbot/shared/page-look";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { DuetIcon, type DuetIconName } from "@/components/duet/icons";
import { DuetCard } from "@/components/duet/kit";
import { PageCard, previewKind } from "@/components/duet/page-card";
import { TaskStatusPill } from "@/components/duet/task-card";
import { InlineError, LoadingState } from "@/components/shell/route-states";
import { primaryBot } from "@/lib/agents/primary-bot";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type PageSummary,
  pageKeys,
  pageListQueryOptions,
} from "@/lib/pages/queries";
import { useReducedMotionPreference } from "@/lib/reduced-motion";
import { type TaskRecord, taskListQueryOptions } from "@/lib/tasks/queries";
import { cn } from "@/lib/utils";
import { NewTaskSheet } from "./new-task-sheet";
import { ScreenScroll, ScreenTitle } from "./screen";

/*
 * The Make tab: everything the Bot made for the person, as thumbnails two to a row, the most
 * recently changed first, with chips to show one kind. The inline Make button opens the kinds
 * in place. Picking one opens the new-task
 * sheet with a starter line ("Make a deck about …"), and Start now starts a task whose Bot makes
 * it with `make_page`. While that task works, a card for it leads the grid, and the grid reads
 * again every few seconds until what it made arrives.
 */

/** What the + offers, top to bottom, each with the line the sheet opens with. */
export const MAKE_KINDS: readonly {
  id: PageKind;
  label: string;
  icon: DuetIconName;
  starter: string;
}[] = [
  {
    id: "design-system",
    label: "Design System",
    icon: "sparkle",
    starter: "Make a design system for …",
  },
  {
    id: "design",
    label: "Design",
    icon: "layout",
    starter: "Make a design for …",
  },
  {
    id: "dashboard",
    label: "Dashboard",
    icon: "dashboard",
    starter: "Make a dashboard of …",
  },
  {
    id: "slides",
    label: "Slides",
    icon: "deck",
    starter: "Make a deck about …",
  },
  { id: "doc", label: "Docs", icon: "page", starter: "Write a doc about …" },
  {
    id: "page",
    label: "Web page",
    icon: "globe",
    starter: "Make a web page about …",
  },
];
export type MakeKind = (typeof MAKE_KINDS)[number];

/** The chips over the grid: everything, or one kind. A doc is a page, so Pages holds both. */
export type MakeFilter = "all" | ReturnType<typeof previewKind>;
export const MAKE_FILTERS: readonly { id: MakeFilter; label: string }[] = [
  { id: "all", label: "All" },
  ...MAKE_KINDS.map(({ id, label }) => ({ id, label })),
];

/** The pages a chip shows, in the order given. */
export function filterPages(
  pages: readonly PageSummary[],
  filter: MakeFilter,
): PageSummary[] {
  return filter === "all"
    ? [...pages]
    : pages.filter((page) => previewKind(page) === filter);
}

/** How often the grid reads again while something started here is being made. */
const MAKING_POLL_MS = 3_000;

/** A task started here, with no page baseline until the list has been read. */
type Started = {
  id: string;
  label: string;
  known: ReadonlySet<string> | undefined;
  /** Once its terminal refresh succeeds, it can only reserve pages from that read. */
  finalPages?: ReadonlySet<string>;
};

/**
 * The tasks started here that have not made their thing yet. One is done once a page arrives that
 * was not there when it started, each new page counting for one task, the oldest first, or once the
 * task stops: finished, or marked done.
 */
export function stillBeingMade(
  started: readonly Started[],
  pages: readonly PageSummary[] | undefined,
  tasks: readonly TaskRecord[] | undefined,
): Started[] {
  const claimed = new Map<string, Started>();
  const arrived = new Set<string>();
  const claim = (entry: Started, visited: Set<string>): boolean => {
    if (!entry.known) return false;
    for (const page of pages ?? []) {
      if (
        entry.known.has(page.id) ||
        visited.has(page.id) ||
        (entry.finalPages && !entry.finalPages.has(page.id))
      )
        continue;
      visited.add(page.id);
      const previous = claimed.get(page.id);
      // Keep the older task matched, but let it use another eligible page. Otherwise the
      // newest-first list lets it take the only page outside a later task's baseline.
      if (previous && !claim(previous, visited)) continue;
      claimed.set(page.id, entry);
      return true;
    }
    return false;
  };
  for (const entry of [...started].reverse()) {
    if (claim(entry, new Set())) arrived.add(entry.id);
  }
  return started.filter((entry) => {
    if (arrived.has(entry.id)) return false;
    const task = tasks?.find((candidate) => candidate.id === entry.id);
    // Not read yet means just started. Stopped to ask the person something is still under way.
    return !task || task.status === "working" || task.status === "needs_input";
  });
}

export function MakeScreen() {
  const queryClient = useQueryClient();
  const agents = useQuery(agentListQueryOptions());
  const bot = primaryBot(agents.data);
  const name = bot?.name;
  const [filter, setFilter] = useState<MakeFilter>("all");
  const [fanned, setFanned] = useState(false);
  const [kind, setKind] = useState<MakeKind | null>(null);
  /** Tasks started from this screen, newest first, drawn as cards until what they made arrives. */
  const [started, setStarted] = useState<Started[]>([]);
  const [saved, setSaved] = useState(false);
  const tasks = useQuery({
    ...taskListQueryOptions(),
    enabled: started.length > 0,
  });
  const pages = useQuery({
    ...pageListQueryOptions(),
    refetchInterval: (query) =>
      stillBeingMade(started, query.state.data, tasks.data).length > 0
        ? MAKING_POLL_MS
        : false,
  });
  const making = stillBeingMade(started, pages.data, tasks.data);
  const reduced = useReducedMotionPreference();
  const stopped = useRef(
    new Map<string, { before: number; settled: boolean }>(),
  );

  useEffect(() => {
    if (!pages.data || started.every((entry) => entry.known !== undefined))
      return;
    // A task can start before the initial list arrives. Treat that list as the baseline: its
    // pages may predate the task. Only a later new page can replace its working card.
    const known = new Set(pages.data.map((page) => page.id));
    setStarted((current) =>
      current.map((entry) => (entry.known ? entry : { ...entry, known })),
    );
  }, [pages.data, started]);

  useEffect(() => {
    let refresh = false;
    const resumed = new Set<string>();
    for (const entry of started) {
      const task = tasks.data?.find((candidate) => candidate.id === entry.id);
      if (!task) continue;
      if (task.status === "working" || task.status === "needs_input") {
        stopped.current.delete(entry.id);
        if (entry.finalPages) resumed.add(entry.id);
      } else if (!stopped.current.has(entry.id)) {
        // A refresh from an earlier stop must not close a task that has since retried.
        stopped.current.set(entry.id, {
          before:
            queryClient.getQueryState(pageKeys.list)?.dataUpdateCount ?? 0,
          settled: false,
        });
        refresh = true;
      }
    }
    if (resumed.size > 0) {
      setStarted((current) =>
        current.map((entry) =>
          resumed.has(entry.id) ? { ...entry, finalPages: undefined } : entry,
        ),
      );
    }
    if (!refresh) {
      const final = queryClient.getQueryState<PageSummary[]>(pageKeys.list);
      if (
        !final?.data ||
        final.status !== "success" ||
        final.fetchStatus !== "idle" ||
        pages.status !== "success" ||
        pages.fetchStatus !== "idle" ||
        pages.dataUpdatedAt !== final.dataUpdatedAt
      )
        return;
      // A failed final refresh can recover on an ordinary read. Wait for new successful
      // evidence after that terminal transition, without treating its retained cache as empty.
      const terminal = new Map(stopped.current);
      const recovered = new Set(
        started
          .filter((entry) => {
            const stop = terminal.get(entry.id);
            return (
              !entry.finalPages &&
              stop?.settled &&
              final.dataUpdateCount > stop.before
            );
          })
          .map((entry) => entry.id),
      );
      if (recovered.size > 0) {
        const finalPages = new Set(final.data.map((page) => page.id));
        setStarted((current) =>
          current.map((entry) =>
            recovered.has(entry.id) &&
            stopped.current.get(entry.id) === terminal.get(entry.id)
              ? { ...entry, finalPages }
              : entry,
          ),
        );
      }
      return;
    }
    // Tasks can finish before the next page poll. Read once after that transition, even if an
    // older page request is still pending. Retain earlier output claims, but close eligibility
    // at this final read so a task with no output cannot take a later task's page.
    const terminal = new Map(stopped.current);
    const list = { queryKey: pageKeys.list, exact: true };
    const before =
      queryClient.getQueryState(pageKeys.list)?.dataUpdateCount ?? 0;
    void queryClient
      .cancelQueries(list)
      .then(() => queryClient.invalidateQueries(list))
      .then(() => {
        for (const stop of terminal.values()) stop.settled = true;
        const final = queryClient.getQueryState<PageSummary[]>(pageKeys.list);
        // A cancelled or failed refresh is not evidence that no output was made.
        if (
          !final?.data ||
          final.status !== "success" ||
          final.fetchStatus !== "idle" ||
          final.dataUpdateCount <= before
        )
          return;
        const finalPages = new Set(final.data.map((page) => page.id));
        setStarted((current) =>
          current.map((entry) =>
            !entry.finalPages &&
            terminal.has(entry.id) &&
            stopped.current.get(entry.id) === terminal.get(entry.id)
              ? { ...entry, finalPages }
              : entry,
          ),
        );
      });
  }, [
    queryClient,
    started,
    tasks.data,
    pages.dataUpdatedAt,
    pages.status,
    pages.fetchStatus,
  ]);

  // Nothing while the Bots load: the title and the + both name one, and a placeholder is a flicker.
  if (agents.isPending) return <LoadingState label="Loading" rows={2} />;
  const shown = pages.data ? filterPages(pages.data, filter) : [];
  return (
    <ScreenScroll>
      <div className="flex items-start justify-between gap-3">
        <ScreenTitle title="Make">
          {name ? `What ${name} made for you.` : "What your Bots made for you."}
        </ScreenTitle>
        {bot ? (
          <button
            aria-controls="make-kinds"
            aria-expanded={fanned}
            aria-label={fanned ? "Close make options" : "Make something"}
            className="mt-1 flex min-h-11 shrink-0 items-center gap-1.5 rounded-full bg-[#111114] pr-4 pl-3 text-[15px] font-semibold text-[#f3ead8] transition-transform focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[#c2610f] active:scale-95 motion-reduce:transition-none"
            onClick={() => setFanned(!fanned)}
            type="button"
          >
            <span
              className={cn(
                "text-[#f5b53f] transition-transform duration-[var(--duet-dur-swap)] motion-reduce:transition-none",
                fanned && "rotate-45",
              )}
            >
              <DuetIcon name="plus" size={20} stroke={2.4} />
            </span>
            {fanned ? "Close" : "Make"}
          </button>
        ) : null}
      </div>
      {bot && fanned ? (
        <ul
          aria-label="What to make"
          className="mb-4 flex flex-wrap gap-2"
          id="make-kinds"
        >
          {MAKE_KINDS.map((option) => (
            <li key={option.id}>
              <button
                aria-label={`Make: ${option.label}`}
                className="type-row flex min-h-11 items-center gap-2.5 rounded-full py-1.5 pr-5 pl-1.5 text-left font-semibold text-duet-ink shadow-duet-glass transition-transform focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[#c2610f] active:scale-95 motion-reduce:transition-none"
                data-kind={option.id}
                onClick={() => {
                  setFanned(false);
                  setSaved(false);
                  setKind(option);
                }}
                style={{
                  background: `color-mix(in srgb, ${PAGE_KIND_COLOURS[option.id]} 13%, var(--duet-card))`,
                }}
                type="button"
              >
                <span
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-duet-card shadow-duet-card"
                  style={{ color: PAGE_KIND_COLOURS[option.id] }}
                >
                  <DuetIcon name={option.icon} size={19} stroke={1.9} />
                </span>
                {option.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {saved ? (
        <p className="type-sub mb-3 px-1 text-duet-ink-2" role="status">
          Saved for Up next on Tasks.
        </p>
      ) : null}
      {pages.isPending ? (
        <LoadingState label="Loading" rows={2} />
      ) : pages.error ? (
        <InlineError
          message="Couldn't load what was made."
          onRetry={() => void pages.refetch()}
          retrying={pages.isFetching}
        />
      ) : pages.data.length === 0 && making.length === 0 ? (
        <DuetCard className="px-4 py-4">
          <p className="type-row font-semibold">Nothing made yet.</p>
          <p className="type-sub mt-0.5 text-duet-ink-2">
            Tap Make to choose what to make. What {name ?? "your Bot"} makes
            shows up here.
          </p>
        </DuetCard>
      ) : (
        <>
          <MakeFilters current={filter} onPick={setFilter} />
          {shown.length === 0 && making.length === 0 ? (
            <p className="type-sub px-1 pt-2 text-duet-ink-2">
              No{" "}
              {MAKE_FILTERS.find(
                (entry) => entry.id === filter,
              )?.label.toLowerCase()}{" "}
              yet. Tap Make to make one.
            </p>
          ) : (
            <ul aria-label="Made for you" className="grid grid-cols-2 gap-3">
              {making.map((entry) => (
                <motion.li key={entry.id} layout={!reduced}>
                  <MakingCard
                    label={entry.label}
                    task={tasks.data?.find((task) => task.id === entry.id)}
                    taskId={entry.id}
                  />
                </motion.li>
              ))}
              {shown.map((page) => (
                <motion.li key={page.id} layout={!reduced}>
                  <PageCard
                    link={({ className, children }) => (
                      <Link
                        className={className}
                        params={{ pageId: page.id }}
                        to="/make/$pageId"
                      >
                        {children}
                      </Link>
                    )}
                    page={page}
                    size="grid"
                  />
                </motion.li>
              ))}
            </ul>
          )}
        </>
      )}
      {kind && bot ? (
        <NewTaskSheet
          bot={bot}
          onAdded={(where, task) => {
            setKind(null);
            if (where === "up_next" || !task) {
              setSaved(true);
              return;
            }
            setStarted((current) => [
              {
                id: task.id,
                label: kind.label.toLowerCase(),
                known: pages.data
                  ? new Set(pages.data.map((page) => page.id))
                  : undefined,
              },
              ...current,
            ]);
          }}
          onClose={() => setKind(null)}
          question={`What should ${bot.name} create?`}
          starter={kind.starter}
        />
      ) : null}
    </ScreenScroll>
  );
}

/** All, Pages, Decks, Dashboards; the one showing in ink. */
function MakeFilters({
  current,
  onPick,
}: {
  current: MakeFilter;
  onPick: (filter: MakeFilter) => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a row of toggle chips, not a form's fieldset.
    <div
      aria-label="Show"
      className="-mx-4 mb-3 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]"
      role="group"
    >
      {MAKE_FILTERS.map((entry) => {
        const on = entry.id === current;
        return (
          <button
            aria-pressed={on}
            className={cn(
              "type-label flex min-h-11 shrink-0 items-center rounded-full px-3.5 font-semibold transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-violet/40",
              on
                ? "bg-duet-black text-duet-on-black"
                : "bg-duet-card text-duet-ink shadow-[inset_0_0_0_1px_var(--duet-hair)] hover:bg-duet-tile",
            )}
            key={entry.id}
            onClick={() => onPick(entry.id)}
            type="button"
          >
            {entry.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * A task started here that has not made its thing yet: the thumbnail's place, shimmering, and the
 * task's title and where it stands. It opens the task, where the person can follow it or steer it.
 */
function MakingCard({
  taskId,
  task,
  label,
}: {
  taskId: string;
  task: TaskRecord | undefined;
  label: string;
}) {
  return (
    <Link
      className="group block w-full rounded-[20px] outline-none focus-visible:ring-3 focus-visible:ring-duet-violet/40"
      params={{ taskId }}
      to="/tasks/$taskId"
    >
      <DuetCard className="rounded-[20px] transition-transform motion-safe:group-active:scale-[0.985]">
        <div
          aria-hidden
          className="relative grid place-items-center overflow-hidden bg-duet-tile"
          style={{ height: 116 }}
        >
          <span className="duet-making absolute inset-0" />
          <span className="relative grid size-10 place-items-center rounded-full bg-duet-card text-duet-violet shadow-duet-card">
            <DuetIcon name="sparkle" size={20} stroke={1.9} />
          </span>
        </div>
        <div className="min-h-[64px] px-3 pt-2.5 pb-3">
          <p className="line-clamp-2 font-semibold text-[15px] text-duet-ink leading-[19px] tracking-[-0.01em]">
            {task?.title ?? `Making your ${label}`}
          </p>
          <span className="mt-1 flex">
            {task ? (
              <TaskStatusPill
                status={
                  task.status === "needs_input" ? "needs_input" : "working"
                }
              />
            ) : (
              <span className="type-label text-duet-ink-3">Starting…</span>
            )}
          </span>
        </div>
      </DuetCard>
    </Link>
  );
}

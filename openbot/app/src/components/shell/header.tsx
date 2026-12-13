import { useCanGoBack, useNavigate, useRouter } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { DuetIcon } from "@/components/duet/icons";
import { cn } from "@/lib/utils";
import {
  useChatStep,
  useChatWorking,
  useUnownedServerWork,
} from "./chat-presence";
import { usePageChromeState } from "./page-chrome";

const DISC =
  "duet-glass grid shrink-0 place-items-center rounded-full text-duet-ink shadow-duet-glass transition-transform duration-[var(--duet-dur-tap)] focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40 active:scale-95";

/** The header's side discs: 46px, past the 44px a finger needs. */
const SIDE = 46;

/**
 * The chrome for a page pushed over the app (parity-spec 2.9): a back disc on the left, the page's
 * title in a glass pill in the middle, and nothing on the right, so a page reads as somewhere you
 * came to and go back from.
 *
 * It floats over the page behind a fade, so what scrolls passes under it. Navigation itself is
 * the Loy dock at the foot of the shell (unit J); this header only says where you are and goes back.
 * Back goes back through history when there is any, and otherwise to the list the page names, or
 * to Chat.
 */
export function PageHeader() {
  const chrome = usePageChromeState();
  const back = useBack();
  return (
    <header className="duet-face pointer-events-none absolute inset-x-0 top-0 z-20 flex h-[88px] items-start gap-2 bg-[linear-gradient(var(--duet-surface)_58%,transparent)] px-4 pt-3">
      <Disc aria-label="Back" onClick={back} size={SIDE}>
        <DuetIcon name="chevronLeft" size={22} />
      </Disc>
      <div className="flex min-w-0 flex-1 justify-center">
        {chrome?.title ? (
          <TitlePill
            serverWork={chrome.serverWork ?? null}
            status={chrome.status === true}
            title={chrome.title}
          />
        ) : null}
      </div>
      {/* The "…" disc, or the space it would take, so the pill stays centred. */}
      {chrome?.actions ? (
        <div className="pointer-events-auto shrink-0">{chrome.actions}</div>
      ) : (
        <span aria-hidden className="shrink-0" style={{ width: SIDE }} />
      )}
    </header>
  );
}

/**
 * Where back goes: back through history when there is any, and otherwise to the list the page
 * names, or to Chat. The back disc and the edge swipe both use it.
 */
export function useBack(): () => void {
  const chrome = usePageChromeState();
  const router = useRouter();
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  return () => {
    if (canGoBack) router.history.back();
    else void navigate(chrome?.backTo ?? { to: "/" });
  };
}

/**
 * The page's name in a glass pill, as Duet's task page has it (card-01), and under it, while the
 * Bot works, what it is doing: the same words as Chat's pill under the orb.
 */
function TitlePill({
  title,
  status,
  serverWork,
}: {
  title: string;
  status: boolean;
  serverWork: string | null;
}) {
  const own = useChatStep();
  const server = useUnownedServerWork(serverWork, useChatWorking());
  const step = own ?? server;
  const working = status && step !== null;
  return (
    <div className="duet-glass flex h-[46px] min-w-0 max-w-full flex-col items-center justify-center rounded-full px-4 shadow-duet-glass">
      {/* The page's heading is its own, for screen readers; this is what the eye reads. */}
      <p
        aria-hidden
        className="type-sub max-w-full truncate font-semibold text-duet-ink"
      >
        {title}
      </p>
      {status ? (
        <p
          aria-live="polite"
          className="type-caption max-w-full truncate text-duet-ink-2"
          hidden={!working}
        >
          {working ? <span className="tool-line-running">{step}</span> : null}
        </p>
      ) : null}
    </div>
  );
}

/** The "…" disc on a page's right, for what belongs to the page but not on it. */
export function MoreDisc(props: ComponentProps<"button">) {
  return (
    <Disc aria-label="More" size={SIDE} {...props}>
      <DuetIcon name="more" size={22} stroke={2.4} />
    </Disc>
  );
}

function Disc({
  size,
  className,
  ...props
}: ComponentProps<"button"> & { size: number }) {
  return (
    <button
      className={cn(DISC, "pointer-events-auto", className)}
      style={{ width: size, height: size }}
      type="button"
      {...props}
    />
  );
}

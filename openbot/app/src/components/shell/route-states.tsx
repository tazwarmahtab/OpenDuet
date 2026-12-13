import { Link, useRouter } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import { appConfig } from "@/lib/generated/application-config";
import { cn } from "@/lib/utils";

/**
 * Shared loading / error surfaces (unit K, audits C-D5, D-D1/D4, E-E1/E2).
 * Every screen that used to render null while pending, and every route that
 * used to fall through to the router's default crash screen, draws one of
 * these instead: a skeleton that announces itself, or a plain sentence with
 * a way out. Raw exception text never reaches the person.
 */

const RAW_ERROR =
  /cannot read|is not a function|is not iterable|undefined|null|typeerror|referenceerror|syntaxerror|unexpected token|failed to fetch|networkerror|load failed/i;

/** A user-safe sentence for any thrown value; raw engine text is replaced. */
export function safeErrorMessage(error: unknown, fallback: string): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 240 || RAW_ERROR.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export function LoadingState({
  label = "Loading",
  className,
  rows = 3,
}: {
  label?: string;
  className?: string;
  rows?: number;
}) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className={cn("flex w-full flex-col gap-3 px-4 py-6", className)}
      role="status"
    >
      <span className="sr-only">{label}…</span>
      <Skeleton className="h-7 w-44 motion-reduce:animate-none" />
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton
          className="h-14 w-full rounded-2xl motion-reduce:animate-none"
          key={index}
        />
      ))}
    </div>
  );
}

/** Router-level pending surface: the auth gate and any beforeLoad wait. */
export function RoutePending() {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col justify-center">
      <LoadingState label={`Loading ${appConfig.brand.productName}`} />
    </main>
  );
}

export function ErrorState({
  error,
  fallback = "Something went wrong. Try again, or go back.",
  onRetry,
}: {
  error?: unknown;
  fallback?: string;
  onRetry?: () => void;
}) {
  const router = useRouter();
  const message = safeErrorMessage(error, fallback);
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="type-big font-semibold text-duet-ink">
        That didn&apos;t load
      </h1>
      <p className="type-sub text-duet-ink-2" role="alert">
        {message}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button
          className="min-h-11 rounded-full bg-duet-accent px-5 font-semibold text-duet-on-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
          onClick={() => {
            if (onRetry) onRetry();
            else void router.invalidate();
          }}
          type="button"
        >
          Try again
        </button>
        <button
          className="min-h-11 rounded-full bg-duet-tile px-5 font-medium text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
          onClick={() => router.history.back()}
          type="button"
        >
          Go back
        </button>
        <Link
          className="flex min-h-11 items-center rounded-full bg-duet-tile px-5 font-medium text-duet-ink focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
          to="/"
        >
          Home
        </Link>
      </div>
    </main>
  );
}

/** Router defaultErrorComponent: reset clears the boundary, then refetch. */
export function RouteError({
  error,
  reset,
}: {
  error: Error;
  reset: () => void;
}) {
  const router = useRouter();
  return (
    <ErrorState
      error={error}
      onRetry={() => {
        reset();
        void router.invalidate();
      }}
    />
  );
}

/** Unknown address: explain, then offer home instead of a silent redirect. */
export function RouteNotFound() {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="type-big font-semibold text-duet-ink">
        That page isn&apos;t here
      </h1>
      <p className="type-sub text-duet-ink-2">
        The address may have changed, or the link may be out of date.
      </p>
      <Link
        className="flex min-h-11 items-center rounded-full bg-duet-accent px-5 font-semibold text-duet-on-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-duet-accent/40"
        to="/"
      >
        Go to {appConfig.brand.productName}
      </Link>
    </main>
  );
}

/**
 * Real-event reactions for the living character (Unit C wiring, 2026-12-15).
 *
 * `happy` and `concerned` exist only as reactions to something that actually
 * happened: a task marked done, an approval the person allowed completing
 * (or a decision saving), a turn/decision/action failing. Nothing here is
 * decorative and nothing fires on a timer, a render, or a guess — a surface
 * that wants the character to react emits exactly when its real event lands,
 * and the shell's presence (`chat-presence.tsx`) holds the reaction briefly
 * before returning to whatever the underlying state is.
 *
 * The bus is deliberately tiny and dependency-free so mutation definitions in
 * `lib/` can emit without importing shell components (which would cycle:
 * the shell reads the approvals inbox). Subscribers are the shell presence
 * provider; with no subscriber (outside the shell, tests) emitting is a
 * no-op, never an error.
 */
export type AvatarReaction = "happy" | "concerned";

type Listener = (reaction: AvatarReaction) => void;

const listeners = new Set<Listener>();

/** Emit a reaction for a real event that just landed. No-op with no shell mounted. */
export function emitAvatarReaction(reaction: AvatarReaction): void {
  for (const listener of listeners) listener(reaction);
}

/** Subscribe to reactions; returns the unsubscribe. */
export function onAvatarReaction(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The reaction an approval decision earns once it has actually saved:
 * allowing (or handling it yourself) is a small win, refusing is neutral —
 * the person chose it, the character does not perform sadness at them.
 * A decision that fails to save is `concerned` whatever was chosen; callers
 * emit that from their error path, not from here.
 */
export function reactionForApprovalDecision(
  choice: "allow_once" | "allow_always" | "deny" | "handled",
): AvatarReaction | null {
  return choice === "deny" ? null : "happy";
}

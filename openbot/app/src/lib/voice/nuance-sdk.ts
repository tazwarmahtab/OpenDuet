import type { Conversation, ConversationStateValue } from "@nuancelabs/js-sdk";

/**
 * Loader for @nuancelabs/js-sdk 0.42.3 (bundling approved by Taz 2026-12-12).
 * The dynamic import keeps the SDK in its own chunk, fetched only when the
 * flag-gated Nuance panel starts a call (VITE_NUANCE_LIVE=true, off by
 * default). Type imports are erased at build time. The secret API key never
 * reaches the browser: the SDK receives a server-minted session token via
 * the `token` option (see nuance-live-panel.tsx).
 */
export type NuanceState = ConversationStateValue;

export type NuanceConversation = Conversation;

export type NuanceSdk = Pick<
  typeof import("@nuancelabs/js-sdk"),
  "createNuanceConversation"
>;

export async function loadNuanceSdk(): Promise<NuanceSdk> {
  return import("@nuancelabs/js-sdk");
}

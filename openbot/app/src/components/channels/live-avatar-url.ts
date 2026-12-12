/**
 * Client-side mirror of the server's Tavus conversation_url allowlist
 * (server/src/voice/live-avatar-routes.ts). The server already rejects
 * untrusted URLs; the panel re-validates before the URL reaches an
 * iframe with camera/microphone permissions, so a bad value from any
 * layer never renders. Keep the two lists in agreement.
 */
export function isAllowedTavusConversationUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  return (
    host === "tavus.daily.co" ||
    host === "tavus.io" ||
    host.endsWith(".tavus.io")
  );
}

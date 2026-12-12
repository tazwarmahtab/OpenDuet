import { describe, expect, test } from "bun:test";
import { isAllowedTavusConversationUrl } from "@/components/channels/live-avatar-url";

describe("client tavus iframe URL validation (should-fail hosts)", () => {
  test("accepts only https Tavus hosts", () => {
    expect(isAllowedTavusConversationUrl("https://tavus.daily.co/c123")).toBe(
      true,
    );
    expect(isAllowedTavusConversationUrl("https://call.tavus.io/c123")).toBe(
      true,
    );
  });

  test("rejects lookalikes, http, credentials, and non-URLs", () => {
    for (const bad of [
      "https://evil.example/c123",
      "https://tavus.daily.co.evil.example/c123",
      "https://evil-tavus.daily.co/c123",
      "https://daily.co/c123",
      "http://tavus.daily.co/c123",
      "javascript:alert(1)",
      "https://user:pass@tavus.daily.co/c123",
      "https://tavus.daily.co:8443/c123",
      "not a url",
      "",
      null,
      undefined,
    ]) {
      expect(isAllowedTavusConversationUrl(bad)).toBe(false);
    }
  });
});

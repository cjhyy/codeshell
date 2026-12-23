import { describe, expect, test } from "bun:test";
import {
  isQuickChatBucket,
  isQuickChatSessionId,
  makeQuickChatCreationNonce,
  quickChatBucket,
  quickChatSessionIdFromBucket,
  quickChatTabKey,
} from "./quickChatSession";

describe("quickChatSession", () => {
  test("recognizes Host-issued child ids without issuing one in the panel", () => {
    expect(isQuickChatSessionId("qchat-host-view")).toBe(true);
    expect(isQuickChatSessionId("main")).toBe(false);
  });

  test("maps quick chat sessions to their own bucket namespace", () => {
    const bucket = quickChatBucket("qchat-test-123");

    expect(bucket).toBe("__quick_chat__::qchat-test-123");
    expect(isQuickChatBucket(bucket)).toBe(true);
    expect(quickChatSessionIdFromBucket(bucket)).toBe("qchat-test-123");
    expect(isQuickChatBucket("r-1::s-main")).toBe(false);
    expect(quickChatSessionIdFromBucket("r-1::s-main")).toBeNull();
  });

  test("keys quick chat tabs by owner bucket and tab id", () => {
    expect(quickChatTabKey("r-1::s-main", "quickChat-7")).toBe("r-1::s-main@@quickChat-7");
  });

  test("creation nonces distinguish late async completions", () => {
    const nonce = makeQuickChatCreationNonce();
    expect(nonce).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(nonce).not.toBe(makeQuickChatCreationNonce());
  });
});

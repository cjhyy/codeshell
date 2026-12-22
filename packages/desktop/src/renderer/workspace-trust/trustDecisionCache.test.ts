import { afterEach, beforeEach, expect, test } from "bun:test";

import {
  failedReadCanStayQuiet,
  knownTrustLevel,
  rememberTrustLevel,
  resetTrustDecisionCacheForTests,
} from "./trustDecisionCache";

const KEY = "codeshell.trustDecisionCache";
const values = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

beforeEach(() => {
  values.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
    },
  });
  resetTrustDecisionCacheForTests();
});

afterEach(() => {
  resetTrustDecisionCacheForTests();
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("remembers decisions across renderer reloads and forgets unknown roots", () => {
  rememberTrustLevel("/a", "trusted");
  rememberTrustLevel("/b", "untrusted");
  resetTrustDecisionCacheForTests();
  expect(knownTrustLevel("/a")).toBe("trusted");
  expect(knownTrustLevel("/b")).toBe("untrusted");
  rememberTrustLevel("/a", "unknown");
  resetTrustDecisionCacheForTests();
  expect(knownTrustLevel("/a")).toBeUndefined();
});

test("corrupt or unexpected stored entries are never treated as trusted", () => {
  values.set(KEY, JSON.stringify({ "/a": "yes", "/b": true, "/c": "trusted" }));
  expect(knownTrustLevel("/a")).toBeUndefined();
  expect(knownTrustLevel("/b")).toBeUndefined();
  expect(knownTrustLevel("/c")).toBe("trusted");
  resetTrustDecisionCacheForTests();
  values.set(KEY, "{not json");
  expect(knownTrustLevel("/c")).toBeUndefined();
});

test("only a known decision that would not prompt may hide a failed read", () => {
  expect(failedReadCanStayQuiet(undefined, false)).toBe(false);
  expect(failedReadCanStayQuiet(undefined, true)).toBe(false);
  expect(failedReadCanStayQuiet("trusted", false)).toBe(true);
  expect(failedReadCanStayQuiet("trusted", true)).toBe(true);
  expect(failedReadCanStayQuiet("untrusted", false)).toBe(true);
  expect(failedReadCanStayQuiet("untrusted", true)).toBe(false);
});

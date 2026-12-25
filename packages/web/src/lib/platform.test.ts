import { expect, spyOn, test } from "bun:test";
import { newRequestId } from "./platform.js";

test("request ids stay unique and unguessable without randomUUID", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  const { crypto } = globalThis;
  const weak = spyOn(Math, "random");
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: (bytes: Uint8Array) => crypto.getRandomValues(bytes) },
  });
  try {
    const ids = Array.from({ length: 50 }, () => newRequestId());
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(weak).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(globalThis, "crypto", original);
    weak.mockRestore();
  }
  expect(newRequestId()).toMatch(/^[0-9a-f-]{36}$/);
});

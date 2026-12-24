import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleInSubprocess } from "../../../tests/helpers/bundle-in-subprocess.js";
import { assertClientSessionId, isClientSessionId } from "./index.browser-session.js";

test("the session entry bundles without Node or Electron dependencies", () => {
  const out = mkdtempSync(join(tmpdir(), "browser-session-"));
  try {
    bundleInSubprocess(
      [fileURLToPath(new URL("./index.browser-session.ts", import.meta.url))],
      out,
    );
    const output = readFileSync(join(out, "index.browser-session.js"), "utf8");
    expect(output).not.toMatch(
      /\b(?:node:|electron|process\.|Buffer\b|require\s*\(|__dirname\b|__filename\b)/,
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("client session ids stay one bounded path segment", () => {
  expect(["s-1", "a.b_c"].every(isClientSessionId)).toBe(true);
  for (const id of ["", ".", "..", "a..b", "a/b", "a".repeat(129), 1])
    expect(isClientSessionId(id)).toBe(false);
  expect(() => assertClientSessionId("../x")).toThrow("invalid desktop sessionId");
});

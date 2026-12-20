import { expect, test } from "bun:test";
import { resolvePersistedBrowserBucket } from "./persisted-browser-bucket.js";
test("browser access uses the verified project and exact session ID", () => {
  const scope = { projectKey: "p", sessionId: "s" };
  expect(resolvePersistedBrowserBucket(scope)).toBe("p::s");
  expect(resolvePersistedBrowserBucket({ ...scope, requestedBucket: "p::s" })).toBe("p::s");
  for (const requestedBucket of ["q::s", "p::alias", "p::"])
    expect(() => resolvePersistedBrowserBucket({ ...scope, requestedBucket })).toThrow();
});

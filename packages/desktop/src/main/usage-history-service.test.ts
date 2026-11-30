import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { UsageLedger, SessionManager, type UsageQuery } from "@cjhyy/code-shell-core";
import { openStateStorage, type StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { readUsageHistory } from "./usage-history-service";
import { backfillUsageIndex, indexedUsageReads } from "../host/composition/usage-index";
const directories: string[] = [];
const storages: StateStorage[] = [];
afterEach(async () => {
  await Promise.all(storages.splice(0).map((storage) => storage.close()));
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "desktop-cost-history-"));
  directories.push(parent);
  // The state database lives beside the Sessions root.
  const sessionsDir = join(parent, "sessions");
  const sessions = new SessionManager(sessionsDir);
  const ledger = new UsageLedger({ sessionsRoot: sessionsDir });
  for (const sid of ["parent", "child", "other"]) {
    sessions.create("/workspace", "gpt-4o", "openai", sid, sid === "child" ? "parent" : null);
    const owner = ledger.owner(
      sid,
      "run-one",
      sid === "child" ? ["parent"] : [],
      "main",
      sessionsDir,
    );
    sessions.updateSessionState(sid, { costState: ledger.sessionState(sid, sessionsDir) });
    const receipt = ledger.begin(owner, {
      provider: sid === "other" ? "unknown-provider" : "openai",
      model: "gpt-4o",
    });
    ledger.settle(receipt, { promptTokens: 100, completionTokens: 20, totalTokens: 120 });
    ledger.finish(receipt, "completed");
  }
  return { sessionsDir, sessions };
}
test("local Host history reads durable cross-session estimates and exact Session rollup without changing state", () => {
  const { sessionsDir } = fixture();
  const before = readFileSync(join(sessionsDir, "parent", "state.json"), "utf8");
  const all = readUsageHistory({ scope: "store" }, sessionsDir);
  expect(all.requests).toBe(3);
  expect(all.unknownCostRequests).toBe(1);
  expect(readUsageHistory({ scope: "session", sessionId: "parent" }, sessionsDir).requests).toBe(1);
  expect(
    readUsageHistory({ scope: "session", sessionId: "parent", includeChildren: true }, sessionsDir)
      .requests,
  ).toBe(2);
  expect(
    readUsageHistory({ scope: "session", sessionId: "parent", runId: "different-run" }, sessionsDir)
      .requests,
  ).toBe(0);
  expect(readFileSync(join(sessionsDir, "parent", "state.json"), "utf8")).toBe(before);
  expect(JSON.stringify(all)).not.toContain(sessionsDir);
});
test("history queries reject traversal and unbounded reads, and legacy counters cannot become known zero bills", () => {
  const { sessionsDir, sessions } = fixture();
  expect(() =>
    readUsageHistory({ scope: "session", sessionId: "../parent" }, sessionsDir),
  ).toThrow();
  expect(() => readUsageHistory({ limit: 10001 }, sessionsDir)).toThrow("Invalid usage query");
  expect(() => readUsageHistory({ scope: "runtime" }, sessionsDir)).toThrow(
    "Invalid history scope",
  );
  sessions.create("/workspace", "legacy", "legacy", "old-session");
  sessions.updateSessionState("old-session", {
    tokenUsage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
    costState: { oldTotal: 12 },
  });
  const old = readUsageHistory({ scope: "session", sessionId: "old-session" }, sessionsDir);
  expect(old.requests).toBe(0);
  expect(old.partial).toBe(true);
});

async function indexedStorage(sessionsDir: string) {
  const entry = join(sessionsDir, "..", "usage-index-worker.mjs");
  const core = import.meta.resolve("@cjhyy/code-shell-core/internal/storage");
  const handler = new URL("./usage-history-service.ts", import.meta.url).href;
  writeFileSync(
    entry,
    `import { serveStorageWorker } from ${JSON.stringify(core)};
    import { usageIndexCommand } from ${JSON.stringify(handler)};
    await serveStorageWorker({ handle: (ctx, command, payload) => usageIndexCommand(ctx, command, payload) });`,
  );
  const storage = await openStateStorage(sessionsDir, { workerUrl: pathToFileURL(entry) });
  storages.push(storage);
  return storage;
}

test("the Host index answers history exactly like the receipt files", async () => {
  const { sessionsDir } = fixture();
  const storage = await indexedStorage(sessionsDir);
  expect(storage.mode).toBe("sqlite");
  const queries: UsageQuery[] = [
    { scope: "store" },
    { scope: "store", bucketMs: 3_600_000 },
    { scope: "session", sessionId: "parent" },
    { scope: "session", sessionId: "parent", includeChildren: true },
  ];
  for (const query of queries)
    expect(await storage.request("usage/summary", { query })).toEqual(
      readUsageHistory(query, sessionsDir),
    );
  expect(await storage.request("usage/reconcile")).toEqual({ complete: true, reads: 0 });
});

test("Host usage reads fall back to the receipt files, and the backfill runs until complete", async () => {
  const summary = { requests: 7 } as never;
  const fallback = async () => summary;
  const unavailable = { request: async () => null } as unknown as StateStorage;
  expect(await indexedUsageReads(Promise.resolve(unavailable), fallback)({})).toBe(summary);
  const failing = {
    request: async () => {
      throw new Error("storage worker exited");
    },
  } as unknown as StateStorage;
  expect(await indexedUsageReads(Promise.resolve(failing), fallback)({})).toBe(summary);
  const batches = [{ complete: false }, { complete: false }, { complete: true }];
  let requests = 0;
  const filling = {
    request: async (command: string) => {
      expect(command).toBe("usage/reconcile");
      return batches[requests++];
    },
  } as unknown as StateStorage;
  await backfillUsageIndex(Promise.resolve(filling), { startAfterMs: 0, pauseMs: 0 });
  expect(requests).toBe(3);
});

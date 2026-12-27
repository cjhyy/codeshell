import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { UsageLedger } from "../packages/core/src/cost-ledger/store.js";
import { HostRunOperations } from "../packages/desktop/src/host/composition/run-operations.js";
import { RunOperationStorage } from "../packages/desktop/src/host/composition/run-operation-storage.js";
import { WorkerRunOperations } from "../packages/desktop/src/main/desktop-host/worker-run-operations.js";
import {
  DesktopHostServer,
  type HostPort,
} from "../packages/desktop/src/main/desktop-host/server.js";
import { remoteRunLedger } from "../packages/core/src/operations/host-transport.js";
import { openStateStorage } from "../packages/core/src/storage/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-run-ops-"));
  roots.push(root);
  const key = { wrapped: "enc:fixture:ledger", secret: randomBytes(32).toString("hex") };
  const sid = "fixture",
    runId = "first";
  const usage = new UsageLedger({ sessionsRoot: root });
  mkdirSync(join(root, sid));
  const state = {
    sessionId: sid,
    startedAt: 1,
    status: "active",
    runId,
    cwd: root,
    costState: usage.sessionState(sid, root),
  };
  const save = () => writeFileSync(join(root, sid, "state.json"), JSON.stringify(state));
  save();
  /** Another Session on disk with an active Run of its own. */
  const saveSession = (sessionId: string, parentSessionId?: string) => {
    mkdirSync(join(root, sessionId));
    const costState = usage.sessionState(sessionId, root);
    const own = { ...state, sessionId, runId: "own-run", costState, parentSessionId };
    writeFileSync(join(root, sessionId, "state.json"), JSON.stringify(own));
  };
  let pause: (() => Promise<void>) | undefined;
  const data = new RunOperationStorage(root);
  const file = join(root, ".operations", "ledger.json");
  let stagedKey: typeof key | undefined;
  const host = new HostRunOperations(
    Promise.resolve({
      async request<T>(cmd: string, input?: unknown) {
        if (cmd === "operations/endRun") {
          const { token, seal } = input as { token: string; seal?: true };
          return data.end(token, seal) as T;
        }
        if (cmd !== "operations/run") throw new Error(cmd);
        await pause?.();
        return data.run(input as Parameters<typeof data.run>[0]) as T;
      },
    }),
    async (create) => {
      if (stagedKey) {
        const value = stagedKey;
        stagedKey = undefined;
        return value;
      }
      return create || existsSync(file) ? key : null;
    },
    (id) => server.captureWorkerOperation(id),
  );
  const server = new DesktopHostServer("v", new Map(), () => host.authorityChanged());
  const frame = (gen: number) => ({
    webContentsId: 42,
    frameGeneration: gen,
    frameToken: "fixture-" + gen,
    windowKind: "workbench" as const,
  });
  const bind = (gen: number) =>
    server.bind(frame(gen), { start() {}, close() {}, on() {}, postMessage() {} } as HostPort);
  bind(1);
  server.setOwner(sid, 42);
  const runs = new WorkerRunOperations(host, () => true);
  const start = (run = runId) =>
    runs.observe({
      method: "agent/streamEvent",
      params: { sessionId: sid, event: { type: "session_started", sessionId: sid, runId: run } },
    });
  const ledger = (run = runId) => remoteRunLedger(sid, run, (req) => runs.run(req, () => true));
  const plan = {
    sessionId: sid,
    intentId: "fixture",
    channel: "local-link",
    action: "create_issue",
    service: "github",
    account: "fixture",
    target: { owner: "owner", repo: "project" },
    parameters: { body: "private-body" },
    postcondition: {},
  };
  /** The ledger a sub-agent's Run asks for through the worker that runs `parentSessionId`. */
  const childLedger = (parentSessionId = sid) =>
    remoteRunLedger("child", "own-run", (req) => runs.run(req, () => true), false, parentSessionId);
  return {
    root,
    key,
    file,
    plan,
    start,
    ledger,
    childLedger,
    bind,
    server,
    runs,
    host,
    sid,
    state,
    save,
    saveSession,
    records: () => Object.values<any>(JSON.parse(readFileSync(file, "utf8")).records),
    frame,
    stageKey: (next: typeof key) => {
      stagedKey = next;
    },
    pause: (fn: () => Promise<void>) => {
      pause = fn;
    },
  };
}

test("a Run obtains only its issued receipt; the protected key never leaves the Host", async () => {
  const f = fixture();
  f.start();
  const ledger = f.ledger();
  expect(await ledger.hasUnverifiedWrites(f.sid)).toBe(false);
  await expect(
    Promise.resolve(ledger.prepare({ ...f.plan, sessionId: "other" })),
  ).rejects.toThrow();
  const receipt = await ledger.prepare(f.plan);
  expect(JSON.stringify(receipt)).not.toContain(f.key.secret);
  expect(JSON.stringify(receipt)).not.toContain(f.key.wrapped);
  await expect(Promise.resolve(ledger.sealPending("0".repeat(64)))).rejects.toThrow();
  const claimed = await ledger.claim(receipt.id);
  expect(claimed.claimed).toBe(true);
  await ledger.settle(receipt.id, claimed.receipt.attemptId, "succeeded", {
    reference: { id: "123" },
  });
  await ledger.settle(receipt.id, claimed.receipt.attemptId, "verified", {});
  expect(await ledger.sealForFinalization(f.sid)).toBe(false);
  const text = readFileSync(f.file, "utf8");
  expect(text).toContain(f.key.wrapped);
  expect(text).not.toContain(f.key.secret);
  expect(text).not.toContain("private-body");
});

test.each(["worker", "window", "owner", "delete", "persisted-run"])(
  "a %s change fences a queued claim",
  async (reason) => {
    const f = fixture();
    f.start();
    const ledger = f.ledger();
    const receipt = await ledger.prepare(f.plan);
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    f.pause(() => {
      entered.resolve();
      return resume.promise;
    });
    const claim = ledger.claim(receipt.id);
    await entered.promise;
    if (reason === "worker") f.runs.close();
    if (reason === "window") f.bind(2);
    if (reason === "owner") {
      f.server.setOwner(f.sid, 16);
      f.server.setOwner(f.sid, 42);
    }
    if (reason === "delete") {
      f.server.setDeleting(f.sid, true);
      f.server.setDeleting(f.sid, false);
    }
    if (reason === "persisted-run") {
      f.state.runId = "new";
      f.save();
    }
    resume.resolve();
    await expect(Promise.resolve(claim)).rejects.toThrow();
    expect(JSON.parse(readFileSync(f.file, "utf8")).records[receipt.id].state).toBe("planned");
  },
);

test("a new executor must establish an active Run and cannot replay a prior physical send", async () => {
  const f = fixture();
  f.start();
  const receipt = await f.ledger().prepare(f.plan);
  await f.ledger().claim(receipt.id);
  f.runs.close();
  await expect(Promise.resolve(f.ledger().sealPending(receipt.id))).rejects.toThrow();
  f.state.runId = "next";
  f.save();
  f.start("next");
  const next = f.ledger("next");
  await expect(Promise.resolve(next.sealPending(receipt.id))).rejects.toThrow();
  expect((await next.prepare(f.plan)).state).toBe("running");
  expect((await next.sealPending(receipt.id)).state).toBe("unknown");
  expect(await next.sealForFinalization(f.sid)).toBe(true);
});

test("fresh UI ownership can be assigned once; navigation before the first receipt revokes it", async () => {
  const f = fixture();
  f.server.setOwner(f.sid, null);
  f.start();
  f.server.setOwner(f.sid, 42);
  expect((await f.ledger().prepare(f.plan)).state).toBe("planned");
  f.runs.close();
  f.state.runId = "next";
  f.save();
  f.start("next");
  f.bind(2);
  await expect(Promise.resolve(f.ledger("next").prepare(f.plan))).rejects.toThrow();
});

function sharedUnownedRun() {
  // Mimi's Session and hosted automations publish to a shared view and have no
  // owning window. Spectators get output only; the Run's executor keeps custody.
  const f = fixture();
  f.server.setOwner(f.sid, null);
  f.server.setStreamView(f.sid, true);
  f.start();
  return { f, ledger: f.ledger() };
}

test("a shared stream view does not revoke the unowned Session's own Run", async () => {
  const { f, ledger } = sharedUnownedRun();
  expect((await ledger.prepare(f.plan)).state).toBe("planned");
  expect(await ledger.sealForFinalization(f.sid)).toBe(false);
});

test("deleting a shared, unowned Session still fences its Run", async () => {
  const { f, ledger } = sharedUnownedRun();
  expect(await ledger.hasUnverifiedWrites(f.sid)).toBe(false);
  f.server.setDeleting(f.sid, true);
  f.server.setDeleting(f.sid, false);
  await expect(Promise.resolve(ledger.prepare(f.plan))).rejects.toThrow();
});

test("a process-local Run uses the protected ledger without adopting a durable identity", async () => {
  const f = fixture();
  const ephemeralId = "qchat-fixture";
  const live = f.host.open(ephemeralId, "live", () => true);
  const local = remoteRunLedger(ephemeralId, "live", (req) => live.run(req), true);
  const receipt = await local.prepare({ ...f.plan, sessionId: ephemeralId });
  expect(receipt.state).toBe("planned");
  expect(JSON.parse(readFileSync(f.file, "utf8")).key).toBe(f.key.wrapped);
  expect(await local.sealForFinalization(ephemeralId)).toBe(false);
  live.close();
  f.start();
  const overlap = remoteRunLedger(f.sid, "first", (req) => f.runs.run(req, () => true), true);
  await expect(Promise.resolve(overlap.prepare(f.plan))).rejects.toThrow("durable");
});

test("concurrent first use reloads the canonical winner before preparing a receipt", async () => {
  const f = fixture();
  f.start();
  const first = await f.ledger().prepare(f.plan);
  f.runs.close();
  f.state.runId = "next";
  f.save();
  f.start("next");
  f.stageKey({ wrapped: "enc:fixture:lost-initialization", secret: "2".repeat(64) });
  expect((await f.ledger("next").prepare(f.plan)).id).toBe(first.id);
  expect(JSON.parse(readFileSync(f.file, "utf8")).key).toBe(f.key.wrapped);
});

test("finalizing an untouched Run fences subsequent prepares even when no global ledger exists", async () => {
  const f = fixture();
  f.start();
  const ledger = f.ledger();
  expect(await ledger.sealForFinalization(f.sid)).toBe(false);
  await expect(Promise.resolve(ledger.prepare(f.plan))).rejects.toThrow("finalized");
  expect(existsSync(f.file)).toBe(false);
});

test("a sub-agent finishing on its parent's stream does not end the parent's Run", async () => {
  const f = fixture();
  f.start();
  const streamEvent = (event: Record<string, unknown>) =>
    f.runs.observe({ method: "agent/streamEvent", params: { sessionId: f.sid, event } });
  // A synchronous sub-agent's events are forwarded on its parent's stream, tagged with its id.
  streamEvent({ type: "turn_complete", reason: "completed", agentId: "child" });
  expect(await f.ledger().hasUnverifiedWrites(f.sid)).toBe(false);
  // The parent's own completion still ends its Run.
  streamEvent({ type: "turn_complete", reason: "completed", runId: "first" });
  await expect(Promise.resolve(f.ledger().hasUnverifiedWrites(f.sid))).rejects.toThrow(
    "Operation Run unavailable",
  );
});

test("a sub-agent writes through its parent's worker, even after the parent's Run ends", async () => {
  const f = fixture();
  f.start();
  f.saveSession("child", f.sid);
  const child = f.childLedger();
  const plan = { ...f.plan, sessionId: "child" };
  const receipt = await child.prepare(plan);
  f.runs.observe({
    method: "agent/streamEvent",
    params: { sessionId: f.sid, event: { type: "turn_complete", runId: "first" } },
  });
  const { attemptId } = (await child.claim(receipt.id)).receipt;
  await child.settle(receipt.id, attemptId, "succeeded", { reference: { id: "123" } });
  await child.settle(receipt.id, attemptId, "verified", {});
  expect(await child.sealForFinalization("child")).toBe(false);
  expect(f.records()).toMatchObject([{ state: "verified" }]);
  // Sealing ends the sub-agent's Run: nothing it kept can be used again.
  await expect(
    Promise.resolve(child.settle(receipt.id, attemptId, "verified", {})),
  ).rejects.toThrow("Operation Run unavailable");
  expect(f.host.isRunning("child")).toBe(false);
});

test.each([
  ["a parent another worker runs", "elsewhere", "elsewhere"],
  ["a Session that is not this parent's child", "fixture", "elsewhere"],
  ["a Session without a parent", "fixture", undefined],
])("a sub-agent request is refused for %s", async (_name, claimed, actual) => {
  const f = fixture();
  f.start();
  f.saveSession("child", actual);
  const child = f.childLedger(claimed);
  await expect(Promise.resolve(child.prepare({ ...f.plan, sessionId: "child" }))).rejects.toThrow();
  expect(existsSync(f.file) ? f.records() : []).toEqual([]);
});

test("a sub-agent's Run ends with the authority of its parent's window", async () => {
  const f = fixture();
  f.start();
  f.saveSession("child", f.sid);
  const child = f.childLedger();
  const receipt = await child.prepare({ ...f.plan, sessionId: "child" });
  f.bind(2);
  await expect(Promise.resolve(child.claim(receipt.id))).rejects.toThrow();
  expect(f.records()).toMatchObject([{ state: "planned" }]);
});

test("a stopped worker ends its sub-agents' Runs, and a restarted one runs the parent first", async () => {
  const f = fixture();
  f.start();
  f.saveSession("child", f.sid);
  const child = f.childLedger();
  const plan = { ...f.plan, sessionId: "child" };
  expect((await child.prepare(plan)).state).toBe("planned");
  expect(f.host.isRunning("child")).toBe(true);
  f.runs.close();
  expect(f.host.isRunning("child")).toBe(false);
  await expect(Promise.resolve(child.prepare(plan))).rejects.toThrow("Operation Run unavailable");
  f.start();
  expect((await child.prepare(plan)).state).toBe("planned");
});

test("a Run that settles without waiting still has its open writes sealed", async () => {
  const f = fixture();
  const custody = f.host.open(f.sid, "first", () => true);
  const ledger = remoteRunLedger(f.sid, "first", custody.run);
  const sent = await ledger.prepare(f.plan);
  await ledger.claim(sent.id);
  await ledger.prepare({ ...f.plan, intentId: "never-sent" });
  // The executor publishes its terminal at once; the Host hears of the end afterwards.
  f.state.status = "completed";
  f.save();
  custody.close({ seal: true });
  expect(f.host.isRunning(f.sid)).toBe(false);
  await Bun.sleep(0);
  expect(f.records().map((receipt) => receipt.state)).toEqual(["unknown", "blocked"]);
  await expect(Promise.resolve(ledger.sealPending(sent.id))).rejects.toThrow();
});

test("the storage thread seals what a settled Run left open", async () => {
  const f = fixture();
  const storage = openStateStorage(f.root, {
    workerUrl: new URL(
      "../packages/desktop/src/main/task-inbox/task-storage-worker.ts",
      import.meta.url,
    ),
    reader: false,
  });
  try {
    const host = new HostRunOperations(
      storage,
      async () => f.key,
      () => ({ assertCurrent() {} }),
    );
    const custody = host.open(f.sid, "first", () => true);
    const ledger = remoteRunLedger(f.sid, "first", custody.run);
    await ledger.claim((await ledger.prepare(f.plan)).id);
    custody.close({ seal: true });
    // The thread takes requests in order, so this answer comes after the seal.
    await (await storage).request("operations/wrappedKey");
    expect(f.records()).toMatchObject([{ state: "unknown" }]);
  } finally {
    await (await storage).close();
  }
});

test("a settled Run never seals the writes of the Run that replaced it", async () => {
  const f = fixture();
  const custody = f.host.open(f.sid, "first", () => true);
  await remoteRunLedger(f.sid, "first", custody.run).prepare(f.plan);
  f.state.runId = "next";
  f.save();
  custody.close({ seal: true });
  await Bun.sleep(0);
  expect(f.records().map((receipt) => receipt.state)).toEqual(["planned"]);
});

test("the Host registers every reviewed provider write and no other", async () => {
  const f = fixture();
  f.start();
  const ledger = f.ledger();
  const plan = (service: string, action: string, channel = "local-link") => ({
    ...f.plan,
    service,
    action,
    channel,
    intentId: `${service}.${action}.${channel}`,
  });
  expect((await ledger.prepare(plan("feishu", "append_row"))).service).toBe("feishu");
  expect((await ledger.prepare(plan("feishu", "update_cell"))).state).toBe("planned");
  for (const unsupported of [
    plan("feishu", "append_row", "remote-link"),
    plan("feishu", "create_issue"),
    plan("github", "append_row"),
    plan("notion", "create_issue"),
  ])
    await expect(Promise.resolve(ledger.prepare(unsupported))).rejects.toThrow("Invalid Link");
});

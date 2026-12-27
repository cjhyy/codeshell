import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  sessionInputConflict,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { HostApprovalState } from "./approval-state.js";
import { bindHostWorker } from "./host-worker.js";
import { ingressMethods } from "./ingress-methods.js";
import { hello, historyPorts, result } from "./session-history-ports.fixture.js";
import type { WorkerCommand, WorkerNotice, WorkerPort } from "./worker-wire.js";

const { fixture, cleanup } = historyPorts();
const queue = "session-v2/sessions/queue";
type Action = SessionV3Params<typeof queue>["action"];
type Snapshot = SessionV3Result<typeof queue>;

/** Confirms every Stop, as Core does while a turn is running. */
const CORE = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  if (id === undefined) return;
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true, stopped: true } }) + "\\n",
  );
});
`;

/** One Host with its real Session services, a window, a phone and Main's worker port. */
async function host() {
  const f = await fixture();
  const { sessionId } = f.address;
  const directory = mkdtempSync(join(tmpdir(), "session-stop-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const entryPath = join(directory, "core.mjs");
  writeFileSync(entryPath, CORE);

  let deliver!: (message: WorkerCommand) => void;
  const answered = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const port = {
    on(event: string, listener: (event: { data: unknown; ports: [] }) => void) {
      if (event === "message") deliver = (data) => listener({ data, ports: [] });
    },
    start() {},
    close() {},
    postMessage(message: WorkerNotice) {
      if (message.type === "started") started.resolve();
      // Main's part of a window command: it lets this one through.
      if (message.type === "renderer-prepare")
        queueMicrotask(() =>
          deliver({
            type: "renderer-admitted",
            call: message.call,
            admission: { type: "dispatch", id: "admitted-stop", generation: 1 },
          }),
        );
      if (message.type === "result" || (message.type === "line" && message.line.includes("phone")))
        answered.resolve();
    },
  } as WorkerPort;

  let worker!: ReturnType<typeof bindHostWorker>;
  const endpoints = f.endpoints(
    f.adapter,
    true,
    true,
    undefined,
    undefined,
    {
      hostId: f.adapter.hostId,
      workspace: (_target, _ctx, read) => read(f.main),
      descriptor: () => undefined,
      view: () => undefined,
    },
    (reads) =>
      ingressMethods(
        (request, current, beforeDispatch, sent, progress) =>
          worker.rendererCommand(request, current, beforeDispatch, sent, progress),
        async () => "visible",
        undefined,
        undefined,
        reads.commands,
      ),
  );
  worker = bindHostWorker(
    port,
    { execPath: process.execPath, entryPath },
    {
      ...new HostApprovalState(() => true).workerObservers({ recordWindowDecision() {} }, () => {}),
      inputs: endpoints.methods,
    },
  );
  cleanup.push(() => worker.close());
  deliver({ type: "start", generation: 1, cwd: directory, env: { PATH: process.env.PATH } });
  await started.promise;

  const { desktop, mobile, phone, server } = endpoints;
  result(await desktop("initialize", hello));
  const ask = async (action: object) =>
    result(await desktop(queue, { ...f.address, action })) as Snapshot;
  const read = () => ask({ kind: "read" });
  const edit = async (action: object) => {
    const { generation, version } = await read();
    return desktop(queue, { ...f.address, action: { ...action, generation, expected: version } });
  };
  const stops = {
    async window(keepGoal?: true) {
      const action = { kind: "stop", expectedRunId: "run", ...(keepGoal && { keepGoal }) };
      expect(
        result(await desktop("session-v2/sessions/control", { ...f.address, action })),
      ).toMatchObject({ kind: "completed", value: { stopped: true } });
    },
    async phone() {
      const params = { sessionId, expectedRunId: "run" };
      const line = JSON.stringify({
        jsonrpc: "2.0",
        id: "phone-stop",
        method: "agent/cancel",
        params,
      });
      deliver({ type: "write", generation: 1, userInput: true, line });
      await answered.promise;
    },
    async "task page"() {
      const options = {
        id: "task-inbox",
        timeoutMs: 15_000,
        failFast: true,
        settleOnExit: true,
        consume: true,
        meta: { origin: "host" as const, producer: "task-inbox" },
      };
      const params = { sessionId };
      deliver({ type: "request", generation: 1, call: 1, method: "agent/cancel", params, options });
      await answered.promise;
    },
  };
  return {
    server,
    stops,
    read,
    edit,
    async add(id: string) {
      const { generation } = await read();
      const item = { id, inputId: "input-" + id, text: id };
      return ask({ kind: "enqueue", generation, item } satisfies Action);
    },
    claim: (id: string, mode: "send" | "offer" = "send") => edit({ kind: "claim", id, mode }),
    async phoneRead() {
      const action = { kind: "read" };
      const authority = { ...phone(), version: 3 as const };
      return result(await mobile(queue, { ...f.address, action }, authority)) as Snapshot;
    },
    publish: (event: StreamEvent) =>
      server.notifyOutput({ origin: "worker", envelope: { sessionId, event } }),
    sessionId,
  };
}

test.each(["window", "phone", "task page"] as const)(
  "a Stop from the %s leaves the next message waiting until someone resumes",
  async (from) => {
    const h = await host();
    await h.add("next");
    await h.stops[from]();
    expect(await h.read()).toMatchObject({
      paused: true,
      items: [{ id: "next", status: "queued" }],
    });
    expect(await h.claim("next")).toMatchObject({ error: { code: sessionInputConflict } });
    result(await h.edit({ kind: "resume" }));
    expect(result(await h.claim("next"))).toHaveProperty("token");
  },
);

test("a Stop with nothing waiting does not hold back what is sent afterwards", async () => {
  const h = await host();
  await h.stops["task page"]();
  expect(await h.add("later")).toMatchObject({ paused: false });
  expect(result(await h.claim("later"))).toHaveProperty("token");
});

test("interrupt and send goes straight on to the waiting message", async () => {
  const h = await host();
  await h.add("next");
  await h.stops.window(true);
  expect(await h.read()).toMatchObject({ paused: false });
  expect(result(await h.claim("next"))).toHaveProperty("token");
});

test.each(["ended", "was stopped"] as const)(
  "a message its run never read is waiting again after the run %s, although its window is gone",
  async (how) => {
    const h = await host();
    await h.add("later");
    result(await h.claim("later", "offer"));
    if (how === "was stopped") await h.stops["task page"]();
    h.server.revoke({
      webContentsId: 1,
      frameGeneration: 1,
      frameToken: "fixture",
      windowKind: "workbench",
    });
    expect((await h.phoneRead()).items).toMatchObject([{ id: "later", status: "unconfirmed" }]);
    h.publish({
      type: "steer_undelivered",
      sessionId: h.sessionId,
      items: [{ id: "later", clientMessageId: "input-later" }, { id: "not-from-the-queue" }],
    });
    expect(await h.phoneRead()).toMatchObject({
      paused: how === "was stopped",
      items: [{ id: "later", inputId: "input-later", status: "queued" }],
    });
  },
);

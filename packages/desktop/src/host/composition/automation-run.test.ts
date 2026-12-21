import { afterEach, beforeEach, expect, test } from "bun:test";
import type { CronJob } from "@cjhyy/code-shell-core/internal";
import { HostAutomationRuns } from "./automation-run.js";
import type { CronPeer } from "../automation/peer.js";

const worker = new URL("./__fixtures__/scheduled-run-worker.ts", import.meta.url);
let host: HostAutomationRuns;
let events: string[];
let started: Set<string>;
let native: Pick<CronPeer, "call">;
let released: boolean;

beforeEach(() => {
  events = [];
  started = new Set();
  released = false;
  host = new HostAutomationRuns(
    {
      operations: {
        open: (sessionId, runId, current) => {
          expect(sessionId).toBe("session-" + runId.slice("run-".length));
          return {
            close: () => {
              released = true;
            },
            run: async (req) => {
              expect(current()).toBe(true);
              expect(req.runId).toBe(runId);
              events.push("ledger");
              return true;
            },
          };
        },
      },
      share: (sessionId, enable) => events.push((enable ? "share:" : "release:") + sessionId),
      notice: (notice) => {
        if (notice.type === "session") started.add(notice.meta.cronJobId);
        events.push(notice.type);
      },
      publish: (_id, event) => events.push((event as { type: string }).type),
      drain: async () => {
        events.push("drain");
      },
    },
    worker,
  );
  native = {
    call: async <T>(method: string, input: unknown) => {
      events.push(method);
      if (method === "browser/open") {
        expect(input).toEqual({ jobId: "complete", sessionId: "session-complete" });
        return "native-lease" as T;
      }
      if (method === "browser/action")
        expect(input).toEqual({ token: "native-lease", request: { action: "snapshot" } });
      if (method === "browser/close") expect(input).toBe("native-lease");
      return true as T;
    },
  };
});
afterEach(async () => {
  await host.close();
});

const job = (id: string, prompt = id): CronJob => ({
  id,
  name: id,
  prompt,
  createdAt: 0,
  schedule: "1h",
  enabled: true,
  runCount: 0,
});
const run = (id: string, prompt = id, controller = new AbortController()) =>
  host.run(job(id, prompt), process.env.PATH ?? "", controller.signal, native);

test("worker binds its session, finalizes on its original ledger and releases output before the browser", async () => {
  expect(await run("complete")).toEqual({
    text: '{"browser":true,"settled":true}',
    reason: "done",
  });
  expect(released).toBe(true);
  expect(events).toEqual([
    "share:session-complete",
    "session",
    "session_started",
    "text_delta",
    "browser/open",
    "browser/action",
    "run_result",
    "ended",
    "ledger",
    "drain",
    "release:session-complete",
    "browser/close",
  ]);
});

test("waiting jobs cancel without starting and shutdown retires unresponsive Engines", async () => {
  const active = ["a", "b", "c", "d"].map((id) => run(id, "hold").catch(() => "cancelled"));
  const deadline = Date.now() + 5000;
  while (started.size !== 4 && Date.now() < deadline) await Bun.sleep(10);
  expect(started.size).toBe(4);
  await expect(run("a", "hold")).rejects.toThrow("already running");
  const extra = new AbortController();
  const queued = run("queued", "hold", extra);
  extra.abort();
  await expect(queued).rejects.toThrow();
  await host.close();
  expect(await Promise.all(active)).toEqual(Array(4).fill("cancelled"));
  expect(started.has("queued")).toBe(false);
  expect(events.filter((x) => x === "ended")).toHaveLength(4);
  await expect(run("later")).rejects.toThrow();
});

test("a failed worker releases its session and duplicate job admission", async () => {
  await expect(run("retry", "crash")).rejects.toThrow("synthetic worker failure");
  await expect(run("retry", "crash")).rejects.toThrow("synthetic worker failure");
  expect(events.filter((x) => x === "release:session-retry")).toHaveLength(2);
});

test("the scheduled Engine uses the Host's session id and registers its admitted choices", async () => {
  const registrations: unknown[] = [];
  const { admitRunSettings } = await import("@cjhyy/code-shell-host/session-v2");
  host = new HostAutomationRuns(
    {
      operations: { open: () => ({ close() {}, run: async () => true }) },
      share() {},
      notice() {},
      publish() {},
      drain: async () => {},
      async admitRun(request) {
        expect(request.created).toEqual({ mainRoot: "/fixture" });
        const result = admitRunSettings({
          ...request,
          session: { state: "created" },
          defaults: { user: { permission: "bypassPermissions" } },
        });
        if (result.kind !== "admitted") throw Error("invalid request");
        return {
          admission: result.admission,
          assertCurrent: async () => {
            events.push("checked");
          },
        };
      },
      async register(id, proofId, createdAt, cwd, settings) {
        registrations.push({ id, proofId, createdAt, cwd, settings });
      },
    },
    worker,
  );
  expect(await run("admit")).toEqual({ text: "default", reason: "done" });
  expect(events).toEqual(["checked"]);
  expect(registrations).toEqual([
    {
      id: expect.any(String),
      proofId: expect.any(String),
      createdAt: 123,
      cwd: "/fixture",
      settings: { model: "chosen", effort: "high" },
    },
  ]);
});

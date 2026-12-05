import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { HostOutput } from "./host-output.js";
import { startOutputLane } from "./output-lane.js";
import {
  StoredDesktopOutput,
  type OutputMutation,
  type OutputPublication,
} from "./stored-output.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function store() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-host-output-"));
  roots.push(root);
  const manager = new SessionManager(root);
  manager.create(root, "test", "test", "work");
  return new StoredDesktopOutput(root);
}

const line = (type: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "agent/streamEvent",
    params: { sessionId: "work", event: { type } },
  });

test("Host commits worker and external publications in one sequence before subsequent reads", async () => {
  const stored = store();
  const delivered: OutputPublication[] = [];
  const storage = {
    request: async (
      command: string,
      arg: OutputMutation | { sessionId: string; sinceSeq?: number },
    ) =>
      command === "output/mutate"
        ? stored.mutate(arg as OutputMutation)
        : stored.snapshots.get(
            (arg as { sessionId: string }).sessionId,
            (arg as { sinceSeq?: number }).sinceSeq,
          ),
  };
  const output = new HostOutput(
    Promise.resolve(storage as StateStorage),
    (batch) => delivered.push(...batch),
    () => {},
    () => {},
    (e) => {
      throw e;
    },
  );
  const mobile = JSON.parse(line("session_started"));
  mobile.params.requestId = "phone-rpc";
  output.push(JSON.stringify(mobile));
  const pending = output.mutate({
    type: "publish",
    sessionId: "work",
    event: { type: "session_started" },
    owned: true,
  });
  output.push(line("stream_request_start"));
  const snapshot = await output.snapshot("work", 1);
  await pending;
  expect(delivered[0]?.requestId).toBe("phone-rpc");
  expect(delivered[0]?.envelope).not.toHaveProperty("requestId");
  expect(delivered.map((item) => [item.origin, item.envelope.seq])).toEqual([
    ["worker", 1],
    ["owned", 2],
    ["worker", 3],
  ]);
  expect(snapshot.events.map((entry) => entry.seq)).toEqual([2, 3]);
  expect(delivered.every((item) => item.envelope.epoch === snapshot.epoch)).toBe(true);
  expect(snapshot.topLevelRunning).toBe(true);
  await output.mutate({ type: "worker-exit" });
  expect((await output.snapshot("work")).topLevelRunning).toBe(true);
});

test("terminal queue depth travels with its owned frame without entering the renderer stream", () => {
  const stored = store();
  const terminal = { type: "turn_complete", reason: "completed", outputRecovery: "incomplete" };
  const publish = (queuedAtTerminal: number, event = terminal, owned = true) =>
    stored.mutate({ type: "publish", sessionId: "work", event, owned, queuedAtTerminal }).frames;
  const first = publish(1);
  const second = publish(0);
  expect([...first, ...second].map((f) => [f.envelope.seq, f.queuedAtTerminal])).toEqual([
    [1, 1],
    [2, 0],
  ]);
  expect(first[0]!.envelope.event).not.toHaveProperty("queuedAtTerminal");
  expect(stored.snapshots.get("work").events[0]!.event).not.toHaveProperty("queuedAtTerminal");
  expect(publish(9, { ...terminal, type: "text_delta" })[0]).not.toHaveProperty("queuedAtTerminal");
  expect(publish(9, terminal, false)[0]).not.toHaveProperty("queuedAtTerminal");
});

test("a forgotten source cannot publish to a subsequent session lifetime", () => {
  const stored = store();
  stored.mutate({ type: "capture", sessionId: "work", sourceId: "old", workerRunning: false });
  stored.mutate({ type: "forget", sessionId: "work" });
  expect(() =>
    stored.mutate({
      type: "captured",
      sessionId: "work",
      sourceId: "old",
      event: { type: "error", error: "late" },
    }),
  ).toThrow("revoked");
  expect(stored.snapshots.get("work").events).toEqual([]);
});

test("Host pauses worker on bounded bytes, flushes in order, and surfaces loss", async () => {
  const pressure: boolean[] = [];
  const batchSizes: number[] = [];
  const errors: unknown[] = [];
  let failure = false;
  const storage = {
    request: async (_command: string, payload: OutputMutation) => {
      if (failure) throw new Error("storage offline");
      if (payload.type === "worker") batchSizes.push(payload.lines.length);
      return { frames: [], diagnostics: [] };
    },
  };
  const output = new HostOutput(
    Promise.resolve(storage as StateStorage),
    () => {},
    () => {},
    (state) => pressure.push(state),
    (e) => errors.push(e),
  );
  const chunk = "a".repeat(1024 * 1024);
  for (let i = 0; i < 4; i++) output.push(chunk);
  expect(pressure).toEqual([true]);
  await output.drain();
  expect(pressure).toEqual([true, false]);
  expect(batchSizes).toEqual([1, 1, 1, 1]);
  failure = true;
  output.push("lost");
  await output.drain();
  expect(String(errors[0])).toContain("storage offline");
});

test("output lane matches replies by id and fails every waiter once the worker dies", async () => {
  const posted: Array<{ id: number; command: string }> = [];
  const refs: string[] = [];
  const worker = Object.assign(new EventEmitter(), {
    postMessage: (message: { id: number; command: string }) => posted.push(message),
    ref: () => refs.push("ref"),
    unref: () => refs.push("unref"),
    terminate: async () => 0,
  });
  let data: unknown;
  const lane = startOutputLane("/sessions", (workerData) => {
    data = workerData;
    return worker as unknown as Worker;
  });
  expect(data).toEqual({ sessionsRoot: "/sessions" });
  const first = lane.request<string>("output/mutate", { n: 1 });
  const second = lane.request<string>("output/snapshot");
  expect(posted.map((message) => message.command)).toEqual(["output/mutate", "output/snapshot"]);
  worker.emit("message", { id: posted[1]!.id, value: "snap" });
  worker.emit("message", { id: posted[0]!.id, error: "disk full" });
  expect(await second).toBe("snap");
  await expect(first).rejects.toThrow("disk full");
  expect(refs.at(-1)).toBe("unref");
  const stranded = lane.request("output/mutate");
  worker.emit("exit", 1);
  await expect(stranded).rejects.toThrow("Output lane exited");
  await expect(lane.request("output/snapshot")).rejects.toThrow("Output lane exited");
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import { bindHostWorker } from "./host-worker.js";
import type { WorkbenchRequest } from "./ingress-wire.js";
import type { WorkerPort } from "./worker-wire.js";

// A stand-in Core: accepts every decision except a stale one, and dies on "crash".
const FIXTURE = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.params?.requestId === "crash") process.exit(3);
  const reply =
    message.params?.requestId === "stale"
      ? { error: { code: -32602, message: "No pending approval" } }
      : { result: { ok: true, received: message.params } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }) + "\\n");
});
`;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function startWorker(observers: Parameters<typeof bindHostWorker>[2]) {
  const directory = mkdtempSync(join(tmpdir(), "host-worker-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const entryPath = join(directory, "core.mjs");
  writeFileSync(entryPath, FIXTURE);
  const listeners: ((event: { data: unknown; ports: [] }) => void)[] = [];
  const posted: { type?: string }[] = [];
  const port = {
    postMessage: (message: unknown) => posted.push(message as { type?: string }),
    on: (event: string, listener: never) => {
      if (event === "message") listeners.push(listener);
    },
    start() {},
    close() {},
  } as unknown as WorkerPort;
  const worker = bindHostWorker(port, { execPath: process.execPath, entryPath }, observers);
  cleanup.push(() => worker.close());
  for (const listener of listeners)
    listener({
      data: { type: "start", generation: 1, cwd: directory, env: { PATH: process.env.PATH } },
      ports: [],
    });
  for (let i = 0; i < 200 && !posted.some((message) => message.type === "started"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return worker;
}

const identity = { webContentsId: 7 } as unknown as DesktopHostIdentity;
function approve(params: Record<string, unknown>): WorkbenchRequest {
  return { identity, id: "workbench:test", method: "agent/approve", params };
}
const decision = { approved: true, always: true, scope: "session" };

describe("a window's approval through the Host", () => {
  test("is reported once Core accepts it", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    const params = { sessionId: "s1", requestId: "r1", decision };
    expect(await worker.rendererCommand(approve(params), () => {})).toEqual({
      ok: true,
      received: params,
    });
    expect(accepted).toEqual([params]);
  });

  test("is not reported when Core refuses it or the worker ends first", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    await expect(
      worker.rendererCommand(approve({ sessionId: "s1", requestId: "stale", decision }), () => {}),
    ).rejects.toThrow("No pending approval");
    await expect(
      worker.rendererCommand(approve({ sessionId: "s1", requestId: "crash", decision }), () => {}),
    ).rejects.toThrow();
    expect(accepted).toEqual([]);
  });

  test("full access's automatic answer is not reported, and its marker never reaches Core", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    const result = (await worker.rendererCommand(
      approve({ sessionId: "s1", requestId: "r2", decision: { approved: true }, automatic: true }),
      () => {},
    )) as { received: Record<string, unknown> };
    expect(result.received).toEqual({
      sessionId: "s1",
      requestId: "r2",
      decision: { approved: true },
    });
    expect(accepted).toEqual([]);
  });

  test("a log that throws cannot fail an accepted approval", async () => {
    const worker = await startWorker({
      approvalAccepted: () => {
        throw new Error("log unavailable");
      },
    });
    expect(
      await worker.rendererCommand(
        approve({ sessionId: "s1", requestId: "r3", decision }),
        () => {},
      ),
    ).toMatchObject({ ok: true });
  });

  test("other commands are neither reported nor stripped", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    const params = { sessionId: "s1", requestId: "r4", automatic: true };
    expect(
      await worker.rendererCommand(
        { identity, id: "workbench:keep", method: "agent/approvalKeepWaiting", params },
        () => {},
      ),
    ).toEqual({ ok: true, received: params });
    expect(accepted).toEqual([]);
  });
});

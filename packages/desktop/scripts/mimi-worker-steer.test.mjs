import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  confinedWorkerEnvironment,
  installLocalNetworkGuard,
} from "../../../scripts/runtime-cost-smoke-isolation.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

test(
  "a registered stdio worker accepts a follower once for the exact running turn",
  { timeout: 30000 },
  async (t) => {
    assert.ok(process.env.CODE_SHELL_TEST_HOME, "run with the isolated Node test runner");
    const home = await mkdtemp(join(tmpdir(), "codeshell-steer-test-"));
    let release, observeProvider;
    const firstModelRequest = new Promise((resolve) => {
      observeProvider = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const model = await startMockProviderServer({
      scriptResponse: async (body) => {
        if (
          body.tools?.length &&
          body.messages.some(
            (m) => m.role === "user" && JSON.stringify(m.content).includes("First input"),
          ) &&
          !body.messages.some((m) => m.role === "tool")
        ) {
          observeProvider();
          await gate;
          return { toolCall: { toolName: "Glob", args: { pattern: "empty-fixture-*.txt" } } };
        }
      },
    });
    installLocalNetworkGuard(model.origin);
    const { WorkerBridgeCore } = await import("@cjhyy/code-shell-server/worker");
    const env = confinedWorkerEnvironment(
      { PATH: process.env.PATH },
      home,
      model.origin,
      new URL("../../../scripts/runtime-cost-smoke-isolation.mjs", import.meta.url).href,
    );
    const worker = new WorkerBridgeCore({
      entryPath: fileURLToPath(
        new URL("../../core/dist/cli/agent-server-stdio.js", import.meta.url),
      ),
      fallbackCwd: () => home,
      buildEnv: () => ({
        ...env,
        CODE_SHELL_CAPABILITY_MODULES: "",
        CODE_SHELL_DATA_ROOT: join(home, "data"),
        CODE_SHELL_CREDENTIAL_ACCESS: "local",
        CODESHELL_SELF_UPDATE_CHECK: "0",
      }),
    });
    t.after(async () => {
      release();
      await worker.stopAndWait();
      model.server.closeAllConnections();
      await model.close();
      await rm(home, { recursive: true, force: true });
    });
    await mkdir(join(home, ".code-shell"), { recursive: true });
    await writeFile(
      join(home, ".code-shell", "settings.json"),
      JSON.stringify({
        credentials: [
          { id: "key", catalogId: "openai", apiKey: "fixture-key", baseUrl: model.baseUrl },
        ],
        modelConnections: [
          { id: "fixture", catalogId: "openai", tag: "text", model: "gpt-4o", credentialId: "key" },
        ],
        defaults: { text: "fixture" },
        agent: { preset: "general", maxTurns: 4 },
      }),
    );
    const events = new EventEmitter();
    const frames = [];
    worker.subscribeLines((line) => {
      const frame = JSON.parse(line);
      if (!frame.method) return;
      frames.push(frame);
      events.emit(frame.method, frame.params);
    });
    async function request(id, method, params) {
      const result = await worker.request(method, params, {
        id,
        timeoutMs: 10000,
        failFast: true,
        settleOnExit: true,
        ensureWorker: true,
        meta: { origin: "host", producer: "steer-test" },
      });
      assert.equal(result.status, "result", method + " " + JSON.stringify(result));
      return result.result;
    }
    const sessionId = "steer-session";
    const leader = {
      sessionId,
      clientMessageId: "leader",
      task: "First input",
      cwd: home,
      notifySteerReady: true,
    };
    const steer = {
      sessionId,
      expectedClientMessageId: "leader",
      id: "follower",
      clientMessageId: "follower",
      text: "Second input",
    };
    assert.equal((await request("early", "agent/steer", steer)).accepted, false);
    const ready = once(events, "agent/steerReady", { signal: AbortSignal.timeout(10000) });
    const run = request("request-one", "agent/run", leader);
    const [receipt] = await Promise.race([
      ready,
      run.then(() => {
        throw Error("Run ended before steer readiness");
      }),
    ]);
    await Promise.race([
      firstModelRequest,
      run.then(() => {
        throw Error("Run ended before the first provider request");
      }),
    ]);
    assert.deepEqual(receipt, { requestId: "request-one", sessionId, clientMessageId: "leader" });
    assert.equal(
      (await request("wrong", "agent/steer", { ...steer, expectedClientMessageId: "old-leader" }))
        .accepted,
      false,
    );
    assert.equal((await request("correct", "agent/steer", steer)).accepted, true);
    release();
    assert.equal((await run).reason, "completed");
    assert.equal((await request("late", "agent/steer", steer)).accepted, false);
    assert.equal(frames.filter((f) => f.method === "agent/steerReady").length, 1);
    assert.deepEqual(
      frames
        .filter((f) => f.params?.event?.type === "steer_injected")
        .map((f) => [f.params.sessionId, f.params.event.id, f.params.event.text]),
      [[sessionId, "follower", "Second input"]],
    );
    assert.ok(
      model.requests.some(
        ({ body }) =>
          body.messages.filter(
            (m) => m.role === "user" && JSON.stringify(m.content).includes("Second input"),
          ).length === 1,
      ),
    );
  },
);

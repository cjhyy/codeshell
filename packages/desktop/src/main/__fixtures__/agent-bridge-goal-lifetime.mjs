/** Real Main routes with an in-memory utility port. Never attach a scheduler or spawn a Worker. */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installFixtureNetworkGuard } from "../../../../../tests/helpers/network-fixture.js";
import { installNativeBridgeServices } from "./native-bridge-services.mjs";

installFixtureNetworkGuard();
assert.ok(process.env.CODE_SHELL_TEST_HOME);
installNativeBridgeServices({ stubCredentials: true });
// Only the guarded child's synthetic registry grants this capability. The
// real Main authorization path reads the record on each dispatch.
const state = process.env.CODE_SHELL_TEST_HOME;
assert.equal(state, join(process.env.HOME, ".code-shell"));
const plugins = join(state, "plugins");
mkdirSync(plugins, { mode: 0o700 });
const digest = "a".repeat(64);
const entry = {
  scope: "user",
  installPath: join(plugins, "fixture"),
  version: "1",
  installedAt: "2026-01-01",
  lastUpdated: "2026-01-01",
  contentDigest: digest,
  approvedContentDigest: digest,
  approvedNativeDigest: digest,
  approvedNativeAutomationDigest: digest,
};
writeFileSync(
  join(plugins, "installed_plugins.json"),
  JSON.stringify({ version: 2, plugins: { "fixture@local": [entry] } }),
  { flag: "wx", mode: 0o600 },
);
const { AgentBridge } = await import("../agent-bridge.js");
const { DesktopHostWorkerClient } = await import("../desktop-host/main-worker.js");
const { openGoalControlAdmission } = await import("../goal-control-admission.js");
const { bindNativePluginAutomations } = await import("../native-plugin-host-capabilities.js");

const sessionId = "test-session";
const forwarded = [];
const window = Object.assign(new EventEmitter(), {
  id: 1,
  isDestroyed: () => false,
  webContents: {
    id: 1,
    send(channel, line) {
      if (channel === "agent:msg") forwarded.push(line);
    },
  },
});
let driver;
const bridge = new AgentBridge(window, ...Array(8).fill(undefined), (options) => {
  driver = new DesktopHostWorkerClient({
    ...options,
    buildEnv: () => ({}),
    dispatchInput: undefined,
  });
  return driver;
});
const wires = [];
const unsubscribe = bridge.subscribeOutbound((line) => forwarded.push(line));
const dispatches = new EventEmitter();
const bind = () => {
  const port = Object.assign(new EventEmitter(), {
    postMessage(command) {
      if (command.type !== "write") return;
      const frame = JSON.parse(command.line);
      wires.push(frame);
      if (frame.error) dispatches.emit(frame.id, frame);
    },
    close() {},
    start() {},
  });
  driver.bind(port);
  driver.ensureWorker(process.cwd());
  const generation = driver.workerGeneration();
  return (type, fields = {}) =>
    port.emit("message", { data: { type, generation, ...fields }, ports: [] });
};
const outcomes = {};
let calls = 0;
let scheduled = 0;
const unbind = bindNativePluginAutomations(async (request, check, signal) => {
  calls++;
  dispatches.emit(request.requestId, { request, signal });
  await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
  check();
  // A throw here would be caught as an ordinary failure by the capability route.
  scheduled++;
});
try {
  let send = bind();
  for (const mode of [
    "exit",
    "failed",
    "error",
    "disconnect",
    "replace",
    "kill",
    "plugin",
    "stop",
    "accepted",
  ]) {
    const requestId = "native-plugin-capability-" + randomUUID();
    const plugin = {
      id: requestId,
      method: "desktop/capability",
      params: {
        action: "call",
        capability: "automations",
        method: "list",
        input: {},
        installKey: "fixture@local",
        sessionId,
        digest,
        expiresAtMs: Date.now() + 4000,
      },
    };
    const line = (data) => send("line", { line: JSON.stringify({ jsonrpc: "2.0", ...data }) });
    const before = calls;
    // Wait for the actual effect or its refusal, including cold module loading.
    const started = new Promise((resolve) => dispatches.once(requestId, resolve));
    line(plugin);
    const { request: operation, signal: current, error } = await started;
    assert.equal(error, undefined, mode);
    assert.equal(operation.sessionId, sessionId);
    assert.equal(operation.installKey, "fixture@local");
    assert.equal(operation.digest, digest);
    assert.deepEqual(operation.operation, { method: "list" });
    assert.equal(calls, before + 1, mode);
    assert.equal(current.aborted, false);
    const meta = { origin: "host", producer: "fixture" };
    const stop = (params = { sessionId }) =>
      driver.injectWorkerMessage(JSON.stringify({ method: "agent/cancel", params }), meta);
    const previous = send;
    const retire = () => {
      if (mode === "exit") send("exit", { info: { code: 1, clean: false, gaveUp: true } });
      if (mode === "failed") send("spawn-failed");
      if (mode === "error") send("spawn-failed", { message: "fixture" });
      if (mode === "disconnect") driver.disconnect();
      if (mode === "replace") send = bind();
    };
    const request = { method: "agent/goalUpdate", sessionId, requestId: "goal-" + mode };
    const admission = openGoalControlAdmission(
      bridge,
      { ...request, assertCurrent: retire },
      10000,
    );
    driver.injectWorkerMessage(
      JSON.stringify({
        id: request.requestId,
        method: "agent/admittedGoalControl",
        params: {
          goalControlMethod: request.method,
          goalControlAdmission: admission.ticket,
          sessionId,
          paused: false,
        },
      }),
      meta,
    );
    const ticket = wires.at(-1).params.goalControlAdmission;
    assert.ok(ticket.intent);
    const claim = {
      id: "goal-control-claim-" + mode,
      method: "desktop/goalControlClaim",
      params: { ...request, ...ticket },
    };
    if (mode === "kill") bridge.kill();
    if (mode === "stop") stop();
    if (mode === "accepted") {
      stop({ sessionId: "other-session" });
      stop({ sessionId, expectedRunId: "previous-run" });
      assert.equal(current.aborted, false);
    }
    if (mode === "plugin") line({ method: plugin.method, params: { action: "cancel", requestId } });
    line(claim);
    if (mode === "accepted") driver.disconnect();
    if (mode === "stop") assert.equal(current.aborted, false);
    else assert.equal(current.aborted, true, mode);
    if (mode === "plugin") assert.equal(wires.at(-1).result, true);
    if (mode === "stop") assert.equal(wires.at(-1).result, false);
    outcomes[mode] = admission.close();
    send = bind();
    const count = wires.length;
    previous("line", { line: JSON.stringify(claim) });
    assert.equal(wires.length, count, "a detached port received a reply");
    line(claim);
    assert.equal(wires.at(-1).id, claim.id);
    assert.equal(wires.at(-1).result, false);
    line(plugin);
    await new Promise((done) => setImmediate(done));
    assert.equal(wires.at(-1).id, requestId);
    assert.equal(wires.at(-1).error?.message, "CANCELLED");
    assert.equal(current.aborted, true);
    assert.equal(calls, before + 1, "a withdrawn call was replayed");
    assert.equal(scheduled, 0, "withdrawn plugin call reached the scheduler");
    assert.deepEqual(forwarded, [], "private frames escaped to a renderer or outbound tap");
  }
  process.stdout.write(JSON.stringify({ calls, outcomes }));
} finally {
  unsubscribe();
  driver.disconnect();
  unbind();
}

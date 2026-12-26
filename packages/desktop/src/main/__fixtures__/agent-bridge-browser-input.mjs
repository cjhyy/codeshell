/**
 * A click, from each kind of tool call that can ask for one to the page.
 *
 * Real: Core's ToolRegistry, browser tools and AgentServer; AgentBridge and its
 * worker client; the external CLI tool host; the scheduler's browsers; the
 * browser dispatch, the wait for the user to stop typing and the browser driver.
 * Replaced: the ports between processes, the user's idle time and the page,
 * which records the clicks it receives.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { installFixtureNetworkGuard } from "../../../../../tests/helpers/network-fixture.js";
import { createFakeEngine } from "../../../../core/src/testing/create-fake-engine.js";
import { installNativeBridgeServices } from "./native-bridge-services.mjs";

installFixtureNetworkGuard();
assert.ok(process.env.CODE_SHELL_TEST_HOME);
let dispatchBrowserAction;
installNativeBridgeServices({
  stubCredentials: true,
  dispatchBrowserAction: (...args) => dispatchBrowserAction(...args),
});
const { AgentServer, BUILTIN_TOOLS, ChatSessionManager, ToolRegistry, createInProcessTransport } =
  await import("@cjhyy/code-shell-core");
const { browserActionBridge } = await import("@cjhyy/code-shell-core/internal");
const { createExternalMainToolDispatch, delegateExternalMainTools } =
  await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
const { PuppeteerBrowserDriver } =
  await import("../../browser-library/puppeteer-browser-driver.js");
const { browserInputSignal, installBrowserInputControl, waitForBrowserInput } =
  await import("../browser-driver/input-control.js");
const { AutomationBrowsers } = await import("../browser-runtime/automation-browser.js");
const { browserRuntime } = await import("../browser-runtime/runtime.js");
const { createDesktopInputControl } = await import("../computer-use/computer-use-control.js");

// ── The page, its driver and the user ──
const clicks = [];
const handle = { dispose: async () => {} };
const frame = {
  waitForFunction: async () => handle,
  evaluateHandle: async () => observed,
};
const button = {
  ...handle,
  frame,
  asElement: () => button,
  evaluate: async () => true,
  scrollIntoView: async () => {},
  click: async () => void clicks.push("button"),
};
const observed = {
  ...handle,
  evaluate: async () => false,
  getProperty: async (key) =>
    key === "nodes"
      ? { ...handle, getProperties: async () => new Map([["0", button]]) }
      : { ...handle, jsonValue: async () => [{ role: "button", name: "Pay" }] },
};
const driver = new PuppeteerBrowserDriver(
  {
    on() {},
    off() {},
    isClosed: () => false,
    url: () => "https://example.test/",
    title: async () => "Checkout",
    frames: () => [frame],
    mainFrame: () => frame,
  },
  {
    inputSignal: browserInputSignal,
    beforeInput: (signal) => waitForBrowserInput(() => true, signal),
  },
);
browserRuntime.acquire = async (options) => ({ ...options, bridge: driver, release() {} });
let idleSeconds = 10;
const control = createDesktopInputControl({ idleSeconds: () => idleSeconds, log() {} });
installBrowserInputControl(control);

// ── A conversation: the worker process, reached through an in-memory port ──
const dispatch = await import("../browser-runtime/dispatch.js");
dispatchBrowserAction = dispatch.dispatchInteractiveBrowserRuntimeAction;
const { AgentBridge } = await import("../agent-bridge.js");
const { DesktopHostWorkerClient } = await import("../desktop-host/main-worker.js");
const forwarded = [];
const window = Object.assign(new EventEmitter(), {
  id: 1,
  isDestroyed: () => false,
  webContents: {
    id: 1,
    send: (channel, line) => channel === "agent:msg" && forwarded.push(JSON.parse(line)),
  },
});
let client;
const bridge = new AgentBridge(
  window,
  ...Array(8).fill(undefined),
  (options) =>
    (client = new DesktopHostWorkerClient({
      ...options,
      buildEnv: () => ({}),
      dispatchInput: undefined,
    })),
);
const running = Promise.withResolvers();
const finished = Promise.withResolvers();
const [workerTransport, mainTransport] = createInProcessTransport();
const port = Object.assign(new EventEmitter(), {
  postMessage(command) {
    if (command.type === "write") mainTransport.send(JSON.parse(command.line));
  },
  start() {},
  close() {},
});
client.bind(port);
client.ensureWorker(process.cwd());
const generation = client.workerGeneration();
mainTransport.onMessage((message) => {
  if (message.error) running.reject(new Error(message.error.message));
  const line = JSON.stringify(message);
  port.emit("message", { data: { type: "line", generation, line }, ports: [] });
});
const engine = createFakeEngine({
  isHeadless: () => false,
  getSessionManager: undefined,
  prepareSessionCloseFinalization: undefined,
  dispose: undefined,
  setBrowserBridge: running.resolve,
  async run(_task, { sessionId }) {
    await finished.promise;
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    return { text: "done", reason: "completed", sessionId, turnCount: 1, usage };
  },
});
const manager = new ChatSessionManager({ runtime: {}, engineFactory: () => engine });
const server = new AgentServer({ transport: workerTransport, chatManager: manager });

// ── An external CLI session, whose browser tools run in Desktop main ──
const browserTools = BUILTIN_TOOLS.filter(({ definition }) =>
  ["browser_observe", "browser_act"].includes(definition.name),
);
const executeInMain = createExternalMainToolDispatch(
  browserTools,
  () => ({ browser: dispatch.interactiveBrowserBridgeForSession("external") }),
  () => () => true,
);

// ── A scheduled job, whose browser belongs to the scheduler ──
const automation = new AutomationBrowsers();
automation.leases.set("job", { lease: { bridge: driver } });

let calls = 0;
async function outcomesOf(registry, browser) {
  const tool = async (name, args, options = {}) => {
    const { error, result } = await registry.executeTool(name, args, {
      ...options,
      ctx: { browser, sessionId: "session-1", toolCallId: `call-${++calls}` },
    });
    return error ?? result;
  };
  const ref = /ref=([^\]]+)/.exec(await tool("browser_observe", {}))[1];
  const click = async (options) => {
    const answer = await tool("browser_act", { action: "click", ref }, options);
    return { answer, received: clicks.splice(0).length };
  };
  /** The user is typing when the call starts and stops only after it has ended. */
  const clickWhileTyping = async (options) => {
    idleSeconds = 0;
    const { answer, received } = await click(options);
    idleSeconds = 10;
    await delay(400);
    return { answer, received: received + clicks.splice(0).length };
  };
  const before = await click();
  const timedOut = await clickWhileTyping({ timeoutMs: 300 });
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 300);
  const cancelled = await clickWhileTyping({ signal: cancel.signal });
  return { before, timedOut, cancelled, after: await click() };
}

try {
  mainTransport.send({
    jsonrpc: "2.0",
    id: 1,
    method: "agent/run",
    params: { sessionId: "session-1", task: "Pay" },
  });
  const registry = new ToolRegistry({ toolCatalog: browserTools });
  const outcomes = {
    conversation: await outcomesOf(registry, await running.promise),
    externalCli: await outcomesOf(
      new ToolRegistry({ toolCatalog: delegateExternalMainTools(browserTools, executeInMain) }),
    ),
    scheduledJob: await outcomesOf(
      registry,
      browserActionBridge((request, signal = new AbortController().signal) =>
        automation.act({ token: "job", request }, signal),
      ),
    ),
  };
  const shown = forwarded.filter(({ method }) => method?.startsWith("agent/approval")).length;
  process.stdout.write(JSON.stringify({ outcomes, shown }));
} finally {
  finished.resolve();
  server.close();
  bridge.kill();
  client.disconnect();
  driver.dispose();
  installBrowserInputControl(undefined);
  await control.close();
  await manager.closeAllAsync();
}

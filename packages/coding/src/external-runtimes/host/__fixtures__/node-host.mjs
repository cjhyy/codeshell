/* A Host in plain Node: no Electron, no Desktop. It loads the built entry and
 * supplies every service itself. The test drives it with one JSON command a line. */
import { createInterface } from "node:readline";
import {
  createExternalMainToolDispatch,
  createRuntimeLaunchResolver,
  ExternalRuntimeLifecycle,
} from "../../../../dist/external-runtimes/host/index.js";

const [cwd, sessionId] = process.argv.slice(2);
const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const approvals = [];

const lifecycle = new ExternalRuntimeLifecycle(
  {
    featureFlags: () => ({ external_agent_runtime: true }),
    readMainAuthority: () => ({ projectTrusted: true }),
    prepareRuntimeLaunch: createRuntimeLaunchResolver(),
    registerSession() {},
    releaseSession() {},
    captureHistoryWrite: () => () => {},
    beforeInterrupt() {},
    runProofAutoApproves: () => false,
    createMainToolDispatch: createExternalMainToolDispatch,
    emit: (_id, event) => {
      if (event.type === "text_delta") say({ event: "text", text: event.text });
      if (event.type === "turn_complete") say({ event: "complete", reason: event.reason });
    },
    requestApproval: (_id, request) =>
      new Promise((resolve) => {
        approvals.push(resolve);
        say({ event: "approval", tool: request.toolName });
      }),
    cancelApprovals: () => {
      for (const resolve of approvals.splice(0)) resolve({ approved: false, failure: "cancelled" });
    },
  },
  { offer: () => undefined, presentCodex: () => undefined, presentClaude: () => undefined },
);

const commands = {
  async start() {
    const session = await lifecycle.ensure({
      kind: "codex",
      sessionId,
      cwd,
      permissionMode: "default",
    });
    return { continuation: session.continuation, runtimeSessionId: session.runtimeSessionId };
  },
  send: (text, clientMessageId) => lifecycle.send(sessionId, { text, clientMessageId }),
  async approve(approved) {
    approvals.shift()({ approved });
  },
  interrupt: () => lifecycle.interrupt(sessionId),
  running: async () => lifecycle.isSessionRunning(sessionId),
  close: () => lifecycle.stopAll(),
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  const [id, name, ...args] = JSON.parse(line);
  try {
    say({ id, result: (await commands[name](...args)) ?? null });
  } catch (error) {
    say({ id, error: String(error?.stack ?? error) });
  }
});
say({ event: "ready", electron: process.versions.electron ?? null, node: process.version });

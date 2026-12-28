/**
 * D15: an external runtime's approved Panel call never runs a declaration
 * other than the one the user approved.
 *
 * Real: AgentBridge (owner routing, panelBridgeForSession,
 * panelToolDeclarationForSession, the `panel:agent-response` ingress), Core's
 * external SessionToolHost and approval memory, Desktop Host's
 * externalRuntimeApprovalOptions and delegateExternalMainTools, Main's
 * askWithCurrentPanelDeclaration, the `tool/execute` request validator,
 * createExternalMainToolDispatch with the production tool context, the
 * renderer's resolveAgentPanelHostRequest + panelAppAgentToolInvocation and
 * Main's panelInvokeAgentTool. Replaced: the Host↔Main port (a JSON round
 * trip), the window and its IPC (an EventEmitter), the user prompt (a
 * counter) and the Panel App guest (records what it would run).
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFixtureNetworkGuard } from "../../../../../tests/helpers/network-fixture.js";
import { installNativeBridgeServices } from "./native-bridge-services.mjs";

installFixtureNetworkGuard();
assert.ok(process.env.CODE_SHELL_TEST_HOME);
installNativeBridgeServices({ stubCredentials: true });
const electron = await import("electron");
const { BUILTIN_TOOLS, ToolRegistry } = await import("@cjhyy/code-shell-core");
const { BUILTIN_AGENT_PRESETS, FIRST_PHASE_EXPOSURE, createSessionToolHost } =
  await import("@cjhyy/code-shell-core/extension");
const { AgentBridge } = await import("../agent-bridge.js");
const { DesktopHostWorkerClient } = await import("../desktop-host/main-worker.js");
const { externalRuntimeApprovalOptions } =
  await import("../../../../coding/src/external-runtimes/host/external-runtime-native-approvals.js");
const { askWithCurrentPanelDeclaration } = await import("../external-runtime-panel-approval.js");
const { createExternalMainToolDispatch, delegateExternalMainTools } =
  await import("../../../../coding/src/external-runtimes/host/external-runtime-interactive-tools.js");
const { externalRuntimeToolContextForSession } =
  await import("../external-runtime-tool-context.js");
const { panelHandleAgentToolResponse, panelInvokeAgentTool } =
  await import("../panel-app-bridge-agent-tools.js");
const { toolRequest } = await import("../../shared/external-runtime-port.js");
const { panelAppAgentToolInvocation, resolveAgentPanelHostRequest } =
  await import("../../renderer/panels/AgentPanelHost.js");
const { replacePanelApps } = await import("../../renderer/panels/PanelRegistry.js");
const history = await import("../../../tests/job-hunt-hq-manifest-history.js");

const SESSION = "session-1";
const root = mkdtempSync(join(tmpdir(), "d15-bridge-"));
const window = Object.assign(new EventEmitter(), {
  id: 1,
  isDestroyed: () => false,
  webContents: { id: 1, send() {} },
});
electron.BrowserWindow.fromWebContents = (sender) =>
  sender === window.webContents ? window : undefined;
const bridge = new AgentBridge(
  window,
  ...Array(8).fill(undefined),
  (options) =>
    new DesktopHostWorkerClient({ ...options, buildEnv: () => ({}), dispatchInput: undefined }),
);
bridge.claimSessionPanelOwner(SESSION, window.webContents.id);

// ── The loaded Panel App: renderer registry and guest share one descriptor ──
let descriptor;
function load(version, tools) {
  descriptor = {
    id: history.DESCRIPTOR_ID,
    appId: history.APP_ID,
    title: "Job hunt (synthetic)",
    version,
    icon: "panel",
    singleton: true,
    permissions: [],
    agent: {
      tools: tools.map((tool) => ({ description: `synthetic ${tool.name}`, ...tool })),
      skills: [],
    },
    hostId: `host-${version}`,
    revision: `revision-${version}`,
  };
  replacePanelApps([descriptor], "/repo");
}
const ran = [];
const guest = {
  id: 500,
  send(channel, payload) {
    if (channel !== "panel-app:agent-tool-request") return;
    ran.push(`${descriptor.version}:${payload.toolName}`);
    queueMicrotask(() =>
      panelHandleAgentToolResponse(panelApp, guest, {
        requestId: payload.requestId,
        ok: true,
        result: { ran: payload.toolName },
      }),
    );
  },
};
const panelApp = {
  options: { limits: { callTimeoutMs: 2_000 } },
  pendingAgentToolCalls: new Map(),
  findAgentToolBinding: () => ({ guest, resource: { descriptor }, projectPath: "/repo" }),
  assertProjectBinding() {},
};

// ── The owning renderer ──
const routing = [];
let beforeInvoke = async () => {};
window.webContents.send = (channel, request) => {
  if (channel !== "panel:agent-request") return;
  routing.push(`${request.action}:${request.routing}`);
  void (async () => {
    if (request.action === "invoke") await beforeInvoke(request);
    const response = await resolveAgentPanelHostRequest(request, {
      availability: { projectPath: "/repo", cwd: "/repo", engineSessionId: SESSION },
      translate: (key) => key,
      open() {},
      invoke: (panelId, toolName, args) =>
        panelInvokeAgentTool(
          panelApp,
          window.webContents,
          panelAppAgentToolInvocation(request, panelId, toolName, args),
        ),
    });
    electron.ipcMain.emit("panel:agent-response", { sender: window.webContents }, response);
  })();
};

// ── Main: tool/execute and approval/request behind a JSON port ──
const wire = (value) => JSON.parse(JSON.stringify(value));
const mainDispatch = createExternalMainToolDispatch(
  BUILTIN_TOOLS,
  () => ({
    ...externalRuntimeToolContextForSession(bridge, SESSION, undefined),
    cwd: root,
    sessionId: SESSION,
    settingsScope: "full",
  }),
  () => () => true,
);
let executeId = 0;
const delegated = delegateExternalMainTools(BUILTIN_TOOLS, (request, call) => {
  const input = wire({ id: ++executeId, request });
  assert.ok(toolRequest(input));
  return mainDispatch(input.request, { signal: call.signal });
});
const approvals = [];
let decide = async () => ({ approved: true });
const mainAsk = askWithCurrentPanelDeclaration(
  async (_sessionId, card) => {
    approvals.push(`${descriptor.version}:${card.args?.tool_name}`);
    return decide(card);
  },
  (sessionId, panelId, toolName, signal) =>
    bridge.panelToolDeclarationForSession(sessionId, panelId, toolName, signal),
  () => true,
);

function externalHost({ prompt = true } = {}) {
  const options = externalRuntimeApprovalOptions({
    sessionId: SESSION,
    policy: { presentCodex: async (_sessionId, request) => request },
    readOnly: false,
    current: () => true,
    approval: {
      requestApproval: async (card, withdraw) => wire(await mainAsk(SESSION, card, withdraw)),
    },
    onEvent() {},
  });
  return createSessionToolHost({
    businessSessionId: SESSION,
    cwd: root,
    registry: new ToolRegistry({ toolCatalog: delegated }),
    permissionMode: "default",
    presetRules: BUILTIN_AGENT_PRESETS.general.defaultPermissionRules,
    projectTrusted: false,
    planMode: false,
    exposure: FIRST_PHASE_EXPOSURE,
    visibility: { cwd: root, hasGoal: false, host: "desktop", isSubAgent: false },
    // The no-prompt composition: full access approves without asking.
    approvalBackend: prompt
      ? options.approvalBackend
      : { requestApproval: async () => ({ approved: true }) },
  });
}
let callId = 0;
async function invoke(host, toolName, args) {
  const result = await host.execute({
    id: `call-${++callId}`,
    name: "Panel",
    input: {
      action: "invoke",
      panel_id: history.DESCRIPTOR_ID,
      tool_name: toolName,
      arguments: args,
    },
  });
  const text = JSON.stringify(result);
  if (text.includes("changed after it was approved")) return "refused: changed after approval";
  if (text.includes('"isError":false')) return "ran";
  return `error: ${text.slice(0, 300)}`;
}
function window_(from) {
  return { approvals: approvals.slice(from.approvals), ran: ran.slice(from.ran) };
}
const mark = () => ({ approvals: approvals.length, ran: ran.length });
const sorted = (values) => [...values].sort();

const out = {};

// 1. Every historical version through the real chain: 9/9/8/8/9.
{
  const host = externalHost();
  const reach = {};
  for (const version of ["0.9.0", "1.25.0", "4.2.1", "5.1.0", "0.9.0"]) {
    load(version, history.VERSIONS[version]);
    const from = mark();
    for (const name of history.ALL_NAMES) {
      const schema =
        history.VERSIONS[version].find((entry) => entry.name === name)?.inputSchema ?? history.open;
      await invoke(host, name, history.validArguments(schema));
    }
    const seen = window_(from);
    reach[`${version}${reach[version] ? " (downgrade)" : ""}`] = [
      seen.approvals.length,
      seen.ran.length,
    ];
  }
  out.versions = reach;
}

// 2. Approved, re-checked, then the same-name tool changes before the guest runs.
const note = { name: "save_candidate_context", readOnly: true, inputSchema: history.v1 };
const changes = {
  unchanged: note,
  inputSchema: {
    ...note,
    inputSchema: {
      ...history.v1,
      properties: { ...history.v1.properties, tag: { type: "string" } },
    },
  },
  readOnly: { ...note, readOnly: false },
};
out.changedBeforeRun = {};
for (const [label, next] of Object.entries(changes)) {
  const host = externalHost();
  load("approved", [note]);
  beforeInvoke = async () => load("next", [next]);
  const from = mark();
  const outcome = await invoke(host, note.name, { note: "synthetic" });
  beforeInvoke = async () => {};
  out.changedBeforeRun[label] = { outcome, ...window_(from) };
}

// 3. Same tool, two calls in flight: each runs only against its own approval.
{
  const host = externalHost();
  load("A", [note]);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let arrived;
  const firstArrived = new Promise((resolve) => (arrived = resolve));
  let invokes = 0;
  beforeInvoke = async () => {
    if (++invokes > 1) return;
    arrived();
    await held;
  };
  const from = mark();
  const first = invoke(host, note.name, { note: "first" });
  await firstArrived;
  load("B", [changes.readOnly]);
  const second = await invoke(host, note.name, { note: "second" });
  release();
  out.concurrent = { first: await first, second, ...window_(from) };
  beforeInvoke = async () => {};
}

// 4. The no-prompt path keeps its old behaviour: no binding, nothing re-checked.
{
  const host = externalHost({ prompt: false });
  load("approved", [note]);
  beforeInvoke = async () => load("next", [changes.readOnly]);
  const from = mark();
  const outcome = await invoke(host, note.name, { note: "synthetic" });
  beforeInvoke = async () => {};
  out.noPrompt = { outcome, ...window_(from) };
}

// 5. A denied or removed tool is never run, and a removed one is never shown.
{
  const host = externalHost();
  load("5.1.0", history.VERSIONS["5.1.0"]);
  const from = mark();
  decide = async () => ({ approved: false });
  const denied = await invoke(host, "save_candidate_context", { entries: ["x"] });
  decide = async () => ({ approved: true });
  const removed = await invoke(host, "save_workflow_progress", {
    status: "x",
    current_step: "y",
  });
  out.refusedEarly = {
    denied: denied.includes("Permission denied") ? "denied" : denied,
    removed: removed.includes("is not declared") ? "not declared, not asked" : removed,
    ...window_(from),
  };
}

// 6. A Panel's own AI task can use that Panel and no other.
{
  load("5.1.0", history.VERSIONS["5.1.0"]);
  const other = { ...descriptor, id: "panel-app:other", appId: "other", hostId: "host-other" };
  replacePanelApps([descriptor, other], "/repo");
  const replies = [];
  bridge.core.sendLine = (line) => replies.push(JSON.parse(line).params);
  const task = "panel-task-1";
  bridge.reserveHostSession(task, root, "panel-agent-task", root, descriptor.id);
  bridge.rebindHostSessionBucket(task, history.BUCKET);
  bridge.claimSessionPanelOwner(task, window.webContents.id);
  const panel = async (action, panelId) => {
    const requestId = `task-${replies.length}`;
    const toolName = "get_job_search_context";
    const args = { action, panelId, toolName, arguments: { entries: ["synthetic"] } };
    const request = { toolName: "__panel_action__", args };
    const params = { sessionId: task, requestId, request };
    bridge.handleWorkerLine(
      JSON.stringify({ jsonrpc: "2.0", method: "agent/approvalRequest", params }),
    );
    while (replies.at(-1)?.requestId !== requestId) await new Promise((done) => setTimeout(done));
    return JSON.parse(replies.at(-1).decision.answer);
  };
  const from = mark();
  out.taskPanels = {
    listed: (await panel("list")).panels.map(({ id }) => id),
    own: [(await panel("tools", descriptor.id)).ok, (await panel("invoke", descriptor.id)).ok],
    other: [
      (await panel("tools", other.id)).ok,
      (await panel("open", other.id)).ok,
      (await panel("invoke", other.id)).ok,
    ],
    ran: window_(from).ran,
  };
}

out.allOwnerRouted = routing.every((entry) => entry.endsWith(":owner"));
out.pendingAfter = panelApp.pendingAgentToolCalls.size;
for (const key of Object.keys(out.changedBeforeRun ?? {}))
  out.changedBeforeRun[key].ran = sorted(out.changedBeforeRun[key].ran);
process.stdout.write(`${JSON.stringify(out)}\n`);
process.exit(0);

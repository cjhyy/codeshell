/**
 * D15 #3: an external runtime asking for a Panel tool the loaded panel no
 * longer declares must not prompt the user first.
 *
 * Real pieces: Core's external SessionToolHost (FIRST_PHASE_EXPOSURE, builtin
 * Panel tool) and Desktop's externalRuntimeApprovalOptions as the Desktop Host
 * process runs them; Main's `approval/request` wrapper
 * (askWithCurrentPanelDeclaration, as bindHostedExternalRuntime installs it);
 * the Main Panel host dispatch (owner routing, timeout, withdrawal) and Panel
 * host bridge; the renderer's resolveAgentPanelHostRequest over the real Panel
 * registry. Replaced: the Host↔Main authority port (a direct call), Electron's
 * window transport (one fake window), Main's prompt router (a counter), and
 * the Panel App guest — the renderer's `invoke` callback is counted as it.
 * Names and readOnly flags are the real job-hunt-hq history; schemas are
 * synthetic (see job-hunt-hq-manifest-history.ts).
 */
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import {
  BUILTIN_AGENT_PRESETS,
  FIRST_PHASE_EXPOSURE,
  createSessionToolHost,
} from "@cjhyy/code-shell-core/extension";
import { resolveAgentPanelHostRequest } from "../renderer/panels/AgentPanelHost";
import { replacePanelApps } from "../renderer/panels/PanelRegistry";
import type { AgentPanelHostRequest } from "../shared/agent-panels";
import {
  externalRuntimeApprovalOptions,
  bindApprovedPanelTool,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { askWithCurrentPanelDeclaration } from "./external-runtime-panel-approval";
import { createBunTestEnvironment } from "../../../../scripts/bun-test-completion.mjs";
import { createPanelHostBridge, readPanelToolDeclaration } from "./panel-host-bridge";
import {
  PanelHostWindowRoutes,
  deliverPanelHostResponse,
  dispatchPanelHostRequest,
  failPanelHostRequestsForWindow,
  type PendingPanelHostRequest,
} from "./panel-host-routing";
import {
  ALL_NAMES,
  APP_ID,
  BUCKET,
  DESCRIPTOR_ID,
  VERSIONS,
  open,
  v1,
  validArguments,
} from "../../tests/job-hunt-hq-manifest-history";

const SESSION = "session-1";
const OWNER = 77;
const NINE = [
  "get_job_search_context",
  "save_candidate_context",
  "save_interview_debrief",
  "save_interview_question_set",
  "save_job_opportunities",
  "save_job_research",
  "save_preparation_plan",
  "save_resume_draft",
  "save_workflow_progress",
];
const EIGHT = NINE.filter((name) => name !== "save_workflow_progress");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function load(version: string | null) {
  replacePanelApps(
    version === null
      ? []
      : [
          {
            id: DESCRIPTOR_ID,
            appId: APP_ID,
            title: "Job hunt (synthetic)",
            version,
            icon: "panel",
            singleton: true,
            permissions: [],
            agent: {
              tools: VERSIONS[version]!.map((entry) => ({
                ...entry,
                description: `synthetic ${entry.name}`,
              })),
              skills: [],
            },
            hostId: `host-${version}`,
            revision: `revision-${version}`,
          },
        ],
    "/repo",
  );
}

function harness(
  options: { owner?: boolean; lookup?: boolean; holdTools?: boolean; timeoutMs?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "codeshell-d15-approval-"));
  cleanups.push(() => {
    replacePanelApps([], null);
    rmSync(root, { recursive: true, force: true });
  });
  const seen = {
    approvals: [] as string[],
    lookups: [] as string[],
    opened: [] as string[],
    guest: [] as string[],
    requests: [] as Array<Pick<AgentPanelHostRequest, "action" | "routing">>,
  };
  const held: Array<() => void> = [];
  const routes = new PanelHostWindowRoutes();
  const pending = new Map<string, PendingPanelHostRequest>();
  const window = {
    isDestroyed: () => false,
    webContents: {
      id: OWNER,
      send: (_channel: string, raw: unknown) => {
        const payload = raw as AgentPanelHostRequest;
        seen.requests.push({ action: payload.action, routing: payload.routing });
        const answer = async () =>
          deliverPanelHostResponse(
            pending,
            OWNER,
            await resolveAgentPanelHostRequest(payload, {
              availability: { projectPath: "/repo", cwd: "/repo", engineSessionId: SESSION },
              translate: (key) => key,
              open: (panelId) => seen.opened.push(panelId),
              invoke: async (_panelId, toolName) => {
                seen.guest.push(toolName);
                return { delivered: toolName };
              },
            }),
          );
        if (options.holdTools && payload.action === "tools") held.push(() => void answer());
        else void answer();
      },
    },
  };
  if (options.owner !== false) routes.claim(SESSION, OWNER);
  let requestId = 0;
  const dispatch = (
    request: Omit<AgentPanelHostRequest, "requestId" | "routing">,
    dispatchOptions?: { ownerOnly?: boolean; signal?: AbortSignal },
  ) =>
    dispatchPanelHostRequest(
      {
        routes,
        windows: [window],
        pending,
        requestId: `request-${++requestId}`,
        broadcast: (channel, payload) => window.webContents.send(channel, payload),
        timeoutMs: options.timeoutMs,
      },
      request,
      dispatchOptions,
    );
  // The composition AgentBridge.panelBridgeForSession / panelToolDeclarationForSession use.
  const panels = createPanelHostBridge(
    async (action, extra = {}) =>
      (await dispatch({ sessionId: SESSION, bucket: BUCKET, action, ...extra })).result,
  );
  const lookup = async (
    sessionId: string,
    panelId: string,
    toolName: string,
    signal?: AbortSignal,
  ) => {
    seen.lookups.push(toolName);
    const request = { sessionId, bucket: BUCKET, action: "tools" as const, panelId };
    return readPanelToolDeclaration(
      await dispatch(request, { ownerOnly: true, signal }),
      panelId,
      toolName,
    );
  };

  const state = {
    /** Main's assertCurrent for this runtime start. */
    active: true,
    decide: async (_toolName: string): Promise<{ approved: boolean; reason?: string }> => ({
      approved: true,
    }),
  };
  // Main: the user prompt behind `approval/request`.
  const prompt = async (_sessionId: string, card: { toolName: string; args?: unknown }) => {
    const toolName = String((card.args as { tool_name?: unknown } | undefined)?.tool_name);
    seen.approvals.push(toolName);
    return state.decide(toolName);
  };
  const mainRequestApproval = askWithCurrentPanelDeclaration(
    prompt,
    options.lookup === false ? undefined : lookup,
    () => state.active,
  );
  // Desktop Host: the approval backend the external session's ToolExecutor uses.
  const approvalOptions = externalRuntimeApprovalOptions({
    sessionId: SESSION,
    policy: { presentCodex: async (_sessionId: string, request: unknown) => request } as never,
    readOnly: false,
    current: () => true,
    approval: {
      requestApproval: (card, withdraw) =>
        mainRequestApproval(SESSION, card as never, withdraw) as never,
    },
    onEvent: () => {},
  });
  const host = createSessionToolHost({
    businessSessionId: SESSION,
    cwd: root,
    registry: new ToolRegistry({ builtinTools: ["Panel"] }),
    permissionMode: "default",
    presetRules: BUILTIN_AGENT_PRESETS.general.defaultPermissionRules,
    projectTrusted: false,
    planMode: false,
    exposure: FIRST_PHASE_EXPOSURE,
    visibility: { cwd: root, hasGoal: false, host: "desktop", isSubAgent: false },
    approvalBackend: approvalOptions.approvalBackend,
    contextOverrides: { panels } as never,
  });
  let callId = 0;
  const invoke = async (
    toolName: string,
    args: Record<string, unknown>,
    panelId: string = DESCRIPTOR_ID,
  ) => {
    const result = await host.execute({
      id: `call-${++callId}`,
      name: "Panel",
      input: { action: "invoke", panel_id: panelId, tool_name: toolName, arguments: args },
    });
    return JSON.stringify(result);
  };
  const argsFor = (version: string, name: string) =>
    validArguments(VERSIONS[version]!.find((entry) => entry.name === name)?.inputSchema ?? open);
  return {
    seen,
    state,
    pending,
    held,
    host,
    panels,
    invoke,
    argsFor,
    approvalBackend: approvalOptions.approvalBackend!,
  };
}

const sorted = (values: string[]) => [...values].sort();

test("removed tools are never shown for approval; 9/9/8/8/9 still reach the guest", async () => {
  const h = harness();
  const observed: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const version of ["0.9.0", "1.25.0", "4.2.1", "5.1.0", "0.9.0"]) {
    load(version);
    const before = { ...h.seen, approvals: [...h.seen.approvals], guest: [...h.seen.guest] };
    const opened = h.seen.opened.length;
    for (const name of ALL_NAMES) {
      const result = await h.invoke(name, h.argsFor(version, name));
      if (version === "5.1.0" && name === "save_workflow_progress") errors[name] = result;
    }
    const key = `${version}${observed[version] ? " (downgrade)" : ""}`;
    observed[key] = {
      approvals: sorted(h.seen.approvals.slice(before.approvals.length)),
      guest: sorted(h.seen.guest.slice(before.guest.length)),
      opened: h.seen.opened.length - opened,
    };
  }
  expect(observed).toEqual({
    "0.9.0": { approvals: NINE, guest: NINE, opened: 9 },
    "1.25.0": { approvals: NINE, guest: NINE, opened: 9 },
    "4.2.1": { approvals: EIGHT, guest: EIGHT, opened: 8 },
    "5.1.0": { approvals: EIGHT, guest: EIGHT, opened: 8 },
    "0.9.0 (downgrade)": { approvals: NINE, guest: NINE, opened: 9 },
  });
  expect(errors.save_workflow_progress).toContain("Permission approval unavailable");
  expect(errors.save_workflow_progress).toContain("is not declared");
  // Unreviewed names never trigger a lookup, a prompt or a guest call.
  expect(new Set(h.seen.lookups)).toEqual(new Set(NINE));
  // Discovery stays owner-routed; nothing was broadcast.
  expect(h.seen.requests.every((request) => request.routing === "owner")).toBe(true);
  expect(h.pending.size).toBe(0);
});

test("without the declaration lookup the old prompt-then-fail behaviour is unchanged", async () => {
  const h = harness({ lookup: false });
  load("5.1.0");
  const result = await h.invoke(
    "save_workflow_progress",
    h.argsFor("0.9.0", "save_workflow_progress"),
  );
  expect(h.seen.approvals).toEqual(["save_workflow_progress"]);
  expect(h.seen.guest).toEqual([]);
  expect(result).toContain("is unavailable");
  expect(h.seen.lookups).toEqual([]);
});

test("a declared tool asks once; a refusal delivers nothing", async () => {
  const h = harness();
  load("5.1.0");
  h.state.decide = async () => ({ approved: false, reason: "no" });
  const denied = await h.invoke(
    "get_job_search_context",
    h.argsFor("5.1.0", "get_job_search_context"),
  );
  expect(denied).toContain("Permission denied by user");
  expect(h.seen.approvals).toEqual(["get_job_search_context"]);
  expect(h.seen.lookups).toEqual(["get_job_search_context"]);
  expect(h.seen.guest).toEqual([]);
  expect(h.seen.opened).toEqual([]);
});

test("no owner window: no prompt, no broadcast lookup; plain discovery still broadcasts", async () => {
  const h = harness({ owner: false });
  load("5.1.0");
  const result = await h.invoke(
    "get_job_search_context",
    h.argsFor("5.1.0", "get_job_search_context"),
  );
  expect(result).toContain("Permission approval unavailable");
  expect(result).toContain("requires an owning Desktop window");
  expect(h.seen.approvals).toEqual([]);
  expect(h.seen.requests).toEqual([]);
  const discovered = await h.panels.tools!(DESCRIPTOR_ID);
  expect(discovered.items.length).toBe(16);
  expect(h.seen.requests).toEqual([{ action: "tools", routing: "broadcast" }]);
});

test("a lookup that times out neither prompts nor reports an empty catalog", async () => {
  const h = harness({ holdTools: true, timeoutMs: 30 });
  load("5.1.0");
  const result = await h.invoke(
    "get_job_search_context",
    h.argsFor("5.1.0", "get_job_search_context"),
  );
  expect(result).toContain("Permission approval timed_out");
  expect(result).toContain("panel host timed out");
  expect(h.seen.approvals).toEqual([]);
  expect(h.pending.size).toBe(0);
  for (const release of h.held) release();
  await tick();
  expect(h.seen.approvals).toEqual([]);
});

test("revocation or withdrawal during the lookup never produces a late prompt", async () => {
  const h = harness({ holdTools: true });
  load("5.1.0");
  const call = h.invoke("get_job_search_context", h.argsFor("5.1.0", "get_job_search_context"));
  await tick();
  h.state.active = false;
  for (const release of h.held.splice(0)) release();
  expect(await call).toContain("revoked");
  expect(h.seen.approvals).toEqual([]);

  h.state.active = true;
  const withdraw = new AbortController();
  const asked = h.approvalBackend.requestApproval(
    {
      toolName: "Panel",
      args: { action: "invoke", panel_id: DESCRIPTOR_ID, tool_name: "get_job_search_context" },
      description: "invoke",
      riskLevel: "medium",
    },
    { signal: withdraw.signal },
  );
  await tick();
  withdraw.abort();
  expect(await asked).toMatchObject({ approved: false, failure: "cancelled" });
  expect(h.pending.size).toBe(0);
  for (const release of h.held.splice(0)) release();
  await tick();
  expect(h.seen.approvals).toEqual([]);
});

test("the owner window closing during the lookup refuses without a prompt", async () => {
  const h = harness({ holdTools: true });
  load("5.1.0");
  const call = h.invoke("get_job_search_context", h.argsFor("5.1.0", "get_job_search_context"));
  await tick();
  failPanelHostRequestsForWindow(h.pending, OWNER);
  const result = await call;
  expect(result).toContain("Permission approval unavailable");
  expect(result).toContain("window closed");
  expect(h.seen.approvals).toEqual([]);
});

test("an unavailable panel is reported as a failed lookup, not an undeclared tool", async () => {
  const h = harness();
  load(null);
  const result = await h.invoke("get_job_search_context", {});
  expect(result).toContain("Could not read the Panel App's current tool declaration");
  expect(result).toContain("is unavailable");
  expect(h.seen.approvals).toEqual([]);
});

test("a declaration that changes or disappears while awaiting approval is not delivered", async () => {
  const h = harness();
  load("1.25.0");
  h.state.decide = async () => {
    load("5.1.0");
    return { approved: true };
  };
  const changed = await h.invoke("save_candidate_context", { note: "synthetic" });
  expect(changed).toContain("changed while waiting for approval");
  load("1.25.0");
  const removed = await h.invoke(
    "save_workflow_progress",
    h.argsFor("1.25.0", "save_workflow_progress"),
  );
  expect(removed).toContain("is not declared");
  expect(h.seen.approvals).toEqual(["save_candidate_context", "save_workflow_progress"]);
  expect(h.seen.guest).toEqual([]);
  expect(h.seen.opened).toEqual([]);
});

test("parallel requests keep their own declaration snapshots", async () => {
  const h = harness();
  load("1.25.0");
  let releaseCandidate!: () => void;
  const candidateGate = new Promise<void>((resolve) => (releaseCandidate = resolve));
  h.state.decide = async (toolName) => {
    if (toolName === "save_candidate_context") await candidateGate;
    return { approved: true };
  };
  const candidate = h.invoke("save_candidate_context", { note: "synthetic" });
  const research = h.invoke("save_job_research", {});
  await tick();
  await tick();
  load("5.1.0"); // save_candidate_context's schema changes; save_job_research's does not.
  releaseCandidate();
  expect(await candidate).toContain("changed while waiting for approval");
  expect(await research).toContain('"isError":false');
  expect(sorted(h.seen.approvals)).toEqual(["save_candidate_context", "save_job_research"]);
  expect(h.seen.guest).toEqual(["save_job_research"]);
});

test("other actions, unreviewed panels and old-shape arguments trigger no extra lookup", async () => {
  const h = harness();
  load("5.1.0");
  await h.host.execute({
    id: "open",
    name: "Panel",
    input: { action: "open", panel_id: DESCRIPTOR_ID },
  });
  await h.invoke("get_job_search_context", {}, "panel-app:job-hunt-hq-pro");
  await h.invoke("save_resume_qa_answer", {});
  expect(h.seen.lookups).toEqual([]);
  expect(h.seen.approvals).toEqual([]);
  // A declared tool with stale arguments is still asked about once, then the
  // renderer-side lookup passes and Main's bridge would re-validate the input.
  await h.invoke("save_candidate_context", { note: "synthetic" });
  expect(h.seen.approvals).toEqual(["save_candidate_context"]);
  expect(v1.required).toEqual(["note"]);
});

test("real AgentBridge: an approval runs only the declaration it was given", () => {
  const directory = mkdtempSync(join(tmpdir(), "d15-bridge-"));
  try {
    const child = spawnSync(
      process.execPath,
      [join(import.meta.dir, "__fixtures__/agent-bridge-panel-approval.mjs")],
      { env: createBunTestEnvironment(process.env, directory), encoding: "utf8", timeout: 30000 },
    );
    if (child.status !== 0) throw new Error(`fixture failed: ${child.stderr}\n${child.stdout}`);
    const out = JSON.parse(child.stdout.trim().split("\n").at(-1)!);
    const tool = "save_candidate_context";
    expect(out).toEqual({
      versions: {
        "0.9.0": [9, 9],
        "1.25.0": [9, 9],
        "4.2.1": [8, 8],
        "5.1.0": [8, 8],
        "0.9.0 (downgrade)": [9, 9],
      },
      // The declaration is swapped after Main's post-approval re-check passed
      // and before the renderer hands the call to the Panel bridge.
      changedBeforeRun: {
        unchanged: { outcome: "ran", approvals: [`approved:${tool}`], ran: [`next:${tool}`] },
        inputSchema: {
          outcome: "refused: changed after approval",
          approvals: [`approved:${tool}`],
          ran: [],
        },
        readOnly: {
          outcome: "refused: changed after approval",
          approvals: [`approved:${tool}`],
          ran: [],
        },
      },
      concurrent: {
        first: "refused: changed after approval",
        second: "ran",
        approvals: [`A:${tool}`, `B:${tool}`],
        ran: [`B:${tool}`],
      },
      noPrompt: { outcome: "ran", approvals: [], ran: [`next:${tool}`] },
      refusedEarly: {
        denied: "denied",
        removed: "not declared, not asked",
        approvals: [`5.1.0:${tool}`],
        ran: [],
      },
      taskPanels: {
        listed: [DESCRIPTOR_ID],
        own: [true, true],
        other: [false, false, false],
        ran: ["5.1.0:get_job_search_context"],
      },
      allOwnerRouted: true,
      pendingAfter: 0,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 40000);

test("a binding the host cannot honour refuses instead of running unchecked", async () => {
  const tool = { name: "t", description: "d", inputSchema: { type: "object" }, readOnly: true };
  const binding = { kind: "panel-tool", panelId: "panel-app:x", tool };
  const calls: unknown[] = [];
  const panels = {
    list: async () => ({ items: [] }),
    open: async (panelId: string) => ({ ok: true as const, panelId }),
    invoke: async () => ({ ok: true as const, panelId: "", toolName: "", result: "plain" }),
    invokeApproved: async (...args: unknown[]) => {
      calls.push(args);
      return { ok: true as const, panelId: "panel-app:x", toolName: "t", result: "checked" };
    },
  };
  const refused = /cannot be checked by this host; it was not run/;
  expect(() => bindApprovedPanelTool("Read", binding, panels)).toThrow(refused);
  expect(() => bindApprovedPanelTool("Panel", { ...binding, tool: "t" }, panels)).toThrow(refused);
  expect(() => bindApprovedPanelTool("Panel", binding, undefined)).toThrow(refused);
  const { invokeApproved: _drop, ...plain } = panels;
  expect(() => bindApprovedPanelTool("Panel", binding, plain)).toThrow(refused);

  const bound = bindApprovedPanelTool("Panel", binding, panels);
  expect(await bound.invoke!("panel-app:x", "t", { a: 1 })).toMatchObject({ result: "checked" });
  expect(calls).toEqual([["panel-app:x", "t", { a: 1 }, tool]]);
  for (const [panelId, toolName] of [
    ["panel-app:y", "t"],
    ["panel-app:x", "u"],
  ])
    expect(await bound.invoke!(panelId, toolName, {})).toMatchObject({
      ok: false,
      detail: expect.stringContaining("is not the one that was approved"),
    });
  expect(calls).toHaveLength(1);
});

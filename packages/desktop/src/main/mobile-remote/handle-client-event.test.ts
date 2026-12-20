import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";
import type { AgentBridge } from "../agent-bridge.js";
import { SessionSnapshotStore } from "../SessionSnapshotStore.js";
import { ExternalRuntimeMirror } from "../external-runtime-control.js";
import { prepareAgentRunMetadata } from "../agent-run-metadata.js";
import type { SessionCwdIndexEntry } from "../session-cwd-index.js";
import { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import { phoneApprovalLog } from "./approval-log-phone.js";
import { MobileNativeSubmissions } from "./native-submissions.js";
import { answerMobileModelCatalog, prepareMobileNativeModel } from "./native-model.js";
import { BUILTIN_CATALOG, createWorkspaceContext } from "@cjhyy/code-shell-core/internal";
import { MobilePermissionModes } from "./permission-modes.js";
import { fenceMobileRunAdmissionsOnStop } from "./run-admission.js";
import { notifyRunStopRequested } from "../run-stop-signals.js";
import { bindGoalControlWorker, handleGoalControlClaim } from "../goal-control-admission.js";
import { PendingMobileApprovals } from "@cjhyy/code-shell-server/mobile-remote";
import { dispatchSessionInput } from "./dispatch-session-input.js";
import {
  agentRunTimeoutMs,
  handleClientEvent,
  injectAndAwaitResult,
  type OrchestratorCtx,
} from "./handle-client-event.js";

type OutboundListener = (line: string) => void;

function createHarness(options: {
  requestedWorkspaceRoot: string;
  lookupSession: (refresh: boolean) => SessionCwdIndexEntry | undefined;
  nativeProject?: boolean;
}) {
  const outbound = new Set<OutboundListener>();
  const replies: Array<Record<string, unknown>> = [];
  const preparedRuns: Array<Record<string, unknown>> = [];
  const metas: WorkerFrameMeta[] = [];
  const pendingApprovals = new PendingMobileApprovals();

  const emit = (message: Record<string, unknown>): void => {
    const line = JSON.stringify(message);
    for (const listener of outbound) listener(line);
  };
  const bridge = {
    getLastRunContext: () => ({}),
    subscribeOutbound: (listener: OutboundListener) => {
      outbound.add(listener);
      return () => outbound.delete(listener);
    },
    injectWorkerMessage: (line: string, meta: WorkerFrameMeta) => {
      metas.push(meta);
      const request = JSON.parse(line) as { id: string };
      try {
        const prepared = prepareAgentRunMetadata(line, meta, {
          isProjectTrusted: () => true,
          lookupSession: (_sessionId, refresh) => options.lookupSession(refresh),
          isNoRepoCwd: () => false,
          ...(options.nativeProject
            ? {
                resolveProjectRun: (
                  projectId: string,
                  _sid: string,
                  _session: unknown,
                  rootId?: string,
                ) => {
                  expect(projectId).toBe("actual-project");
                  expect(rootId).toBe("actual-root");
                  return {
                    cwd: "/worktree",
                    trustCwd: "/primary",
                    projectId,
                    mainRootId: rootId!,
                    projectPrimaryRootId: rootId!,
                    workspaceContext: createWorkspaceContext({
                      projectId,
                      projectRevision: 1,
                      sessionMainRootId: rootId!,
                      roots: [{ id: rootId!, path: "/worktree", role: "primary" }],
                    }),
                  };
                },
              }
            : {}),
        });
        preparedRuns.push(JSON.parse(prepared.outLine).params as Record<string, unknown>);
        queueMicrotask(() =>
          emit({ method: "agent/runAccepted", params: { requestId: request.id } }),
        );
      } catch (error) {
        queueMicrotask(() =>
          emit({
            id: request.id,
            error: {
              code: -32602,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    },
  } as unknown as AgentBridge;

  const state = {
    selectedSessionId: "session-1",
    selectedCwd: "/primary",
  };
  const ctx = {
    remote: {
      sendToDevice: (_deviceId: string, event: Record<string, unknown>) => replies.push(event),
      broadcast: (event: Record<string, unknown>) => replies.push(event),
    },
    uploads: {
      claim: () => {
        throw new Error("unexpected upload claim");
      },
      release: async () => undefined,
      finalize: async () => undefined,
    },
    getBridge: () => bridge,
    mobileSessionCwds: new Map(),
    mobilePermissionModes: new Map(),
    deviceState: () => state,
    ensureMobileSessionId: () => "session-1",
    lookupDiskSessionCwd: async () => undefined,
    effectiveMobileRunCwd: () => "/primary",
    validateMobileSessionCwd: async () => true,
    resolveSessionWorkspaceRoot: async () => options.requestedWorkspaceRoot,
    sendMobilePermissionMode: () => undefined,
    sendSelectedMobilePermissionModes: () => undefined,
    replayPendingMobileApprovals: () => undefined,
    broadcastDesktopSessionSettings: () => undefined,
    broadcastMobileSession: () => undefined,
    broadcastApprovalResolved: () => undefined,
    pendingApprovals,
    settleMobileUploadClaims: async () => undefined,
  } as unknown as OrchestratorCtx;

  return { ctx, metas, preparedRuns, replies, pendingApprovals };
}

async function sendChat(ctx: OrchestratorCtx): Promise<void> {
  await handleClientEvent(ctx, {
    type: "chat.send",
    deviceId: "phone-1",
    sessionId: "session-1",
    text: "continue",
  });
}

function nativeModelHarness() {
  const h = createHarness({
    nativeProject: true,
    requestedWorkspaceRoot: "/wrong-fallback",
    lookupSession: () => ({
      sessionId: "session-1",
      cwd: "/primary",
      workspaceRoot: "/worktree",
      status: "confirmed",
    }),
  });
  const authority = {
    stamp: "session/root",
    cwd: "/worktree",
    projectId: "actual-project",
    rootId: "actual-root",
    fresh: false,
    assertCurrent: () => {},
  };
  const config = {
    settings: {
      modelConnections: [
        { id: "native-text", catalogId: "ollama", tag: "text", model: "custom-owned-model" },
      ],
      credentials: [],
    },
    profile: {},
    catalog: structuredClone(BUILTIN_CATALOG),
  } as unknown as ReturnType<NonNullable<Parameters<typeof prepareMobileNativeModel>[3]>>;
  h.ctx.externalCommands = {
    authorizeNative: async () => authority,
    isExternal: () => false,
    observe: async () => {},
    captureSelectedAuthority: () => ({ stamp: authority.stamp }),
  } as unknown as MobileExternalRuntimeCommands;
  h.ctx.nativeSubmissions = new MobileNativeSubmissions(h.ctx.externalCommands, () => false);
  h.ctx.prepareNativeModel = (sid, id, selected) =>
    prepareMobileNativeModel(sid, id, selected, () => config);
  h.ctx.deviceState("phone-1").selectedProjectId = "wrong-project";
  const event = {
    type: "chat.send" as const,
    deviceId: "phone-1",
    viewerId: "tab",
    sessionId: "session-1",
    text: "native task",
    clientMessageId: "native-input",
    nativeConnectionId: "native-text",
    permissionMode: "default" as const,
  };
  return { ...h, config, authority, event };
}

test("native selection uses authorized workspace and per-run model; a confirmed retry ignores later configuration changes", async () => {
  const h = nativeModelHarness();
  await handleClientEvent(h.ctx, h.event);
  expect(h.preparedRuns).toHaveLength(1);
  expect(h.preparedRuns[0]).toMatchObject({
    configuredModel: {
      id: "native-text",
      expectedFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
    cwd: "/worktree",
    projectId: "actual-project",
    rootId: "actual-root",
    permissionMode: "default",
  });
  expect(h.replies.at(-1)).toMatchObject({
    type: "chat.accepted",
    nativeConnectionId: "native-text",
    clientMessageId: "native-input",
  });
  h.config.settings.modelConnections = [];
  await handleClientEvent(h.ctx, h.event);
  expect(h.preparedRuns).toHaveLength(1);
  expect(h.replies.at(-1)).toMatchObject({
    type: "chat.accepted",
    nativeConnectionId: "native-text",
  });
  await handleClientEvent(h.ctx, { ...h.event, nativeConnectionId: "another" });
  expect(h.replies.at(-1)?.type).toBe("error");
  expect(h.preparedRuns).toHaveLength(1);
});

test("native configuration changes across workspace staging reject before worker injection", async () => {
  const h = nativeModelHarness();
  const prepare = h.ctx.prepareNativeModel!;
  h.ctx.prepareNativeModel = (...args) => {
    const target = prepare(...args);
    queueMicrotask(() => {
      h.config.settings.modelConnections = [];
    });
    return target;
  };
  await handleClientEvent(h.ctx, h.event);
  expect(h.preparedRuns).toHaveLength(0);
  expect(h.replies.at(-1)?.type).toBe("error");
});

test("native intent cannot select a connection on an external Session or carry both selectors", async () => {
  const h = nativeModelHarness();
  h.ctx.externalCommands!.isExternal = () => true;
  await handleClientEvent(h.ctx, h.event);
  await handleClientEvent(h.ctx, { ...h.event, modelKey: "codex/owned" });
  expect(h.preparedRuns).toHaveLength(0);
  expect(h.replies.filter((item) => item.type === "error")).toHaveLength(2);
});

test("native model intent does not enter the mutable model queue while the Session is running", async () => {
  const h = nativeModelHarness();
  h.ctx.getBridge()!.isSessionRunning = () => true;
  await handleClientEvent(h.ctx, h.event);
  expect(h.preparedRuns).toHaveLength(0);
  expect(h.replies.at(-1)).toMatchObject({
    type: "error",
    message: "请等待当前任务完成后再使用所选模型发送。",
  });
  const legacy = createHarness({
    requestedWorkspaceRoot: "/worktree",
    lookupSession: () => ({
      sessionId: "session-1",
      cwd: "/primary",
      workspaceRoot: "/worktree",
      status: "confirmed",
    }),
  });
  legacy.ctx.getBridge()!.isSessionRunning = () => true;
  await sendChat(legacy.ctx);
  expect(legacy.preparedRuns).toHaveLength(1);
  expect(legacy.preparedRuns[0]).not.toHaveProperty("model");
});

test("mobile default intent survives a desktop snapshot during external preparation", async () => {
  const harness = createHarness({
    requestedWorkspaceRoot: "/worktree",
    lookupSession: () => undefined,
  });
  const observed: unknown[] = [];
  harness.ctx.mobilePermissionModes.set("session-1", "bypassPermissions");
  harness.ctx.broadcastMobileSession = (meta) => observed.push(meta);
  harness.ctx.externalCommands = {
    observe: () => undefined,
    isExternal: () => true,
    prepare: async (_viewer: string, _device: string, _session: string, input: unknown) => {
      observed.push(input);
      harness.ctx.mobilePermissionModes.set("session-1", "bypassPermissions");
      return {
        cwd: "/worktree",
        submit: async (request: unknown) => {
          observed.push(request);
          return { ok: true };
        },
      };
    },
  } as unknown as MobileExternalRuntimeCommands;
  (harness.ctx.remote as any).sendToViewer = (_viewer: string, event: Record<string, unknown>) =>
    harness.replies.push(event);
  await handleClientEvent(harness.ctx, {
    type: "chat.send",
    deviceId: "phone-1",
    viewerId: "tab",
    sessionId: "session-1",
    text: "fixture",
    modelKey: "codex/gpt-test",
    permissionMode: "default",
  } as Parameters<typeof handleClientEvent>[1]);
  expect(observed).toHaveLength(3);
  expect(observed[0]).toMatchObject({ permissionMode: "default" });
  expect(observed[1]).toMatchObject({ params: { permissionMode: "default" } });
  expect(observed[2]).toMatchObject({ permissionMode: "default" });
});

for (const previousSelection of [false, true]) {
  test(`creation pins explicit default across adoption snapshots (previous selection: ${previousSelection})`, async () => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/worktree",
      lookupSession: () => undefined,
    });
    const modes = new MobilePermissionModes();
    harness.ctx.mobilePermissionModes = modes;
    const device = harness.ctx.deviceState("phone-1");
    if (previousSelection) {
      device.permissionMode = "bypassPermissions";
      await handleClientEvent(harness.ctx, {
        type: "permission.setMode",
        deviceId: "phone-1",
        sessionId: "session-1",
        mode: "default",
      });
    }
    await handleClientEvent(harness.ctx, {
      type: "session.create",
      deviceId: "phone-1",
      projectId: null,
      permissionMode: "default",
    });
    const createdId = device.sessionId!;
    expect(createdId).toStartWith("mobile-");
    expect(modes.get(createdId)).toBe("default");
    modes.replaceDesktopSnapshot([]);
    modes.replaceDesktopSnapshot([{ sessionId: createdId, mode: "bypassPermissions" }]);
    expect(modes.get(createdId)).toBe("default");
    modes.replaceDesktopSnapshot([{ sessionId: createdId, mode: "default" }]);
    modes.replaceDesktopSnapshot([{ sessionId: createdId, mode: "acceptEdits" }]);
    expect(modes.get(createdId)).toBe("acceptEdits");
  });
}

test("ambiguous Mobile admission emits chat.uncertain instead of a definite error", async () => {
  const harness = createHarness({
    requestedWorkspaceRoot: "/worktree",
    lookupSession: () => undefined,
  });
  harness.ctx.externalCommands = {
    observe: () => undefined,
    isExternal: () => true,
    prepare: async () => ({
      cwd: "/worktree",
      submit: async () => ({ ok: false, uncertain: true, message: "Admission not confirmed" }),
    }),
  } as unknown as MobileExternalRuntimeCommands;
  (harness.ctx.remote as any).sendToViewer = (_viewer: string, event: Record<string, unknown>) =>
    harness.replies.push(event);
  await handleClientEvent(harness.ctx, {
    type: "chat.send",
    deviceId: "phone-1",
    viewerId: "tab",
    sessionId: "session-1",
    text: "run once",
    clientMessageId: "stable-intent",
  });
  expect(harness.replies).toEqual([
    {
      type: "chat.uncertain",
      sessionId: "session-1",
      clientMessageId: "stable-intent",
      message: "Admission not confirmed",
    },
  ]);
  expect(harness.preparedRuns).toHaveLength(0);
});

test.each([true, false])(
  "a native Session accepts a follow-up after its first turn is saved (creation grant retained=%s)",
  async (retained) => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/worktree",
      lookupSession: () => ({
        sessionId: "session-1",
        cwd: "/primary",
        workspaceRoot: "/worktree",
        status: "confirmed",
      }),
    });
    let saved = false;
    harness.ctx.externalCommands = new MobileExternalRuntimeCommands({
      authenticated: (viewer, device) => viewer === "tab" && device === "phone-1",
      authority: async () => {
        if (!saved) throw new Error("Session is not on disk yet");
        return { stamp: "native-incarnation", cwd: "/worktree", assertCurrent() {} };
      },
      owner: () => undefined,
      control: () => ({
        epoch: 1,
        isEnabled: () => true,
        send: async () => {
          throw new Error("unexpected external send");
        },
        interrupt: async () => {
          throw new Error("unexpected external interrupt");
        },
      }),
      mirror: new ExternalRuntimeMirror(),
      startRuntime: async () => {
        throw new Error("unexpected external startup");
      },
      isExternal: () => false,
      exists: () => saved,
      attachmentPath: async (path) => path,
    });
    (harness.ctx.remote as any).sendToViewer = (_viewer: string, event: Record<string, unknown>) =>
      harness.replies.push(event);
    const event = {
      type: "chat.send" as const,
      viewerId: "tab",
      deviceId: "phone-1",
      sessionId: "session-1",
      text: "continue",
    };
    await handleClientEvent(harness.ctx, event);
    expect(harness.preparedRuns).toHaveLength(0);
    expect(harness.replies.some((item) => item.type === "error")).toBe(true);
    // Older clients could cancel the creation grant while leaving the previous chat.
    if (retained) {
      harness.ctx.externalCommands.created("tab", "phone-1", event.sessionId, {
        stamp: "new-chat",
        cwd: "/worktree",
        assertCurrent() {},
      });
    }
    // The worker acknowledges a Host-minted native first turn before writing state.json.
    harness.ctx.deviceState("phone-1").sessionId = event.sessionId;
    await handleClientEvent(harness.ctx, { ...event, text: "first", clientMessageId: "first" });
    expect(harness.replies.at(-1)).toMatchObject({
      type: "chat.accepted",
      clientMessageId: "first",
    });
    saved = true;
    if (!retained) {
      // An early lookup cannot grant commands on a later Session without a new selection.
      await handleClientEvent(harness.ctx, event);
      expect(harness.preparedRuns).toHaveLength(1);
      expect(harness.replies.at(-1)?.type).toBe("error");
      await handleClientEvent(harness.ctx, {
        type: "session.select",
        viewerId: "tab",
        deviceId: "phone-1",
        sessionId: "session-1",
      });
    }
    await handleClientEvent(harness.ctx, { ...event, clientMessageId: "second" });
    expect(harness.replies.at(-1)).toMatchObject({
      type: "chat.accepted",
      clientMessageId: "second",
    });
    expect(harness.preparedRuns.map((run) => run.task)).toEqual(["first", "continue"]);
    expect(harness.preparedRuns[1]?.cwd).toBe("/worktree");
  },
);

describe("mobile existing-session workspace authorization", () => {
  test("a reserved command uses its captured target and fences a change during preparation", async () => {
    const harness = createHarness({
      nativeProject: true,
      requestedWorkspaceRoot: "/stale-selection",
      lookupSession: () => ({
        sessionId: "session-1",
        cwd: "/primary",
        workspaceRoot: "/worktree",
        status: "confirmed",
      }),
    });
    let current = true;
    const invoke = () =>
      dispatchSessionInput(harness.ctx, {
        sessionId: "session-1",
        clientMessageId: "original",
        viewerId: "bound-tab",
        deviceId: "paired-device",
        input: { text: "continue", permissionMode: "acceptEdits" },
        selection: { fallbackCwd: () => "/stale-selection", projectId: "stale-project" },
        reserved: {
          token: "host-reservation",
          authority: {
            cwd: "/worktree",
            projectId: "actual-project",
            rootId: "actual-root",
            assertCurrent() {
              if (!current) throw new Error("Selection changed");
            },
            release() {},
          },
        },
      });
    expect(await invoke()).toMatchObject({ status: "accepted" });
    expect(harness.preparedRuns).toHaveLength(1);
    expect(harness.preparedRuns[0]).toMatchObject({
      cwd: "/worktree",
      permissionMode: "acceptEdits",
      clientMessageId: "original",
      sessionInputToken: "host-reservation",
    });
    harness.ctx.broadcastDesktopSessionSettings = () => {
      queueMicrotask(() => {
        current = false;
      });
    };
    expect(await invoke()).toMatchObject({ status: "rejected", message: "Selection changed" });
    expect(harness.metas).toHaveLength(1);
    expect(harness.preparedRuns).toHaveLength(1);
    expect(harness.replies).toEqual([]);
  });

  test("continues a worktree Session using its resolved workspace root", async () => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/worktree",
      lookupSession: () => ({
        sessionId: "session-1",
        cwd: "/primary",
        workspaceRoot: "/worktree",
        status: "confirmed",
      }),
    });

    await sendChat(harness.ctx);

    expect(harness.preparedRuns).toHaveLength(1);
    expect(harness.preparedRuns[0]?.cwd).toBe("/worktree");
    expect(harness.metas).toEqual([
      { origin: "mobile", producer: "mobile-chat", mirrorMobileChat: true },
    ]);
    expect(harness.replies.some((event) => event.type === "chat.accepted")).toBe(true);
  });

  test("refreshes one stale index entry and accepts the new worktree root", async () => {
    let refreshes = 0;
    const harness = createHarness({
      requestedWorkspaceRoot: "/worktree-new",
      lookupSession: (refresh) => {
        if (refresh) refreshes += 1;
        return {
          sessionId: "session-1",
          cwd: "/primary",
          workspaceRoot: refresh ? "/worktree-new" : "/worktree-old",
          status: "confirmed",
        };
      },
    });

    await sendChat(harness.ctx);

    expect(refreshes).toBe(1);
    expect(harness.preparedRuns[0]?.cwd).toBe("/worktree-new");
    expect(harness.replies.some((event) => event.type === "chat.accepted")).toBe(true);
  });

  test("rejects when both cached and refreshed Session roots mismatch", async () => {
    let refreshes = 0;
    const harness = createHarness({
      requestedWorkspaceRoot: "/forged",
      lookupSession: (refresh) => {
        if (refresh) refreshes += 1;
        return {
          sessionId: "session-1",
          cwd: "/primary",
          workspaceRoot: refresh ? "/worktree-disk" : "/worktree-old",
          status: "confirmed",
        };
      },
    });

    await sendChat(harness.ctx);

    expect(refreshes).toBe(1);
    expect(harness.preparedRuns).toHaveLength(0);
    expect(harness.replies).toContainEqual(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("does not match"),
      }),
    );
    expect(harness.replies.some((event) => event.type === "chat.accepted")).toBe(false);
  });
});

describe("injectAndAwaitResult timeouts", () => {
  /** A bridge whose worker never answers, so only the timeout can settle. */
  function silentBridge() {
    const injected: string[] = [];
    return {
      injected,
      bridge: {
        subscribeOutbound: () => () => undefined,
        injectWorkerMessage: (line: string) => {
          injected.push(line);
        },
      } as unknown as AgentBridge,
    };
  }

  const meta: WorkerFrameMeta = { origin: "host", producer: "test" };

  test("gives a full agent turn far longer than a control op before declaring no response", async () => {
    // agent/run drives a whole Mimi turn (delegate + describe + inference).
    // The old blanket 5s killed live turns and surfaced them to the user as
    // "worker did not respond", so it must get a turn-scale budget.
    expect(agentRunTimeoutMs("agent/run")).toBeGreaterThanOrEqual(120_000);
    // Control ops stay snappy: the phone should not spin for two minutes on a
    // bad model name.
    expect(agentRunTimeoutMs("agent/configure")).toBeLessThanOrEqual(15_000);
    expect(agentRunTimeoutMs("agent/goalExtend")).toBeLessThanOrEqual(15_000);
  });

  test("still reports a non-answering worker once its budget elapses", async () => {
    const { bridge, injected } = silentBridge();
    const result = await injectAndAwaitResult(bridge, "agent/configure", { model: "x" }, meta, 20);
    expect(result).toEqual({ ok: false, message: "worker did not respond" });
    expect(injected).toHaveLength(1);
  });

  test("Goal timeout is an unconfirmed result and never resends the mutation", async () => {
    const { bridge, injected } = silentBridge();
    const result = await injectAndAwaitResult(
      bridge,
      "agent/goalUpdate",
      { paused: false },
      meta,
      20,
    );
    expect(result).toEqual({
      ok: false,
      message: "目标操作结果未确认，主机可能仍在处理；请刷新状态后再操作。",
    });
    expect(injected).toHaveLength(1);
  });

  for (const decision of ["accept", "revoke", "replace-worker"] as const) {
    test(`ticketed Goal ${decision} is governed by the exact Worker claim`, async () => {
      const { bridge, injected } = silentBridge();
      let revoked = false;
      const result = injectAndAwaitResult(
        bridge,
        "agent/goalUpdate",
        { sessionId: "fixture", paused: false },
        meta,
        50,
        () => {
          if (revoked) throw new Error("viewer revoked");
        },
      );
      const frame = JSON.parse(injected[0]!);
      expect(frame.method).toBe("agent/admittedGoalControl");
      bindGoalControlWorker(bridge, frame, 3);
      const params = {
        ...frame.params.goalControlAdmission,
        requestId: frame.id,
        method: frame.params.goalControlMethod,
        sessionId: frame.params.sessionId,
      };
      const claim = (candidate: typeof params, generation: number) => {
        let accepted: boolean | undefined;
        expect(
          handleGoalControlClaim(
            bridge,
            {
              method: "desktop/goalControlClaim",
              id: "goal-control-claim-fixture",
              params: candidate,
            },
            generation,
            (line) => {
              accepted = JSON.parse(line).result;
            },
          ),
        ).toBe(true);
        return accepted;
      };
      revoked = decision === "revoke";
      expect(claim({ ...params, method: "agent/goalClear" }, 3)).toBe(false);
      expect(claim({ ...params, sessionId: "another" }, 3)).toBe(false);
      expect(claim(params, decision === "replace-worker" ? 4 : 3)).toBe(decision === "accept");
      expect(((await result) as { message: string }).message).toMatch(
        decision === "accept" ? /结果未确认/ : /已超时，未执行/,
      );
      expect(claim(params, 3)).toBe(false);
      expect(injected).toHaveLength(1);
    });
  }

  test("a failed worker write reports a retryable error and releases its subscription", async () => {
    let listening = false;
    const bridge = {
      subscribeOutbound: () => {
        listening = true;
        return () => {
          listening = false;
        };
      },
      injectWorkerMessage: () => {
        throw new Error("Worker disconnected");
      },
    } as unknown as AgentBridge;
    const result = await injectAndAwaitResult(bridge, "agent/approve", {}, meta);
    expect(result).toEqual({ ok: false, message: "Worker disconnected" });
    expect(listening).toBe(false);
  });
});

describe("mobile question answer acknowledgment", () => {
  test("expired, already-resolved and mismatched worker routes never reach the worker", async () => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    for (const [requestId, expiresAt] of [
      ["expired", Date.now() - 1],
      ["live", Date.now() + 600_000],
    ] as const)
      harness.pendingApprovals.observeOutboundLine(
        JSON.stringify({
          method: "agent/approvalRequest",
          params: {
            sessionId: "session-1",
            requestId,
            connectionId: "worker",
            generation: 2,
            expiresAt,
            request: { toolName: "__ask_user__", args: { question: "Pick one" } },
          },
        }),
      );
    for (const route of [
      { approvalId: "expired" },
      { approvalId: "missing" },
      { approvalId: "live", connectionId: "wrong-worker", generation: 2 },
      { approvalId: "live", connectionId: "worker", generation: 1 },
      { approvalId: "live", sessionId: "another-session" },
    ])
      await handleClientEvent(harness.ctx, {
        type: "approval.respond",
        deviceId: "phone-1",
        sessionId: "session-1",
        ...route,
        decision: "approve",
        answer: "允许本次",
      });
    expect(harness.metas).toEqual([]);
    expect(harness.replies).toHaveLength(5);
    expect(harness.replies.every((event) => event.type === "error")).toBe(true);
    expect(harness.pendingApprovals.find("session-1", "live")).toBeDefined();
  });

  for (const success of [true, false]) {
    test(`only resolves an answer after worker acceptance (success: ${success})`, async () => {
      const harness = createHarness({
        requestedWorkspaceRoot: "/primary",
        lookupSession: () => undefined,
      });
      const outbound = new Set<OutboundListener>();
      const requests: Array<{ id: string; params: Record<string, unknown> }> = [];
      const resolved: Record<string, unknown>[] = [];
      harness.pendingApprovals.observeOutboundLine(
        JSON.stringify({
          method: "agent/approvalRequest",
          params: {
            sessionId: "session-1",
            requestId: "async-question",
            connectionId: "worker",
            generation: 2,
            expiresAt: Date.now() + 600_000,
            request: { toolName: "__ask_user__", args: { question: "Pick one" } },
          },
        }),
      );
      harness.ctx.broadcastApprovalResolved = (value) => {
        resolved.push(value);
      };
      harness.ctx.getBridge = () =>
        ({
          getLastRunContext: () => ({}),
          subscribeOutbound: (listener: OutboundListener) => {
            outbound.add(listener);
            return () => {
              outbound.delete(listener);
            };
          },
          injectWorkerMessage: (line: string) => {
            requests.push(JSON.parse(line));
          },
        }) as unknown as AgentBridge;
      const submitted = handleClientEvent(harness.ctx, {
        type: "approval.respond",
        deviceId: "phone-1",
        sessionId: "session-1",
        approvalId: "async-question",
        decision: "approve",
        answer: "Read only",
      });
      await Promise.resolve(); // the pending decision is read from its Host owner
      expect(requests).toHaveLength(1);
      expect(resolved).toEqual([]);
      expect(requests[0]?.params).toEqual({
        sessionId: "session-1",
        requestId: "async-question",
        connectionId: "worker",
        generation: 2,
        decidedOn: "mobile",
        decision: { approved: true, answer: "Read only" },
      });
      const response = {
        id: requests[0]!.id,
        ...(success ? { result: {} } : { error: { code: -32602, message: "Question expired" } }),
      };
      for (const listener of outbound) listener(JSON.stringify(response));
      await submitted;
      expect(resolved).toEqual(
        success
          ? [
              {
                requestId: "async-question",
                sessionId: "session-1",
                connectionId: "worker",
                generation: 2,
                approved: true,
                answer: "Read only",
              },
            ]
          : [],
      );
      expect(harness.replies).toEqual(
        success
          ? []
          : [
              {
                type: "error",
                approvalId: "async-question",
                message: "Question expired",
              },
            ],
      );
      expect(outbound.size).toBe(0);
    });
  }

  test("a request the worker no longer holds is cleared everywhere instead of staying stuck", async () => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    const outbound = new Set<OutboundListener>();
    const requests: Array<{ id: string }> = [];
    const resolved: Record<string, unknown>[] = [];
    harness.pendingApprovals.observeOutboundLine(
      JSON.stringify({
        method: "agent/approvalRequest",
        params: {
          sessionId: "session-1",
          requestId: "gone",
          connectionId: "worker",
          generation: 2,
          request: { toolName: "Bash", args: { command: "ls" } },
        },
      }),
    );
    harness.ctx.broadcastApprovalResolved = (value) => {
      resolved.push(value);
    };
    harness.ctx.getBridge = () =>
      ({
        getLastRunContext: () => ({}),
        subscribeOutbound: (listener: OutboundListener) => {
          outbound.add(listener);
          return () => {
            outbound.delete(listener);
          };
        },
        injectWorkerMessage: (line: string) => {
          requests.push(JSON.parse(line));
        },
      }) as unknown as AgentBridge;
    const submitted = handleClientEvent(harness.ctx, {
      type: "approval.respond",
      deviceId: "phone-1",
      sessionId: "session-1",
      approvalId: "gone",
      decision: "approve",
    });
    await Promise.resolve(); // the pending decision is read from its Host owner
    const error = {
      code: -32602,
      message: "No pending approval",
      data: { failure: "not_pending" },
    };
    for (const listener of outbound) listener(JSON.stringify({ id: requests[0]!.id, error }));
    await submitted;
    expect(resolved).toEqual([
      { sessionId: "session-1", requestId: "gone", connectionId: "worker", generation: 2 },
    ]);
    expect(harness.replies).toEqual([
      {
        type: "error",
        approvalId: "gone",
        message:
          "This confirmation has expired, was already handled, or belongs to another session.",
      },
    ]);
  });
});

describe("a phone's decision in the approval log", () => {
  async function decide(options: {
    event: Record<string, unknown>;
    response: Record<string, unknown>;
    log?: Partial<OrchestratorCtx["approvalLog"]>;
    /** The whole log, as a composition root builds it. */
    approvalLog?: OrchestratorCtx["approvalLog"];
  }) {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    const outbound = new Set<OutboundListener>();
    const requests: Array<{ id: string }> = [];
    const resolved: Record<string, unknown>[] = [];
    const recorded: unknown[] = [];
    const failures: unknown[] = [];
    harness.pendingApprovals.observeOutboundLine(
      JSON.stringify({
        method: "agent/approvalRequest",
        params: {
          sessionId: "session-1",
          requestId: "bash-1",
          connectionId: "worker",
          generation: 2,
          request: { toolName: "Bash", args: { command: "rm -rf build" } },
        },
      }),
    );
    harness.ctx.approvalLog = options.approvalLog ?? {
      record: (decision) => recorded.push(decision),
      deviceName: (id) => (id === "phone-1" ? "Test iPhone" : undefined),
      failed: (error) => failures.push(error),
      ...options.log,
    };
    harness.ctx.broadcastApprovalResolved = (value) => {
      resolved.push(value);
    };
    harness.ctx.getBridge = () =>
      ({
        getLastRunContext: () => ({}),
        subscribeOutbound: (listener: OutboundListener) => {
          outbound.add(listener);
          return () => {
            outbound.delete(listener);
          };
        },
        injectWorkerMessage: (line: string) => {
          requests.push(JSON.parse(line));
        },
      }) as unknown as AgentBridge;
    const submitted = handleClientEvent(harness.ctx, {
      type: "approval.respond",
      deviceId: "phone-1",
      sessionId: "session-1",
      approvalId: "bash-1",
      decidedOn: "desktop",
      ...options.event,
    } as Parameters<typeof handleClientEvent>[1]);
    await Promise.resolve(); // the pending decision is read from its Host owner
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ params: { decidedOn: "mobile" } });
    expect(recorded).toEqual([]); // nothing is kept before the kernel answers
    const before = Date.now();
    for (const listener of outbound)
      listener(JSON.stringify({ id: requests[0]!.id, ...options.response }));
    await submitted;
    // Recorded after delivery; a rejected record reports later still.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { recorded, failures, resolved, replies: harness.replies, before, after: Date.now() };
  }
  const accepted = { result: { ok: true } };

  test("as the gateway wires it, an accepted decision is one Host call naming the phone", async () => {
    const calls: unknown[] = [];
    const { resolved, replies } = await decide({
      event: { decision: "approve" },
      response: accepted,
      approvalLog: phoneApprovalLog({
        callBusiness: async (method, input) => void calls.push([method, input]),
        devices: { listDevices: () => [{ id: "phone-1", name: "Test iPhone" }] },
        failed: (error) => {
          throw error;
        },
      }),
    });
    expect(calls).toEqual([
      [
        "approvalLog/recordDecision",
        {
          sessionId: "session-1",
          requestId: "bash-1",
          decision: { approved: true },
          via: { kind: "phone", device: "Test iPhone" },
          at: expect.any(Number),
        },
      ],
    ]);
    expect(resolved).toHaveLength(1);
    expect(replies).toEqual([]);
  });

  test("is kept once the kernel accepts it, naming the phone", async () => {
    const { recorded, failures, resolved, replies, before, after } = await decide({
      event: { decision: "approve", scope: "session", pathScope: "dir" },
      response: accepted,
    });
    expect(recorded).toEqual([
      {
        sessionId: "session-1",
        requestId: "bash-1",
        decision: { approved: true, always: true, scope: "session", pathScope: "dir" },
        via: { kind: "phone", device: "Test iPhone" },
        at: expect.any(Number),
      },
    ]);
    const { at } = recorded[0] as { at: number };
    expect(at >= before && at <= after).toBe(true);
    expect(failures).toEqual([]);
    expect(resolved).toHaveLength(1);
    expect(replies).toEqual([]);
  });

  test("a denial keeps the person's reason; a phone without a known name stays unnamed", async () => {
    const { recorded } = await decide({
      event: { decision: "reject", reason: "Not on main" },
      response: accepted,
      log: { deviceName: () => undefined },
    });
    expect(recorded).toEqual([
      {
        sessionId: "session-1",
        requestId: "bash-1",
        decision: { approved: false, reason: "Not on main" },
        via: { kind: "phone" },
        at: expect.any(Number),
      },
    ]);
  });

  test("is not kept when the kernel refuses it or no longer holds it", async () => {
    for (const error of [
      { code: -32602, message: "Question expired" },
      { code: -32602, message: "No pending approval", data: { failure: "not_pending" } },
    ]) {
      const { recorded, failures, replies } = await decide({
        event: { decision: "approve" },
        response: { error },
      });
      expect(recorded).toEqual([]);
      expect(failures).toEqual([]);
      expect(replies).toHaveLength(1);
    }
  });

  test("a phone that cannot be named is still kept, as a phone", async () => {
    const unreadable = new Error("Trusted device store is corrupt");
    const { recorded, failures, resolved } = await decide({
      event: { decision: "approve" },
      response: accepted,
      log: {
        deviceName: () => {
          throw unreadable;
        },
      },
    });
    expect(recorded).toMatchObject([{ requestId: "bash-1", via: { kind: "phone" } }]);
    expect((recorded[0] as { via: object }).via).toEqual({ kind: "phone" });
    expect(failures).toEqual([unreadable]);
    expect(resolved).toHaveLength(1);
  });

  test("a log that throws or rejects never fails the decision or keeps it from the phone", async () => {
    const broken = new Error("log unavailable");
    for (const log of [
      {
        record: () => {
          throw broken;
        },
      },
      { record: () => Promise.reject(broken) },
      {
        record: () => Promise.reject(broken),
        failed: () => {
          throw new Error("logger down");
        },
      },
    ]) {
      const { failures, resolved, replies } = await decide({
        event: { decision: "approve" },
        response: accepted,
        log,
      });
      expect(resolved).toEqual([
        {
          requestId: "bash-1",
          sessionId: "session-1",
          connectionId: "worker",
          generation: 2,
          approved: true,
        },
      ]);
      expect(replies).toEqual([]);
      if (!log.failed) expect(failures).toEqual([broken]);
    }
  });

  test("an external session's prompt is answered first; the phone is named when it is recorded", async () => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    const calls: unknown[][] = [];
    harness.ctx.externalCommands = {
      observe: () => undefined,
      isExternal: () => true,
      respondApproval: async (...args: unknown[]) => {
        calls.push(args);
        return true;
      },
    } as unknown as MobileExternalRuntimeCommands;
    let lookups = 0;
    const failures: unknown[] = [];
    const log = {
      record: () => undefined,
      deviceName: (_id: string): string | undefined => {
        lookups++;
        return "Test iPhone";
      },
      failed: (error: unknown) => void failures.push(error),
    };
    harness.ctx.approvalLog = log;
    const answer = () =>
      handleClientEvent(harness.ctx, {
        type: "approval.respond",
        deviceId: "phone-1",
        sessionId: "session-1",
        approvalId: "external-approval-1",
        decision: "approve",
        answer: "main",
      });
    await answer();
    // Only the phone's id travels with the answer; its pairing record is not read yet.
    expect(lookups).toBe(0);
    expect(calls).toEqual([
      [
        undefined,
        "phone-1",
        "session-1",
        "external-approval-1",
        { approved: true, answer: "main" },
        expect.any(Function),
      ],
    ]);
    const via = calls[0]![5] as () => unknown;
    expect(via()).toEqual({ kind: "phone", device: "Test iPhone" });
    expect(lookups).toBe(1);
    // A store it cannot read still leaves a phone, reported.
    const unreadable = new Error("Trusted device store is corrupt");
    log.deviceName = () => {
      throw unreadable;
    };
    expect(via()).toEqual({ kind: "phone" });
    expect(failures).toEqual([unreadable]);
    expect(harness.replies).toEqual([]);
  });
});

test("session creation echoes optional browser correlation while legacy clients keep the original reply", async () => {
  const harness = createHarness({
    requestedWorkspaceRoot: "/primary",
    lookupSession: () => undefined,
  });
  await handleClientEvent(harness.ctx, {
    type: "session.create",
    deviceId: "phone-1",
    cwd: "/primary",
    clientRequestId: "browser-create-1",
  });
  expect(harness.replies.find((event) => event.type === "chat.accepted")).toMatchObject({
    clientRequestId: "browser-create-1",
    cwd: "/primary",
  });
  harness.replies.length = 0;
  await handleClientEvent(harness.ctx, {
    type: "session.create",
    deviceId: "phone-1",
    cwd: "/primary",
  });
  expect(harness.replies.find((event) => event.type === "chat.accepted")).not.toHaveProperty(
    "clientRequestId",
  );
});

test("session creation validation and authority failures retain correlation and the previous device selection", async () => {
  for (const failure of ["target", "authority", "created"] as const) {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    const previous = { ...harness.ctx.deviceState("phone-1") };
    if (failure === "target") harness.ctx.validateMobileSessionCwd = async () => false;
    else {
      harness.ctx.externalCommands = {
        observe: () => undefined,
        created: () => {
          if (failure === "created") throw new Error("creation revoked");
        },
      } as unknown as MobileExternalRuntimeCommands;
      harness.ctx.newSessionAuthority = () => {
        if (failure === "authority") throw new Error("project removed");
        return {
          cwd: "/primary",
          stamp: "valid",
          projectId: undefined,
          rootId: undefined,
          assertCurrent: () => {},
        };
      };
    }
    await handleClientEvent(harness.ctx, {
      type: "session.create",
      deviceId: "phone-1",
      viewerId: "viewer-1",
      cwd: "/primary",
      clientRequestId: `failed-${failure}`,
    });
    expect(harness.replies).toHaveLength(1);
    expect(harness.replies[0]).toMatchObject({
      type: "error",
      clientRequestId: `failed-${failure}`,
    });
    expect(harness.ctx.deviceState("phone-1")).toEqual(previous);
    expect(harness.ctx.mobileSessionCwds.size).toBe(0);
  }
});

describe("mobile snapshot epoch recovery", () => {
  function snapshotHarness(legacyServer = false) {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    const store = new SessionSnapshotStore();
    store.append("session-1", { type: "session_started" });
    store.append("session-1", { type: "text_delta", delta: "new answer" });
    store.append("session-1", { type: "turn_complete" });
    const cursors: number[] = [];
    const approvalReplays: Array<[string, string | undefined]> = [];
    const bridge = {
      getLastRunContext: () => ({}),
      getSnapshot: (sessionId: string, sinceSeq: number) => {
        cursors.push(sinceSeq);
        const snapshot = store.get(sessionId, sinceSeq);
        if (!legacyServer) return snapshot;
        const { epoch: _epoch, ...legacy } = snapshot;
        return legacy;
      },
    } as unknown as AgentBridge;
    harness.ctx.getBridge = () => bridge;
    harness.ctx.replayPendingMobileApprovals = (sessionId, deviceId) => {
      approvalReplays.push([sessionId, deviceId]);
    };
    return { ...harness, store, cursors, approvalReplays };
  }

  test.each(["viewer", "owner", "selection", "bridge"] as const)(
    "withdraws an in-flight Host replay after its %s changes",
    async (reason) => {
      const h = snapshotHarness();
      const bridge = h.ctx.getBridge()!;
      const start = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let viewer = true;
      let ownerRevision = 0;
      bridge.sessionPanelOwnerRevision = () => ownerRevision;
      h.ctx.remote.hasAuthenticatedViewer = () => viewer;
      bridge.readSnapshot = async (...args) => {
        start.resolve();
        await resume.promise;
        return bridge.getSnapshot(...args);
      };
      const pending = handleClientEvent(h.ctx, {
        type: "session.sync",
        deviceId: "phone-1",
        viewerId: "tab",
        sessionId: "session-1",
      });
      await start.promise;
      if (reason === "viewer") viewer = false;
      if (reason === "owner") ownerRevision += 2;
      if (reason === "bridge") h.ctx.getBridge = () => null;
      if (reason === "selection") {
        for (const sessionId of ["other", "session-1"]) {
          await handleClientEvent(h.ctx, {
            type: "session.select",
            deviceId: "phone-1",
            sessionId,
          });
        }
        h.approvalReplays.length = 0;
      }
      resume.resolve();
      await pending;
      expect(h.replies).toEqual([]);
      expect(h.approvalReplays).toEqual([]);
    },
  );

  test("replays the new Main snapshot when a previous lifetime supplied a higher cursor", async () => {
    const harness = snapshotHarness();
    await handleClientEvent(harness.ctx, {
      type: "session.sync",
      deviceId: "phone-1",
      sessionId: "session-1",
      sinceSeq: 100,
      epoch: "previous-main-lifetime",
    });
    expect(harness.cursors).toEqual([100, 0]);
    expect(harness.replies).toEqual([
      {
        type: "session.snapshot",
        sessionId: "session-1",
        entries: harness.store.get("session-1").events,
        nextSeq: 4,
        epoch: harness.store.epoch,
      },
    ]);
    expect(harness.approvalReplays).toEqual([["session-1", "phone-1"]]);
  });

  test("keeps incremental filtering inside the same Main lifetime", async () => {
    const harness = snapshotHarness();
    await handleClientEvent(harness.ctx, {
      type: "session.sync",
      deviceId: "phone-1",
      sessionId: "session-1",
      sinceSeq: 1,
      epoch: harness.store.epoch,
    });
    expect(harness.cursors).toEqual([1]);
    expect(harness.replies[0]).toEqual({
      type: "session.snapshot",
      sessionId: "session-1",
      entries: harness.store.get("session-1", 1).events,
      nextSeq: 4,
      epoch: harness.store.epoch,
    });
  });

  test("accepts a legacy client cursor and advertises the current epoch", async () => {
    const harness = snapshotHarness();
    await handleClientEvent(harness.ctx, {
      type: "session.sync",
      deviceId: "phone-1",
      sessionId: "session-1",
      sinceSeq: 1,
    });
    expect(harness.cursors).toEqual([1]);
    expect(harness.replies[0]).toMatchObject({
      entries: harness.store.get("session-1", 1).events,
      epoch: harness.store.epoch,
    });
  });

  test("does not infer an epoch mismatch when a legacy snapshot has no epoch", async () => {
    const harness = snapshotHarness(true);
    await handleClientEvent(harness.ctx, {
      type: "session.sync",
      deviceId: "phone-1",
      sessionId: "session-1",
      sinceSeq: 1,
      epoch: "known-client-lifetime",
    });
    expect(harness.cursors).toEqual([1]);
    expect(harness.replies[0]).toEqual({
      type: "session.snapshot",
      sessionId: "session-1",
      entries: harness.store.get("session-1", 1).events,
      nextSeq: 4,
    });
  });

  test("returns the new epoch even when the restarted Main has no session events yet", async () => {
    const harness = snapshotHarness();
    await handleClientEvent(harness.ctx, {
      type: "session.sync",
      deviceId: "phone-1",
      sessionId: "empty-session",
      sinceSeq: 100,
      epoch: "previous-main-lifetime",
    });
    expect(harness.replies[0]).toEqual({
      type: "session.snapshot",
      sessionId: "empty-session",
      entries: [],
      nextSeq: 1,
      epoch: harness.store.epoch,
    });
  });
});

test("legacy base dispatch awaits the selected recovery host without entering worker command routing", async () => {
  const { ctx, metas } = createHarness({
    requestedWorkspaceRoot: "/fixture",
    lookupSession: () => undefined,
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: unknown[] = [];
  ctx.outputRecovery = {
    handle: async (event: unknown) => {
      seen.push(event);
      await pending;
      return false;
    },
  } as any;
  let finished = false;
  const work = handleClientEvent(ctx, {
    type: "session.legacyBase",
    sessionId: "s",
    recoveryId: "r",
    requestId: "p",
    throughEventId: "base",
    deviceId: "phone",
    viewerId: "tab",
  } as any).then(() => {
    finished = true;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  expect(seen).toHaveLength(1);
  release();
  await work;
  expect(metas).toEqual([]);
});

test("explicit external model routes through external submit and advertises recovery without native dispatch", async () => {
  const harness = createHarness({
    requestedWorkspaceRoot: "/worktree",
    lookupSession: () => undefined,
  });
  const prepared: unknown[] = [];
  harness.ctx.externalCommands = {
    observe: () => undefined,
    isExternal: () => false,
    prepare: async (...args: unknown[]) => {
      prepared.push(args);
      return { cwd: "/worktree", modelKey: "codex/test", submit: async () => ({ ok: true }) };
    },
  } as unknown as MobileExternalRuntimeCommands;
  (harness.ctx.remote as any).sendToViewer = (_viewer: string, event: Record<string, unknown>) =>
    harness.replies.push(event);
  await handleClientEvent(harness.ctx, {
    type: "chat.send",
    viewerId: "tab",
    deviceId: "phone-1",
    sessionId: "session-1",
    text: "continue",
    clientMessageId: "runtime-input",
    modelKey: "codex/test",
  });
  expect(prepared).toHaveLength(1);
  expect(harness.preparedRuns).toHaveLength(0);
  expect(harness.replies.find((event) => event.type === "chat.accepted")).toMatchObject({
    modelKey: "codex/test",
    clientMessageId: "runtime-input",
  });
});

test("legacy model.set never configures the worker's global default model", async () => {
  for (const model of ["claude-code/sonnet", "native-text"]) {
    const harness = createHarness({
      requestedWorkspaceRoot: "/worktree",
      lookupSession: () => undefined,
    });
    await handleClientEvent(harness.ctx, { type: "model.set", deviceId: "phone-1", model });
    // No agent/configure frame reaches the worker, and no model.current broadcast.
    expect(harness.metas).toHaveLength(0);
    expect(harness.replies).toHaveLength(1);
    expect(harness.replies[0]?.type).toBe("error");
  }
});

test("Mimi's Session is display-only: the phone cannot run, stop or reconfigure it", async () => {
  const harness = createHarness({
    requestedWorkspaceRoot: "/worktree",
    lookupSession: () => undefined,
  });
  harness.ctx.isMimiSession = (id) => id === "pet-mimi";
  const events = [
    { type: "chat.send", sessionId: "pet-mimi", text: "hi", clientMessageId: "c1" },
    { type: "run.stop", sessionId: "pet-mimi" },
    { type: "permission.setMode", sessionId: "pet-mimi", mode: "bypassPermissions" },
  ] as const;
  for (const event of events)
    await handleClientEvent(harness.ctx, { ...event, deviceId: "phone-1" });
  expect(harness.metas).toHaveLength(0);
  expect(harness.preparedRuns).toHaveLength(0);
  expect(harness.ctx.mobilePermissionModes.size).toBe(0);
  expect(harness.replies.map((reply) => reply.type)).toEqual(["error", "error", "error"]);
  expect(harness.replies[0]).toMatchObject({ clientMessageId: "c1" });

  // A selected Mimi Session is also not an implicit target.
  harness.ctx.deviceState("phone-1").selectedSessionId = "pet-mimi";
  await handleClientEvent(harness.ctx, { type: "chat.send", deviceId: "phone-1", text: "hi" });
  expect(harness.metas).toHaveLength(0);
  expect(harness.replies).toHaveLength(4);
});

test("external model discovery answers failure with an empty bounded response", async () => {
  const harness = createHarness({
    requestedWorkspaceRoot: "/worktree",
    lookupSession: () => undefined,
  });
  (harness.ctx.remote as any).hasAuthenticatedViewer = () => true;
  (harness.ctx.remote as any).sendToViewer = (_viewer: string, event: Record<string, unknown>) =>
    harness.replies.push(event);
  harness.ctx.externalRuntimeModels = async () => {
    throw new Error("unavailable");
  };
  await handleClientEvent(harness.ctx, {
    type: "runtime.models",
    viewerId: "tab",
    deviceId: "phone-1",
  });
  expect(harness.replies).toHaveLength(1);
  expect(harness.replies[0]).toMatchObject({ type: "runtime.models.ok", models: [] });
});

test("phone cannot inject configured model proof, endpoint or credentials into Worker params", async () => {
  const h = nativeModelHarness();
  await handleClientEvent(h.ctx, {
    ...h.event,
    configuredModel: { id: "forged", expectedFingerprint: "0".repeat(64) },
    model: "forged",
    apiKey: "owned-forgery",
  } as typeof h.event);
  expect(h.preparedRuns).toHaveLength(1);
  expect(h.preparedRuns[0]?.configuredModel).toMatchObject({ id: "native-text" });
  expect(h.preparedRuns[0]?.configuredModel).not.toEqual({
    id: "forged",
    expectedFingerprint: "0".repeat(64),
  });
  expect(h.preparedRuns[0]?.model).toBeUndefined();
  expect(h.preparedRuns[0]?.apiKey).toBeUndefined();
});

test("native admission stays exclusive through the asynchronous Worker acceptance boundary", async () => {
  const h = nativeModelHarness();
  h.config.settings.modelConnections!.push({
    ...h.config.settings.modelConnections![0]!,
    id: "native-other",
  });
  const bridge = h.ctx.getBridge()!;
  const subscribe = bridge.subscribeOutbound.bind(bridge);
  let release: (() => void) | undefined;
  bridge.subscribeOutbound = ((listener: OutboundListener) =>
    subscribe((line: string) => {
      if (JSON.parse(line).method === "agent/runAccepted" && !release)
        release = () => listener(line);
      else listener(line);
    })) as typeof bridge.subscribeOutbound;
  const first = handleClientEvent(h.ctx, h.event);
  for (let i = 0; i < 50 && !release; i++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(release).toBeDefined();
  const second = {
    ...h.event,
    clientMessageId: "second-input",
    nativeConnectionId: "native-other",
  };
  await handleClientEvent(h.ctx, second);
  expect(h.preparedRuns).toHaveLength(1);
  expect(h.replies.at(-1)).toMatchObject({ type: "error", clientMessageId: "second-input" });
  release!();
  await first;
  await handleClientEvent(h.ctx, second);
  expect(h.preparedRuns).toHaveLength(2);
  expect(h.preparedRuns.map((item) => (item.configuredModel as { id: string }).id)).toEqual([
    "native-text",
    "native-other",
  ]);
});

for (const [stoppedSession, source] of [
  ["session-1", "phone"],
  ["other-session", "phone"],
  ["session-1", "desktop"],
  ["other-session", "desktop"],
] as const)
  test(`${source} Stop for ${stoppedSession} fences only its in-flight workspace preparation`, async () => {
    const h = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => ({
        sessionId: "session-1",
        cwd: "/primary",
        workspaceRoot: "/primary",
        status: "confirmed",
      }),
    });
    let release!: (cwd: string) => void;
    let reached!: () => void;
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    h.ctx.resolveSessionWorkspaceRoot = () => {
      reached();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    // Main wires every Stop source (Desktop, task inbox, external interrupt) to the fence.
    const unfence = fenceMobileRunAdmissionsOnStop(h.ctx.remote);
    const submitted = sendChat(h.ctx);
    await entered;
    // Production creates a fresh context view for each event; the Host object is shared.
    if (source === "phone")
      await handleClientEvent(
        { ...h.ctx },
        { type: "run.stop", deviceId: "phone-1", sessionId: stoppedSession },
      );
    else notifyRunStopRequested(stoppedSession);
    release("/primary");
    await submitted;
    expect(h.metas.filter((meta) => meta.producer === "mobile-chat")).toHaveLength(
      stoppedSession === "session-1" ? 0 : 1,
    );
    expect(h.replies.some((event) => event.type === "chat.accepted")).toBe(
      stoppedSession !== "session-1",
    );
    if (stoppedSession === "session-1") {
      expect(h.replies.at(-1)?.message).toContain("已被停止");
      h.ctx.resolveSessionWorkspaceRoot = async () => "/primary";
      await sendChat(h.ctx);
      expect(h.metas.filter((meta) => meta.producer === "mobile-chat")).toHaveLength(1);
      expect(h.replies.at(-1)?.type).toBe("chat.accepted");
    }
    unfence();
  });

describe("mobile keep-waiting on a model question", () => {
  for (const success of [true, false]) {
    test(`relays the worker route and reports a refusal (success: ${success})`, async () => {
      const harness = createHarness({
        requestedWorkspaceRoot: "/primary",
        lookupSession: () => undefined,
      });
      const outbound = new Set<OutboundListener>();
      const requests: Array<{ id: string; method: string; params: Record<string, unknown> }> = [];
      harness.pendingApprovals.observeOutboundLine(
        JSON.stringify({
          method: "agent/approvalRequest",
          params: {
            sessionId: "session-1",
            requestId: "model-question",
            connectionId: "worker",
            generation: 2,
            expiresAt: Date.now() + 120_000,
            request: {
              toolName: "__ask_user__",
              args: { question: "Pick one", skippable: true, keepWaitable: true },
            },
          },
        }),
      );
      harness.ctx.getBridge = () =>
        ({
          getLastRunContext: () => ({}),
          subscribeOutbound: (listener: OutboundListener) => {
            outbound.add(listener);
            return () => {
              outbound.delete(listener);
            };
          },
          injectWorkerMessage: (line: string) => {
            requests.push(JSON.parse(line));
          },
        }) as unknown as AgentBridge;
      const submitted = handleClientEvent(harness.ctx, {
        type: "approval.keepWaiting",
        deviceId: "phone-1",
        sessionId: "session-1",
        approvalId: "model-question",
        // A phone-supplied route never overrides the worker's.
        connectionId: "worker",
        generation: 2,
      });
      await Promise.resolve(); // the pending decision is read from its Host owner
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe("agent/approvalKeepWaiting");
      expect(requests[0]!.params).toEqual({
        sessionId: "session-1",
        requestId: "model-question",
        connectionId: "worker",
        generation: 2,
      });
      for (const listener of outbound)
        listener(
          JSON.stringify({
            id: requests[0]!.id,
            ...(success
              ? { result: { ok: true } }
              : { error: { code: -32602, message: "closed" } }),
          }),
        );
      await submitted;
      expect(harness.replies).toEqual(
        success
          ? []
          : [{ type: "error", keepWaitingApprovalId: "model-question", message: "closed" }],
      );
    });
  }

  test("an unknown or mismatched question never reaches the worker", async () => {
    const harness = createHarness({
      requestedWorkspaceRoot: "/primary",
      lookupSession: () => undefined,
    });
    await handleClientEvent(harness.ctx, {
      type: "approval.keepWaiting",
      deviceId: "phone-1",
      sessionId: "session-1",
      approvalId: "missing",
    });
    expect(harness.metas).toEqual([]);
    expect(harness.replies).toEqual([
      {
        type: "error",
        keepWaitingApprovalId: "missing",
        message: "This question has closed, was already handled, or cannot be kept open.",
      },
    ]);
  });
});

test("versioned Goal commands reject lost native authority before worker or disk dispatch", async () => {
  let injections = 0;
  const replies: any[] = [];
  const ctx = {
    getBridge: () => ({
      getLastRunContext: () => ({}),
      injectWorkerMessage() {
        injections++;
      },
      subscribeOutbound: () => () => {},
    }),
    deviceState: () => ({ selectedSessionId: "native" }),
    externalCommands: {
      observe() {},
      isExternal: () => false,
      authorizeNative: async () => ({
        assertCurrent() {
          throw new Error("owner changed");
        },
      }),
    },
    remote: { sendToDevice: (_id, reply) => replies.push(reply) },
  } as unknown as OrchestratorCtx;
  for (const type of ["goal.get", "goal.update", "goal.clear", "goal.extend"] as const) {
    await handleClientEvent(ctx, {
      type,
      deviceId: "device",
      viewerId: "viewer",
      sessionId: "native",
      requestId: type,
      paused: false,
      expectedGoalId: "goal",
      expectedRevision: 1,
      addTurns: 100,
    } as any);
  }
  expect(injections).toBe(0);
  expect(replies.map((reply) => [reply.requestId, reply.ok, reply.message])).toEqual([
    ["goal.get", false, "owner changed"],
    ["goal.update", false, "owner changed"],
    ["goal.clear", false, "owner changed"],
    ["goal.extend", false, "owner changed"],
  ]);
});

test("a refused versioned clear reports a correlated refresh error", async () => {
  const replies: any[] = [];
  let listener: ((line: string) => void) | undefined;
  const ctx = {
    getBridge: () => ({
      getLastRunContext: () => ({}),
      subscribeOutbound: (tap: (line: string) => void) => {
        listener = tap;
        return () => {
          listener = undefined;
        };
      },
      injectWorkerMessage(line: string) {
        const request = JSON.parse(line);
        expect(request.method).toBe("agent/admittedGoalControl");
        expect(request.params.goalControlMethod).toBe("agent/goalDelete");
        listener?.(JSON.stringify({ id: request.id, result: { ok: true, deleted: false } }));
      },
    }),
    deviceState: () => ({ selectedSessionId: "native" }),
    externalCommands: {
      observe() {},
      isExternal: () => false,
      authorizeNative: async () => ({ assertCurrent() {} }),
    },
    remote: { sendToDevice: (_id: string, reply: unknown) => replies.push(reply) },
  } as unknown as OrchestratorCtx;
  await handleClientEvent(ctx, {
    type: "goal.clear",
    deviceId: "device",
    viewerId: "viewer",
    sessionId: "native",
    requestId: "stale-clear",
    expectedGoalId: "previous",
    expectedRevision: 7,
  });
  expect(replies).toEqual([
    {
      type: "goal.cleared",
      sessionId: "native",
      requestId: "stale-clear",
      ok: false,
      message: "Goal changed; refresh and retry",
    },
  ]);
  expect(listener).toBeUndefined();
});

describe("remote subagent reads", () => {
  // top → child → grandchild; "other" has no readable top-level Session.
  const parents: Record<string, string | undefined> = {
    top: undefined,
    child: "top",
    grandchild: "child",
    orphan: "hidden",
    hidden: undefined,
  };
  function subagentHarness() {
    const authorized: string[] = [];
    const listed: Array<[string, string | undefined, number]> = [];
    const viewer: unknown[] = [];
    const deps = {
      authorizeSession: async (sessionId: string) => {
        authorized.push(sessionId);
        if (sessionId === "hidden") throw new Error("Session recovery unavailable");
      },
      parentOf: (sessionId: string) => (sessionId in parents ? parents[sessionId] : null),
      listChildren: async (parentSessionId: string, cursor: string | undefined, limit: number) => {
        listed.push([parentSessionId, cursor, limit]);
        return {
          sessions: [
            ...Array.from({ length: 150 }, (_, n) => ({
              engineSessionId: `c${n}`,
              title: `Child ${n}`,
              parentSessionId,
              status: n === 0 ? ("active" as const) : ("completed" as const),
              updatedAt: n,
            })),
            { engineSessionId: "stray", title: "Stray", parentSessionId: "elsewhere" },
          ] as never[],
          nextCursor: "page-2",
        };
      },
      readTranscript: async (sessionId: string) => [{ type: "text_delta", text: sessionId }],
    };
    const ctx = {
      subagents: deps,
      remote: {
        sendToViewer: (_viewerId: string, event: unknown) => viewer.push(event),
        sendToDevice: () => undefined,
        broadcast: () => undefined,
      },
    } as unknown as OrchestratorCtx;
    const send = (event: Record<string, unknown>) =>
      handleClientEvent(ctx, { ...event, deviceId: "phone", viewerId: "tab" } as never);
    return { authorized, listed, viewer, send, deps };
  }

  test("only a live inspection grants an attempt, and guidance uses that exact receipt", async () => {
    const h = subagentHarness();
    const calls: unknown[] = [];
    const control = { attempt: "one-use", canGuide: true };
    Object.assign(h.deps, {
      async control(root: string, parent: string, child: string, action: { action: string }) {
        calls.push([root, parent, child, action]);
        if (calls.length === 1) return { control };
        if (action.action === "guide") return { status: "queued" };
        throw new Error("worker exited");
      },
    });
    const target = { parentSessionId: "child", sessionId: "grandchild" };
    const detail = { ...target, type: "session.subagentTranscript", requestId: "read" };
    await h.send(detail);
    expect(h.viewer[0]).toMatchObject({ control });
    const guide = { action: "guide", attempt: control.attempt, prompt: "check the tests" };
    await h.send({ ...target, ...guide, type: "session.subagentControl", requestId: "cmd" });
    expect(h.viewer[1]).toMatchObject({ status: "queued" });
    await h.send({ ...detail, requestId: "refresh" });
    expect(h.viewer[2]).not.toHaveProperty("control");
    expect(h.viewer[2]).toMatchObject({ events: [{ type: "text_delta", text: "grandchild" }] });
    expect(calls).toEqual([
      ["top", "child", "grandchild", { action: "inspect" }],
      ["top", "child", "grandchild", guide],
      ["top", "child", "grandchild", { action: "inspect" }],
    ]);
  });

  test("commands recheck direct ancestry after asynchronous authority validation", async () => {
    const h = subagentHarness();
    let calls = 0;
    const control = async () => {
      calls++;
      return { status: "stopping" as const };
    };
    Object.assign(h.deps, { control });
    const event = {
      type: "session.subagentControl",
      requestId: "cmd",
      action: "stop",
      parentSessionId: "child",
      sessionId: "grandchild",
      attempt: "fixture",
    };
    await h.send(event);
    expect(h.authorized).toEqual(["top"]);
    expect(h.viewer[0]).toMatchObject({ status: "stopping" });
    await h.send({ ...event, parentSessionId: "top" });
    expect(h.viewer[1]).toMatchObject({ status: "stale" });
    let moved = false;
    const original = h.deps.parentOf;
    h.deps.authorizeSession = async () => {
      moved = true;
    };
    h.deps.parentOf = (id) => (moved && id === "grandchild" ? "other" : original(id));
    await h.send(event);
    expect(h.viewer[2]).toMatchObject({ status: "stale" });
    expect(calls).toBe(1);
  });

  test("a lost workspace during a child read drops both the page and live controls", async () => {
    const h = subagentHarness();
    let current = true;
    Object.assign(h.deps, {
      authorizeSession: async () => ({
        assertCurrent() {
          if (!current) throw new Error("workspace changed");
        },
      }),
      control: async () => ({ control: { attempt: "old", canGuide: true } }),
      readTranscript: async () => {
        current = false;
        return [{ type: "text_delta", text: "old transcript" }];
      },
    });
    const list = h.deps.listChildren;
    h.deps.listChildren = async (...args) => {
      const result = await list(...args);
      current = false;
      return result;
    };
    await h.send({ type: "session.subagents", requestId: "list", sessionId: "top" });
    current = true;
    await h.send({
      type: "session.subagentTranscript",
      requestId: "detail",
      parentSessionId: "top",
      sessionId: "child",
    });
    expect(h.viewer).toMatchObject([
      { agents: [], error: expect.any(String) },
      { events: [], error: expect.any(String) },
    ]);
    expect(h.viewer[1]).not.toHaveProperty("control");
  });

  test("lists only direct children of a readable Session, one bounded page", async () => {
    const h = subagentHarness();
    await h.send({ type: "session.subagents", requestId: "r1", sessionId: "top" });
    expect(h.authorized).toEqual(["top"]);
    expect(h.listed).toEqual([["top", undefined, 100]]);
    const reply = h.viewer[0] as { agents: Array<{ sessionId: string }>; nextCursor?: string };
    expect(reply).toMatchObject({
      type: "session.subagents.ok",
      requestId: "r1",
      sessionId: "top",
    });
    expect(reply.agents).toHaveLength(100);
    expect(reply.agents[0]).toEqual({
      sessionId: "c0",
      title: "Child 0",
      status: "active",
      updatedAt: 0,
    });
    expect(reply.agents.some((agent) => agent.sessionId === "stray")).toBe(false);
    expect(reply.nextCursor).toBe("page-2");
  });

  test("nested children are authorized through their top-level Session", async () => {
    const h = subagentHarness();
    await h.send({
      type: "session.subagentTranscript",
      requestId: "t1",
      parentSessionId: "child",
      sessionId: "grandchild",
    });
    expect(h.authorized).toEqual(["top"]);
    expect(h.viewer[0]).toEqual({
      type: "session.subagentTranscript.ok",
      requestId: "t1",
      parentSessionId: "child",
      sessionId: "grandchild",
      events: [{ type: "text_delta", text: "grandchild" }],
    });
  });

  test("refuses children of a Session the device cannot read, and non-children", async () => {
    const h = subagentHarness();
    await h.send({ type: "session.subagents", requestId: "r2", sessionId: "orphan" });
    expect(h.listed).toEqual([]);
    expect(h.viewer[0]).toMatchObject({ type: "session.subagents.ok", agents: [] });
    expect(String((h.viewer[0] as { error?: string }).error)).toContain(
      "Session recovery unavailable",
    );
    // A Session that is not this parent's child is never read.
    await h.send({
      type: "session.subagentTranscript",
      requestId: "t2",
      parentSessionId: "top",
      sessionId: "grandchild",
    });
    expect(h.viewer[1]).toMatchObject({ events: [], requestId: "t2" });
    expect(String((h.viewer[1] as { error?: string }).error)).toContain("not a subagent");
    // Unknown Sessions and invalid ids are refused before any read.
    await h.send({ type: "session.subagents", requestId: "r3", sessionId: "missing" });
    await h.send({ type: "session.subagents", requestId: "r4", sessionId: "../top" });
    expect(h.viewer.slice(2).map((reply) => (reply as { error?: string }).error)).toEqual([
      expect.stringContaining("Session not found"),
      expect.any(String),
    ]);
    expect(h.listed).toEqual([]);
  });
});

test("a paired cold Goal read rechecks the original viewer before delivering its objective", async () => {
  const replies: unknown[] = [];
  const deferred = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  let online = true;
  const ctx = {
    getBridge: () => ({ hasLiveWorker: () => false, getLastRunContext: () => ({}) }),
    deviceState: () => ({ selectedSessionId: "native" }),
    externalCommands: {
      observe() {},
      isExternal: () => false,
      authorizeNative: async () => ({
        assertCurrent() {
          if (!online) throw Error("Viewer left");
        },
      }),
    },
    async readColdGoal() {
      began.resolve();
      await deferred.promise;
      return {
        external: false,
        goal: {
          goal: "private synthetic objective",
          goalId: "fixture",
          revision: 3,
          paused: false,
        },
      };
    },
    remote: { sendToDevice: (_id: string, reply: unknown) => replies.push(reply) },
  } as unknown as OrchestratorCtx;
  const reading = handleClientEvent(ctx, {
    type: "goal.get",
    sessionId: "native",
    deviceId: "phone",
    viewerId: "tab",
    requestId: "read",
  });
  await began.promise;
  online = false;
  deferred.resolve();
  await reading;
  expect(replies).toEqual([
    {
      type: "goal.state",
      sessionId: "native",
      requestId: "read",
      ok: false,
      message: "Viewer left",
    },
  ]);
});

test("native model catalogs only read the selected Session's configuration", async () => {
  const h = nativeModelHarness();
  let authorized = true;
  h.ctx.remote.hasAuthenticatedViewer = () => true;
  h.ctx.remote.sendToViewer = (_viewer, reply) => {
    h.replies.push(reply);
  };
  h.ctx.externalCommands!.authorizeNative = async (viewer, device, sessionId) => {
    expect([viewer, device, sessionId]).toEqual(["tab", "phone-1", "session-1"]);
    if (!authorized) throw new Error("retired viewer");
    return h.authority;
  };
  const event = {
    type: "runtime.models" as const,
    requestId: "list-1",
    viewerId: "tab",
    deviceId: "phone-1",
    sessionId: "session-1",
  };
  const reads: string[] = [];
  const read = (_id: string, cwd: string) => {
    reads.push(cwd);
    return h.config;
  };
  await answerMobileModelCatalog(h.ctx, event, read);
  expect(h.replies).toEqual([
    {
      type: "runtime.models.ok",
      requestId: "list-1",
      models: [],
      nativeCatalog: {
        sessionId: "session-1",
        connections: [{ id: "native-text", label: "custom-owned-model" }],
      },
    },
  ]);
  authorized = false;
  await answerMobileModelCatalog(h.ctx, { ...event, requestId: "list-2" }, read);
  expect(h.replies.at(-1)).toEqual({ type: "runtime.models.ok", requestId: "list-2", models: [] });
  expect(reads).toEqual(["/worktree"]);
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitPhoneSessionInput } from "./session-v2-input.js";
import type { MobileComposerCatalog } from "@cjhyy/code-shell-core";

function composerHarness(cwd: string) {
  const h = createHarness({
    requestedWorkspaceRoot: cwd,
    lookupSession: () => ({
      sessionId: "s",
      cwd,
      workspaceRoot: cwd,
      status: "confirmed",
    }),
  });
  const viewer = { viewerId: "tab", deviceId: "phone" };
  const selected = { key: "selection", cwd, stamp: "source", assertCurrent() {} };
  const catalogs: MobileComposerCatalog[] = [];
  h.ctx.remote.hasAuthenticatedViewer = () => true;
  h.ctx.remote.sendToViewer = (_, event) => {
    if (event.type === "composer.result") catalogs.push(event.catalog);
  };
  h.ctx.externalCommands = {
    isExternal: () => false,
    observe: async () => {},
    authorizeNative: async () => selected,
    captureSelectedAuthority: () => selected,
  } as unknown as MobileExternalRuntimeCommands;
  const read = async () => {
    await handleClientEvent(h.ctx, {
      ...viewer,
      type: "composer.read",
      requestId: "read",
      target: { kind: "work", id: "s" },
    });
    return catalogs.at(-1)!;
  };
  let nextInput = 0;
  const submit = (input: Record<string, unknown>, deviceId = viewer.deviceId) => {
    const key = {
      hostId: "host",
      projectId: "session-v2:unassigned",
      sessionId: "s",
      operationId: "op" + nextInput,
      inputId: "input" + nextInput++,
    };
    let status = "missing";
    const execute = () =>
      submitPhoneSessionInput(
        {
          lookup: async () => ({
            result: {
              ...key,
              status,
              ...(status === "accepted"
                ? { turnId: "turn" }
                : status === "rejected"
                  ? { message: "denied" }
                  : {}),
            },
          }),
          reserve: async () => ({ token: "reserved" }),
          reject: async () => {
            status = "rejected";
          },
          capture: async () => ({
            cwd,
            projectId: key.projectId,
            assertCurrent() {},
            release() {},
          }),
          dispatch: async (cmd, token, authority) => {
            const result = await dispatchSessionInput(h.ctx, {
              ...viewer,
              deviceId,
              sessionId: "s",
              clientMessageId: key.inputId,
              input: cmd.input,
              selection: { fallbackCwd: () => cwd },
              reserved: { token, authority, uploadOwner: { ...key, viewerId: viewer.viewerId } },
            });
            status = result.status;
            return result;
          },
        },
        { ...viewer, deviceId, params: { ...key, channel: "mobile", input } },
        new AbortController().signal,
      );
    return execute;
  };
  return { ...h, viewer, selected, read, submit };
}

test("discovered project command executes only on explicit V2 submission with the same live authority", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "composer-")));
  try {
    const dir = join(cwd, ".code-shell", "skills", "check");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, "---\ndescription: Check locally\n---\nPrivate template $ARGUMENTS");
    const h = composerHarness(cwd);
    const catalog = await h.read();
    expect(JSON.stringify(catalog)).not.toContain("Private template");
    expect(JSON.stringify(catalog)).not.toContain(cwd);
    const item = catalog.commands!.find((c) => c.command === "/check")!;
    expect(item.description).toBe("Check locally");
    const input = { text: "/check book", command: { name: item.command, revision: item.revision } };
    const submit = h.submit(input);
    const accepted = { result: { receipt: { status: "accepted" } } };
    const rejected = { result: { receipt: { status: "rejected" } } };
    expect(await submit()).toMatchObject(accepted);
    expect(h.preparedRuns[0]).toMatchObject({
      task: "Private template book",
      displayText: input.text,
      sessionInputToken: "reserved",
    });
    expect(await h.submit(input, "other")()).toMatchObject(rejected);
    h.selected.key = "reconnected";
    expect(await h.submit(input)()).toMatchObject(rejected);
    h.selected.key = "selection";
    rmSync(file);
    expect(await h.submit(input)()).toMatchObject(rejected);
    expect(await submit()).toMatchObject(accepted);
    expect(h.preparedRuns).toHaveLength(1);
    expect(await h.submit({ text: input.text })()).toMatchObject(accepted);
    expect(h.preparedRuns.at(-1)?.task).toBe(input.text);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("work approval is one-use and rechecks authority, busy, approvals and the desktop decision", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "modes-")));
  try {
    const h = composerHarness(cwd);
    const { ctx } = h;
    let writes = 0,
      busy = false,
      pending = false,
      trusted = true;
    ctx.getBridge()!.isSessionRunning = () => busy;
    ctx.pendingApprovals.pendingSessions = () => (pending ? ["s"] : []);
    ctx.canChangeComposerMode = () => trusted;
    ctx.confirmComposerMode = async () => true;
    ctx.broadcastDesktopSessionSettings = () => {
      writes++;
    };
    const change = async (catalog: MobileComposerCatalog) =>
      handleClientEvent(ctx, {
        ...h.viewer,
        type: "composer.setMode",
        target: catalog.target,
        requestId: "change",
        revision: catalog.approval!.revision,
        mode: "bypassPermissions",
        confirmed: true,
      });
    const initial = await h.read();
    expect(initial.approval?.current).toBe("default");
    busy = true;
    await change(initial);
    expect((await h.read()).approval).toBeUndefined();
    busy = false;
    const before = await h.read();
    pending = true;
    await change(before);
    expect((await h.read()).approval).toBeUndefined();
    pending = false;
    ctx.confirmComposerMode = async () => false;
    await change(await h.read());
    ctx.confirmComposerMode = async () => {
      trusted = false;
      return true;
    };
    await change(await h.read());
    trusted = true;
    ctx.confirmComposerMode = async () => {
      h.selected.key = "replacement";
      return true;
    };
    await change(await h.read());
    expect(writes).toBe(0);
    ctx.confirmComposerMode = async () => true;
    const allowed = await h.read();
    await Promise.all([change(allowed), change(allowed)]);
    expect(writes).toBe(1);
    expect(ctx.mobilePermissionModes.get("s")).toBe("bypassPermissions");
    expect((await h.read()).approval?.current).toBe("bypassPermissions");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("receipt-aware hosts cannot raise work permissions through older send or preset frames", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mode-denied-")));
  try {
    const h = composerHarness(cwd);
    h.ctx.requireModeReceipt = true;
    await handleClientEvent(h.ctx, {
      ...h.viewer,
      type: "permission.setMode",
      mode: "bypassPermissions",
      sessionId: "s",
    });
    expect(h.ctx.mobilePermissionModes.get("s")).toBeUndefined();
    expect(await h.submit({ text: "hello", permissionMode: "acceptEdits" })()).toMatchObject({
      result: { receipt: { status: "rejected" } },
    });
    expect(h.preparedRuns).toHaveLength(0);
    expect(await h.submit({ text: "hello" })()).toMatchObject({
      result: { receipt: { status: "accepted" } },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("turn model uses workspace text catalog, rejects drift and hands separate busy runs to agent/run", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "turn-model-")));
  try {
    mkdirSync(join(cwd, ".code-shell"));
    const settings = join(cwd, ".code-shell", "settings.json");
    const save = (model: string, initial = "plain") =>
      writeFileSync(
        settings,
        JSON.stringify({
          credentials: [{ id: "stub", catalogId: "openai", apiKey: "fixture-only" }],
          modelConnections: [
            { id: "thinking", catalogId: "openai", credentialId: "stub", tag: "text", model },
            {
              id: "plain",
              catalogId: "openai",
              credentialId: "stub",
              tag: "text",
              model: "gpt-4o",
            },
            { id: "incomplete", catalogId: "openai", tag: "text", model: "gpt-5.5" },
          ],
          defaults: { text: initial },
        }),
      );
    const h = composerHarness(cwd);
    save("gpt-5.5", "incomplete");
    expect((await h.read()).models ?? []).toEqual([]);
    save("gpt-5.5");
    // Tool-bearing chat completions on this route suppress explicit effort.
    expect((await h.read()).models ?? []).toEqual([]);
    save("gpt-5.4");
    h.ctx.getBridge()!.isSessionRunning = () => true;
    const catalog = await h.read();
    expect(JSON.stringify(catalog)).not.toContain("fixture-only");
    expect(catalog.models?.map((model) => model.id)).toEqual(["thinking"]);
    const { id, revision, efforts } = catalog.models![0]!;
    expect(efforts).toEqual(["minimal", "low", "medium", "high"]);
    const run = (effort: string, device?: string) =>
      h.submit({ text: effort, turnModel: { id, revision, effort } }, device);
    const first = run("low");
    const accepted = { result: { receipt: { status: "accepted" } } };
    const rejected = { result: { receipt: { status: "rejected" } } };
    expect(await first()).toMatchObject(accepted);
    expect(await run("high")()).toMatchObject(accepted);
    expect(await run("xhigh")()).toMatchObject(rejected);
    expect(await run("low", "other")()).toMatchObject(rejected);
    save("gpt-4o");
    expect(await run("high")()).toMatchObject(rejected);
    expect(await first()).toMatchObject(accepted);
    expect((await h.read()).models ?? []).toEqual([]);
    expect(
      h.preparedRuns.map(({ turnModel, model, effort, configuredModel }) => {
        expect([model, effort, configuredModel]).toEqual([undefined, undefined, undefined]);
        return turnModel;
      }),
    ).toEqual([
      {
        id: "thinking",
        effort: "low",
        expectedFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
      {
        id: "thinking",
        effort: "high",
        expectedFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

import {
  AgentClient,
  AgentServer,
  ChatSessionManager,
  createInProcessTransport,
  Engine,
} from "@cjhyy/code-shell-core";
test("skill placeholders are literal, private and bounded, and a retired read returns no inventory", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "skill-body-")));
  try {
    const dir = join(cwd, ".code-shell", "skills", "inspect");
    mkdirSync(dir, { recursive: true });
    const skill = join(dir, "SKILL.md");
    writeFileSync(
      skill,
      "---\ndescription: local\n---\n$1 $$ ${CODESHELL_SKILL_DIR} {args} $ARGUMENTS",
    );
    const h = composerHarness(cwd);
    const item = (await h.read()).commands!.find((row) => row.command === "/inspect")!;
    const command = { name: item.command, revision: item.revision };
    const text = "/inspect cost $1";
    await h.submit({ text, command })();
    expect(h.preparedRuns[0]).toMatchObject({
      task: "$1 $$ " + dir + " cost $1 cost $1",
      displayText: text,
    });
    writeFileSync(skill, "$ARGUMENTS".repeat(1024));
    const newer = (await h.read()).commands!.find((row) => row.command === "/inspect")!;
    expect(
      await h.submit({
        text: "/inspect " + "x".repeat(1024),
        command: { name: newer.command, revision: newer.revision },
      })(),
    ).toMatchObject({ result: { receipt: { status: "rejected" } } });
    expect(h.preparedRuns).toHaveLength(1);
    let live = true;
    h.selected.assertCurrent = () => {
      if (!live) throw Error("retired");
    };
    h.ctx.pendingApprovals.pendingSessions = () => {
      live = false;
      return [];
    };
    expect((await h.read()).commands).toBeUndefined();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
import { readFileSync } from "node:fs";
import { withoutMiniDom } from "../../renderer/test-utils/renderHook";
async function phoneEffortScopedToClaim() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "turn-model-scope-")));
  const config = join(cwd, ".code-shell", "settings.json");
  const sessionId = "s";
  const state = () => JSON.parse(readFileSync(join(cwd, "sessions/s/state.json"), "utf8"));
  const calls: string[] = [];
  const gate = () => ({
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  });
  let wait: ReturnType<typeof gate> | undefined;
  let fail = false;
  mkdirSync(join(cwd, ".code-shell"));
  const save = (endpoint = "thinking", effort = "medium") =>
    writeFileSync(
      config,
      JSON.stringify({
        defaults: { text: "normal" },
        credentials: [{ id: "fixture", catalogId: "openai", apiKey: "fixture-only" }],
        modelConnections: ["normal", "thinking", "later"].map((id) => ({
          id,
          tag: "text",
          catalogId: "openai",
          credentialId: "fixture",
          model: "gpt-5.4",
          baseUrl: "http://" + (id === "thinking" ? endpoint : id) + ".invalid/v1",
          paramValues: { reasoning: effort },
        })),
      }),
    );
  save();
  const worker = (modelKey?: string) => {
    const engine = new Engine({
      cwd,
      sessionStorageDir: join(cwd, "sessions"),
      headless: true,
      llm: { provider: "openai", model: "seed", modelKey },
      settingsScope: "project",
      enabledBuiltinTools: [],
      maxTurns: 2,
      clientDefaults: {
        retryMaxAttempts: 1,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (!/^(normal|thinking|later|changed)\.invalid$/.test(url.host))
            throw Error("Unexpected test endpoint");
          const body = JSON.parse(String(init?.body));
          if (body.tools?.length)
            calls.push(url.hostname.split(".")[0] + "/" + body.reasoning_effort);
          const pending = wait;
          if (pending && body.tools?.length) {
            pending.started.resolve();
            await pending.release.promise;
          }
          if (fail) throw Error("fixture-only failure");
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"fixture response"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    });
    (engine as any).hooks.clear();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
      sessionStorageDir: join(cwd, "sessions"),
    });
    const [a, b] = createInProcessTransport();
    const server = new AgentServer({ transport: b, chatManager: manager });
    const client = new AgentClient({ transport: a });
    return {
      manager,
      client,
      close: async () => {
        client.close();
        await server.close();
        await manager.closeAllAsync();
      },
    };
  };
  let current = worker();
  const h = composerHarness(cwd);
  const phone = async (effort: string) => {
    const { id, revision } = (await h.read()).models!.find((m) => m.id === "thinking")!;
    await h.submit({ text: "phone request", turnModel: { id, effort, revision } })();
    const params = h.preparedRuns.at(-1)!;
    expect(JSON.stringify(params)).not.toContain("fixture-only");
    return params as Parameters<AgentClient["run"]>[0];
  };
  const desktop = (task: string, model?: string) =>
    current.client.run({
      sessionId,
      cwd,
      task,
      clientMessageId: task,
      model,
      projectTrusted: true,
    });
  const start = async (params: Parameters<AgentClient["run"]>[0]) => {
    const pending = (wait = gate());
    const done = current.client.run(params);
    await Promise.race([
      pending.started.promise,
      done.then((x) => {
        throw Error(JSON.stringify(x));
      }),
    ]);
    return {
      done,
      release: () => {
        wait = undefined;
        pending.release.resolve();
      },
    };
  };
  try {
    await desktop("initial", "normal");
    expect(calls.at(-1)).toBe("normal/medium");
    const models = (await h.read()).models!;
    expect(models.find((m) => m.id === "normal")?.sessionEffort).toBe("medium");
    expect(models.find((m) => m.id === "thinking")?.sessionEffort).toBeUndefined();
    const high = await phone("high");
    const first = await start(high);
    expect(calls.at(-1)).toBe("thinking/high");
    const activeDefault = state().modelConnectionId;
    first.release();
    await first.done;
    await desktop("ordinary desktop");
    expect(calls.at(-1)).toBe("normal/medium");
    expect(activeDefault).toBe("normal");
    const n = calls.length;
    await current.client.run(high);
    expect(calls.length).toBe(n);
    const hold = await start(await phone("low"));
    const fifo = [];
    for (const effort of ["high", "low", undefined]) {
      if (!effort) await h.submit({ text: "plain" })();
      const params = effort ? await phone(effort) : h.preparedRuns.at(-1)!;
      fifo.push(current.client.run(params as Parameters<AgentClient["run"]>[0]));
      for (let i = 0; i < 200 && current.manager.get(sessionId)!.queueDepth() < fifo.length; i++)
        await Bun.sleep(5);
      expect(current.manager.get(sessionId)!.queueDepth()).toBe(fifo.length);
    }
    save("thinking", "low");
    hold.release();
    await Promise.all([hold.done, ...fifo]);
    expect(calls.slice(-3)).toEqual(["thinking/high", "thinking/low", "normal/low"]);
    save();
    fail = true;
    expect((await current.client.run(await phone("low"))).reason).toBe("model_error");
    fail = false;
    await desktop("after failure");
    expect(calls.at(-1)).toBe("normal/medium");
    await current.client.run({
      sessionId,
      cwd,
      task: "explicit",
      clientMessageId: "sticky",
      model: "normal",
      effort: "low",
      projectTrusted: true,
    });
    await current.client.run(await phone("high"));
    await desktop("after one-off");
    expect(calls.at(-1)).toBe("normal/low");
    const running = await start(await phone("high"));
    const session = current.manager.get(sessionId)!;
    session.requestModelSwitch("later");
    const queued = current.client.run(await phone("low")).then(
      () => "ran",
      () => "refused",
    );
    for (let i = 0; i < 200 && !session.queueDepth(); i++) await Bun.sleep(5);
    expect(session.queueDepth()).toBe(1);
    save("changed");
    running.release();
    await running.done;
    expect(await queued).toBe("refused");
    expect(calls.some((c) => c.startsWith("changed/"))).toBe(false);
    await desktop("after user change");
    expect(calls.at(-1)).toBe("later/medium");
    save();
    const last = await start(await phone("low"));
    session.cancel();
    last.release();
    await last.done;
    expect(state().modelConnectionId).toBe("later");
    await current.close();
    current = worker();
    await desktop("after restart");
    expect(calls.at(-1)).toBe("later/medium");
    await current.close();
    current = worker("normal");
    await current.client.run(await phone("high"));
    expect(calls.at(-1)).toBe("thinking/high");
    expect(state().modelConnectionId).toBe("later");
    await desktop("desktop follows a cold phone turn");
    expect(calls.at(-1)).toBe("later/medium");
    await current.close();
    const runFresh = (input: object) =>
      execFileSync(
        process.execPath,
        [
          fileURLToPath(
            new URL("../../../../../tests/fixtures/mobile-turn-worker.ts", import.meta.url),
          ),
        ],
        { cwd, input: JSON.stringify({ ...input, cwd }), encoding: "utf8", timeout: 10000 },
      );
    expect(runFresh(await phone("low"))).toContain('fixture-calls=["thinking/low"]');
    expect(state().modelConnectionId).toBe("later");
    expect(
      runFresh({
        sessionId,
        task: "separate process",
        clientMessageId: "process",
        projectTrusted: true,
      }),
    ).toContain('fixture-calls=["later/medium"]');
    expect(JSON.parse(readFileSync(config, "utf8")).defaults.text).toBe("normal");
    current = worker("normal");
    h.ctx.readColdGoal = async () => ({
      external: false,
      goal: { ok: true, goal: null, paused: false },
    });
    const goalInput = { action: "create", revision: (await h.read()).goalInput!.revision };
    const objective = "Use the fixture and verify the result";
    await h.submit({ text: objective, goalInput })();
    const params = h.preparedRuns.at(-1)! as Parameters<AgentClient["run"]>[0];
    const working = await start(params);
    const persisted = state().goalLifecycle;
    current.manager.get(sessionId)!.cancel();
    working.release();
    await working.done;
    expect(persisted).toMatchObject({ config: { objective }, phase: "active", revision: 1 });
    expect(persisted.goalId).toBeTruthy();
  } finally {
    wait?.release.resolve();
    await current.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}
// This drives the main-process Engine through the real OpenAI client, which
// refuses to construct one when `window.document` exists ("browser-like
// environment"). Renderer suites earlier in the same Bun process may leave the
// mini DOM installed; the main process has none. The whole case, setup and
// teardown included, runs without it, and it is restored afterwards.
test(
  "a phone effort is scoped to its claim across desktop sends, failures, cancellation and a cold worker",
  () => withoutMiniDom(phoneEffortScopedToClaim),
  20000,
);

test("a selected project /loop is idle-only and cannot inherit an active Goal", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "loop-command-")));
  try {
    const dir = join(cwd, ".code-shell", "skills", "loop-mode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\ndescription: Loop\n---\nLoop instructions $ARGUMENTS",
    );
    const h = composerHarness(cwd);
    const item = (await h.read()).commands!.find((entry) => entry.command === "/loop")!;
    const command = { name: item.command, revision: item.revision };
    h.ctx.getBridge()!.isSessionRunning = () => true;
    await h.submit({ text: "/loop check", command })();
    expect(h.preparedRuns).toHaveLength(0);
    h.ctx.getBridge()!.isSessionRunning = () => false;
    const send = h.submit({ text: "/loop check", command });
    await send();
    await send();
    expect(h.preparedRuns).toHaveLength(1);
    expect(h.preparedRuns[0]).toMatchObject({ disableGoal: true, displayText: "/loop check" });
    await h.submit({ text: "/loop check" })();
    expect(h.preparedRuns.at(-1)?.task).toBe("/loop check");
    expect(h.preparedRuns.at(-1)?.disableGoal).toBeUndefined();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("V2 Goal belongs to one selected input and a single observed Goal version", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "goal-input-")));
  try {
    const h = composerHarness(cwd);
    let goal: any = { ok: true, goal: null, paused: false };
    h.ctx.readColdGoal = async () => ({ external: false, goal });
    const target = (await h.read()).goalInput;
    expect(target).toMatchObject({ runtime: "native", current: null });
    const create = { action: "create", revision: target!.revision };
    const input = { text: "整理报告，验收要求通过三项检查", goalInput: create };
    const send = h.submit(input);
    expect(await h.submit(input, "other")()).toMatchObject({
      result: { receipt: { status: "rejected" } },
    });
    for (const bad of [
      { ...create, goalId: "inject" },
      { ...create, action: "replace" },
      { ...create, maxTurns: 9999 },
    ])
      expect(await h.submit({ ...input, goalInput: bad })()).toMatchObject({
        error: { code: -32602 },
      });
    expect(await send()).toMatchObject({ result: { receipt: { status: "accepted" } } });
    goal = { ok: true, goal: input.text, goalId: "real-1", revision: 1, paused: false };
    await send();
    expect(h.preparedRuns).toHaveLength(1);
    expect(h.preparedRuns[0]).toMatchObject({
      task: input.text,
      goal: input.text,
      sessionInputToken: "reserved",
    });
    await h.submit({ text: "普通补充" })();
    expect(h.preparedRuns[1]).not.toHaveProperty("goal");
    expect(await h.submit(input)()).toMatchObject({ result: { receipt: { status: "rejected" } } });
    const read = await h.read();
    const next = {
      revision: read.goalInput!.revision,
      expectedGoalId: "real-1",
      expectedRevision: 1,
    };
    await h.submit({ text: "继续", goalInput: { ...next, action: "continue" } })();
    expect(h.preparedRuns[2]).toMatchObject({
      goalContinuation: { goalId: "real-1", revision: 1 },
    });
    const replace = { text: "改成月报", goalInput: { ...next, action: "replace" } };
    await h.submit(replace)();
    expect(h.preparedRuns[3]).toMatchObject({ goal: replace.text });
    goal = { ...goal, revision: 2 };
    expect(await h.submit(replace)()).toMatchObject({
      result: { receipt: { status: "rejected" } },
    });
    expect(h.preparedRuns).toHaveLength(4);
    h.selected.stamp = "changed";
    expect(
      await h.submit({ ...replace, goalInput: { ...replace.goalInput, expectedRevision: 2 } })(),
    ).toMatchObject({ result: { receipt: { status: "rejected" } } });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an external selection without a capable owner reports unsupported on background Goal reads", async () => {
  const replies: unknown[] = [];
  const ctx = {
    getBridge: () => ({ getLastRunContext: () => ({}) }),
    deviceState: () => ({ selectedSessionId: "managed" }),
    externalCommands: {
      observe() {},
      isExternal: () => true,
      captureSelectedAuthority: () => ({ assertCurrent() {} }),
      async goalControl() {
        throw Error("External Goal tools unavailable");
      },
    },
    remote: { sendToDevice: (_id: string, reply: unknown) => replies.push(reply) },
  } as unknown as OrchestratorCtx;
  await handleClientEvent(ctx, {
    type: "goal.get",
    deviceId: "phone",
    viewerId: "tab",
    sessionId: "managed",
    requestId: "read",
  });
  expect(replies).toEqual([
    expect.objectContaining({
      type: "goal.state",
      sessionId: "managed",
      requestId: "read",
      ok: false,
      unsupported: true,
    }),
  ]);
});

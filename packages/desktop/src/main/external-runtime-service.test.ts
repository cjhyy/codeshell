import { resolveExternalRuntimeStartWorkspace } from "./external-runtime-start-workspace.js";
import {
  claudePermissionModeFor,
  type ExternalRuntimeTurnInput,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { createExternalRendererCommands } from "./external-runtime-renderer-commands.js";
import {
  createExternalRuntimeHostSubmission,
  createExternalRuntimeCommands,
  ExternalRuntimeAuthorities,
  createExternalRuntimeSourceContext,
  EXTERNAL_GOAL_TOOLS,
  EXTERNAL_GOAL_YIELD_NOTICE,
  ExternalRuntimeGoals,
  ExternalRuntimeMirror,
  ExternalRuntimeMainCallbacks,
  type ExternalRuntimeSubmissionHooks,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { inProcessControl } from "./__fixtures__/in-process-external-runtime.js";
/**
 * Desktop is the layer that resolves the security-relevant inputs, so these tests
 * are about the DECISIONS it makes, not about driving a real runtime.
 *
 * `startExternalRuntimeSession` is stubbed via module mocking, because the point
 * here is what Desktop passes down — not whether a Codex binary is installed.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadSection,
  sessionsRoot,
  SessionManager,
  SettingsManager,
  UsageLedger,
  type StreamEvent,
  type SessionState,
  type ToolRegistry,
} from "@cjhyy/code-shell-core";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { onRunInterrupted, onRunStopRequested } from "./run-stop-signals.js";
import {
  backgroundJobRegistry,
  activateWorkspaceProfile,
  deleteWorkspaceProfile,
  ModelTraceStore,
  saveWorkspaceProfile,
  OutputHistoryRecovery,
  SessionOutputCoverageStore,
  SessionOutputJournal,
  outputUserMessage,
  readOutputJournal,
  readPublishedOutputStream,
  legacySingleRootWorkspace,
} from "@cjhyy/code-shell-core/internal";
import { SessionSnapshotStore } from "./SessionSnapshotStore.js";
import {
  cleanupHistoryFixtures,
  hostItems,
} from "../../../host/src/services/session-history-pages.fixture.js";
import { SessionOutputSelfHeal } from "../../../host/src/services/session-output-self-heal.js";
import { acquireOutputHistoryRecovery } from "./session-output-history-lease.js";
import {
  createSessionToolHost,
  FIRST_PHASE_EXPOSURE,
  type ToolVisibilityInputs,
} from "@cjhyy/code-shell-core/extension";
import { NotificationQueue } from "../../../core/src/tool-system/builtin/agent-notifications.js";
import { ExternalRuntimeApprovals } from "./external-runtime-approvals.js";
import { awaitInputAcceptance } from "@cjhyy/code-shell-host/session-v2";
import type { ExternalRuntimeServiceDeps } from "./external-runtime-service.js";
import { getProjectStore, ProjectStore } from "./project-store.js";
import { mobileSessionCommandAuthority } from "./mobile-remote/output-recovery-authority.js";
import { setProjectTrustWithRevocation } from "./project-trust-lifecycle.js";
import { __setTrustFileForTest, setTrust } from "@cjhyy/code-shell-host/project-trust";
import { startMobileExternalRuntime } from "./mobile-remote/start-external-runtime.js";
import { MobileExternalRuntimeCommands } from "./mobile-remote/external-runtime-commands.js";
import {
  MobileRemoteOrchestrator,
  type AuthenticatedMobileClientEvent,
} from "./mobile-remote-orchestrator.js";
import {
  RemoteHostManager,
  TrustedDeviceStore,
  PendingMobileApprovals,
  type MobileServerEvent,
} from "@cjhyy/code-shell-server/mobile-remote";
import { rejects } from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
import { nodePrivatePort } from "../host/native-peer.js";
import { serveExternalRuntimeControl } from "../host/composition/external-runtime-control-port.js";
import { connectExternalRuntimeControl } from "./desktop-host/external-runtime-control-client.js";

test("the captured Main authority is detached, serializable and revoked by either root", () => {
  const projectBinding = { projectId: "project-a", mainRootId: "root-a" };
  const authorities = new ExternalRuntimeAuthorities(() => ({
    projectTrusted: true,
    projectBinding,
  }));
  const request = { cwd: join(tmpdir(), "child"), mainRoot: join(tmpdir(), "primary") };
  const snapshot = authorities.capture(request, true);
  expect(structuredClone(snapshot)).toEqual(snapshot);
  projectBinding.projectId = "project-b";
  expect(snapshot.projectBinding?.projectId).toBe("project-a");
  expect(authorities.capture(request, true).key).not.toBe(snapshot.key);
  authorities.revoke(request.mainRoot);
  expect(authorities.wasRevoked(snapshot)).toBe(true);
  const next = authorities.capture(request, true);
  expect(authorities.wasRevoked(next)).toBe(false);
  authorities.revoke(request.cwd);
  expect(authorities.wasRevoked(next)).toBe(true);
});

type StartArgs = Record<string, unknown>;
const starts: StartArgs[] = [];
const closed: string[] = [];
/** When set, the next fake provider send rejects the way a dead process does. */
let failNextSend = false;
let failNextStart = false;
let providerAcceptsTurn = true;
let providerOmitsTerminal = false;
let providerStart: (() => Promise<void>) | undefined;
let providerSend: ((args: StartArgs, input: ExternalRuntimeTurnInput) => Promise<void>) | undefined;
let providerInterrupt: (() => Promise<void>) | undefined;
const providerInputs: ExternalRuntimeTurnInput[] = [];
/** `releaseIdle(sticky)` calls the fake provider received. */
const idleReleases: boolean[] = [];
const streamEvents: StreamEvent[] = [];
let previousHome: string | undefined;
let testHome: string;

/** The model declares it has nothing left to do until background work finishes. */
async function parkOnBackground(
  svc: { getGoal(sessionId: string): { goalId?: string; revision?: number } },
  args: StartArgs,
): Promise<void> {
  const goal = svc.getGoal(request.sessionId);
  const result = await (args.registry as ToolRegistry).executeTool("wait_for_background", {
    goalId: goal.goalId,
    revision: goal.revision,
  });
  expect(JSON.parse(result.result!)).toMatchObject({ ok: true });
}

/** A session stub that records what it was asked to do. */
function fakeSession(args: StartArgs) {
  let generation = 0;
  return {
    kind: args.kind,
    businessSessionId: args.businessSessionId,
    runtimeSessionId: "runtime-1",
    listTools: () => {
      const exposure = args.exposure as { toolNames?: Set<string> } | undefined;
      // Mirror the real host: only allowlisted names are exposed.
      const names = exposure ? [...(exposure.toolNames ?? [])] : ["Panel"];
      return names.map((name) => ({ name, description: "", inputSchema: {} }));
    },
    send: async (input: ExternalRuntimeTurnInput, onEvent?: (event: StreamEvent) => void) => {
      providerInputs.push(input);
      const turnGeneration = generation;
      if (failNextSend) {
        failNextSend = false;
        throw new Error("provider process exited");
      }
      let sawTerminal = false;
      const hooks = args.hooks as { onEvent?: (event: StreamEvent) => void };
      const emit = (event: StreamEvent) => {
        if (event.type === "turn_complete") sawTerminal = true;
        (onEvent ?? hooks.onEvent)?.(event);
      };
      await providerSend?.({ ...args, hooks: { ...hooks, onEvent: emit } }, input);
      if (!sawTerminal && !providerOmitsTerminal)
        emit({
          type: "turn_complete",
          reason: generation === turnGeneration ? "completed" : "aborted_streaming",
        });
      return {
        done: Promise.resolve(),
        ...(providerAcceptsTurn ? { accepted: true as const } : {}),
      };
    },
    interrupt: async () => {
      generation++;
      await providerInterrupt?.();
    },
    releaseIdle: async (sticky?: boolean) => {
      idleReleases.push(sticky === true);
      return false;
    },
    close: async () => {
      generation++;
      closed.push(String(args.businessSessionId));
    },
  };
}

// Keep unrelated exports intact for other desktop suites loaded in this process.
// Snapshot the namespace before mocking, because module export bindings are live.
const runtimeExports = {
  ...(await import("@cjhyy/code-shell-capability-coding/external-runtimes")),
};
mock.module("@cjhyy/code-shell-capability-coding/external-runtimes", () => ({
  ...runtimeExports,
  startExternalRuntimeSession: async (args: StartArgs) => {
    starts.push(args);
    if (failNextStart) {
      failNextStart = false;
      throw new Error("provider startup failed");
    }
    await providerStart?.();
    return fakeSession(args);
  },
  textWithAttachmentReferences: (input: { text: string; attachments?: Array<{ path: string }> }) =>
    [input.text, ...(input.attachments ?? []).map((attachment) => attachment.path)].join("\n"),
}));
afterAll(() => {
  mock.module("@cjhyy/code-shell-capability-coding/external-runtimes", () => runtimeExports);
});

let trust: "trusted" | "untrusted" = "trusted";

const { ExternalRuntimeService } = await import("./external-runtime-service.js");

const claims: Array<{ sessionId: string; webContentsId?: number }> = [];
const released: string[] = [];
const emitted: Array<{ sessionId: string; type: string; eventSessionId?: string }> = [];
const stateChanges: Array<{
  sessionId: string;
  active: boolean;
  ownerWebContentsId?: number;
}> = [];

/** Main's start-authority table, shared by direct service calls and the control. */
const authorities = new ExternalRuntimeMainCallbacks();

function service(
  flags: Record<string, boolean>,
  requestApproval?: ExternalRuntimeServiceDeps["requestApproval"],
  overrides: Record<string, unknown> = {},
) {
  return new ExternalRuntimeService({
    featureFlags: () => flags as never,
    mainCallbacks: authorities,
    registerSession: (sessionId, _cwd, webContentsId) => claims.push({ sessionId, webContentsId }),
    releaseSession: (sessionId) => released.push(sessionId),
    emit: (sessionId, event) => {
      emitted.push({
        sessionId,
        type: event.type,
        ...(event.type === "session_started" ? { eventSessionId: event.sessionId } : {}),
      });
      streamEvents.push(event);
    },
    sessionStateChanged: (sessionId, active, ownerWebContentsId) =>
      stateChanges.push({ sessionId, active, ownerWebContentsId }),
    readMainAuthority: () => ({ projectTrusted: trust === "trusted" }),
    prepareRuntimeLaunch: async () => ({ command: "/test/bin/codex", env: { PATH: "/test/bin" } }),
    ...(requestApproval ? { requestApproval } : {}),
    ...overrides,
  });
}

const { createExternalRuntimeSessionContext } =
  await import("./external-runtime-session-context.js");
const { startExternalRendererSession } = await import("./external-runtime-renderer-start.js");

type Service = InstanceType<typeof ExternalRuntimeService>;

/** Main's mirror of a service, wired the way the module wires it. */
function mirrorOf(svc: Service): ExternalRuntimeMirror {
  const mirror = new ExternalRuntimeMirror();
  svc.subscribeViews((sessionId, view) => mirror.apply(sessionId, view));
  return mirror;
}

/** Sends with Main-side hooks the way the control does: by submission token. */
function sendWith(
  svc: Service,
  sessionId: string,
  input: Parameters<Service["send"]>[1],
  callerWebContentsId: number | undefined,
  expectedGoal: Parameters<Service["send"]>[3],
  hooks: Partial<ExternalRuntimeSubmissionHooks>,
) {
  return authorities.aroundSubmission(
    { beforeInput: async () => {}, accepted: () => {}, ...hooks },
    (submission) => svc.send(sessionId, input, callerWebContentsId, expectedGoal, submission),
  );
}

function controlOf(svc: Service, epoch = 1) {
  const mirror = mirrorOf(svc);
  return { mirror, control: inProcessControl(svc, epoch, authorities) };
}

/** The live session object; Main no longer reads it, tests still compare identity. */
function liveSession(svc: Service, sessionId: string) {
  return (
    svc as unknown as { sessions: Map<string, { session: { close(): Promise<void> } }> }
  ).sessions.get(sessionId)?.session;
}

const request = {
  kind: "codex" as const,
  sessionId: "sess-1",
  cwd: "/tmp/project",
  ownerWebContentsId: 77,
};

function claimBackgroundMessage(
  message: string | undefined,
  restore: (message: string) => void,
  isCurrent = () => true,
) {
  if (message === undefined) return undefined;
  const mailbox = new NotificationQueue();
  mailbox.enqueue(
    {
      agentId: "result",
      description: "delegated task",
      finalText: message,
      status: "completed",
      enqueuedAt: 1,
    },
    request.sessionId,
  );
  const claim = mailbox.claimResults(request.sessionId)!;
  return {
    results: claim.results,
    acknowledge: () => claim.acknowledge(),
    restore: () => {
      if (!isCurrent()) {
        claim.acknowledge();
        return 0;
      }
      const count = claim.restore();
      if (count) restore(message);
      return count;
    },
  };
}

function backgroundDelivery() {
  type Listener = Parameters<
    NonNullable<ExternalRuntimeServiceDeps["backgroundWork"]>["subscribe"]
  >[0];
  let listener: Listener | undefined;
  const pending = new Map<string, string>();
  const running = new Set<string>();
  const dropped: string[] = [];
  const generations = new Map<string, number>();
  const activeClaims = new Map<string, NonNullable<ReturnType<typeof claimBackgroundMessage>>>();
  const delivery = {
    subscribe(next: Listener) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    hasPending: (sessionId: string) => pending.has(sessionId),
    hasRunning: (sessionId: string) => running.has(sessionId),
    claimResults(sessionId: string) {
      if (activeClaims.has(sessionId)) return undefined;
      const generation = generations.get(sessionId);
      const message = pending.get(sessionId);
      pending.delete(sessionId);
      const claim = claimBackgroundMessage(
        message,
        (value) =>
          pending.set(sessionId, [value, pending.get(sessionId)].filter(Boolean).join("\n\n")),
        () => generations.get(sessionId) === generation,
      );
      if (!claim) return undefined;
      const release = () => {
        if (activeClaims.get(sessionId) === claim) activeClaims.delete(sessionId);
      };
      activeClaims.set(sessionId, claim);
      return {
        results: claim.results,
        acknowledge: () => {
          release();
          return claim.acknowledge();
        },
        restore: () => {
          release();
          return claim.restore();
        },
      };
    },
    dropSession(sessionId: string) {
      dropped.push(sessionId);
      generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
      activeClaims.delete(sessionId);
      pending.delete(sessionId);
      running.delete(sessionId);
    },
  };
  return {
    delivery,
    pending,
    running,
    dropped,
    complete(sessionId: string, text = "delegated result") {
      running.delete(sessionId);
      pending.set(sessionId, text);
      listener?.(sessionId, {
        type: "background_agent_completed",
        agentId: "cc-replacement",
        description: "delegated task",
        status: "completed",
        enqueuedAt: Date.now(),
      });
    },
  };
}

async function settleBackgroundWakeup() {
  for (let index = 0; index < 10; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  testHome = mkdtempSync(join(tmpdir(), "codeshell-external-service-"));
  process.env.CODE_SHELL_HOME = testHome;
  starts.length = 0;
  closed.length = 0;
  claims.length = 0;
  released.length = 0;
  emitted.length = 0;
  stateChanges.length = 0;
  failNextSend = false;
  failNextStart = false;
  providerAcceptsTurn = true;
  providerOmitsTerminal = false;
  providerStart = undefined;
  providerSend = undefined;
  providerInterrupt = undefined;
  providerInputs.length = 0;
  idleReleases.length = 0;
  streamEvents.length = 0;
  trust = "trusted";
});
afterEach(() => {
  starts.length = 0;
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("ExternalRuntimeService workspace mutations", () => {
  test("leaves native workspace lifecycle decisions to the native owner", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true }, undefined, {
      backgroundWork: background.delivery,
    });
    background.running.add("native-session");
    let mutated = false;
    await svc.withWorkspaceMutation(
      "native-session",
      async (beforePersist) => {
        expect(beforePersist).toBeUndefined();
        mutated = true;
      },
      77,
    );
    expect(mutated).toBe(true);
    expect(closed).toEqual([]);
    expect(background.dropped).toEqual([]);
    await svc.stopAll();
  });

  test.each(["codex", "claude-code"] as const)(
    "%s retires its old cwd before persistence and starts the new cwd without the old resume key",
    async (kind) => {
      const svc = service({ external_agent_runtime: true });
      const manager = new SessionManager();
      const nextRoot = join(testHome, "worktree");
      mkdirSync(nextRoot);
      await svc.ensure({ ...request, kind });
      const bindingFile = join(sessionsRoot(), request.sessionId, "external-runtime.json");
      expect(existsSync(bindingFile)).toBe(false);
      await svc.send(request.sessionId, "first", 77);
      const binding = readFileSync(bindingFile, "utf8");

      await svc.withWorkspaceMutation(
        request.sessionId,
        async (beforePersist) => {
          expect(beforePersist).toBeDefined();
          await beforePersist!();
          expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(false);
          expect(closed).toEqual([request.sessionId]);
          expect(released).toEqual([request.sessionId]);
          manager.setSessionWorkspace(request.sessionId, {
            root: nextRoot,
            kind: "worktree",
            worktree: {
              path: nextRoot,
              branch: "worktree/next",
              baseRef: "main",
              createdBy: "codeshell",
            },
          });
        },
        77,
      );

      expect(manager.getSessionWorkspace(request.sessionId)).toMatchObject({ root: nextRoot });
      expect(readFileSync(bindingFile, "utf8")).toBe(binding);
      expect(stateChanges.at(-1)).toMatchObject({ active: false, ownerWebContentsId: 77 });
      await svc.ensure({ ...request, kind, cwd: nextRoot, mainRoot: request.cwd });
      expect(starts.at(-1)).toMatchObject({ cwd: nextRoot });
      expect(starts.at(-1)!.resumeRuntimeSessionId).toBeUndefined();
      expect(mirrorOf(svc).getCwd(request.sessionId)).toBe(nextRoot);
      await svc.stopAll();
    },
  );

  test("rejects another window without closing the runtime or entering the mutation", async () => {
    const svc = service({ external_agent_runtime: true });
    await svc.ensure(request);
    let entered = false;
    await expect(
      svc.withWorkspaceMutation(
        request.sessionId,
        async () => {
          entered = true;
        },
        88,
      ),
    ).rejects.toThrow("owned by another window");
    expect(entered).toBe(false);
    expect(closed).toEqual([]);
    expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(true);
    await svc.stopAll();
  });

  test.each(["pending", "running"] as const)(
    "rejects %s background work before mutation",
    async (state) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true }, undefined, {
        backgroundWork: background.delivery,
      });
      await svc.ensure(request);
      if (state === "pending") background.pending.set(request.sessionId, "undelivered result");
      else background.running.add(request.sessionId);
      let entered = false;
      await expect(
        svc.withWorkspaceMutation(
          request.sessionId,
          async () => {
            entered = true;
          },
          77,
        ),
      ).rejects.toThrow("请先停止");
      expect(entered).toBe(false);
      expect(closed).toEqual([]);
      expect(background.dropped).toEqual([]);
      await svc.stopAll();
    },
  );

  test("rejects active and queued turns without entering the mutation or closing their provider", async () => {
    const svc = service({ external_agent_runtime: true });
    await svc.ensure(request);
    let ready!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerSend = async () => {
      ready();
      await blocked;
    };
    const running = svc.send(request.sessionId, "active turn", 77);
    await entered;
    const queued = svc.send(request.sessionId, "queued input", 77);
    let mutated = false;
    try {
      expect(mirrorOf(svc).isSessionRunning(request.sessionId)).toBe(true);
      await expect(
        svc.withWorkspaceMutation(
          request.sessionId,
          async () => {
            mutated = true;
          },
          77,
        ),
      ).rejects.toThrow("请先停止");
      expect(mutated).toBe(false);
      expect(closed).toEqual([]);
    } finally {
      release();
      await Promise.all([running, queued]);
      await svc.stopAll();
    }
  });

  test("rejects an accepted input while its preparation awaits before any provider run opens", async () => {
    const svc = service({ external_agent_runtime: true });
    await svc.ensure(request);
    let ready!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turn = sendWith(svc, request.sessionId, "accepted input", 77, undefined, {
      beforeInput: async () => {
        ready();
        await blocked;
      },
    });
    await entered;
    expect(mirrorOf(svc).isRunActive(request.sessionId)).toBe(false);
    let persisted = false;
    try {
      await expect(
        svc.withWorkspaceMutation(
          request.sessionId,
          async () => {
            persisted = true;
          },
          77,
        ),
      ).rejects.toThrow("请先停止");
      expect(persisted).toBe(false);
      expect(closed).toEqual([]);
    } finally {
      release();
      await turn;
      await svc.stopAll();
    }
  });

  test("rechecks new work immediately before persistence and leaves an invalid target's runtime alive", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.ensure(request);
    await expect(
      svc.withWorkspaceMutation(
        request.sessionId,
        async () => {
          throw new Error("invalid target");
        },
        77,
      ),
    ).rejects.toThrow("invalid target");
    expect(closed).toEqual([]);
    let persisted = false;
    await expect(
      svc.withWorkspaceMutation(
        request.sessionId,
        async (beforePersist) => {
          background.running.add(request.sessionId);
          await beforePersist!();
          persisted = true;
        },
        77,
      ),
    ).rejects.toThrow("请先停止");
    expect(persisted).toBe(false);
    expect(closed).toEqual([]);
    await svc.stopAll();
  });

  test.each([false, true])(
    "fences starts throughout persistence with resident=%s",
    async (resident) => {
      const svc = service({ external_agent_runtime: true });
      if (resident) await svc.ensure(request);
      let ready!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const mutation = svc.withWorkspaceMutation(
        request.sessionId,
        async (beforePersist) => {
          await beforePersist?.();
          ready();
          await blocked;
        },
        77,
      );
      // Admission is fenced before the lifecycle callback itself has started.
      await expect(svc.ensure(request)).rejects.toThrow("工作区正在切换");
      await entered;
      try {
        await expect(svc.start(request)).rejects.toThrow("工作区正在切换");
        await expect(svc.ensureContinuation(request)).rejects.toThrow("工作区正在切换");
        if (resident)
          await expect(svc.send(request.sessionId, "stale input", 77)).rejects.toThrow(
            "工作区正在切换",
          );
        // Another session can still start; this is not a global runtime lock.
        await svc.ensure({ ...request, sessionId: "unrelated-session" });
      } finally {
        release();
        await mutation;
      }
      await svc.ensure(request);
      expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(true);
      await svc.stopAll();
    },
  );

  test("an earlier mutation cannot reopen runtime admission while a newer mutation is persisting", async () => {
    const svc = service({ external_agent_runtime: true });
    let enterFirst!: () => void;
    let enterSecond!: () => void;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enterFirst = resolve;
    });
    const secondEntered = new Promise<void>((resolve) => {
      enterSecond = resolve;
    });
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const first = svc.withWorkspaceMutation(
      request.sessionId,
      async () => {
        enterFirst();
        await firstBlocked;
      },
      77,
    );
    await firstEntered;
    const second = svc.withWorkspaceMutation(
      request.sessionId,
      async () => {
        enterSecond();
        await secondBlocked;
      },
      77,
    );
    releaseFirst();
    await first;
    await secondEntered;
    try {
      await expect(svc.ensure(request)).rejects.toThrow("工作区正在切换");
      expect(starts).toEqual([]);
    } finally {
      releaseSecond();
      await second;
    }
    await svc.ensure(request);
    expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(true);
    await svc.stopAll();
  });

  test("a start already in progress settles before a workspace mutation checks its owner", async () => {
    const svc = service({ external_agent_runtime: true });
    let ready!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerStart = async () => {
      ready();
      await blocked;
    };
    const start = svc.ensure(request);
    await entered;
    let mutated = false;
    const mutation = svc.withWorkspaceMutation(
      request.sessionId,
      async () => {
        mutated = true;
      },
      88,
    );
    const outcome = mutation.then(
      () => undefined,
      (error: Error) => error,
    );
    release();
    await start;
    expect((await outcome)?.message).toContain("owned by another window");
    expect(mutated).toBe(false);
    expect(closed).toEqual([]);
    await svc.stopAll();
  });
});

describe("ExternalRuntimeService", () => {
  test.each(["codex", "claude-code"] as const)(
    "%s persists observed CLI usage separately from its configured model and API costs",
    async (kind) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      try {
        await svc.start({ ...request, kind });
        providerSend = async (args) => {
          const onEvent = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
          onEvent({
            type: "usage_update",
            promptTokens: 20,
            singleTurnPromptTokens: 20,
            completionTokens: 3,
            cumulativePromptTokens: 1020,
            cumulativeCompletionTokens: 103,
          });
          onEvent({ type: "turn_complete", reason: "completed" });
        };
        await svc.send(
          request.sessionId,
          { text: "record actual submission", clientMessageId: "cli-record" },
          77,
        );
        const ledger = new UsageLedger({ sessionsRoot: sessionsRoot() });
        expect(ledger.summary({ scope: "store" })).toMatchObject({
          requests: 1,
          totalTokens: 23,
          unknownCostRequests: 1,
          byModel: [{ provider: kind, providerKind: "external-cli", model: "cli-turn-aggregate" }],
        });
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("the external send uses the negotiated turn model and rechecks later Host choices", async () => {
    const { sessionRunAdmissions } = await import("./desktop-host/session-run-admission.js");
    const settings = { permission: "bypassPermissions", model: "first-native" };
    const writtenSettings: ("model" | "permission")[] = [];
    const host = sessionRunAdmissions({
      hostId: async () => "host",
      registeredProject: async () => "project",
      record: async () => ({
        projectId: "project",
        createdAt: 1,
        directoryVersion: 1,
        settings,
        writtenSettings,
        meta: {},
        source: { origin: "unknown" },
      }),
      authority: async () => ({ mainRoot: request.cwd, assertCurrent() {} }),
      exists: () => true,
      trusted: () => true,
      noRepo: () => false,
      userHome: () => request.cwd,
      readFile: () => "{}",
    });
    const admitRun: import("./run-admission-client.js").AdmitRun = async (input) => {
      const { admission } = await host.admit(input);
      return { admission, assertCurrent: () => host.assertCurrent(input, admission) };
    };
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      admitRun,
    });
    const { control, mirror } = controlOf(svc);
    const renderer = createExternalRendererCommands({
      externalRuntimeControl: () => ({ ...control, send: svc.sendWithHooks.bind(svc) }),
      externalRuntimeMirror: mirror,
    });
    const send = () =>
      renderer("external/send", { sessionId: request.sessionId, text: "go" }, 77, () => {}, 3);
    try {
      await svc.start({
        ...request,
        modelKey: "codex/next",
        model: "next",
        permissionMode: "default",
      });
      expect(await send()).toMatchObject({ ok: false, code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
      writtenSettings.push("model");
      expect(await send()).toMatchObject({ ok: false, code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
      settings.model = "codex/next";
      settings.permission = "default";
      await send();
      expect(providerInputs).toHaveLength(1);
      settings.permission = "plan";
      writtenSettings.push("permission");
      expect(await send()).toMatchObject({ ok: false, code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
      expect(providerInputs).toHaveLength(1);
    } finally {
      await svc.stopAll();
    }
  });

  test.each(["foreground", "background"])(
    "a stale full-access runtime refuses a new %s turn",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
        admitRun: async (request) => ({
          admission: {
            permissionMode: request.hostMode ?? "default",
            planMode: false,
            modelExplicit: true,
            model: "codex/fixture",
            storedPermission: "default",
            settingsRevision: "changed",
          },
          assertCurrent: async () => {},
        }),
      });
      try {
        await svc.start({
          ...request,
          modelKey: "codex/fixture",
          model: "fixture",
          permissionMode: "bypassPermissions",
        });
        if (kind === "background") {
          background.complete(request.sessionId, "pending");
          await settleBackgroundWakeup();
          expect(background.pending.has(request.sessionId)).toBe(true);
        } else {
          await expect(svc.send(request.sessionId, { text: "after change" }, 77)).rejects.toThrow();
        }
        expect(providerInputs).toHaveLength(0);
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("a revoked background admission leaves the notification for a later turn", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
      admitRun: async () => {
        throw Error("revoked");
      },
    });
    try {
      await svc.start({ ...request, kind: "codex" });
      background.complete(request.sessionId, "still pending");
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(0);
      expect(background.pending.has(request.sessionId)).toBe(true);
    } finally {
      await svc.stopAll();
    }
  });

  test.each(["codex", "claude-code"] as const)(
    "%s restores a failed background launch once, then delivers it to the replacement",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      try {
        await svc.start({ ...request, kind });
        failNextSend = true;
        background.complete(request.sessionId, "recoverable completion");
        await settleBackgroundWakeup();
        expect(providerInputs).toHaveLength(1);
        expect(background.pending.get(request.sessionId)).toBe("recoverable completion");
        await settleBackgroundWakeup();
        expect(providerInputs).toHaveLength(1); // restore cannot trigger a retry loop
        await svc.start({ ...request, kind });
        await settleBackgroundWakeup();
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(providerInputs[1]!.text).toContain("recoverable completion");
        expect(background.pending.has(request.sessionId)).toBe(false);
      } finally {
        await svc.stopAll();
      }
    },
  );

  test.each(["codex", "claude-code"] as const)(
    "%s retains results when a started transport reports failure without provider acceptance",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      try {
        await svc.start({ ...request, kind });
        providerAcceptsTurn = false;
        providerSend = async (args) => {
          const onEvent = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
          onEvent({ type: "stream_request_start", turnNumber: 1 });
          onEvent({ type: "usage_update", promptTokens: 0 });
          onEvent({ type: "error", error: "input pipe closed before provider start" });
          onEvent({ type: "turn_complete", reason: "model_error" });
        };
        background.complete(request.sessionId, "transport failed completion");
        await settleBackgroundWakeup();
        expect(providerInputs).toHaveLength(1);
        expect(background.pending.get(request.sessionId)).toBe("transport failed completion");
      } finally {
        await svc.stopAll();
      }
    },
  );

  test.each(["codex", "claude-code"] as const)(
    "%s never replays a background result after provider output followed by failure",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      try {
        await svc.start({ ...request, kind });
        providerAcceptsTurn = false;
        providerSend = async (args) => {
          (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent({
            type: "text_delta",
            text: "Already acted on the background result",
          });
          throw new Error("transport failed after output");
        };
        background.complete(request.sessionId, "already consumed completion");
        await settleBackgroundWakeup();
        expect(providerInputs).toHaveLength(1);
        expect(background.pending.has(request.sessionId)).toBe(false);
        providerSend = undefined;
        await svc.start({ ...request, kind });
        await settleBackgroundWakeup();
        expect(providerInputs).toHaveLength(1);
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("a background wake queued behind a turn is not counted as queued work", async () => {
    const background = backgroundDelivery();
    const queuedAtTerminal: Array<number | undefined> = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
      emit: (_sessionId: string, event: StreamEvent) => {
        if (event.type === "turn_complete")
          queuedAtTerminal.push(mirrorOf(svc).noticeProbe(request.sessionId)?.queuedAtTerminal);
      },
    });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    try {
      await svc.start(request);
      providerSend = () =>
        new Promise<void>((resolve) => {
          release = resolve;
          entered();
        });
      const turn = svc.send(request.sessionId, "user turn", 77);
      await started;
      background.complete(request.sessionId, "delegated result");
      await settleBackgroundWakeup();
      // A user message behind the same turn is.
      providerSend = undefined;
      const queued = svc.send(request.sessionId, "follow-up", 77);
      release();
      await Promise.all([turn, queued]);
      await settleBackgroundWakeup();
      // The user turn's terminal counts the follow-up only, not the wake ahead of it.
      expect(queuedAtTerminal[0]).toBe(1);
      expect(queuedAtTerminal.at(-1)).toBe(0);
      expect(mirrorOf(svc).noticeProbe(request.sessionId)).toEqual({ queuedAtTerminal: 0 });
    } finally {
      release?.();
      await svc.stopAll();
    }
  });

  test("a closed delivery cannot restore its result or acknowledge a successor's result", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let oldEvent!: (event: StreamEvent) => void;
    try {
      await svc.start(request);
      providerSend = async (args) => {
        oldEvent = (args.hooks as { onEvent: typeof oldEvent }).onEvent;
        entered();
        await blocked;
        throw new Error("old launch failed after close");
      };
      background.complete(request.sessionId, "closed completion");
      await started;
      await svc.stop(request.sessionId, 77);
      await svc.start(request);
      await svc.interrupt(request.sessionId, 77); // hold the new result for real input
      background.complete(request.sessionId, "successor completion");
      oldEvent({ type: "text_delta", text: "stale output" });
      release();
      await settleBackgroundWakeup();
      expect(background.pending.get(request.sessionId)).toBe("successor completion");
      expect(
        streamEvents.some((event) => event.type === "text_delta" && event.text === "stale output"),
      ).toBe(false);
      providerSend = undefined;
      await svc.send(request.sessionId, "continue");
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toContain("successor completion");
      expect(providerInputs[1]!.text).not.toContain("closed completion");
      expect(background.pending.has(request.sessionId)).toBe(false);
    } finally {
      release?.();
      await svc.stopAll();
    }
  });

  test.each(["codex", "claude-code"] as const)(
    "%s keeps queued completion claims separate from stale prior-turn callbacks",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      let enterFirst!: () => void;
      let enterSecond!: () => void;
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        enterFirst = resolve;
      });
      const secondStarted = new Promise<void>((resolve) => {
        enterSecond = resolve;
      });
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const secondBlocked = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let oldEvent!: (event: StreamEvent) => void;
      try {
        await svc.start({ ...request, kind });
        providerSend = async (args) => {
          if (providerInputs.length === 1) {
            oldEvent = (args.hooks as { onEvent: typeof oldEvent }).onEvent;
            enterFirst();
            await firstBlocked;
          } else {
            enterSecond();
            await secondBlocked;
            throw new Error("second provider launch failed");
          }
        };
        background.complete(request.sessionId, "first completion");
        await firstStarted;
        background.complete(request.sessionId, "second completion");
        releaseFirst();
        await secondStarted;
        oldEvent({ type: "text_delta", text: "late first-turn output" });
        releaseSecond();
        await settleBackgroundWakeup();
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(providerInputs[0]!.text).toContain("first completion");
        expect(providerInputs[0]!.text).not.toContain("second completion");
        expect(providerInputs[1]!.text).toContain("second completion");
        expect(providerInputs[1]!.text).not.toContain("first completion");
        expect(background.pending.get(request.sessionId)).toBe("second completion");
        expect(
          streamEvents.some(
            (event) => event.type === "text_delta" && event.text === "late first-turn output",
          ),
        ).toBe(false);
      } finally {
        releaseFirst?.();
        releaseSecond?.();
        await svc.stopAll();
      }
    },
  );

  test("a Goal rotates provider ownership before claiming its next-round results", async () => {
    const background = backgroundDelivery();
    let oldEvent: ((event: StreamEvent) => void) | undefined;
    let reservations = 0;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        ...background.delivery,
        claimResults(sessionId) {
          if (++reservations === 2)
            oldEvent?.({ type: "text_delta", text: "stale during reserve" });
          return background.delivery.claimResults(sessionId);
        },
      },
    });
    try {
      await svc.start(request);
      providerSend = async (args) => {
        if (providerInputs.length === 1) {
          oldEvent = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
          background.complete(request.sessionId, "Goal round result");
        }
      };
      await svc.send(request.sessionId, {
        text: "run",
        goal: { objective: "test Goal", maxTurns: 2 },
      });
      await settleBackgroundWakeup();
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toContain("Goal round result");
      expect(
        streamEvents.some(
          (event) => event.type === "text_delta" && event.text === "stale during reserve",
        ),
      ).toBe(false);
    } finally {
      await svc.stopAll();
    }
  });

  test("a Goal round that fails before it writes output keeps the Session's record usable", async () => {
    const background = backgroundDelivery();
    let reservations = 0;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        ...background.delivery,
        claimResults(sessionId) {
          if (++reservations === 2) throw new Error("mailbox unavailable");
          return background.delivery.claimResults(sessionId);
        },
      },
    });
    try {
      await svc.start(request);
      const outcome = await svc.send(request.sessionId, {
        text: "run",
        goal: { objective: "test Goal", maxTurns: 3 },
      });
      expect(reservations).toBe(2);
      expect(providerInputs).toHaveLength(1);
      expect(outcome).toMatchObject({ ok: false, reason: "model_error" });
      const state = new SessionManager().readSessionState(request.sessionId)!;
      expect(state.outputRecoveryIncomplete).not.toBe(true);
      expect(state.status).toBe("model_error");
      const events = readOutputJournal(sessionsRoot(), request.sessionId).frames.map(
        ({ event }) => event,
      );
      expect(events.filter((event) => event?.type === "turn_complete")).toMatchObject([
        { reason: "model_error" },
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "error", error: "mailbox unavailable" }),
      );

      await svc.start(request);
      await svc.send(request.sessionId, { text: "again", disableGoal: true });
      expect(providerInputs).toHaveLength(2);
    } finally {
      await svc.stopAll();
    }
  });

  test.each(["codex", "claude-code"] as const)(
    "%s rechecks completions arriving while an empty queued wake releases its slot",
    async (kind) => {
      const background = backgroundDelivery();
      let consumedFirst = false;
      let publishedSecond = false;
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: {
          ...background.delivery,
          claimResults(sessionId) {
            const claim = background.delivery.claimResults(sessionId);
            if (claim?.results.some((item) => item.payload.finalText === "first completion"))
              consumedFirst = true;
            if (!claim && consumedFirst && !publishedSecond) {
              publishedSecond = true;
              queueMicrotask(() => background.complete(sessionId, "second completion"));
            }
            return claim;
          },
        },
      });
      let enter!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await svc.start({ ...request, kind });
        providerSend = async () => {
          if (providerInputs.length === 1) {
            enter();
            await blocked;
          }
        };
        const launching = svc.send(request.sessionId, "launch work");
        await started;
        const nextUser = svc.send(request.sessionId, "user queued before wake");
        background.complete(request.sessionId, "first completion");
        release();
        await launching;
        await nextUser;
        await settleBackgroundWakeup();
        expect(publishedSecond).toBe(true);
        expect(providerInputs).toHaveLength(3);
        expect(providerInputs[1]!.text).toContain("first completion");
        expect(providerInputs[2]).toMatchObject({ injected: true });
        expect(providerInputs[2]!.text).toContain("second completion");
        expect(background.pending.has(request.sessionId)).toBe(false);
      } finally {
        release?.();
        await svc.stopAll();
      }
    },
  );

  test("a replacement waits for an old ordinary claim and wakes when that submission settles", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    let enter!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await svc.start(request);
      background.pending.set(request.sessionId, "old retained result");
      providerSend = async () => {
        if (providerInputs.length === 1) {
          enter();
          await blocked;
          throw new Error("old ordinary launch failed");
        }
      };
      const oldUser = svc.send(request.sessionId, "ordinary user input");
      await started;
      await svc.start(request);
      background.complete(request.sessionId, "new queued result");
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(1);
      expect(background.pending.get(request.sessionId)).toBe("new queued result");
      release();
      await oldUser;
      await settleBackgroundWakeup();
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toContain("old retained result");
      expect(providerInputs[1]!.text).toContain("new queued result");
      expect(background.pending.has(request.sessionId)).toBe(false);
      expect(background.dropped).toEqual([]);
    } finally {
      release?.();
      await svc.stopAll();
    }
  });

  test("history checkpoint quiesces only idle CLI work and preserves plan instructions for continuation", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start({
      ...request,
      planMode: true,
      developerInstructions: "synthetic constrained instructions",
    });
    await svc.send(request.sessionId, "synthetic read-only question");
    background.running.add(request.sessionId);
    await expect(svc.quiesceForOutputRecovery(request.sessionId, 77)).rejects.toThrow(
      "active work",
    );
    expect(closed).toHaveLength(0);
    background.running.clear();
    await expect(svc.quiesceForOutputRecovery(request.sessionId, 88)).rejects.toThrow(
      "owned by another",
    );
    const release = acquireOutputHistoryRecovery(request.sessionId);
    try {
      await expect(svc.send(request.sessionId, "must not run")).rejects.toThrow("output recovery");
      await svc.quiesceForOutputRecovery(request.sessionId, 77);
      expect(closed).toEqual([request.sessionId]);
      expect(released).toEqual([]);
    } finally {
      release();
    }
    await svc.ensureContinuation(request);
    expect(starts.at(-1)).toMatchObject({
      planMode: true,
      developerInstructions: expect.stringContaining("synthetic constrained instructions"),
    });
    await svc.stopAll();
  });

  test("cold external Goal control is journaled without starting a runtime", () => {
    const manager = new SessionManager();
    const session = manager.create(request.cwd, "fixture", "codex", request.sessionId);
    manager.saveActiveGoal(session.state, {
      objective: "synthetic saved goal",
      goalId: "goal",
      revision: 1,
      paused: true,
    });
    const svc = service({ external_agent_runtime: true });
    expect(svc.deleteGoal(request.sessionId).cleared).toBe(true);
    expect(starts).toHaveLength(0);
    expect(streamEvents.at(-1)).toMatchObject({
      type: "goal_cleared",
      outputCursor: expect.any(String),
    });
    expect(readOutputJournal(sessionsRoot(), request.sessionId).status).toBe("ok");
  });

  test.each(["replaced", "write failure"] as const)(
    "background completion cannot escape its %s output boundary",
    async (failure) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true }, undefined, {
        backgroundWork: background.delivery,
      });
      await svc.start(request);
      await svc.send(request.sessionId, "synthetic question");
      const manager = new SessionManager();
      const file = join(sessionsRoot(), request.sessionId, "output-journal.jsonl");
      if (failure === "replaced") manager.incrementSessionGeneration(request.sessionId);
      else appendFileSync(file, "invalid journal tail\n");
      const before = readFileSync(file);
      streamEvents.length = 0;
      background.complete(request.sessionId);
      background.pending.clear();
      expect(streamEvents.some((event) => event.type === "background_agent_completed")).toBe(false);
      expect(readFileSync(file).equals(before)).toBe(true);
      if (failure === "replaced") expect(streamEvents).toEqual([]);
      else {
        expect(streamEvents).toContainEqual(
          expect.objectContaining({
            type: "error",
            outputRecovery: "incomplete",
          }),
        );
        expect(manager.readSessionState(request.sessionId)?.outputRecoveryIncomplete).toBe(true);
      }
      await svc.stopAll();
    },
  );

  for (const kind of ["codex", "claude-code"] as const) {
    test(`${kind} journals background completion after a failed turn for the Host v3 read`, async () => {
      const background = backgroundDelivery();
      const coverage = new SessionOutputCoverageStore(() => sessionsRoot());
      const snapshots = new SessionSnapshotStore({ coverage, maxPerSession: 1 });
      const svc = service({ external_agent_runtime: true }, undefined, {
        backgroundWork: background.delivery,
        emit: (sessionId: string, event: StreamEvent) => snapshots.append(sessionId, event),
      });
      try {
        await svc.start({ ...request, kind });
        failNextSend = true;
        expect((await svc.send(request.sessionId, "synthetic question")).reason).toBe(
          "model_error",
        );
        const runId = new SessionManager().readSessionState(request.sessionId)!.runId;
        background.complete(request.sessionId);
        // Observe the completed job without scheduling another provider turn.
        background.pending.clear();
        expect(new SessionManager().readSessionState(request.sessionId)!.runId).toBe(runId);
        expect(snapshots.get(request.sessionId).outputUnpaired).not.toBe(true);
        expect(new SessionSnapshotStore({ coverage }).get(request.sessionId).events).toEqual([]);
        expect(hostItems(sessionsRoot(), request.sessionId)).toContainEqual(
          expect.objectContaining({
            type: "subAgent",
            background: true,
            description: expect.stringContaining("delegated task"),
          }),
        );
      } finally {
        cleanupHistoryFixtures();
        await svc.stopAll();
      }
    });
  }

  test("main-project trust revocation fences a worktree start still awaiting CLI preflight", async () => {
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = service({ external_agent_runtime: true }, undefined, {
      prepareRuntimeLaunch: async () => {
        entered();
        await gate;
        return { command: "/test/bin/codex", env: { PATH: "/test/bin" } };
      },
    });
    const pending = svc.start({
      ...request,
      cwd: "/tmp/authorized-worktree",
      mainRoot: request.cwd,
    });
    await ready;
    await svc.revokeProjectTrust(request.cwd);
    release();
    await expect(pending).rejects.toThrow("Project trust was revoked");
    expect(starts).toHaveLength(0);
    expect(claims).toHaveLength(0);
    expect(new SessionManager().exists(request.sessionId)).toBe(false);
    await svc.stopAll();
  });

  for (const kind of ["codex", "claude-code"] as const) {
    test(`mobile ${kind} resumes an authorized worktree without moving canonical project/Profile authority`, async () => {
      const mainRoot = join(realpathSync(testHome), "main");
      const cwd = join(realpathSync(testHome), "worktree");
      mkdirSync(mainRoot);
      mkdirSync(cwd);
      const project = await getProjectStore().createFromPath(mainRoot);
      const projectBinding = { projectId: project.id, mainRootId: project.roots[0]!.id };
      const manager = new SessionManager();
      const modelKey = `${kind}/worktree-fixture`;
      const sessionId = manager.create(mainRoot, modelKey, kind).state.sessionId;
      manager.migrateSessionMainRoot(sessionId, projectBinding, mainRoot);
      const workspace = {
        kind: "worktree" as const,
        root: cwd,
        worktree: {
          path: cwd,
          branch: "fixture",
          baseRef: "main",
          createdBy: "codeshell" as const,
        },
      };
      manager.setSessionWorkspace(sessionId, workspace);
      saveWorkspaceProfile({
        name: "main-reviewer",
        label: "Main reviewer",
        basePreset: "general",
        mainInstruction: "Retain the main project's review constraints.",
      });
      activateWorkspaceProfile(new SettingsManager(mainRoot, "full"), "main-reviewer", mainRoot);
      // The provider thread was started under the main project's persona, so
      // its binding carries that persona's continuation evidence (a binding
      // without evidence may only continue a persona-free selection).
      const { writeExternalRuntimeBinding } = await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
      const { previewExternalRuntimeProfileBasis } =
        await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
      writeExternalRuntimeBinding(sessionId, {
        kind,
        cwd,
        model: "worktree-fixture",
        runtimeSessionId: "runtime-1",
        profileBasis: previewExternalRuntimeProfileBasis({ sessionId, cwd: mainRoot }),
      });
      const ownerWindow = { isDestroyed: () => false, webContents: { id: 77 } } as never;
      let owner: number | undefined;
      const registeredCwds: string[] = [];
      const snapshots: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalMemorySnapshot[] = [];
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        readMainAuthority: (root: string) => {
          const resolved = getProjectStore().resolveExactRootSync(root);
          return {
            projectBinding: resolved
              ? { projectId: resolved.project.id, mainRootId: resolved.mainRoot.id }
              : undefined,
            projectTrusted: root === mainRoot,
          };
        },
        registerSession: (_id: string, root: string, id?: number) => {
          registeredCwds.push(root);
          owner = id;
        },
        releaseSession: () => {
          owner = undefined;
        },
        memory: {
          schedule: (snapshot: (typeof snapshots)[number]) => snapshots.push(snapshot),
          cancel() {},
          async dispose() {},
        },
      });
      const bridge = { panelOwnerWebContentsId: () => owner, isSessionRunning: () => false };
      const wired = controlOf(svc);
      const commands = new MobileExternalRuntimeCommands({
        authenticated: () => true,
        authority: mobileSessionCommandAuthority,
        owner: () => owner,
        control: () => wired.control,
        mirror: wired.mirror,
        isExternal: () => true,
        exists: (id) => manager.exists(id),
        modelKey: () => modelKey,
        attachmentPath: async (path) => path,
        startRuntime: (start) =>
          startMobileExternalRuntime(
            {
              control: () => wired.control,
              mirror: wired.mirror,
              bridge: () => bridge,
              windows: () => [ownerWindow],
              history: async () => [],
            },
            start,
          ),
      });
      try {
        await commands.observe({
          type: "session.select",
          sessionId,
          viewerId: "tab",
          deviceId: "phone",
        });
        const prepare = () => commands.prepare("tab", "phone", sessionId, { modelKey });
        await prepare();
        const live = liveSession(svc, sessionId);
        await prepare();
        expect(liveSession(svc, sessionId)).toBe(live);
        expect(starts).toHaveLength(1);
        expect(starts[0]!.cwd).toBe(cwd);
        expect(starts[0]!.projectTrusted).toBe(true);
        expect(starts[0]!.visibility).toMatchObject({ cwd });
        expect(starts[0]!.developerInstructions).toContain(
          "Retain the main project's review constraints.",
        );
        providerSend = async (args) => {
          const context = (
            args.captureRunContext as () => {
              workspaceProfileName?: string;
              isSourceProfileCurrent: () => boolean;
            }
          )();
          expect(context.workspaceProfileName).toBe("main-reviewer");
          expect(context.isSourceProfileCurrent()).toBe(true);
        };
        expect(
          (
            await svc.send(
              sessionId,
              { text: "continue worktree", clientMessageId: "phone-worktree" },
              77,
            )
          ).reason,
        ).toBe("completed");
        expect(snapshots).toHaveLength(1);
        expect(() => snapshots[0]!.assertCurrent()).not.toThrow();
        expect(manager.readSessionState(sessionId)).toMatchObject({
          cwd: mainRoot,
          project: projectBinding,
        });
        expect(manager.getSessionWorkspace(sessionId)).toEqual(workspace);
        expect(await mobileSessionCommandAuthority(sessionId)).toMatchObject({ cwd, mainRoot });
        failNextSend = true;
        await svc.send(sessionId, "force synthetic restart", 77);
        await prepare();
        expect(starts).toHaveLength(2);
        expect(starts[1]!.cwd).toBe(cwd);
        expect(starts[1]!.resumeRuntimeSessionId).toBe("runtime-1");
        expect(registeredCwds).toEqual([cwd, cwd]);
        await svc.revokeProjectTrust(mainRoot);
        expect(liveSession(svc, sessionId)).toBeUndefined();
        expect(manager.readSessionState(sessionId)).toMatchObject({
          cwd: mainRoot,
          project: projectBinding,
        });
        expect(manager.getSessionWorkspace(sessionId)).toEqual(workspace);
      } finally {
        await svc.stopAll();
        await getProjectStore().remove(project.id);
      }
    });
  }

  test("a mobile continuation cannot change permissions after the Desktop turn starts", async () => {
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerSend = async () => {
      entered();
      await gate;
    };
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const live = await svc.start({ ...request, permissionMode: "default", planMode: true });
    const turn = svc.send(request.sessionId, "held review", 77);
    await waiting;
    try {
      await expect(
        svc.ensureContinuation({ ...request, permissionMode: "bypassPermissions" }),
      ).rejects.toThrow("Stop the running task");
      expect(await svc.ensureContinuation(request)).toBe(live);
      expect(starts).toHaveLength(1);
      expect(starts[0]!.sandbox).toBe("read-only");
      expect(starts[0]!.approvalPolicy).toBe("on-request");
    } finally {
      release();
      await turn;
      await svc.stopAll();
    }
  });

  test("mobile continuation preserves Desktop plan mode and instructions across reuse and faulted restart", async () => {
    const owner = { isDestroyed: () => false, webContents: { id: 77 } } as never;
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const desktopRequest = {
      ...request,
      ownerWebContentsId: 77,
      model: "plan-fixture",
      modelKey: "codex/plan-fixture",
      planMode: true,
      hasGoal: true,
      permissionMode: "acceptEdits" as const,
      developerInstructions: "Keep the desktop-only review constraint.",
    };
    const live = await svc.start(desktopRequest);
    const bridge = { panelOwnerWebContentsId: () => 77, isSessionRunning: () => false };
    const wired = controlOf(svc);
    const continueFromPhone = () =>
      startMobileExternalRuntime(
        {
          control: () => wired.control,
          mirror: wired.mirror,
          bridge: () => bridge,
          windows: () => [owner],
          history: async () => [],
        },
        {
          sessionId: request.sessionId,
          cwd: request.cwd,
          modelKey: desktopRequest.modelKey,
          owner: 77,
          assertCurrent() {},
        },
      );
    await continueFromPhone();
    expect(liveSession(svc, request.sessionId)).toBe(live);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.planMode).toBe(true);
    expect(starts[0]!.sandbox).toBe("read-only");
    expect(starts[0]!.developerInstructions).toContain(desktopRequest.developerInstructions);
    failNextSend = true;
    await svc.send(request.sessionId, "continue review", 77);
    await continueFromPhone();
    expect(liveSession(svc, request.sessionId)).not.toBe(live);
    expect(starts).toHaveLength(2);
    expect(starts[1]!.planMode).toBe(true);
    expect(starts[1]!.sandbox).toBe("read-only");
    expect(starts[1]!.permissionMode).toBe("acceptEdits");
    // A stale launch hint is not an actual persisted Goal. Visibility reads the
    // current Host state even while the remaining desktop run options survive.
    expect(starts[1]!.visibility).toMatchObject({ hasGoal: false });
    expect(starts[1]!.developerInstructions).toContain(desktopRequest.developerInstructions);
    await svc.stopAll();
  });

  test("completed logical turns schedule captured memory and replacement cancels its ownership", async () => {
    const snapshots: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalMemorySnapshot[] = [];
    const cancelled: string[] = [];
    let disposed = false;
    const svc = service({ external_agent_runtime: true }, undefined, {
      memory: {
        schedule: (snapshot: (typeof snapshots)[number]) => snapshots.push(snapshot),
        cancel: (id: string) => cancelled.push(id),
        dispose: async () => {
          disposed = true;
        },
      },
    });
    await svc.start({ ...request, model: "selected-cli-model" });
    const initialCancels = cancelled.length;
    providerSend = async (args) => {
      const emit = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
      emit({ type: "text_delta", text: "done" });
      emit({ type: "turn_complete", reason: "completed" });
    };
    await svc.send(request.sessionId, { text: "first intent", disableGoal: true }, 77);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      model: "selected-cli-model",
      kind: "codex",
      sessionId: request.sessionId,
    });
    expect(() => snapshots[0]!.assertCurrent()).not.toThrow();
    await svc.send(request.sessionId, { text: "new intent", disableGoal: true }, 77);
    expect(snapshots).toHaveLength(2);
    expect(() => snapshots[0]!.assertCurrent()).toThrow();
    expect(cancelled).toHaveLength(initialCancels + 2);
    await svc.stopAll();
    expect(disposed).toBe(true);
    expect(() => snapshots[1]!.assertCurrent()).toThrow();
  });

  test("failed external turns never schedule memory", async () => {
    let scheduled = 0;
    const svc = service({ external_agent_runtime: true }, undefined, {
      memory: { schedule: () => scheduled++, cancel() {}, async dispose() {} },
    });
    await svc.start(request);
    failNextSend = true;
    await svc.send(request.sessionId, { text: "fails", disableGoal: true }, 77);
    expect(scheduled).toBe(0);
    await svc.stopAll();
  });

  test("Panel reaches only its Main session while the provider turn is active", async () => {
    const recipients: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      toolContextOverrides: (id: string) => ({
        browser: {},
        panels: {
          list: async () => {
            recipients.push(id);
            return { items: [{ id: "audit", title: "Audit", source: "builtin" }] };
          },
          open: async (panelId: string) => ({ ok: true, panelId }),
        },
      }),
    });
    await svc.start(request);
    try {
      const hostContext = starts[0]!.contextOverrides;
      expect(hostContext).toMatchObject({ delegatedBrowserAvailable: true });
      expect(hostContext).not.toHaveProperty("browser");
      expect(hostContext).not.toHaveProperty("panels");
      expect(hostContext).not.toHaveProperty("injectCredentialToBrowser");
      const registry = starts[0]!.registry as ToolRegistry;
      const list = () => registry.executeTool("Panel", { action: "list" });
      expect(await list()).toMatchObject({
        isError: true,
        error: expect.stringMatching(/revoked/),
      });
      let during;
      providerSend = async () => {
        during = await list();
      };
      await svc.send(request.sessionId, { text: "List panels", disableGoal: true }, 77);
      expect(during).toMatchObject({ isError: false, result: "audit\tAudit\tbuiltin" });
      expect(await list()).toMatchObject({
        isError: true,
        error: expect.stringMatching(/revoked/),
      });
      expect(recipients).toEqual([request.sessionId]);
    } finally {
      await svc.stopAll();
    }
  });

  test("Host tool execution records one canonical span in the active physical trace", async () => {
    const cwd = join(testHome, "trace-workspace");
    mkdirSync(cwd);
    const file = join(cwd, "fixture.txt");
    writeFileSync(file, "synthetic file content");
    const store = new ModelTraceStore({ storageDir: join(sessionsRoot(), ".model-traces") });
    store.setConfig({ captureContent: true });
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start({ ...request, cwd });
    const { hooks: _runtimeHooks, ...hostOptions } = starts[0]!;
    let sink: ((event: StreamEvent) => void) | undefined;
    const host = createSessionToolHost({
      ...(hostOptions as unknown as Parameters<typeof createSessionToolHost>[0]),
      getStreamCallback: () => sink,
    });
    try {
      providerSend = async (args) => {
        sink = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
        expect(
          (await host.execute({ id: "host-read", name: "Read", input: { file_path: file } }))
            .isError,
        ).toBe(false);
        sink({ type: "turn_complete", reason: "completed" });
      };
      await svc.send(request.sessionId, { text: "Read the fixture", disableGoal: true });
      const record = store.list().items[0]!;
      const events = store.events(record.traceId).filter((event) => event.kind === "tool");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        sessionId: request.sessionId,
        runId: record.runId,
        workspacePath: cwd,
        status: "completed",
        name: "Read",
        input: { toolCallId: "host-read", args: { file_path: file } },
      });
    } finally {
      await host.dispose();
      await svc.stopAll();
    }
  });

  test("records the actual CLI submission and composed Host instructions without claiming provider wire coverage", async () => {
    const store = new ModelTraceStore({ storageDir: join(sessionsRoot(), ".model-traces") });
    store.setConfig({ captureContent: true });
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start({
      ...request,
      model: "requested-cli-model",
      developerInstructions: "fixture developer instructions",
    });
    providerSend = async (args, input) => {
      expect(input.text).toBe("actual submitted input");
      expect(input).not.toHaveProperty("modelTraceSource");
      const hooks = args.hooks as { onEvent: (event: StreamEvent) => void };
      hooks.onEvent({ type: "text_delta", text: "visible CLI output" });
      hooks.onEvent({ type: "turn_complete", reason: "completed" });
    };
    await svc.send(request.sessionId, {
      text: "actual submitted input",
      modelTraceSource: "panel:design-studio",
      displayText: "short display",
      disableGoal: true,
    });
    const record = store.get(store.list().items[0]!.id)!;
    expect(store.list().total).toBe(1);
    expect(record).toMatchObject({
      sessionId: request.sessionId,
      source: "panel:design-studio",
      workspacePath: request.cwd,
      model: "requested-cli-model",
      status: "completed",
      input: { messages: [{ role: "user", content: "actual submitted input" }] },
      output: { text: "visible CLI output" },
    });
    expect(record.runId).toBeTruthy();
    expect(record.traceId).toBe(record.runId!);
    expect(record.input!.parameters.developerInstructions).toBe(starts[0]!.developerInstructions);
    expect(record.attempts[0]!.coverage).toBe("external-cli-input");
    await svc.stopAll();
  });

  test("a rejected CLI send finishes the same trace as failed", async () => {
    const store = new ModelTraceStore({ storageDir: join(sessionsRoot(), ".model-traces") });
    store.setConfig({ captureContent: true });
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    failNextSend = true;
    await svc.send(request.sessionId, { text: "failed submission", disableGoal: true });
    expect(store.list().total).toBe(1);
    const record = store.get(store.list().items[0]!.id)!;
    expect(record.status).toBe("failed");
    expect(record.endedAt).toBeGreaterThanOrEqual(record.startedAt);
    expect(record.error).toBe("provider process exited");
    await svc.stopAll();
  });

  test("task projections distinguish an allocated runtime from an executing turn", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(true);
    expect(mirrorOf(svc).isSessionRunning(request.sessionId)).toBe(false);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerSend = async () => {
      started();
      await blocked;
    };
    const running = svc.send(request.sessionId, { text: "执行", disableGoal: true });
    await entered;
    expect(mirrorOf(svc).isSessionRunning(request.sessionId)).toBe(true);
    release();
    await running;
    expect(mirrorOf(svc).isSessionRunning(request.sessionId)).toBe(false);
    await svc.stopAll();
    expect(mirrorOf(svc).isSessionRunning(request.sessionId)).toBe(false);
  });
  test.each(["create", "edit", "replace", "clear", "complete", "continue"])(
    "external mobile Goal cannot overwrite a desktop %s at final persistence",
    async (action) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      const id = request.sessionId;
      try {
        await svc.start(request);
        const desktop = new SessionManager();
        const state = desktop.readSessionState(id)!;
        const base = { goalId: "initial", revision: 1 };
        const old = { ...base, objective: "original" };
        if (action !== "create") expect(desktop.saveActiveGoal(state, old)).toBe(true);
        const input = {
          text: "mobile",
          clientMessageId: "op",
          displayText: "mobile",
          sessionInputToken: "reserved",
          ...(action === "continue"
            ? {}
            : { goal: "mobile", mobileGoalBase: action === "create" ? null : base }),
        };
        const accepted = mock(() => {});
        const checked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const running = sendWith(svc, id, input, 77, action === "continue" ? base : undefined, {
          beforeInput: async () => {
            checked.resolve();
            await release.promise;
          },
          accepted,
        }).catch((error) => error);
        await checked.promise;
        if (action === "clear") expect(desktop.clearActiveGoal(id, base)).toBe(true);
        else if (action === "complete")
          expect(desktop.saveGoalTerminal(state, old, "completed")).toBe(true);
        else if (action === "edit") {
          expect(
            desktop.updateActiveGoal(id, {
              objective: "changed",
              expectedGoalId: base.goalId,
              expectedRevision: 1,
            }),
          ).toBeDefined();
        } else
          expect(
            desktop.saveActiveGoal(
              state,
              { goalId: "new", revision: 1, objective: "desktop" },
              { replaceCurrent: true },
            ),
          ).toBe(true);
        const winner = desktop.readSessionState(id)!.goalLifecycle;
        release.resolve();
        const conflict = await running;
        expect(String(conflict)).toMatch(/Goal.*Refresh/);
        expect(new SessionManager().readSessionState(id)!.goalLifecycle).toEqual(winner);
        expect(accepted).not.toHaveBeenCalled();
        expect(providerInputs).toEqual([]);
        expect(streamEvents.map((event) => event.type)).not.toContain("goal_set");
      } finally {
        await svc.stopAll();
      }
    },
  );
  test("a reserved external replacement is replayed once, never under a different base", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const id = request.sessionId;
    try {
      await svc.start(request);
      const desktop = new SessionManager();
      const base = { goalId: "before", revision: 1 };
      expect(
        desktop.saveActiveGoal(desktop.readSessionState(id)!, { ...base, objective: "old" }),
      ).toBe(true);
      const input = {
        text: "phone",
        clientMessageId: "op",
        displayText: "phone",
        sessionInputToken: "reserved",
        goal: "phone",
        mobileGoalBase: base,
      };
      providerSend = async (args) => {
        const { goalId, revision } = svc.getGoal(id);
        await (args.registry as ToolRegistry).executeTool("complete_goal", { goalId, revision });
      };
      const accepted = mock(() => {});
      await sendWith(svc, id, input, 77, undefined, { accepted });
      expect(accepted).toHaveBeenCalledTimes(1);
      expect(providerInputs).toHaveLength(1);
      expect(providerInputs[0]).not.toHaveProperty("mobileGoalBase");
      const first = new SessionManager().readSessionState(id)!.goalLifecycle!;
      expect(first).toMatchObject({ phase: "terminal", config: { objective: "phone" } });
      expect(first.goalId).not.toBe(base.goalId);
      await sendWith(svc, id, input, 77, undefined, { accepted });
      expect(accepted).toHaveBeenCalledTimes(2);
      expect(accepted.mock.calls[0]).toEqual(accepted.mock.calls[1]);
      await sendWith(svc, id, { ...input, mobileGoalBase: null }, 77, undefined, {
        accepted,
      }).catch(() => {});
      expect(accepted).toHaveBeenCalledTimes(2);
      expect(providerInputs).toHaveLength(1);
      expect(new SessionManager().readSessionState(id)!.goalLifecycle).toEqual(first);
    } finally {
      await svc.stopAll();
    }
  });

  test("persists and continues a Goal on the same provider until an explicit host completion", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    providerSend = async (args) => {
      if (providerInputs.length !== 2) return;
      const goal = svc.getGoal(request.sessionId, 77);
      const result = await (args.registry as ToolRegistry).executeTool("complete_goal", {
        goalId: goal.goalId,
        revision: goal.revision,
        summary: "独立测试完成",
      });
      expect(JSON.parse(result.result!)).toMatchObject({ ok: true, status: "completed" });
    };
    await svc.send(request.sessionId, { text: "执行测试", goal: "完成目标" }, 77);
    expect(providerInputs).toHaveLength(2);
    expect(providerInputs[0]!.text).toContain("Goal: 完成目标");
    expect(providerInputs[1]!.injected).toBe(true);
    expect(starts).toHaveLength(1);
    expect(streamEvents.filter((event) => event.type === "turn_complete")).toHaveLength(1);
    expect(
      streamEvents.some((event) => event.type === "goal_progress" && event.status === "met"),
    ).toBe(true);
    expect(svc.getGoal(request.sessionId).goal).toBeNull();
    expect(new SessionManager().readSessionState(request.sessionId)?.goalLifecycle).toMatchObject({
      phase: "terminal",
      terminal: { reason: "completed" },
    });
    expect(svc.getGoal(request.sessionId, 99).goal).toBeNull();
  });

  test("turn bounds pause a recoverable Goal and disableGoal makes a single ordinary turn", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    await svc.send(request.sessionId, {
      text: "执行测试",
      goal: { objective: "未完成", maxTurns: 2 },
    });
    expect(providerInputs).toHaveLength(2);
    expect(svc.getGoal(request.sessionId)).toMatchObject({ goal: "未完成", paused: true });
    const identity = svc.getGoal(request.sessionId);
    await svc.send(request.sessionId, { text: "独立问题", disableGoal: true });
    expect(providerInputs).toHaveLength(3);
    expect(providerInputs[2]!.text).toBe("独立问题");
    expect(svc.getGoal(request.sessionId)).toEqual(identity);
    await svc.stop(request.sessionId);
    expect(svc.getGoal(request.sessionId)).toEqual(identity);
    expect(
      svc.deleteGoal(request.sessionId, {
        expectedGoalId: identity.goalId,
        expectedRevision: identity.revision,
      }).cleared,
    ).toBe(true);
  });

  test("editing a live Goal cancels its prompt and resumes the same runtime with a new revision", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    let completed!: () => void;
    const first = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const completion = new Promise<void>((resolve) => {
      completed = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const cancelled: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      cancelApprovals: (sessionId: string) => {
        cancelled.push(sessionId);
      },
    });
    await svc.start(request);
    let oldGoal: ReturnType<typeof svc.getGoal>;
    providerInterrupt = async () => {
      releaseFirst();
    };
    providerSend = async (args, input) => {
      if (providerInputs.length === 1) {
        oldGoal = svc.getGoal(request.sessionId);
        firstStarted();
        await blocked;
        return;
      }
      expect(input.text).toContain("修订目标");
      const registry = args.registry as ToolRegistry;
      const stale = await registry.executeTool("complete_goal", {
        goalId: oldGoal.goalId,
        revision: oldGoal.revision,
      });
      expect(JSON.parse(stale.result!).ok).toBe(false);
      const current = svc.getGoal(request.sessionId);
      const success = await registry.executeTool("complete_goal", {
        goalId: current.goalId,
        revision: current.revision,
      });
      expect(JSON.parse(success.result!).ok).toBe(true);
      completed();
    };
    const running = svc.send(request.sessionId, { text: "执行", goal: "原目标" });
    await first;
    const previous = svc.getGoal(request.sessionId);
    const updated = await svc.updateGoal(
      request.sessionId,
      {
        objective: "修订目标",
        expectedGoalId: previous.goalId!,
        expectedRevision: previous.revision!,
      },
      77,
    );
    expect(updated).toMatchObject({ updated: true, revision: 2, goal: "修订目标" });
    await completion;
    await running;
    expect(cancelled).toContain(request.sessionId);
    expect(starts).toHaveLength(1);
    expect(providerInputs).toHaveLength(2);
    await svc.stop(request.sessionId);
  });

  test("pause clears pending questions, stops continuation and keeps the Goal visible", async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cancelled: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      cancelApprovals: (sessionId: string) => {
        cancelled.push(sessionId);
        release();
      },
    });
    await svc.start(request);
    providerSend = async () => {
      started();
      await blocked;
    };
    const running = svc.send(request.sessionId, { text: "执行", goal: "等待中的目标" });
    await entered;
    const goal = svc.getGoal(request.sessionId);
    await svc.updateGoal(request.sessionId, {
      paused: true,
      expectedGoalId: goal.goalId!,
      expectedRevision: goal.revision!,
    });
    await running;
    expect(cancelled).toEqual([request.sessionId]);
    expect(providerInputs).toHaveLength(1);
    expect(svc.getGoal(request.sessionId)).toMatchObject({ goal: "等待中的目标", paused: true });
    expect(
      streamEvents.some((event) => event.type === "goal_progress" && event.status === "met"),
    ).toBe(false);
  });

  test.each(["live steer", "tool read", "turn boundary", "steer failed"] as const)(
    "records an answer during the running turn, independent of additional submissions (%s)",
    async (delivery) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      const session = await svc.start(request);
      const pushed: string[] = [];
      if (delivery === "live steer")
        session.steer = async (text) => {
          pushed.push(text);
        };
      if (delivery === "steer failed")
        session.steer = async () => {
          throw new runtimeExports.ExternalRuntimeSteerRejected("turn closed");
        };
      const question = "允许测试新的输入方式？";
      const response = "不同意";
      const { promise: asked, resolve: shown } = Promise.withResolvers<void>();
      const { promise: working, resolve: finish } = Promise.withResolvers<void>();
      let providerTools!: ToolRegistry;
      providerSend = async (args, input) => {
        providerTools = args.registry as ToolRegistry;
        const { goalId, revision } = svc.getGoal(request.sessionId);
        if (input.injected) {
          await providerTools.executeTool("complete_goal", { goalId, revision });
          return;
        }
        await providerTools.executeTool("wait_for_user", {
          goalId,
          revision,
          question,
          level: "consent",
        });
        shown();
        await working;
      };
      const ongoing = svc.send(request.sessionId, { text: "测试", goal: "检查输入" });
      try {
        await asked;
        const goal = svc.getGoal(request.sessionId);
        const key = goalReplyKey(goal, question)!;
        expect(() => svc.answerRunningGoal(request.sessionId, "other", response, 77)).toThrow();
        let handed = 0;
        const reserved = { token: "choice-token", handedOff: () => { handed++; } };
        expect(svc.answerRunningGoal(request.sessionId, key, response, 77, "choice-id", undefined, reserved)).toBe(true);
        expect(svc.answerRunningGoal(request.sessionId, key, response, 77, "choice-id", undefined, reserved)).toBe(true);
        expect(handed).toBe(1);
        const { transcript, state } = new SessionManager().resume(request.sessionId);
        const recorded = transcript.findMessageByClientId("choice-id")!;
        expect(recorded.data).toMatchObject({
          source: "goal-control", sessionInputToken: "choice-token",
          externalRuntimeSubmission: { sourceRunId: state.runId },
        });
        expect(recorded.id).not.toBe(state.runId);
        expect(transcript.getEvents("run_input_admitted").some((e) => e.data.inputEventId === recorded.id)).toBe(true);
        expect(svc.getGoal(request.sessionId).openQuestion).toBeUndefined();
        expect(
          new ExternalRuntimeGoals(() => {}).pendingQuestion(request.sessionId),
        ).toBeUndefined();
        expect(new ExternalRuntimeGoals(() => {}).lastUserReply(request.sessionId)).toEqual({
          question,
          answer: response,
        });
        expect(() => svc.answerRunningGoal(request.sessionId, key, "同意", 77)).toThrow();
        expect(providerInputs).toHaveLength(1);
        expect(
          streamEvents.filter((e) => e.type === "session_user_message" && e.text === response),
        ).toMatchObject([
          {
            clientMessageId: "choice-id",
            runId: new SessionManager().readSessionState(request.sessionId)!.runId,
          },
        ]);
        if (delivery === "live steer") expect(pushed).toHaveLength(1);
        if (delivery === "tool read") {
          const reply = await providerTools.executeTool("get_goal", {});
          expect(JSON.parse(reply.result!).userReply).toEqual({ question, answer: response });
        }
      } finally {
        finish();
        await ongoing;
      }
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.injected).toBe(true);
      expect(providerInputs[1]!.text.includes(response)).toBe(
        delivery === "turn boundary" || delivery === "steer failed",
      );
    },
  );

  test.each(["completed", "cancelled"] as const)(
    "a fresh user turn resumes a paused Goal and can record it as %s",
    async (status) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      await svc.start(request);
      let ready!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const completed = status === "completed";
      const tool = completed ? "complete_goal" : "cancel_goal";
      const decision = completed
        ? { summary: "验收通过" }
        : { confirm: true, reason: "已经不用继续了" };
      const settle = async (
        args: StartArgs,
        identity: { goalId: string; revision: number },
        extra: Record<string, unknown> = decision,
      ) => {
        const result = await (args.registry as ToolRegistry).executeTool(tool, {
          ...identity,
          ...extra,
        });
        return JSON.parse(result.result!);
      };
      const attempts: unknown[] = [];
      providerInterrupt = async () => release();
      providerSend = async (args) => {
        ready();
        await paused;
        const goal = svc.getGoal(request.sessionId);
        attempts.push(await settle(args, { goalId: goal.goalId!, revision: goal.revision! }));
      };
      try {
        const running = svc.send(request.sessionId, { text: "执行", goal: "核对结果" }, 77);
        await started;
        const active = svc.getGoal(request.sessionId);
        const goal = await svc.updateGoal(
          request.sessionId,
          {
            paused: true,
            expectedGoalId: active.goalId!,
            expectedRevision: active.revision!,
          },
          77,
        );
        await running;
        expect(goal).toMatchObject({ updated: true, paused: true });
        const identity = { goalId: goal.goalId!, revision: goal.revision! };
        let resumed = identity;
        expect(attempts).toEqual([expect.objectContaining({ ok: false })]);

        providerSend = async (args) => {
          attempts.push(await settle(args, identity));
        };
        await svc.send(request.sessionId, { text: "自动通知", injected: true }, 77);
        await svc.send(request.sessionId, { text: "单独提问", disableGoal: true }, 77);
        expect(attempts.slice(1)).toEqual([
          expect.objectContaining({ ok: false }),
          expect.objectContaining({ ok: false }),
        ]);
        expect(svc.getGoal(request.sessionId)).toMatchObject({ ...identity, paused: true });

        providerSend = async (args) => {
          const live = svc.getGoal(request.sessionId);
          expect(live).toMatchObject({ goalId: identity.goalId, paused: false });
          resumed = { goalId: live.goalId!, revision: live.revision! };
          attempts.push(await settle(args, identity));
          if (!completed) attempts.push(await settle(args, resumed, { reason: decision.reason }));
          attempts.push(await settle(args, resumed));
        };
        const text = completed ? "完成目标了，总结一下" : "取消这个目标，已经不用继续了";
        await svc.send(request.sessionId, { text }, 77);
        expect(attempts.slice(3)).toEqual([
          expect.objectContaining({ ok: false }),
          ...(!completed ? [expect.objectContaining({ ok: false })] : []),
          { ok: true, status },
        ]);
        expect(providerInputs).toHaveLength(4);
        expect(providerInputs[1]!.text).toBe("自动通知");
        expect(providerInputs[2]!.text).toBe("单独提问");
        expect(providerInputs[3]!.text).not.toContain("<codeshell_paused_goal>");
        expect(providerInputs[3]!.injected).toBeFalsy();
        expect(svc.getGoal(request.sessionId).goal).toBeNull();
        expect(
          new SessionManager().readSessionState(request.sessionId)?.goalLifecycle,
        ).toMatchObject({
          phase: "terminal",
          terminal: { reason: status },
        });
        expect(streamEvents).toContainEqual(
          expect.objectContaining(
            completed
              ? { ...resumed, type: "goal_progress", status: "met", gaps: "验收通过" }
              : { ...resumed, type: "goal_cleared" },
          ),
        );
      } finally {
        release();
        await svc.stop(request.sessionId);
      }
    },
  );

  test("an interrupt that keeps the Goal lets the user's next message steer it", async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    providerInterrupt = async () => release();
    providerSend = async () => {
      if (providerInputs.length > 1) return;
      started();
      await blocked;
    };
    const running = svc.send(request.sessionId, { text: "执行", goal: "持续推进的目标" });
    await entered;
    const interrupted: string[] = [];
    const stopped: string[] = [];
    const unsubscribe = [
      onRunInterrupted((sessionId) => interrupted.push(sessionId)),
      onRunStopRequested((sessionId) => stopped.push(sessionId)),
    ];
    await svc.interrupt(request.sessionId, 77, undefined, { keepGoal: true });
    unsubscribe.forEach((off) => off());
    // The interrupted run must stop driving the computer; it is still not a Stop.
    expect(interrupted).toEqual([request.sessionId]);
    expect(stopped).toEqual([]);
    await running;
    expect(svc.getGoal(request.sessionId)).toMatchObject({
      goal: "持续推进的目标",
      paused: false,
      revision: 1,
    });
    expect(
      streamEvents.some(
        (event) => event.type === "goal_progress" && event.gaps?.includes("目标已暂停"),
      ),
    ).toBe(false);
    providerSend = async (args) => {
      const goal = svc.getGoal(request.sessionId);
      await (args.registry as ToolRegistry).executeTool("complete_goal", {
        goalId: goal.goalId,
        revision: goal.revision,
      });
    };
    await svc.send(request.sessionId, { text: "换个方向：先做求职" });
    expect(providerInputs[1]!.text).toContain("换个方向：先做求职");
    expect(providerInputs[1]!.text).toContain("<codeshell_goal>");
    expect(starts).toHaveLength(1);
    await svc.stop(request.sessionId);
  });

  test("yielding a Goal ends the run after the current turn without pausing it", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    expect(svc.yieldGoal(request.sessionId, 77)).toBe(false);
    providerSend = async () => {
      expect(svc.yieldGoal(request.sessionId, 77)).toBe(true);
    };
    await svc.send(request.sessionId, { text: "执行", goal: "让位给排队消息" });
    expect(providerInputs).toHaveLength(1);
    expect(svc.getGoal(request.sessionId)).toMatchObject({
      goal: "让位给排队消息",
      paused: false,
    });
    expect(
      streamEvents.some(
        (event) => event.type === "goal_progress" && event.gaps?.includes("目标已暂停"),
      ),
    ).toBe(false);
    await svc.stop(request.sessionId);
  });

  test.each(["live steer", "steer failed", "no steer"] as const)(
    "a message sent during a long Goal turn asks that turn to wrap up, then runs next (%s)",
    async (delivery) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      const session = await svc.start(request);
      const steers: string[] = [];
      if (delivery === "live steer")
        session.steer = async (text) => {
          steers.push(text);
          finish();
        };
      else if (delivery === "steer failed")
        session.steer = async () => {
          throw new runtimeExports.ExternalRuntimeSteerRejected("turn closed");
        };
      else session.steer = undefined;
      const { promise: entered, resolve: started } = Promise.withResolvers<void>();
      const { promise: working, resolve: finish } = Promise.withResolvers<void>();
      providerSend = async (args) => {
        if (providerInputs.length !== 1) {
          const goal = svc.getGoal(request.sessionId);
          await (args.registry as ToolRegistry).executeTool("complete_goal", {
            goalId: goal.goalId,
            revision: goal.revision,
          });
          return;
        }
        started();
        // The first Goal turn keeps working until something tells it to stop.
        await working;
      };
      const goalRun = svc.send(request.sessionId, { text: "执行", goal: "一轮会跑很久的目标" });
      await entered;
      const message = svc.send(request.sessionId, {
        text: "方向定下来了",
        clientMessageId: "typed-during-goal",
      });
      await Bun.sleep(10);
      if (delivery !== "live steer") finish();
      await goalRun;
      await message;
      if (delivery === "live steer") {
        expect(steers).toEqual([EXTERNAL_GOAL_YIELD_NOTICE]);
      }
      // The Goal run yielded after its first turn: no continuation round ran
      // before the user's message, which is the very next provider input.
      // The Goal stays active and carries on in the message's run.
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toContain("方向定下来了");
      expect(providerInputs[1]!.text).toContain("<codeshell_goal>");
      expect(providerInputs[1]!.text).not.toContain(EXTERNAL_GOAL_YIELD_NOTICE);
      expect(
        streamEvents.some(
          (event) => event.type === "goal_progress" && event.gaps?.includes("目标已暂停"),
        ),
      ).toBe(false);
      await svc.stop(request.sessionId);
    },
  );

  test("interrupt failure pauses the edited revision and requires rebuilding the provider", async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    providerSend = async () => {
      started();
      await blocked;
    };
    providerInterrupt = async () => {
      throw new Error("provider unreachable");
    };
    const running = svc.send(request.sessionId, { text: "执行", goal: "原目标" });
    await entered;
    const goal = svc.getGoal(request.sessionId);
    await expect(
      svc.updateGoal(request.sessionId, {
        objective: "新目标",
        expectedGoalId: goal.goalId!,
        expectedRevision: goal.revision!,
      }),
    ).rejects.toThrow(/remains paused/);
    expect(svc.getGoal(request.sessionId)).toMatchObject({
      goal: "新目标",
      paused: true,
      revision: 3,
    });
    expect(svc.canResumeGoal(request.sessionId)).toBe(false);
    release();
    await running;
    expect(providerInputs).toHaveLength(1);
  });

  test("a failed provider preserves its Goal and a host-tool flag change rebuilds the runtime", async () => {
    const flags = { external_agent_runtime: true, external_host_tools: false };
    const svc = service(flags);
    await svc.start(request);
    expect(svc.canResumeGoal(request.sessionId)).toBe(false);
    flags.external_host_tools = true;
    await svc.ensure(request);
    expect(starts).toHaveLength(2);
    expect(svc.canResumeGoal(request.sessionId, 77)).toBe(true);
    failNextSend = true;
    await svc.send(request.sessionId, { text: "执行", goal: "保留失败目标" });
    expect(svc.getGoal(request.sessionId).goal).toBe("保留失败目标");
    expect(svc.canResumeGoal(request.sessionId)).toBe(false);
    expect(
      streamEvents.some((event) => event.type === "goal_progress" && event.status === "met"),
    ).toBe(false);
  });

  test("the wall-clock budget interrupts a waiting provider and pauses without declaring success", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      cancelApprovals: () => {
        order.push("cancel approvals");
        release();
      },
    });
    await svc.start(request);
    providerSend = async () => {
      await blocked;
    };
    providerInterrupt = async () => {
      order.push("interrupt provider");
    };
    await svc.send(request.sessionId, {
      text: "执行",
      goal: { objective: "时间预算测试", timeBudgetMs: 5 },
    });
    expect(providerInputs).toHaveLength(1);
    expect(svc.getGoal(request.sessionId)).toMatchObject({ goal: "时间预算测试", paused: true });
    expect(order).toEqual(["cancel approvals", "interrupt provider"]);
  });

  test("provider token updates cancel pending approvals before interrupting an exhausted Goal", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      cancelApprovals: () => {
        order.push("cancel approvals");
        release();
      },
    });
    await svc.start(request);
    providerInterrupt = async () => {
      order.push("interrupt provider");
    };
    providerSend = async (args) => {
      const hooks = args.hooks as { onEvent: (event: StreamEvent) => void };
      hooks.onEvent({ type: "usage_update", promptTokens: 8, completionTokens: 2 });
      await blocked;
    };
    await svc.send(request.sessionId, {
      text: "执行",
      goal: { objective: "额度测试", tokenBudget: 10 },
    });
    expect(order).toEqual(["cancel approvals", "interrupt provider"]);
    expect(svc.getGoal(request.sessionId)).toMatchObject({ goal: "额度测试", paused: true });
    expect(providerInputs).toHaveLength(1);
  });

  test.each(["codex", "claude-code"] as const)(
    "%s retains background completion after Stop until the next user input",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      let entered!: () => void;
      let release!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let onEvent: ((event: StreamEvent) => void) | undefined;
      let interrupts = 0;
      providerSend = async (args) => {
        if (providerInputs.length > 1) return;
        onEvent = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
        background.running.add(request.sessionId);
        entered();
        await blocked;
      };
      providerInterrupt = async () => {
        interrupts++;
        onEvent?.({ type: "turn_complete", reason: "aborted_streaming" });
        release();
      };

      let foreground: ReturnType<typeof svc.send> | undefined;
      try {
        await svc.start({ ...request, kind });
        foreground = svc.send(request.sessionId, { text: "Start a background check" }, 77);
        await firstStarted;
        expect(svc.getGoal(request.sessionId).goal).toBeNull();

        // Stop leaves the job running, but its result must wait for the user.
        await svc.interrupt(request.sessionId, 77);
        expect(await foreground).toMatchObject({ ok: false, reason: "aborted_streaming" });
        expect(interrupts).toBe(1);
        expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(true);
        expect(svc.getGoal(request.sessionId).goal).toBeNull();
        expect(providerInputs).toHaveLength(1);
        expect(background.running.has(request.sessionId)).toBe(true);

        const completion = "Background check completed after Stop";
        background.complete(request.sessionId, completion);
        await settleBackgroundWakeup();

        expect(providerInputs).toHaveLength(1);
        expect(background.pending.get(request.sessionId)).toBe(completion);
        expect(emitted).toContainEqual({
          sessionId: request.sessionId,
          type: "background_agent_completed",
        });
        expect(background.dropped).toEqual([]);
        expect(starts).toHaveLength(1);
        expect(closed).toEqual([]);
        expect(mirrorOf(svc).hasSession(request.sessionId)).toBe(true);
        expect(svc.getGoal(request.sessionId).goal).toBeNull();

        await svc.send(request.sessionId, "Review the completed check", 77);
        await settleBackgroundWakeup();
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(providerInputs[1]!.injected).not.toBe(true);
        expect(providerInputs[1]!.text).toContain("Review the completed check");
        expect(providerInputs[1]!.text.split(completion)).toHaveLength(2);
        expect(background.pending.has(request.sessionId)).toBe(false);

        // Accepted user input also restores automatic delivery of later jobs.
        background.complete(request.sessionId, "Another check completed");
        await settleBackgroundWakeup();
        expect(providerInputs).toHaveLength(3);
        expect(providerInputs[2]).toMatchObject({ injected: true });
        expect(providerInputs[2]!.text).toContain("Another check completed");
      } finally {
        release();
        await foreground?.catch(() => {});
        await svc.stopAll();
      }
    },
  );

  test.each(["codex", "claude-code"] as const)(
    "%s automatically continues an ordinary session for background completion without Stop",
    async (kind) => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      try {
        await svc.start({ ...request, kind });
        background.running.add(request.sessionId);
        await svc.send(request.sessionId, "Start a background check", 77);
        expect(svc.getGoal(request.sessionId).goal).toBeNull();

        background.complete(request.sessionId, "Background check completed normally");
        await settleBackgroundWakeup();
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(providerInputs[1]).toMatchObject({ injected: true });
        expect(providerInputs[1]!.text).toContain("Background check completed normally");
        expect(background.pending.has(request.sessionId)).toBe(false);
        expect(background.dropped).toEqual([]);
        expect(starts).toHaveLength(1);
        expect(closed).toEqual([]);
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("Stop fences an already queued background wake and earlier queued user input", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerSend = async () => {
      if (providerInputs.length > 1) return;
      entered();
      await blocked;
    };
    providerInterrupt = async () => release();
    let foreground: ReturnType<typeof svc.send> | undefined;
    let queued: ReturnType<typeof svc.send> | undefined;
    try {
      await svc.start(request);
      foreground = svc.send(request.sessionId, "Launch background work", 77);
      await started;
      background.complete(request.sessionId, "Result queued before Stop");
      queued = svc.send(request.sessionId, "Input queued before Stop", 77);
      await svc.interrupt(request.sessionId, 77);
      expect(await foreground).toMatchObject({ reason: "aborted_streaming" });
      expect(await queued).toMatchObject({ reason: "aborted_streaming" });
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(1);
      expect(background.pending.get(request.sessionId)).toBe("Result queued before Stop");

      await svc.send(request.sessionId, "Continue after Stop", 77);
      await settleBackgroundWakeup();
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toContain("Result queued before Stop");
      expect(background.pending.size).toBe(0);
    } finally {
      release();
      await Promise.allSettled([foreground, queued]);
      await svc.stopAll();
    }
  });

  test("replacement, rejected input and injected reminders preserve Stop until real input", async () => {
    const background = backgroundDelivery();
    const userTurns: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
      userTurnStarted: (sessionId: string) => userTurns.push(sessionId),
    });
    try {
      await svc.start(request);
      await svc.send(request.sessionId, "Launch background work", 77);
      await svc.interrupt(request.sessionId, 77);
      background.complete(request.sessionId, "Retained result");
      await svc.start(request);
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(1);
      expect(background.pending.get(request.sessionId)).toBe("Retained result");
      expect(background.dropped).toEqual([]);

      await expect(
        sendWith(svc, request.sessionId, "Rejected input", 77, undefined, {
          beforeInput: async () => {
            throw new Error("Input rejected");
          },
          accepted: () => {
            throw new Error("Must not accept rejected input");
          },
        }),
      ).rejects.toThrow("Input rejected");
      // Only a message somebody sent is a new request for per-request host state
      // (a declined BrowserPanel request, a closed task window).
      expect(userTurns).toEqual([request.sessionId]);
      await svc.send(request.sessionId, { text: "Unrelated reminder", injected: true }, 77);
      expect(userTurns).toEqual([request.sessionId]);
      // Repeat the completion signal to exercise the wake gate after both sends.
      background.complete(request.sessionId, "Retained result");
      await settleBackgroundWakeup();
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toBe("Unrelated reminder");
      expect(background.pending.get(request.sessionId)).toBe("Retained result");

      await svc.send(request.sessionId, "Review the result", 77);
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(3);
      expect(providerInputs[2]!.text).toStartWith("Review the result\n\n<system-reminder>\n");
      expect(providerInputs[2]!.text).toContain("Retained result");
      expect(background.pending.size).toBe(0);

      // A full business-session close releases Stop state as well as job custody.
      await svc.interrupt(request.sessionId, 77);
      await svc.stop(request.sessionId, 77);
      await svc.start(request);
      background.complete(request.sessionId, "Result after reopening");
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(4);
      expect(providerInputs[3]!.text).toContain("Result after reopening");
    } finally {
      await svc.stopAll();
    }
  });

  test("a native worker run still owning the Session refuses a new external run before it claims runId", async () => {
    let workerRunning = true;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      assertRunAdmissible: (sessionId: string) => {
        if (workerRunning && sessionId === request.sessionId)
          throw new Error("该会话正在执行上一轮任务");
      },
    });
    try {
      await svc.start(request);
      // The worker run (e.g. Mimi's delegation) currently owns the Session.
      const manager = new SessionManager();
      manager.startSessionRun(
        manager.readSessionState(request.sessionId)!,
        "worker-run",
        "pet-delegation:x",
      );
      const emittedBefore = emitted.length;
      await expect(
        svc.send(request.sessionId, { text: "继续", clientMessageId: "user-continue" }, 77),
      ).rejects.toThrow("该会话正在执行上一轮任务");
      const state = new SessionManager().readSessionState(request.sessionId)!;
      expect(state.runId).toBe("worker-run");
      expect(state.status).toBe("active");
      expect(providerInputs).toHaveLength(0);
      // Neither the user bubble nor a run start reached the stream.
      expect(emitted.slice(emittedBefore)).toEqual([]);

      // Once the worker run ended the same message is accepted normally.
      workerRunning = false;
      await svc.send(request.sessionId, { text: "继续", clientMessageId: "user-continue" }, 77);
      expect(providerInputs).toHaveLength(1);
      expect(new SessionManager().readSessionState(request.sessionId)!.runId).not.toBe(
        "worker-run",
      );
    } finally {
      await svc.stopAll();
    }
  });

  test("a worker run that claims the Session after admission is not taken over", async () => {
    // The worker may start its own turn (a background result) while this send
    // still awaits its setup, after Main last said the Session was free.
    let claim: (() => void) | undefined;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      userTurnStarted: async () => claim?.(),
    });
    try {
      await svc.start(request);
      claim = () => {
        const manager = new SessionManager();
        manager.startSessionRun(manager.readSessionState(request.sessionId)!, "worker-wake");
      };
      await expect(
        svc.send(request.sessionId, { text: "继续", clientMessageId: "raced" }, 77),
      ).rejects.toThrow("该会话正在执行另一轮任务");
      const state = new SessionManager().readSessionState(request.sessionId)!;
      expect(state).toMatchObject({ runId: "worker-wake", status: "active" });
      expect(state.outputRecoveryIncomplete).not.toBe(true);
      expect(providerInputs).toHaveLength(0);

      claim = undefined;
      await svc.send(request.sessionId, { text: "继续", clientMessageId: "raced" }, 77);
      expect(providerInputs).toHaveLength(1);
    } finally {
      await svc.stopAll();
    }
  });

  test("a send refused before its run starts leaves the earlier output readable", async () => {
    let changed = false;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      assertRunAdmissible: () => {
        if (changed) throw new Error("refused during setup");
      },
      userTurnStarted: () => {
        changed = refuse;
      },
    });
    let refuse = false;
    try {
      await svc.start(request);
      await svc.send(request.sessionId, { text: "one", clientMessageId: "one" }, 77);
      const before = new SessionManager().readSessionState(request.sessionId)!;
      refuse = true;
      await expect(
        svc.send(request.sessionId, { text: "two", clientMessageId: "two" }, 77),
      ).rejects.toThrow("refused during setup");
      const after = new SessionManager().readSessionState(request.sessionId)!;
      // Nothing was written, so nothing can be incomplete.
      expect(after.outputRecoveryIncomplete).not.toBe(true);
      expect(after).toMatchObject({ runId: before.runId!, status: before.status });
      expect(providerInputs).toHaveLength(1);

      refuse = changed = false;
      await svc.send(request.sessionId, { text: "two", clientMessageId: "two" }, 77);
      expect(providerInputs).toHaveLength(2);
    } finally {
      await svc.stopAll();
    }
  });

  for (const cut of ["inside a record", "after a whole record"] as const)
    test(`a disk that fills up ${cut} costs one turn: after a restart the Session continues and forks`, async () => {
      const flags = { external_agent_runtime: true, external_host_tools: true };
      // A fork records where it was created, so the workspace has to exist.
      const start = { ...request, cwd: testHome };
      let svc = service(flags);
      await svc.start(start);
      await svc.send(request.sessionId, { text: "kept answer", clientMessageId: "one" }, 77);
      const write = fs.writeSync;
      let full = false;
      const deny = () => Object.assign(new Error("no space left"), { code: "ENOSPC" });
      const hook = spyOn(fs, "writeSync").mockImplementation(((
        fd: number,
        data: Buffer,
        ...rest: number[]
      ) => {
        if (!full && data.includes("LOST")) {
          full = true;
          const size = cut === "inside a record" ? 40 : data.length;
          (write as any)(fd, data, 0, size, rest[2]);
          throw deny();
        }
        if (full) throw deny();
        return (write as any)(fd, data, ...rest);
      }) as typeof fs.writeSync);
      let failed: { ok: boolean; text?: string };
      try {
        failed = await svc.send(request.sessionId, { text: "LOST", clientMessageId: "two" }, 77);
      } finally {
        hook.mockRestore();
      }
      expect(full).toBe(true);
      expect(failed).toMatchObject({ ok: false });
      expect(failed.text).toContain("磁盘空间已满");
      expect(failed.text).toContain("disk is full");
      expect(providerInputs).toHaveLength(1);
      const fenced = new SessionManager().readSessionState(request.sessionId)!;
      expect(fenced).toMatchObject({ outputRecoveryIncomplete: true, status: "model_error" });

      // Space is back and the application restarts. Opening the Session heals it.
      await svc.stopAll();
      const root = sessionsRoot();
      const proof = fenced.outputJournalBinding!.coverageIdentity;
      expect(new SessionOutputSelfHeal(root, () => {}).heal(request.sessionId, proof)).toBe(true);
      const healed = new SessionManager().readSessionState(request.sessionId)!;
      expect(healed.outputRecoveryIncomplete).toBeUndefined();
      // The cut-off run is reported as cut off, never as finished.
      expect(healed.status).toBe("aborted_streaming");

      svc = service(flags);
      try {
        await svc.start(start);
        await svc.send(request.sessionId, { text: "continue", clientMessageId: "three" }, 77);
        expect(providerInputs).toHaveLength(2);
        const page = readOutputJournal(root, request.sessionId);
        expect(page).toMatchObject({ status: "ok", complete: true });
        const inputs = page.frames.flatMap(({ event }) =>
          event.type === "session_user_message" ? [event.clientMessageId] : [],
        );
        expect(inputs).toEqual(["one", "three"]);
        const turnIds = page.frames.flatMap(({ event, runId }) =>
          event.type === "turn_complete" ? [runId!] : [],
        );
        const manager = new SessionManager();
        const stream = readPublishedOutputStream(root, request.sessionId, {}, () => {});
        if (stream.status !== "ok") throw new Error(stream.status);
        const fork = manager.createSelectionFork(request.sessionId, {
          turnIds,
          incarnation: stream.incarnation,
          watermark: stream.next.sequence,
        });
        expect(fork.copiedEventCount).toBeGreaterThan(0);
      } finally {
        await svc.stopAll();
      }
    });

  test("Stop during input acceptance retains results and prevents that provider send", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    let stopping: Promise<void> | undefined;
    try {
      await svc.start(request);
      await svc.send(request.sessionId, "Launch background work", 77);
      await svc.interrupt(request.sessionId, 77);
      background.complete(request.sessionId, "Result before interrupted acceptance");

      const outcome = await sendWith(svc, request.sessionId, "Try to continue", 77, undefined, {
        beforeInput: async () => {},
        accepted: () => {
          stopping = svc.interrupt(request.sessionId, 77);
        },
      });
      await stopping;
      await settleBackgroundWakeup();
      expect(outcome).toMatchObject({ ok: false, reason: "aborted_streaming" });
      expect(providerInputs).toHaveLength(1);
      expect(background.pending.get(request.sessionId)).toBe(
        "Result before interrupted acceptance",
      );
      await svc.send(request.sessionId, "Continue for real", 77);
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).toContain("Result before interrupted acceptance");
      expect(background.pending.size).toBe(0);
    } finally {
      await stopping;
      await svc.stopAll();
    }
  });

  test.each([false, true])(
    "consumes background results within the Goal run, with Stop=%s",
    async (stop) => {
      let listener: ((sessionId: string, event: StreamEvent) => void) | undefined;
      let pending: string | undefined;
      let release!: () => void;
      let entered!: () => void;
      let completed!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const firstStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const finished = new Promise<void>((resolve) => {
        completed = resolve;
      });
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: {
          subscribe: (next: typeof listener) => {
            listener = next;
            return () => {
              listener = undefined;
            };
          },
          claimResults: () => {
            const result = pending;
            pending = undefined;
            return claimBackgroundMessage(result, (value) => {
              pending = value;
            });
          },
          hasPending: () => pending !== undefined,
          // Another job may still be running: queued results take precedence.
          hasRunning: () => true,
          dropSession: () => {
            pending = undefined;
          },
        },
      });
      await svc.start(request);
      const publish = () => {
        pending = "后台检查已完成：全部通过。";
        listener?.(request.sessionId, {
          type: "background_agent_completed",
          agentId: "test-child",
          description: "后台检查",
          status: "completed",
          enqueuedAt: Date.now(),
        });
      };
      providerInterrupt = async () => {
        release();
      };
      providerSend = async (args, input) => {
        if (providerInputs.length === 1) {
          entered();
          if (stop) await blocked;
          else publish();
          return;
        }
        expect(input.text).toContain("后台检查已完成：全部通过。");
        const goal = svc.getGoal(request.sessionId);
        await (args.registry as ToolRegistry).executeTool("complete_goal", {
          goalId: goal.goalId,
          revision: goal.revision,
        });
        completed();
      };
      const running = svc.send(request.sessionId, { text: "执行", goal: "收集后台检查结果" });
      await firstStarted;
      if (stop) {
        await svc.interrupt(request.sessionId, 77);
        await running;
        publish();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(providerInputs).toHaveLength(1);
        expect(pending).toBeDefined();
        const goal = svc.getGoal(request.sessionId);
        expect(goal.paused).toBe(true);
        await svc.updateGoal(
          request.sessionId,
          {
            paused: false,
            expectedGoalId: goal.goalId!,
            expectedRevision: goal.revision!,
          },
          77,
        );
      }
      await finished;
      await running;
      await new Promise((resolve) => setTimeout(resolve, 0));
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(pending).toBeUndefined();
      expect(starts).toHaveLength(1);
      expect(svc.getGoal(request.sessionId).goal).toBeNull();
      providerSend = undefined;
      pending = "A later background result after Goal Resume";
      listener?.(request.sessionId, {
        type: "background_agent_completed",
        agentId: "later-child",
        description: "later background work",
        status: "completed",
        enqueuedAt: Date.now(),
      });
      await settleBackgroundWakeup();
      expect(providerInputs).toHaveLength(3);
      expect(providerInputs[2]!.text).toContain("A later background result after Goal Resume");
      await svc.stopAll();
    },
  );

  test.each(["completed", "failed", "cancelled"] as const)(
    "parks a Goal until background work is %s, then wakes exactly once",
    async (status) => {
      let listener: ((sessionId: string, event: StreamEvent) => void) | undefined;
      let running = true;
      let pending: string | undefined;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: {
          subscribe: (next: typeof listener) => {
            listener = next;
            return () => {
              listener = undefined;
            };
          },
          claimResults: () => {
            const message = pending;
            pending = undefined;
            return claimBackgroundMessage(message, (value) => {
              pending = value;
            });
          },
          hasPending: () => pending !== undefined,
          hasRunning: (sessionId: string) => sessionId === request.sessionId && running,
          dropSession: () => {
            pending = undefined;
          },
        },
      });
      await svc.start(request);
      const manager = new SessionManager();
      providerSend = async (args, input) => {
        if (providerInputs.length === 1) return parkOnBackground(svc, args);
        expect(input.text).toContain(`后台任务结果：${status}`);
        expect(manager.readSessionState(request.sessionId)?.goalLifecycle?.phase).toBe("active");
        const goal = svc.getGoal(request.sessionId);
        await (args.registry as ToolRegistry).executeTool("complete_goal", {
          goalId: goal.goalId,
          revision: goal.revision,
        });
        finish();
      };
      try {
        const outcome = await svc.send(request.sessionId, {
          text: "启动后台任务",
          goal: "处理方案",
        });
        expect(outcome).toMatchObject({ reason: "completed", completionKind: "background_wait" });
        expect(providerInputs).toHaveLength(1);
        expect(mirrorOf(svc).isSessionRunning(request.sessionId)).toBe(false);
        const identity = svc.getGoal(request.sessionId);
        expect(identity).toMatchObject({ goal: "处理方案", paused: false });
        expect(manager.readSessionState(request.sessionId)).toMatchObject({
          lastCompletionKind: "background_wait",
          goalLifecycle: { phase: "waiting" },
        });
        expect(streamEvents.filter((event) => event.type === "turn_complete")).toMatchObject([
          { reason: "completed", completionKind: "background_wait" },
        ]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(providerInputs).toHaveLength(1);

        running = false;
        pending = `后台任务结果：${status}`;
        const event: StreamEvent = {
          type: "background_agent_completed",
          agentId: "cc-plan-job",
          description: "CC 方案",
          status,
          enqueuedAt: Date.now(),
        };
        listener?.(request.sessionId, event);
        listener?.(request.sessionId, event);
        await finished;
        await new Promise((resolve) => setTimeout(resolve, 0));
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(pending).toBeUndefined();
        expect(svc.getGoal(request.sessionId).goal).toBeNull();
        expect(manager.readSessionState(request.sessionId)).toMatchObject({
          goalLifecycle: { goalId: identity.goalId, phase: "terminal" },
        });
        // The wait is over; complete_goal ended the run (native core's goal_control_stop).
        expect(manager.readSessionState(request.sessionId)?.lastCompletionKind).toBe(
          "goal_control_stop",
        );
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("quitting while a Goal waits settles its clock; the next start continues it exactly once", async () => {
    const work = {
      subscribe: () => () => {},
      claimResults: () => undefined,
      hasPending: () => false,
      hasRunning: () => true,
      dropSession: () => {},
    };
    const flags = { external_agent_runtime: true, external_host_tools: true };
    const manager = new SessionManager();
    const first = service(flags, undefined, { backgroundWork: work });
    await first.start(request);
    providerSend = (args) => parkOnBackground(first, args);
    await first.send(request.sessionId, { text: "启动后台任务", goal: "等待渲染" });
    expect(first.getGoal(request.sessionId).progress?.runningSinceMs).toBeNumber();
    await first.stopAll();

    const left = manager.readSessionState(request.sessionId)!.goalLifecycle!;
    expect(left).toMatchObject({ phase: "waiting", waitKind: "background" });
    const second = service(flags, undefined, {
      backgroundWork: { ...work, hasRunning: () => false },
    });
    try {
      // Before anything runs the clock shows the time settled at the quit.
      const goal = second.getGoal(request.sessionId);
      expect(goal).toMatchObject({ paused: false });
      expect(goal.progress).not.toHaveProperty("runningSinceMs");
      expect(goal.progress?.activeMs).toBe(left.progress!.activeMs);

      const sent = providerInputs.length;
      const continued = Promise.withResolvers<void>();
      providerSend = async (args) => {
        const current = second.getGoal(request.sessionId);
        await (args.registry as ToolRegistry).executeTool("complete_goal", {
          goalId: current.goalId,
          revision: current.revision,
        });
        continued.resolve();
      };
      await second.start(request);
      const patch = {
        paused: false,
        expectedGoalId: goal.goalId!,
        expectedRevision: goal.revision!,
      };
      expect(await second.updateGoal(request.sessionId, patch)).toMatchObject({ updated: true });
      await continued.promise;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(providerInputs.length - sent).toBe(1);
      expect(providerInputs.at(-1)!.text).toContain("不会再返回结果");
    } finally {
      await second.stopAll();
    }
  });

  test("a paused waiting Goal retains its completion until the user resumes it", async () => {
    let listener: ((sessionId: string, event: StreamEvent) => void) | undefined;
    let pending: string | undefined;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        subscribe: (next: typeof listener) => {
          listener = next;
          return () => {};
        },
        claimResults: () => {
          const message = pending;
          pending = undefined;
          return claimBackgroundMessage(message, (value) => {
            pending = value;
          });
        },
        hasPending: () => pending !== undefined,
        hasRunning: () => true,
        dropSession: () => {},
      },
    });
    await svc.start(request);
    providerSend = (args) => parkOnBackground(svc, args);
    try {
      await svc.send(request.sessionId, { text: "执行", goal: "等待方案" });
      expect(providerInputs).toHaveLength(1);
      await svc.interrupt(request.sessionId, 77);
      pending = "方案已完成";
      listener?.(request.sessionId, {
        type: "background_agent_completed",
        agentId: "cc-plan",
        description: "方案",
        status: "completed",
        enqueuedAt: Date.now(),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(providerInputs).toHaveLength(1);
      expect(pending).toBe("方案已完成");
      const goal = svc.getGoal(request.sessionId);
      expect(goal.paused).toBe(true);
      providerSend = async (args, input) => {
        expect(input.text).toContain("方案已完成");
        const current = svc.getGoal(request.sessionId);
        await (args.registry as ToolRegistry).executeTool("complete_goal", {
          goalId: current.goalId,
          revision: current.revision,
        });
      };
      await svc.updateGoal(
        request.sessionId,
        {
          paused: false,
          expectedGoalId: goal.goalId!,
          expectedRevision: goal.revision!,
        },
        77,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(pending).toBeUndefined();
    } finally {
      await svc.stopAll();
    }
  });

  test.each([false, true])(
    "a goal parked on its question waits for the user's reply, holding background results (restart=%s)",
    async (restart) => {
      let listener: ((sessionId: string, event: StreamEvent) => void) | undefined;
      let pending: string | undefined;
      const background = {
        backgroundWork: {
          subscribe: (next: typeof listener) => {
            listener = next;
            return () => {};
          },
          claimResults: () => {
            const message = pending;
            pending = undefined;
            return claimBackgroundMessage(message, (value) => {
              pending = value;
            });
          },
          hasPending: () => pending !== undefined,
          hasRunning: () => false,
          dropSession: () => {},
        },
      };
      let svc = service(
        { external_agent_runtime: true, external_host_tools: true },
        undefined,
        background,
      );
      await svc.start(request);
      try {
        // Turn 1 asks; the goal keeps running. Turn 2 has nothing else left and
        // asks the same question again, which parks the goal on it.
        providerSend = async (args) => {
          const goal = svc.getGoal(request.sessionId);
          await (args.registry as ToolRegistry).executeTool("wait_for_user", {
            goalId: goal.goalId,
            revision: goal.revision,
            question: "允许新增三项权限并安装吗？",
          });
        };
        await svc.send(request.sessionId, { text: "安装面板", goal: "安装求职面板" });
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(providerInputs[1]!.text).toContain("has not yet answered");
        expect(svc.getGoal(request.sessionId)).toMatchObject({
          goal: "安装求职面板",
          paused: false,
        });
        expect(
          streamEvents.some(
            (event) =>
              event.type === "goal_progress" &&
              event.waitingForUser === "允许新增三项权限并安装吗？",
          ),
        ).toBe(true);
        expect(
          new SessionManager().readSessionState(request.sessionId)?.goalLifecycle,
        ).toMatchObject({
          phase: "waiting",
          waitKind: "user",
        });
        // Another process (a restart) reads the wait and its question back from disk.
        const restoredGoals = new ExternalRuntimeGoals(() => {});
        expect(restoredGoals.pendingQuestion(request.sessionId)).toBe("允许新增三项权限并安装吗？");
        expect(restoredGoals.isWaitingForUser(request.sessionId)).toBe(true);
        if (restart) {
          await svc.stopAll();
          svc = service(
            { external_agent_runtime: true, external_host_tools: true },
            undefined,
            background,
          );
          await svc.start(request);
        }

        pending = "后台检查已完成";
        listener?.(request.sessionId, {
          type: "background_agent_completed",
          agentId: "check",
          description: "检查",
          status: "completed",
          enqueuedAt: Date.now(),
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(pending).toBe("后台检查已完成");

        providerSend = async (args, input) => {
          // The reply ended the wait on disk: a process starting now finds none.
          expect(new ExternalRuntimeGoals(() => {}).isWaitingForUser(request.sessionId)).toBe(
            false,
          );
          expect(
            new SessionManager().readSessionState(request.sessionId)?.goalLifecycle?.phase,
          ).toBe("active");
          expect(input.text).toContain("允许，安装吧");
          expect(input.text).toContain("后台检查已完成");
          expect(input.text).not.toContain("has not yet answered");
          const goal = svc.getGoal(request.sessionId);
          await (args.registry as ToolRegistry).executeTool("complete_goal", {
            goalId: goal.goalId,
            revision: goal.revision,
          });
        };
        // The question may have appeared after a normal message claimed the
        // queue. The adapter must give the Host proof of non-delivery.
        const { control, mirror } = controlOf(svc);
        const renderer = createExternalRendererCommands({
          externalRuntimeControl: () => ({ ...control, send: svc.sendWithHooks.bind(svc) }),
          externalRuntimeMirror: mirror,
        });
        const result = await awaitInputAcceptance((progress) =>
          renderer("external/send", {
            sessionId: request.sessionId,
            clientMessageId: "ordinary",
            sessionInputToken: "reserved",
            text: "另外整理一份清单",
          }, 77, () => {}, 3, progress),
        );
        expect(result).toMatchObject({ status: "rejected" });
        expect(providerInputs).toHaveLength(2);
        const target = svc.getGoal(request.sessionId);
        const answer = {
          text: "允许，安装吧",
          goalReplyKey: goalReplyKey(target, target.waitingForUser),
        };
        expect(answer.goalReplyKey).toBeTruthy();
        await expect(
          svc.send(request.sessionId, {
            ...answer,
            goalReplyKey: goalReplyKey(target, "另一个问题？"),
          }),
        ).rejects.toThrow("no longer open");
        console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
        expect(providerInputs).toHaveLength(2);
        expect(svc.getGoal(request.sessionId).waitingForUser).toBe(target.waitingForUser);
        await svc.send(request.sessionId, answer);
        await expect(svc.send(request.sessionId, answer)).rejects.toThrow("no longer open");
        expect(providerInputs).toHaveLength(3);
        expect(svc.getGoal(request.sessionId).goal).toBeNull();
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("asking does not stop the goal: it continues beside the question, then parks when idle", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    let turn = 0;
    try {
      providerSend = async (args) => {
        turn += 1;
        const goal = svc.getGoal(request.sessionId);
        if (turn === 1) {
          await (args.registry as ToolRegistry).executeTool("wait_for_user", {
            goalId: goal.goalId,
            revision: goal.revision,
            question: "可以推送分支并开 PR 吗？",
            level: "consent",
          });
          return;
        }
        const emit = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
        // Turn 2 does other work; turns 3 and 4 do none.
        if (turn === 2)
          emit({
            type: "tool_use_start",
            toolCall: { id: "call-2", toolName: "Bash", arguments: { command: "bun test" } },
          } as StreamEvent);
        emit({ type: "text_delta", text: `第 ${turn} 轮` });
      };
      await svc.send(request.sessionId, { text: "优化", goal: "优化直到额度刷新" });
      // Asked (1), worked (2), idle and reminded (3), idle again and parked (4).
      expect(providerInputs).toHaveLength(4);
      expect(providerInputs[1]!.text).toContain("可以推送分支并开 PR 吗？");
      expect(providerInputs[3]!.text).toContain("<open_question>");
      expect(
        streamEvents.some(
          (event) =>
            event.type === "goal_progress" && event.openQuestion === "可以推送分支并开 PR 吗？",
        ),
      ).toBe(true);
      expect(streamEvents.findLast((event) => event.type === "goal_progress")).toMatchObject({
        waitingForUser: "可以推送分支并开 PR 吗？",
        waitingForUserDetail: { level: "consent" },
      });
      expect(new SessionManager().readSessionState(request.sessionId)?.goalLifecycle).toMatchObject(
        { phase: "waiting", waitKind: "user" },
      );
      expect(svc.getGoal(request.sessionId).paused).toBe(false);
    } finally {
      await svc.stopAll();
    }
  });

  test.each([
    "running",
    "late-owner",
    "parked",
    "desktop-wins",
    "revoked",
    "parked-revised",
    "parked-provider-unknown",
    "parked-disconnected",
    "running-partial-to-parked",
    "running-partial-reconnect",
    "running-legacy-history-only",
    "running-wire-retry",
    "running-wire-owner-change",
    "running-wire-owner-rebound",
    "running-wire-project-removed",
    "running-wire-root-replaced",
    "running-wire-trust-change",
    "running-wire-trust-inflight",
    "running-wire-reconnect",
    "running-delayed-steer",
    "running-unknown-steer",
    "parked-main-handoff-success",
    "parked-main-handoff-failure",
    "parked-main-handoff-inflight",
    "parked-main-handoff-conflict",
    "parked-main-queued-inflight",
    "parked-main-queued-conflict",
    "parked-main-queued-preaccept-failure",
    "parked-main-queued-stop",
    "parked-main-queued-revoke",
    "parked-preflight-profile-change",
    "parked-main-profile-handoff",
    "parked-main-profile-cold",
    "parked-main-profile-admission",
    "parked-main-profile-same-target",
    "parked-stop-independent-slot",
    "running-config-handoff",
    "parked-main-cold-replay",
    "parked-main-cold-inflight",
    "parked-main-cold-conflict",
    "parked-claim-retry",
    "parked-claim-repaired-history",
    "parked-claim-damaged-suffix",
    "parked-claim-independent-views",
    "parked-claim-reopen",
    "parked-claim-revoked",
    "parked-claim-revised",
    "parked-claim-corrupt",
    "parked-claim-unknown",
  ] as const)(
    "phone Goal consent uses the real Host and provider lifecycle (%s)",
    async (scenario) => {
      const parked = scenario.startsWith("parked");
      const setupBlocked = Promise.withResolvers<void>();
      const releaseSetup = Promise.withResolvers<void>();
      let userStartCheck: (() => Promise<void>) | undefined;
      let loseColdStartResult = false;
      let competingDesktopReply: Promise<unknown> | undefined;
      const cwd = join(realpathSync(testHome), "consent-project");
      mkdirSync(cwd);
      const project = await getProjectStore().createFromPath(cwd);
      const projectBinding = { projectId: project.id, mainRootId: project.roots[0]!.id };
      const manager = new SessionManager();
      const modelKey = "codex/consent-fixture";
      const {
        state: { sessionId },
      } = manager.create(cwd, modelKey, "codex");
      manager.migrateSessionMainRoot(sessionId, projectBinding, cwd);
      const other = manager.create(cwd, "fixture", "openai").state.sessionId;
      manager.migrateSessionMainRoot(other, projectBinding, cwd);
      const { state: readOnly } = manager.create(
        cwd,
        modelKey,
        "codex",
        undefined,
        null,
        "desktop",
        "pet",
      );
      manager.migrateSessionMainRoot(readOnly.sessionId, projectBinding, cwd);
      const repairedHistory =
        scenario === "parked-claim-repaired-history" || scenario === "parked-claim-damaged-suffix";
      if (repairedHistory) {
        const root = sessionsRoot();
        const { state, transcript } = manager.resume(sessionId);
        const base = transcript.getEvents()[0]!.id;
        const user = transcript.appendMessage("user", "Earlier question", {
          clientMessageId: "before-repair",
        });
        manager.startSessionRun(state, user.id);
        const journal = new SessionOutputJournal(root, sessionId, user.id, base);
        journal.append(outputUserMessage(user.data, sessionId, cwd));
        journal.append({ type: "session_started", sessionId, promptTokens: 0 });
        transcript.appendMessage("assistant", "Earlier answer");
        journal.append({ type: "text_delta", text: "Earlier answer" });
        transcript.appendTurnBoundary();
        transcript.sync();
        journal.append({ type: "turn_complete", reason: "completed" });
        manager.updateSessionState(sessionId, { status: "completed" });
        new SessionOutputCoverageStore(() => root).record(sessionId, {
          unpaired: true,
          inputIds: [],
        });
        const recovery = new OutputHistoryRecovery(() => root);
        const authority = { key: "consent-history-fixture", assertCurrent() {} };
        const plan = recovery.plan(sessionId, authority);
        expect(plan.status).toBe("ready");
        if (plan.status !== "ready") throw new Error(plan.reason);
        expect(
          recovery.apply(sessionId, { planId: plan.planId, acceptHistoricalGap: true }, authority),
        ).toMatchObject({ status: "applied", historicalGap: true });
      }
      let owner: number | undefined;
      let ownerRevision = 1;
      let onConsentFrame: (() => void) | undefined;
      let svc!: Service;
      const mirror = new ExternalRuntimeMirror();
      const openHost = (epoch: number) => {
        const { port1, port2 } = new MessageChannel();
        const hosted = serveExternalRuntimeControl(nodePrivatePort(port1), (callbacks) => {
          svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
            mainCallbacks: callbacks,
            userTurnStarted: (id: string) => (id === sessionId ? userStartCheck?.() : undefined),
            readMainAuthority: () => ({ projectTrusted: true, projectBinding }),
            registerSession: (_: string, _cwd: string, id?: number) => {
              owner = id;
            },
            releaseSession: () => {
              owner = undefined;
            },
          });
          return svc;
        });
        const { control, close } = connectExternalRuntimeControl(
          nodePrivatePort(port2),
          hosted.call,
          epoch,
          () => true,
          mirror,
          () => {},
        );
        return {
          control,
          renderer: hosted.renderer,
          close: async () => {
            close();
            await hosted.close();
          },
        };
      };
      let host = openHost(1);
      const bridge = {
        panelOwnerWebContentsId: (id: string) => (id === sessionId ? owner : undefined),
        getLastRunContext: () => ({}),
        sessionPanelOwnerRevision: () => ownerRevision,
        isSessionRunning: () => false,
      };
      const devices = new TrustedDeviceStore(join(testHome, "fixture-devices.json"));
      const remote = new RemoteHostManager({
        devices,
        onClientEvent: (event) => {
          const handling = orchestrator.handleMobileClientEvent(
            event as AuthenticatedMobileClientEvent,
          );
          if (event.type === "goal.consent.reply") onConsentFrame?.();
          return handling;
        },
      });
      const orchestrator = new MobileRemoteOrchestrator({
        remote,
        getBridge: () => bridge as never,
        getExternalRuntimeControl: () => host.control,
        externalRuntimeMirror: mirror,
        uploads: {} as never,
        pendingApprovals: new PendingMobileApprovals(),
        approvalLog: {} as never,
        broadcastToWindows: () => {},
        startMobileRuntime: async (start) => {
          await startMobileExternalRuntime(
            {
              control: () => host.control,
              mirror,
              bridge: () => bridge,
              windows: () => [{ isDestroyed: () => false, webContents: { id: 77 } } as never],
              history: async () => [],
            },
            start,
          );
          if (loseColdStartResult) {
            loseColdStartResult = false;
            throw new Error("fixture lost the cold runtime start result");
          }
        },
      });

      remote.on("viewer-offline", ({ viewerId }) => orchestrator.releaseViewer(viewerId));
      const { url } = await remote.start({ host: "127.0.0.1", port: 0 });
      const sockets: WebSocket[] = [];
      async function connect(pairedId?: string) {
        const ws = new WebSocket(url.replace("http:", "ws:") + "/ws");
        sockets.push(ws);
        const received: MobileServerEvent[] = [];
        ws.addEventListener("message", (message) => received.push(JSON.parse(message.data)));
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener("open", () => resolve(), { once: true });
          ws.addEventListener("error", reject, { once: true });
        });
        const send = (event: object) => ws.send(JSON.stringify(event));
        async function wait<T extends MobileServerEvent["type"]>(
          type: T,
          matches: (event: Extract<MobileServerEvent, { type: T }>) => boolean = () => true,
          after = 0,
        ): Promise<Extract<MobileServerEvent, { type: T }>> {
          const deadline = Date.now() + 1800;
          while (Date.now() < deadline) {
            const found = received.find(
              (event, index) =>
                index >= after &&
                event.type === type &&
                matches(event as Extract<MobileServerEvent, { type: T }>),
            );
            if (found) return found as Extract<MobileServerEvent, { type: T }>;
            await Bun.sleep(5);
          }
          throw new Error(
            `Timed out waiting for ${type} (received: ${received.map((e) => e.type)})`,
          );
        }
        const secretHash = "local-consent-test-secret";
        let deviceId = pairedId;
        if (!deviceId) {
          const token = new URL(remote.createPairingUrl().url).searchParams.get("pairing");
          send({ type: "pair.complete", token, name: "Fixture device", secretHash });
          deviceId = (await wait("pair.ok")).device.id;
        }
        send({ type: "auth.device", deviceId, secretHash });
        await wait("auth.ok");
        return { ws, deviceId, send, wait, received };
      }

      __setTrustFileForTest(join(testHome, "consent-trust.json"));
      const question = "可写入临时夹具吗？";
      const initialCardReceived = Promise.withResolvers<void>();
      const hold = Promise.withResolvers<void>();
      let turn: ReturnType<Service["send"]> | undefined;
      try {
        await setTrust(cwd, "trusted");
        const start = () =>
          svc.start({ ...request, sessionId, cwd, modelKey, model: "consent-fixture" });
        if (scenario !== "late-owner") await start();
        const phone = await connect();
        phone.send({ type: "session.select", sessionId, goalConsentId: "first" });
        await phone.wait("permission.mode");
        if (scenario === "late-owner") await start();
        const observer = await connect(phone.deviceId);
        observer.send({ type: "session.select", sessionId: other, goalConsentId: "other" });
        await observer.wait("permission.mode");

        providerSend = async (args) => {
          const goal = svc.getGoal(sessionId);
          const result = await (args.registry as ToolRegistry).executeTool("wait_for_user", {
            goalId: goal.goalId,
            revision: goal.revision,
            question,
            level: "consent",
          });
          expect(JSON.parse(result.result!)).toMatchObject({ ok: true });
          // The fixture shares an event loop across Host, Main and the phone.
          // Let the live card reach the phone before driving the rounds that park it.
          await (parked ? initialCardReceived.promise : hold.promise);
        };
        turn = svc.send(sessionId, { text: "Start the offline fixture", goal: "Fixture Goal" }, 77);
        void turn.catch(() => {});
        const live = await phone.wait("goal.consent.state", (e) => !!e.consent);
        expect(live).toMatchObject({
          sessionId,
          selectionId: "first",
          consent: { text: question },
        });
        initialCardReceived.resolve();

        const activeState = manager.readSessionState(sessionId)!;
        manager.updateSessionState(readOnly.sessionId, {
          goalLifecycle: activeState.goalLifecycle,
        });
        observer.send({
          type: "session.select",
          sessionId: readOnly.sessionId,
          goalConsentId: "read-only",
        });
        await observer.wait("permission.mode", (e) => e.sessionId === readOnly.sessionId);
        expect(observer.received.some((e) => e.type === "goal.consent.state")).toBe(false);

        let answeringPhone = phone;
        let snapshot = live;
        if (parked) {
          await turn;
          expect(svc.getGoal(sessionId).waitingForUser).toBe(question);
          await svc.stop(sessionId, 77); // Cold Host and a fresh socket recover from storage.
          phone.ws.close();
          answeringPhone = await connect(phone.deviceId);
          answeringPhone.send({ type: "session.select", sessionId, goalConsentId: "reopened" });
          snapshot = await answeringPhone.wait("goal.consent.state", (e) => !!e.consent);
          expect(snapshot.consent).toMatchObject({ text: question });
          expect(snapshot.consent?.requestId).not.toBe(live.consent?.requestId);
        }
        const { requestId, goalId, revision } = snapshot.consent!;
        const reply = {
          type: "goal.consent.reply",
          sessionId,
          selectionId: snapshot.selectionId,
          requestId,
          goalId,
          revision,
          decision: parked ? "disagree" : "agree",
        };
        observer.send(reply);
        expect(await observer.wait("goal.consent.result")).toMatchObject({ ok: false });
        const key = goalReplyKey({ goalId, revision }, question)!;

        const wireReply = async (frame = reply, socket = answeringPhone) => {
          const offset = socket.received.length;
          socket.send(frame);
          return await socket.wait(
            "goal.consent.result",
            (e) => e.requestId === frame.requestId,
            offset,
          );
        };
        const rowsFor = (operationId: string) =>
          manager
            .resume(sessionId)
            .transcript.getEvents("message")
            .filter((event) => event.data.clientMessageId === operationId);
        const ownerWindow = () => ({ isDestroyed: () => false, webContents: { id: 77 } }) as never;
        const startRequest = {
          ...request,
          sessionId,
          cwd,
          mainRoot: cwd,
          modelKey,
          model: "consent-fixture",
        };
        const mainSubmission = (
          control = host.control,
          initialContext: () => Promise<string | undefined> = async () => undefined,
        ) =>
          createExternalRuntimeHostSubmission({
            control: () => control,
            mirror,
            ownerWindow,
            sessions: manager,
            initialContext,
            resolveStartWorkspace: (id, cwd) =>
              resolveExternalRuntimeStartWorkspace(id, cwd, { sessions: manager }),
          });

        if (scenario === "running-config-handoff") {
          const live = liveSession(svc, sessionId)!;
          const changed = { ...startRequest, permissionMode: "acceptEdits" as const };
          const locked = { code: "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED" };
          await expect(host.control.ensureContinuation(changed)).rejects.toMatchObject(locked);
          const second = Promise.withResolvers<void>();
          const done = Promise.withResolvers<void>();
          const epoch = mirror.runtimeEpoch(sessionId);
          const startCount = starts.length;
          const closeCount = closed.length;
          const operationId = "config-race";
          let openAfterIdle = false;
          live.releaseIdle = async () => {
            hold.resolve();
            await second.promise;
            openAfterIdle = mirror.isSessionRunning(sessionId);
            return true;
          };
          providerSend = async (_args, input) => {
            if (input.injected) {
              second.resolve();
              await done.promise;
            }
          };
          try {
            const result = await mainSubmission().run({
              sessionId,
              task: "New task",
              clientMessageId: operationId,
              permissionMode: changed.permissionMode,
              requireExisting: true,
            });
            expect(result).toMatchObject({ ok: false, ...locked });
            expect(openAfterIdle).toBe(true);
            expect(mirror.runtimeEpoch(sessionId)).toBe(epoch);
            expect(liveSession(svc, sessionId)).toBe(live);
            expect(starts).toHaveLength(startCount);
            expect(closed).toHaveLength(closeCount);
            expect(rowsFor(operationId)).toHaveLength(0);
            expect(
              providerInputs.filter((input) => input.clientMessageId === operationId),
            ).toHaveLength(0);
          } finally {
            done.resolve();
          }
          return;
        }

        if (scenario.startsWith("parked-main-queued-")) {
          const operationId = "queued-admission-handoff";
          const inputsBeforeAdmission = providerInputs.length;
          const text = "Input taken while the retry is queued";
          const conflict = scenario === "parked-main-queued-conflict";
          const fail = scenario === "parked-main-queued-preaccept-failure";
          const stop = scenario === "parked-main-queued-stop";
          const revoke = scenario === "parked-main-queued-revoke";
          const holderId = revoke ? "accepted-before-revocation" : operationId;
          const queued = Promise.withResolvers<void>();
          const entered = Promise.withResolvers<void>();
          const timing: string[] = [];
          let original: ReturnType<typeof host.control.send> | undefined;
          let retryTurn: typeof original;
          let queue: Set<object> | undefined;
          let queuedTurn: object | undefined;
          let restoreQueue = () => {};
          const params = {
            sessionId,
            task: conflict ? "Different input for the same operation" : text,
            clientMessageId: operationId,
            requireExisting: true,
          };
          if (!revoke) {
            userStartCheck = async () => {
              timing.push("original holds admission");
              setupBlocked.resolve();
              await releaseSetup.promise;
              userStartCheck = undefined;
              if (fail) throw new Error("Original producer failed before acceptance");
            };
          }
          providerSend = async (cli, input) => {
            if (input.clientMessageId === holderId) {
              timing.push("provider suspended");
              entered.resolve();
              await hold.promise;
            }
            if (revoke) return;
            await (cli.registry as ToolRegistry).executeTool("complete_goal", {
              goalId,
              revision,
              summary: "fixture",
            });
          };
          const main = mainSubmission({
            ...host.control,
            send: async (...args) => {
              original = host.control.send(
                sessionId,
                { ...(args[1] as { text: string }), text, clientMessageId: holderId },
                77,
              );
              void original.catch(() => {});
              await (revoke ? entered.promise : setupBlocked.promise);
              const entry = (
                svc as unknown as { sessions: Map<string, { queuedTurns: Set<object> }> }
              ).sessions.get(sessionId)!;
              queue = entry.queuedTurns;
              const add = queue.add;
              const added = spyOn(queue, "add").mockImplementation(function (item) {
                const value = add.call(this, item);
                queuedTurn = item;
                timing.push("Main retry queued");
                queued.resolve();
                return value;
              });
              restoreQueue = () => added.mockRestore();
              retryTurn = host.control.send(...args);
              return retryTurn;
            },
          });
          let returned = false;
          const pending = main.run(params).then((result) => {
            returned = true;
            timing.push("Main retry returned");
            return result;
          });
          try {
            await Promise.race([
              queued.promise,
              pending.then(() => {
                throw new Error("Main retry returned before it queued");
              }),
            ]);
            expect(returned).toBe(false);
            expect(rowsFor(operationId)).toHaveLength(0);
            expect(
              providerInputs.filter((input) => input.clientMessageId === operationId),
            ).toHaveLength(0);
            if (revoke) {
              const accepted = rowsFor(holderId);
              expect(accepted).toHaveLength(1);
              const holderReceipt = { operationId: holderId, sessionId, turnId: accepted[0]!.id };
              await setProjectTrustWithRevocation(cwd, "untrusted", {
                setTrust,
                revokeExternalRuntimeTrust: (path) => host.control.revokeProjectTrust(path),
              });
              expect(
                await Promise.race([pending, Bun.sleep(750).then(() => "waited for provider")]),
              ).toMatchObject({ ok: false, code: "EXTERNAL_RUNTIME_SUBMISSION_STOPPED" });
              expect(queue?.size).toBe(0);
              expect(queuedTurn).toMatchObject({ cancel: undefined, observeAcceptance: undefined });
              hold.resolve();
              expect(await original).toMatchObject({
                ok: false,
                reason: "aborted_streaming",
                receipt: holderReceipt,
              });
              expect(rowsFor(holderId).map((row) => row.id)).toEqual([holderReceipt.turnId]);
              expect(rowsFor(operationId)).toHaveLength(0);
              expect(
                providerInputs.slice(inputsBeforeAdmission).map((input) => input.clientMessageId),
              ).toEqual([holderId]);
              return;
            }
            if (stop) {
              await host.control.interrupt(sessionId, 77);
              expect(queue?.size).toBe(0);
              expect(queuedTurn).toMatchObject({ cancel: undefined, observeAcceptance: undefined });
              // Stop must settle the retry even while the original holds admission.
              expect(await pending).toEqual({ ok: false });
              releaseSetup.resolve();
              expect(await original).toMatchObject({ ok: false, reason: "aborted_streaming" });
              expect(rowsFor(operationId)).toHaveLength(0);
              expect(
                providerInputs.filter((input) => input.clientMessageId === operationId),
              ).toHaveLength(0);
              expect(svc.getGoal(sessionId).paused).toBe(true);
              return;
            }
            releaseSetup.resolve();
            await entered.promise;
            if (fail)
              await expect(original!).rejects.toThrow("Original producer failed before acceptance");

            const rows = rowsFor(operationId);
            expect(rows).toHaveLength(1);
            const receipt = { operationId, sessionId, turnId: rows[0]!.id };
            const cold = await mainSubmission().run(params);
            expect(cold).toMatchObject(
              conflict
                ? { ok: false, code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT" }
                : { ok: false, uncertain: true, receipt },
            );
            expect(
              await Promise.race([pending, Bun.sleep(750).then(() => "waited for provider")]),
            ).toEqual(fail ? { ok: true, receipt } : cold);
            expect(queue?.size).toBe(0);
            expect(queuedTurn).toMatchObject({ cancel: undefined, observeAcceptance: undefined });
            timing.push("provider released");
            hold.resolve();
            if (!fail) expect(await original).toMatchObject({ ok: true, receipt });
            if (fail) expect(await retryTurn).toMatchObject({ ok: true, receipt });
            expect(await mainSubmission().run({ ...params, task: text })).toEqual({
              ok: true,
              receipt,
            });
            expect(timing.indexOf("Main retry returned")).toBeLessThan(
              timing.indexOf("provider released"),
            );
            expect(rowsFor(operationId).map((row) => row.id)).toEqual([receipt.turnId]);
            expect(
              providerInputs.filter((input) => input.clientMessageId === operationId),
            ).toHaveLength(1);
            expect(providerInputs).toHaveLength(inputsBeforeAdmission + 1);
            console.info("MAIN_QUEUED_RECEIPT", { scenario, timing, receipt, rows: 1, inputs: 1 });
          } finally {
            releaseSetup.resolve();
            hold.resolve();
            restoreQueue();
            await pending;
            await original?.catch(() => {});
          }
          return;
        }

        if (scenario.startsWith("parked-main-handoff-")) {
          const operationId = "admission-handoff";
          const text = "Input taken by the competing producer";
          const inFlight = scenario === "parked-main-handoff-inflight";
          const fail = scenario === "parked-main-handoff-failure";
          const conflict = scenario === "parked-main-handoff-conflict";
          const entered = Promise.withResolvers<void>();
          const interleaved = Promise.withResolvers<void>();
          let original: ReturnType<typeof host.control.send> | undefined;
          const input = { text: conflict ? "Changed input" : text, clientMessageId: operationId };
          const params = {
            sessionId,
            task: input.text,
            clientMessageId: operationId,
            requireExisting: true,
          };
          const main = mainSubmission({
            ...host.control,
            send: async (...args) => {
              providerSend = async (cli) => {
                entered.resolve();
                if (fail) throw new Error("controlled provider failure");
                if (inFlight) await hold.promise;
                await (cli.registry as ToolRegistry).executeTool("complete_goal", {
                  goalId,
                  revision,
                  summary: "fixture",
                });
              };
              original = host.control.send(sessionId, { ...(args[1] as typeof input), text }, 77);

              await entered.promise;

              if (!inFlight) await original;
              const replay = host.control.send(...args);

              interleaved.resolve();
              return replay;
            },
          });
          const pending = main.run(params);
          try {
            await Promise.race([
              interleaved.promise,
              pending.then((result) => {
                throw new Error(JSON.stringify(result));
              }),
            ]);

            const rows = rowsFor(operationId);
            expect(rows).toHaveLength(1);
            const receipt = { operationId, sessionId, turnId: rows[0]!.id };
            const result = conflict
              ? { ok: false, code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT" }
              : inFlight
                ? { ok: false, uncertain: true, receipt }
                : fail
                  ? { ok: false, message: "controlled provider failure", receipt }
                  : { ok: true, receipt };
            expect(
              await Promise.race([pending, Bun.sleep(750).then(() => "waited for provider")]),
            ).toMatchObject(result);

            expect(await mainSubmission().run(params)).toMatchObject(result);
            if (conflict) {
              await rejects(host.control.prepareSubmission(startRequest, input, undefined, true), {
                code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT",
              });
            } else {
              expect(
                await host.control.prepareSubmission(startRequest, input, undefined, true),
              ).toMatchObject({
                receipt: {
                  ok: !inFlight && !fail,
                  reason: inFlight ? "replay_incomplete" : fail ? "model_error" : "completed",
                  receipt,
                },
              });
            }
            hold.resolve();
            expect(await original).toMatchObject({ ok: !fail, receipt });
            if (inFlight) expect(await mainSubmission().run(params)).toEqual({ ok: true, receipt });
            expect(rowsFor(operationId)).toHaveLength(1);
            expect(
              providerInputs.filter((input) => input.clientMessageId === operationId),
            ).toHaveLength(1);
          } finally {
            hold.resolve();
            await pending;
          }
          return;
        }
        if (scenario === "parked-stop-independent-slot") {
          userStartCheck = async () => {
            setupBlocked.resolve();
            await releaseSetup.promise;
          };
          const offset = answeringPhone.received.length;
          answeringPhone.send(reply);
          try {
            await setupBlocked.promise;
            const { state: otherWork } = manager.create(cwd, modelKey, "codex");
            manager.migrateSessionMainRoot(otherWork.sessionId, projectBinding, cwd);
            providerSend = async () => {};
            const otherStarted = await host.control.ensure({
              ...request,
              sessionId: otherWork.sessionId,
              cwd,
              mainRoot: cwd,
              modelKey,
              model: "consent-fixture",
            });
            const otherResult = await host.control.send(
              otherWork.sessionId,
              {
                text: "Independent Session",
                clientMessageId: "independent",
                submissionTarget: otherStarted.submissionTarget,
              },
              77,
            );
            const otherRows = manager
              .resume(otherWork.sessionId)
              .transcript.getEvents("message")
              .filter((row) => row.data.clientMessageId === "independent");
            expect(otherRows).toHaveLength(1);
            expect(otherResult).toMatchObject({
              ok: true,
              receipt: {
                operationId: "independent",
                sessionId: otherWork.sessionId,
                turnId: otherRows[0]!.id,
              },
            });
            await host.renderer("external/interrupt", { sessionId }, 77, () => {});
            releaseSetup.resolve();
            const result = await answeringPhone.wait(
              "goal.consent.result",
              (event) => event.requestId === requestId,
              offset,
            );
            const state = manager.readSessionState(sessionId);
            const rows = manager
              .resume(sessionId)
              .transcript.getEvents("message")
              .filter((e) => e.data.clientMessageId === requestId).length;

            expect(result.ok).toBe(false);
            expect(state?.goalLifecycle?.phase).toBe("paused");
            expect(rows).toBe(0);
            expect(
              providerInputs.filter((input) => input.clientMessageId === requestId),
            ).toHaveLength(0);
          } finally {
            releaseSetup.resolve();
          }
          return;
        }
        if (scenario.startsWith("parked-main-profile-")) {
          for (const name of ["reviewer", "writer"]) {
            saveWorkspaceProfile({
              name,
              label: name,
              basePreset: "general",
              mainInstruction: "Act as " + name,
            });
          }
          const reviewer = { ...startRequest, workspaceProfile: "reviewer" };
          const writer = { ...startRequest, workspaceProfile: "writer" };
          // The parked thread was started without a persona: a strict
          // continuation may not silently answer from it as another persona.
          await expect(host.control.ensureContinuation(reviewer)).rejects.toMatchObject({
            code: "EXTERNAL_RUNTIME_PROFILE_CHANGED",
          });
          // Selecting the persona on Desktop starts its own provider thread.
          const initial = await host.control.ensure(reviewer);
          const preflight = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          const providerFinished = Promise.withResolvers<void>();
          const op = "pending-original-profile";
          const roles: string[] = [];
          providerSend = async (args, input) => {
            if (input.clientMessageId === op)
              roles.push(
                args.developerInstructions.includes("Act as writer") ? "writer" : "reviewer",
              );
            await (args.registry as ToolRegistry).executeTool("complete_goal", {
              goalId,
              revision,
              summary: "fixture",
            });
            providerFinished.resolve();
          };
          const wait = async () => {
            preflight.resolve();
            await resume.promise;
          };
          const cold = scenario === "parked-main-profile-cold";
          const admission = scenario === "parked-main-profile-admission";
          const sameTarget = scenario === "parked-main-profile-same-target";
          if (admission) userStartCheck = wait;
          const control = { ...host.control };
          if (cold)
            control.lookupSubmission = async (...args) => {
              await wait();
              return host.control.lookupSubmission(...args);
            };
          if (sameTarget)
            control.send = async (...args) => {
              await wait();
              return host.control.send(...args);
            };
          const main = mainSubmission(control, async () => {
            if (!cold && !admission && !sameTarget) await wait();
            return undefined;
          });
          const pending = main.runBound({
            sessionId,
            text: "Input for reviewer",
            clientMessageId: op,
          });
          try {
            await Promise.race([
              preflight.promise,
              pending.then((o) => {
                throw Error(JSON.stringify(o));
              }),
            ]);
            if (sameTarget) {
              const replacement = await svc.start(reviewer);
              expect(svc.view(sessionId)?.runtimeEpoch).not.toBe(initial.runtimeEpoch);
              expect(svc.submissionTarget(replacement)).toBe(initial.submissionTarget);
            } else {
              // Desktop selects another digital human while Main's input waits.
              await host.control.ensure(writer);
            }
            resume.resolve();
            const result = await pending;
            if (sameTarget) {
              await providerFinished.promise;
              const rows = rowsFor(op);
              expect(rows).toHaveLength(1);
              expect(result).toMatchObject({
                started: true,
                receipt: { operationId: op, sessionId, turnId: rows[0]!.id },
              });
              expect(roles).toEqual(["reviewer"]);
            } else {
              expect(result).toMatchObject({
                started: false,
                code: "EXTERNAL_RUNTIME_TARGET_CHANGED",
              });
              expect(roles).toEqual([]);
              expect(rowsFor(op)).toHaveLength(0);
              expect(providerInputs.filter((input) => input.clientMessageId === op)).toHaveLength(
                0,
              );
            }
          } finally {
            resume.resolve();
            await pending;
          }
          return;
        }
        if (scenario === "parked-preflight-profile-change") {
          userStartCheck = async () => {
            setupBlocked.resolve();
            await releaseSetup.promise;
          };
          const pending = wireReply(reply);
          await setupBlocked.promise;
          saveWorkspaceProfile({ name: "reviewwriter", label: "Writer", basePreset: "general" });
          manager.updateSessionState(sessionId, { workspaceProfile: "reviewwriter" });
          releaseSetup.resolve();
          const answer = await pending;
          const rows = manager
            .resume(sessionId)
            .transcript.getEvents("message")
            .filter((e) => e.data.clientMessageId === requestId);
          expect(answer.ok).toBe(false);
          expect(rows).toHaveLength(0);
          expect(providerInputs.filter((i) => i.text.startsWith("Disagree"))).toHaveLength(0);
          return;
        }
        if (scenario === "running-delayed-steer" || scenario === "running-unknown-steer") {
          const confirm = Promise.withResolvers<void>();
          const continuationEntered = Promise.withResolvers<void>();
          const finish = Promise.withResolvers<void>();
          const timing: string[] = [];
          const steers: string[] = [];
          const continuations: ExternalRuntimeTurnInput[] = [];
          const session = liveSession(svc, sessionId)!;
          session.steer = async (text) => {
            steers.push(text);
            timing.push("steer dispatched");
            await confirm.promise;
            timing.push("steer settled");
            if (scenario === "running-unknown-steer") throw new Error("Lost steer confirmation");
          };
          try {
            const first = await wireReply();
            const rows = rowsFor(requestId);
            expect(rows).toHaveLength(1);
            const receipt = { operationId: requestId, turnId: rows[0]!.id, delivery: "unknown" };
            expect(first).toMatchObject({ ok: true, sessionId, receipt });
            providerSend = async (cli, input) => {
              if (input.injected) {
                continuations.push(input);
                timing.push("continuation dispatched");
                continuationEntered.resolve();
                await finish.promise;
              }
              await (cli.registry as ToolRegistry).executeTool("complete_goal", {
                goalId,
                revision,
                summary: "fixture",
              });
            };
            hold.resolve();
            await continuationEntered.promise;
            expect(timing).toEqual(["steer dispatched", "continuation dispatched"]);
            expect(steers).toHaveLength(1);
            expect(steers[0]).toContain(JSON.stringify({ question, answer: "Agree" }));
            expect(continuations).toHaveLength(1);
            expect(continuations[0]!.text).not.toContain(
              "The user answered the open Goal question:",
            );
            expect(await wireReply()).toMatchObject({ ok: true, receipt });
            confirm.resolve();
            const delivery = scenario === "running-delayed-steer" ? "delivered" : "unknown";
            if (delivery === "delivered") {
              for (
                let n = 0;
                n < 100 &&
                manager.readSessionState(sessionId)?.externalGoalReply?.phase !== "delivered";
                n++
              )
                await Bun.sleep(5);
            }
            expect(await wireReply()).toMatchObject({
              ok: true,
              receipt: { ...receipt, delivery },
            });
            expect(timing).toEqual([
              "steer dispatched",
              "continuation dispatched",
              "steer settled",
            ]);
            expect(rowsFor(requestId)).toHaveLength(1);
          } finally {
            confirm.resolve();
            hold.resolve();
            finish.resolve();
            await turn;
          }
          return;
        }

        if (
          scenario === "running-wire-owner-change" ||
          scenario === "running-wire-owner-rebound" ||
          scenario === "running-wire-project-removed" ||
          scenario === "running-wire-root-replaced" ||
          scenario === "running-wire-trust-change" ||
          scenario === "running-wire-trust-inflight" ||
          scenario === "running-wire-reconnect"
        ) {
          const revokeTrust = async () => {
            await setProjectTrustWithRevocation(cwd, "untrusted", {
              setTrust,
              revokeExternalRuntimeTrust: (path) => host.control.revokeProjectTrust(path),
            });
            expect(liveSession(svc, sessionId)).toBeUndefined();
            expect(mirror.runtimeEpoch(sessionId)).toBeUndefined();
          };
          const assertRefused = (event: Awaited<ReturnType<typeof wireReply>>) => {
            expect(event.ok).toBe(false);
            expect(event.receipt).toBeUndefined();
          };
          const inputCount = providerInputs.length;
          if (scenario === "running-wire-trust-inflight") {
            const recorded = Promise.withResolvers<void>();
            const releaseResult = Promise.withResolvers<void>();
            const duplicateDispatched = Promise.withResolvers<void>();
            const answerRunningGoal = host.control.answerRunningGoal!;
            const answer = spyOn(host.control, "answerRunningGoal").mockImplementation(
              async (...args) => {
                const result = await answerRunningGoal(...args);
                recorded.resolve();
                await releaseResult.promise;
                return result;
              },
            );
            const offset = phone.received.length;
            phone.send(reply);
            try {
              await recorded.promise;
              expect(rowsFor(requestId)).toHaveLength(1);
              onConsentFrame = duplicateDispatched.resolve;
              phone.send(reply);
              await duplicateDispatched.promise;
              expect(
                phone.received.slice(offset).some((event) => event.type === "goal.consent.result"),
              ).toBe(false);
              await revokeTrust();
              releaseResult.resolve();
              const first = await phone.wait(
                "goal.consent.result",
                (e) => e.requestId === requestId,
                offset,
              );
              const second = await phone.wait(
                "goal.consent.result",
                (e) => e.requestId === requestId,
                phone.received.indexOf(first) + 1,
              );
              assertRefused(first);
              assertRefused(second);
              expect(answer).toHaveBeenCalledTimes(1);
            } finally {
              onConsentFrame = undefined;
              releaseResult.resolve();
              answer.mockRestore();
            }
          } else {
            const first = await wireReply();
            const rows = rowsFor(requestId);
            expect(rows).toHaveLength(1);
            expect(first).toMatchObject({
              ok: true,
              receipt: { operationId: requestId, turnId: rows[0]!.id },
            });
            expect(await wireReply()).toEqual(first);
            let socket = phone;
            if (scenario === "running-wire-owner-change") {
              owner = 88;
              ownerRevision++;
            } else if (scenario === "running-wire-owner-rebound") {
              owner = 88;
              ownerRevision++;
              owner = 77;
              ownerRevision++;
            } else if (scenario === "running-wire-trust-change") {
              await revokeTrust();
            } else if (scenario === "running-wire-project-removed") {
              await getProjectStore().remove(project.id);
            } else if (scenario === "running-wire-root-replaced") {
              renameSync(cwd, cwd + "-previous");
              mkdirSync(cwd);
            } else {
              const offline = new Promise<void>((resolve) =>
                remote.once("viewer-offline", () => resolve()),
              );
              phone.ws.close();
              await offline;
              socket = await connect(phone.deviceId);
              socket.send({ type: "session.select", sessionId, goalConsentId: reply.selectionId });
              await socket.wait("permission.mode", (e) => e.sessionId === sessionId);
            }
            assertRefused(await wireReply(reply, socket));
          }
          expect(rowsFor(requestId)).toHaveLength(1);
          expect(providerInputs).toHaveLength(inputCount);
          return;
        }

        if (scenario === "running-wire-retry") {
          observer.send({ type: "session.select", sessionId, goalConsentId: "sibling" });
          const sibling = await observer.wait(
            "goal.consent.state",
            (e) => e.selectionId === "sibling" && !!e.consent,
          );
          const original = await wireReply();
          const rows = rowsFor(requestId);
          expect(rows).toHaveLength(1);
          expect(original).toMatchObject({
            ok: true,
            sessionId,
            receipt: { operationId: requestId, turnId: rows[0]!.id, delivery: "unknown" },
          });
          expect(await wireReply()).toEqual(original);
          expect(await wireReply({ ...reply, decision: "disagree" })).toMatchObject({ ok: false });
          const wrongView = await wireReply(
            {
              ...reply,
              selectionId: sibling.selectionId,
              requestId: sibling.consent!.requestId,
            },
            observer,
          );
          expect(wrongView.ok).toBe(false);
          expect(wrongView.receipt).toBeUndefined();
          expect(rowsFor(requestId)).toHaveLength(1);
          expect(providerInputs).toHaveLength(1);
          return;
        }

        if (
          scenario === "running-partial-to-parked" ||
          scenario === "running-partial-reconnect" ||
          scenario === "running-legacy-history-only"
        ) {
          const legacy = scenario === "running-legacy-history-only";
          const writable = SessionManager.prototype as unknown as {
            writeStateAtomically(
              target: string,
              state: SessionState,
              label: string,
              durable: boolean,
            ): void;
          };
          const write = writable.writeStateAtomically;
          let failOnce = true;
          const fault = spyOn(writable, "writeStateAtomically").mockImplementation(function (
            ...args
          ) {
            if (
              failOnce &&
              args[1].sessionId === sessionId &&
              (legacy
                ? args[1].externalGoalReply?.phase === "recording"
                : args[1].goalLifecycle?.question?.answer)
            ) {
              failOnce = false;
              throw new Error("controlled active question state write failure");
            }
            return write.apply(this, args);
          });
          const steers: string[] = [];
          liveSession(svc, sessionId)!.steer = async (text) => {
            steers.push(text);
          };
          try {
            expect(await wireReply()).toMatchObject({ ok: false });
            expect(failOnce).toBe(false);
            expect(svc.getGoal(sessionId).openQuestion).toBe(question);
          } finally {
            fault.mockRestore();
          }
          const rows = rowsFor(requestId);
          expect(rows).toHaveLength(1);
          const receipt = { operationId: requestId, turnId: rows[0]!.id };
          const claim = manager.readSessionState(sessionId)?.externalGoalReply;
          if (legacy) expect(claim).toBeUndefined();
          else
            expect(claim).toMatchObject({
              operationId: requestId,
              runId: receipt.turnId,
              phase: "recording",
            });
          hold.resolve();
          await turn;
          expect(svc.getGoal(sessionId).waitingForUser).toBe(question);
          expect(steers).toHaveLength(0);
          const rival = await host
            .renderer(
              "external/send",
              {
                sessionId,
                text: "Disagree",
                goalReplyKey: key,
                clientMessageId: "desktop-later",
              },
              77,
              () => {},
            )
            .catch(() => undefined);
          expect(rival).toBeUndefined();
          expect(rowsFor("desktop-later")).toHaveLength(0);
          expect(
            providerInputs.filter((input) => input.clientMessageId === "desktop-later"),
          ).toHaveLength(0);
          let retry = reply;
          if (scenario === "running-partial-reconnect" || legacy) {
            await svc.stop(sessionId, 77);
            await host.close();
            host = openHost(2);
            const offline = new Promise<void>((resolve) =>
              remote.once("viewer-offline", () => resolve()),
            );
            answeringPhone.ws.close();
            await offline;
            answeringPhone = await connect(phone.deviceId);
            answeringPhone.send({ type: "session.select", sessionId, goalConsentId: "resumed" });
            const reopened = await answeringPhone.wait(
              "goal.consent.state",
              (event) => !!event.consent,
            );
            expect(reopened.consent?.requestId).not.toBe(requestId);
            expect(await wireReply()).toMatchObject({ ok: false });
            retry = {
              ...reply,
              requestId: reopened.consent!.requestId,
              selectionId: reopened.selectionId,
            };
          }
          if (legacy) {
            const inputsBeforeRetry = providerInputs.length;
            for (const frame of [reply, retry, { ...retry, decision: "disagree" }]) {
              const refused = await wireReply(frame);
              expect(refused.ok).toBe(false);
              expect(refused.receipt).toBeUndefined();
            }
            expect(rowsFor(requestId).map((row) => row.id)).toEqual([receipt.turnId]);
            expect(rowsFor(retry.requestId)).toHaveLength(0);
            expect(manager.readSessionState(sessionId)?.externalGoalReply).toBeUndefined();
            expect(providerInputs).toHaveLength(inputsBeforeRetry);
            expect(
              providerInputs.filter(({ text }) => /^(Agree|Disagree)\b/.test(text)),
            ).toHaveLength(0);
            expect(steers).toHaveLength(0);
            return;
          }
          const finished = Promise.withResolvers<void>();
          const unblock = Promise.withResolvers<void>();
          providerSend = async (cli, input) => {
            if (input.clientMessageId !== requestId)
              throw new Error("Unexpected provider operation");
            await unblock.promise;
            await (cli.registry as ToolRegistry).executeTool("complete_goal", {
              goalId,
              revision,
              summary: "fixture",
            });
            finished.resolve();
          };
          try {
            expect(await wireReply(retry)).toMatchObject({ ok: true, sessionId, receipt });
            expect(await wireReply({ ...retry, decision: "disagree" })).toMatchObject({
              ok: false,
            });
            expect(rowsFor(requestId).map((row) => row.id)).toEqual([receipt.turnId]);
            expect(
              providerInputs.filter((input) => input.clientMessageId === requestId),
            ).toHaveLength(1);
            expect(
              streamEvents.filter(
                (event) =>
                  event.type === "session_user_message" && event.clientMessageId === requestId,
              ),
            ).toHaveLength(1);
            expect(steers).toHaveLength(0);
            unblock.resolve();
            await finished.promise;
          } finally {
            unblock.resolve();
          }
          return;
        }
        if (scenario === "desktop-wins" || scenario === "revoked") {
          answeringPhone.send(reply);
          if (scenario === "desktop-wins") {
            expect(svc.answerRunningGoal(sessionId, key, "Agree", 77, "desktop-answer")).toBe(true);
          } else {
            // Desktop explicitly clears the Goal while the phone still has
            // its card. The network reply must lose the compare-and-set.
            expect(
              svc.deleteGoal(sessionId, { expectedGoalId: goalId, expectedRevision: revision }, 77)
                .cleared,
            ).toBe(true);
          }
          await answeringPhone.wait("goal.consent.state", (e) => e.consent === null);
          expect(await answeringPhone.wait("goal.consent.result")).toMatchObject({ ok: false });
          expect(
            streamEvents
              .filter((e) => e.type === "session_user_message" && e.text === "Agree")
              .map((e) => e.text),
          ).toEqual(scenario === "desktop-wins" ? ["Agree"] : []);
          const answers = manager
            .resume(sessionId)
            .transcript.getEvents("message")
            .filter((row) => row.data.content === "Agree");
          expect(answers.map((row) => row.data.clientMessageId)).toEqual(
            scenario === "desktop-wins" ? ["desktop-answer"] : [],
          );
          expect(providerInputs).toHaveLength(1);
          return;
        }
        if (scenario === "late-owner") {
          // This socket once held its own valid card. Switching away must
          // retire that selection before its locally saved reply arrives.
          observer.send({ type: "session.select", sessionId, goalConsentId: "old" });
          const old = await observer.wait(
            "goal.consent.state",
            (e) => e.selectionId === "old" && !!e.consent,
          );
          const offset = observer.received.length;
          observer.send({ type: "session.select", sessionId: other, goalConsentId: "switched" });
          await observer.wait("permission.mode", (e) => e.sessionId === other, offset);
          observer.send({
            ...reply,
            selectionId: old.selectionId,
            requestId: old.consent!.requestId,
          });
          expect(
            await observer.wait("goal.consent.result", (e) => e.selectionId === "old"),
          ).toMatchObject({ ok: false });
        }
        if (scenario === "parked-revised" || scenario === "parked-disconnected") {
          userStartCheck = async () => {
            setupBlocked.resolve();
            await releaseSetup.promise;
          };
          answeringPhone.send(reply);
          await setupBlocked.promise;
          if (scenario === "parked-revised") {
            const updated = await svc.updateGoal(
              sessionId,
              {
                paused: true,
                expectedGoalId: goalId,
                expectedRevision: revision,
              },
              77,
            );
            expect(updated).toMatchObject({ updated: true, revision: revision + 1 });
            await answeringPhone.wait("goal.consent.state", (e) => e.consent === null);
            releaseSetup.resolve();
            expect(await answeringPhone.wait("goal.consent.result")).toMatchObject({ ok: false });
            expect(manager.readSessionState(sessionId)?.goalLifecycle).toMatchObject({
              phase: "paused",
              revision: revision + 1,
            });
            console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
            expect(providerInputs).toHaveLength(2);
            return;
          }
          const oldPhone = answeringPhone;
          const offline = new Promise<void>((resolve) =>
            remote.once("viewer-offline", () => resolve()),
          );
          oldPhone.ws.close();
          await offline;
          answeringPhone = await connect(oldPhone.deviceId);
          answeringPhone.send({ type: "session.select", sessionId, goalConsentId: "reconnected" });
          const open = await answeringPhone.wait("goal.consent.state", (e) => !!e.consent);
          expect(open.consent).toMatchObject({ text: question, revision, goalId });
          expect(open.consent?.requestId).not.toBe(requestId);
          // Replay of the old frame on the new socket cannot admit the answer.
          answeringPhone.send(reply);
          expect(await answeringPhone.wait("goal.consent.result")).toMatchObject({ ok: false });
          answeringPhone.send({
            ...reply,
            selectionId: open.selectionId,
            requestId: open.consent!.requestId,
          });
          releaseSetup.resolve();
          userStartCheck = undefined;
          await answeringPhone.wait("goal.consent.result", (e) => e.ok);
          expect(providerInputs.filter((input) => input.text.startsWith("Disagree"))).toHaveLength(
            1,
          );
          expect(
            streamEvents.filter((e) => e.type === "session_user_message" && e.text === "Disagree"),
          ).toHaveLength(1);
          return;
        }
        answeringPhone.send({ ...reply, revision: revision + 1 });
        expect(await answeringPhone.wait("goal.consent.result")).toMatchObject({ ok: false });
        if (scenario.startsWith("parked-main-cold-")) {
          const inFlight = scenario === "parked-main-cold-inflight";
          const duplicate = scenario !== "parked-main-cold-conflict";
          const desktopEntered = Promise.withResolvers<void>();
          const operationId = "desktop-main-shared-operation";
          const text = "Reply accepted by Desktop during Main cold lookup";
          const mainPreflightFinished = Promise.withResolvers<void>();
          const resumeMain = Promise.withResolvers<void>();
          const owner = { isDestroyed: () => false, webContents: { id: 77 } };
          const main = createExternalRuntimeHostSubmission({
            control: () => host.control,
            mirror,
            ownerWindow: () => owner as never,
            sessions: manager,
            resolveStartWorkspace: (id, cwd) =>
              resolveExternalRuntimeStartWorkspace(id, cwd, { sessions: manager }),
            initialContext: async () => {
              mainPreflightFinished.resolve();
              await resumeMain.promise;
              return undefined;
            },
          });
          const pending = main.run({
            sessionId,
            task: duplicate ? text : "Different input for the same operation",
            displayText: text,
            clientMessageId: operationId,
            requireExisting: true,
          });
          try {
            await Promise.race([
              mainPreflightFinished.promise,
              pending.then((result) => {
                throw Error(JSON.stringify(result));
              }),
            ]);
            const startRequest = {
              ...request,
              sessionId,
              cwd,
              mainRoot: cwd,
              model: "consent-fixture",
              modelKey,
            };
            providerSend = async (args) => {
              desktopEntered.resolve();
              if (inFlight) await hold.promise;
              const goal = svc.getGoal(sessionId);
              await (args.registry as ToolRegistry).executeTool("complete_goal", {
                goalId: goal.goalId,
                revision: goal.revision,
                summary: "Desktop won the slot",
              });
            };
            const started = await host.control.ensureContinuation(startRequest);
            const input = { text, displayText: text, clientMessageId: operationId };
            const delivery = host.control.send(
              sessionId,
              { ...input, submissionTarget: started.submissionTarget },
              77,
            );
            if (inFlight) await desktopEntered.promise;
            else {
              expect((await delivery).ok).toBe(true);
              await svc.stop(sessionId, 77);
            }
            const startsBeforeRetry = starts.length;
            const releasesBeforeRetry = idleReleases.length;
            resumeMain.resolve();
            expect(await pending).toMatchObject(
              inFlight
                ? { ok: false, uncertain: true }
                : duplicate
                  ? { ok: true }
                  : { ok: false, code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT" },
            );
            expect(idleReleases).toHaveLength(releasesBeforeRetry);
            hold.resolve();
            const desktop = await delivery;
            expect(desktop.ok).toBe(true);
            const retry = await host.control.lookupSubmission(startRequest, input);
            const answers = manager
              .resume(sessionId)
              .transcript.getEvents("message")
              .filter((row) => row.data.clientMessageId === operationId);
            expect(answers).toHaveLength(1);
            expect(desktop.receipt).toEqual({ operationId, sessionId, turnId: answers[0]!.id });
            expect(retry?.receipt).toEqual(desktop.receipt);
            expect(providerInputs.filter((input) => input.text.startsWith(text))).toHaveLength(1);
            expect(starts).toHaveLength(startsBeforeRetry);
            await answeringPhone.wait("goal.consent.state", (e) => e.consent === null);
            answeringPhone.send(reply);
            expect(
              await answeringPhone.wait(
                "goal.consent.result",
                (e) => e.requestId === requestId && !e.ok,
              ),
            ).toMatchObject({ ok: false });
          } finally {
            hold.resolve();
            resumeMain.resolve();
            await pending;
          }
          return;
        }
        if (scenario.startsWith("parked-claim-")) {
          let siblingReply: typeof reply | undefined;
          const writable = SessionManager.prototype as unknown as {
            writeStateAtomically(
              target: string,
              state: SessionState,
              label: string,
              durable: boolean,
            ): void;
          };
          const original = writable.writeStateAtomically;
          let failClose = true;
          const persist = spyOn(writable, "writeStateAtomically").mockImplementation(function (
            ...args
          ) {
            const [, state, , durable] = args;
            if (
              failClose &&
              state.sessionId === sessionId &&
              durable &&
              state.externalGoalReply?.phase === "accepted"
            ) {
              failClose = false;
              throw new Error("fixture failed the durable Goal close write");
            }
            return original.apply(this, args);
          });
          const rows = () =>
            manager
              .resume(sessionId)
              .transcript.getEvents()
              .filter(
                (event) =>
                  event.type === "message" &&
                  event.data.role === "user" &&
                  event.data.clientMessageId === requestId,
              );
          const deliveries = () =>
            providerInputs.filter((input) => input.text.startsWith("Disagree"));
          async function submit(frame: typeof reply, client = answeringPhone) {
            const offset = client.received.length;
            client.send(frame);
            return client.wait(
              "goal.consent.result",
              (e) => e.requestId === frame.requestId,
              offset,
            );
          }
          try {
            expect(await submit(reply)).toMatchObject({ requestId, ok: false });
            expect(failClose).toBe(false);
            expect(rows()).toHaveLength(1);
            expect(deliveries()).toHaveLength(0);
            const staged = manager.readSessionState(sessionId)!;
            expect(staged.outputRecoveryIncomplete).not.toBe(true);
            expect(staged.goalLifecycle).toMatchObject({
              phase: "waiting",
              question: { text: question },
              revision,
            });
            expect(staged.externalGoalReply).toMatchObject({
              operationId: requestId,
              runId: rows()[0]!.id,
              phase: "recording",
            });
            expect(await submit({ ...reply, decision: "agree" } as typeof reply)).toMatchObject({
              ok: false,
            });
            await expect(
              svc.send(
                sessionId,
                {
                  text: "Conflicting desktop answer",
                  goalReplyKey: key,
                },
                77,
              ),
            ).rejects.toThrow("already recorded");
            expect(rows()).toHaveLength(1);
            if (scenario === "parked-claim-independent-views") {
              observer.send({ type: "session.select", sessionId, goalConsentId: "second-view" });
              const card = await observer.wait(
                "goal.consent.state",
                (e) => e.selectionId === "second-view" && !!e.consent,
              );
              expect(observer.deviceId).toBe(answeringPhone.deviceId);
              expect(card.consent).toMatchObject({ goalId, revision, text: question });
              expect(card.consent!.requestId).not.toBe(requestId);
              siblingReply = {
                ...reply,
                selectionId: card.selectionId,
                requestId: card.consent!.requestId,
              };
            }
            if (siblingReply) {
              const result = await submit(siblingReply, observer);
              expect(result.ok).toBe(false);
              expect(result.receipt).toBeUndefined();
              expect(deliveries()).toHaveLength(0);
            }
            if (repairedHistory) {
              const after = staged.externalGoalReply?.after;
              expect(after).toBeDefined();
              const suffix = readOutputJournal(sessionsRoot(), sessionId, { after });
              expect(suffix).toMatchObject({ status: "ok", complete: true, historicalGap: true });
              if (suffix.status !== "ok") throw new Error("Expected a verified Goal reply suffix");
              expect(suffix.uncommittedTail).toBeUndefined();
              expect(suffix.frames.map((frame) => [frame.runId, frame.event?.type])).toEqual([
                [staged.runId, "session_user_message"],
                [staged.runId, "session_started"],
              ]);
              if (scenario === "parked-claim-damaged-suffix") {
                const path = join(
                  sessionsRoot(),
                  sessionId,
                  staged.outputJournalBinding!.anchorName,
                );
                const bytes = readFileSync(path);
                writeFileSync(path, bytes.subarray(0, bytes.length - 1));
                expect(await submit(reply)).toMatchObject({ ok: false });
                expect(await submit(reply)).toMatchObject({ ok: false });
                expect(manager.readSessionState(sessionId)?.outputRecoveryIncomplete).toBe(true);
                expect(rows()).toHaveLength(1);
                expect(deliveries()).toHaveLength(0);
                return;
              }
            }
            if (scenario === "parked-claim-corrupt") {
              // Lose the pinned journal, leaving the state and transcript intact.
              rmSync(
                join(
                  sessionsRoot(),
                  sessionId,
                  staged.outputJournalBinding?.anchorName ?? "output-journal.jsonl",
                ),
              );
              expect(await submit(reply)).toMatchObject({ ok: false });
              expect(manager.readSessionState(sessionId)?.outputRecoveryIncomplete).toBe(true);
              expect(await submit(reply)).toMatchObject({ ok: false });
              expect(deliveries()).toHaveLength(0);
              return;
            }
            if (scenario === "parked-claim-revised") {
              expect(
                await svc.updateGoal(
                  sessionId,
                  {
                    paused: true,
                    expectedGoalId: goalId,
                    expectedRevision: revision,
                  },
                  77,
                ),
              ).toMatchObject({ updated: true });
              await answeringPhone.wait("goal.consent.state", (e) => e.consent === null);
              expect(await submit(reply)).toMatchObject({ ok: false });
              expect(deliveries()).toHaveLength(0);
              return;
            }
            if (scenario === "parked-claim-revoked") {
              await setTrust(cwd, "untrusted");
              expect(await submit(reply)).toMatchObject({ ok: false });
              expect(deliveries()).toHaveLength(0);
              return;
            }
            let retry = reply;
            if (scenario === "parked-claim-reopen") {
              // Drop both the recorder and socket. The new request token grants
              // this same device access to its already staged operation.
              await svc.stop(sessionId, 77);
              await host.close();
              host = openHost(2);
              answeringPhone.ws.close();
              answeringPhone = await connect(answeringPhone.deviceId);
              answeringPhone.send({
                type: "session.select",
                sessionId,
                goalConsentId: "recover-claim",
              });
              const reopened = await answeringPhone.wait("goal.consent.state", (e) => !!e.consent);
              expect(reopened.consent?.requestId).not.toBe(requestId);
              expect(await submit(reply)).toMatchObject({ ok: false });
              retry = {
                ...reply,
                selectionId: reopened.selectionId,
                requestId: reopened.consent!.requestId,
              };
            }
            providerSend = async (args) => {
              if (scenario === "parked-claim-unknown")
                throw new Error("fixture lost the delivery result");
              await hold.promise;
              await (args.registry as ToolRegistry).executeTool("complete_goal", {
                goalId,
                revision,
                summary: "Fixture finished",
              });
            };
            expect(await submit(retry)).toMatchObject({ ok: true });
            await answeringPhone.wait("goal.consent.state", (e) => e.consent === null);
            expect(rows()).toHaveLength(1);
            expect(deliveries()).toHaveLength(1);
            expect(manager.readSessionState(sessionId)?.outputRecoveryIncomplete).not.toBe(true);
            const receipt = { operationId: requestId, turnId: rows()[0]!.id, delivery: "unknown" };
            if (siblingReply) {
              const { selectionId } = siblingReply;
              await observer.wait(
                "goal.consent.state",
                (e) => e.selectionId === selectionId && e.consent === null,
              );
              const result = await submit(siblingReply, observer);
              expect(result.ok).toBe(false);
              expect(result.receipt).toBeUndefined();
            }
            expect(await submit(retry)).toMatchObject({ ok: true, receipt });
            expect(await submit({ ...retry, decision: "agree" } as typeof reply)).toMatchObject({
              ok: false,
            });
            hold.resolve();
            if (scenario !== "parked-claim-unknown") {
              for (
                let i = 0;
                i < 100 &&
                manager.readSessionState(sessionId)?.externalGoalReply?.phase !== "delivered";
                i++
              )
                await Bun.sleep(5);
              expect(await submit(retry)).toMatchObject({
                ok: true,
                receipt: { ...receipt, delivery: "delivered" },
              });
              if (siblingReply) {
                const result = await submit(siblingReply, observer);
                expect(result.ok).toBe(false);
                expect(result.receipt).toBeUndefined();
              }
            } else {
              // The unknown delivery is readable while the owner still holds
              // the Session. Stopping this runtime also releases that owner.
              await svc.stop(sessionId, 77);
              expect(owner).toBeUndefined();
              const stopped = await submit(retry);
              expect(stopped.ok).toBe(false);
              expect(stopped.receipt).toBeUndefined();
            }
            expect(rows()).toHaveLength(1);
            expect(deliveries()).toHaveLength(1);
          } finally {
            persist.mockRestore();
          }
          return;
        }
        if (parked) {
          if (scenario === "parked-provider-unknown") {
            loseColdStartResult = true;
            const offset = answeringPhone.received.length;
            answeringPhone.send(reply);
            expect(
              await answeringPhone.wait("goal.consent.result", () => true, offset),
            ).toMatchObject({ ok: false, requestId });
            expect(owner).toBe(77); // Runtime started even though its caller lost the result.
            expect(manager.readSessionState(sessionId)?.goalLifecycle).toMatchObject({
              phase: "waiting",
              question: { text: question },
            });
          }
          // Force the original Host admission failure, then retry the exact
          // same request without reselecting or manufacturing a new question.
          userStartCheck = async () => {
            throw new Error("fixture native start rejected");
          };
          const offset = answeringPhone.received.length;
          answeringPhone.send(reply);
          expect(
            await answeringPhone.wait("goal.consent.result", () => true, offset),
          ).toMatchObject({ ok: false, requestId });
          expect(manager.readSessionState(sessionId)?.goalLifecycle).toMatchObject({
            phase: "waiting",
            waitKind: "user",
            revision,
            question: { text: question },
          });
          expect(
            answeringPhone.received.slice(offset).some((e) => e.type === "goal.consent.state"),
          ).toBe(false);
          console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
          expect(providerInputs).toHaveLength(2);
          expect(
            streamEvents.some((e) => e.type === "session_user_message" && e.text === "Disagree"),
          ).toBe(false);
          userStartCheck = async () => {
            setupBlocked.resolve();
            await releaseSetup.promise;
          };
          // Keep the resumed provider open so the assertion proves the state
          // is cleared on acceptance, independent of provider completion.
          providerSend = async (args) => {
            await hold.promise;
            if (scenario === "parked-provider-unknown")
              throw new Error("fixture lost provider start result after Host acceptance");
            const goal = svc.getGoal(sessionId);
            await (args.registry as ToolRegistry).executeTool("complete_goal", {
              goalId: goal.goalId,
              revision: goal.revision,
              summary: "Fixture finished",
            });
          };
        }
        answeringPhone.send(reply);
        answeringPhone.send(reply);
        if (parked) {
          await setupBlocked.promise;
          competingDesktopReply = svc.send(
            sessionId,
            {
              text: "Conflicting queued desktop reply",
              goalReplyKey: key,
            },
            77,
          );
          void competingDesktopReply.catch(() => {});
          releaseSetup.resolve();
        }
        await answeringPhone.wait("goal.consent.state", (e) => e.consent === null);
        await answeringPhone.wait("goal.consent.result", (e) => e.ok);

        if (parked) {
          // An observer that lost the acceptance result sees the durable
          // state on a fresh socket; even a replay there cannot submit again.
          const rejoined = await connect(answeringPhone.deviceId);
          rejoined.send({ type: "session.select", sessionId, goalConsentId: "after-accept" });
          await rejoined.wait("permission.mode");
          expect(rejoined.received.some((e) => e.type === "goal.consent.state" && e.consent)).toBe(
            false,
          );
          rejoined.send(reply);
          expect(await rejoined.wait("goal.consent.result")).toMatchObject({ ok: false });
        }
        const answer = parked ? "Disagree" : "Agree";
        const replies = streamEvents.filter(
          (e) => e.type === "session_user_message" && e.text === answer,
        );
        expect(replies).toHaveLength(1);
        expect(() =>
          svc.answerRunningGoal(sessionId, key, "conflicting Desktop answer", 77),
        ).toThrow();
        expect(providerInputs.filter((input) => input.text.includes(answer))).toHaveLength(
          parked ? 1 : 0,
        );
        if (competingDesktopReply) {
          hold.resolve();
          if (scenario === "parked-provider-unknown") {
            // The earlier reply already crossed Host acceptance. The next
            // submit must still fail closed if the provider start was lost.
            await expect(competingDesktopReply).resolves.toMatchObject({
              ok: false,
              reason: "model_error",
            });
            expect(
              streamEvents.some(
                (e) => e.type === "error" && String(e.error).includes("lost provider start result"),
              ),
            ).toBe(true);
          } else {
            await expect(competingDesktopReply).rejects.toThrow("no longer open");
          }
          expect(providerInputs.some((input) => input.text.includes("Conflicting queued"))).toBe(
            false,
          );
        }
      } finally {
        for (const socket of sockets) socket.close();
        initialCardReceived.resolve();
        hold.resolve();
        releaseSetup.resolve();
        await turn?.catch(() => {});
        await remote.stop();
        await host.close();
        __setTrustFileForTest(null);
      }
    },
  );

  test("wait_for_user publishes no question when it cannot be persisted", async () => {
    const manager = new SessionManager();
    manager.create(request.cwd, "codex/test", "codex", request.sessionId, null, "desktop");
    const events: StreamEvent[] = [];
    const goals = new ExternalRuntimeGoals((_id, event) => events.push(event));
    const run = goals.start(request.sessionId, "等待显示确认")!;
    const persist = spyOn(SessionManager.prototype, "setGoalQuestion").mockReturnValue(false);
    try {
      expect(
        goals.waitForUser(request.sessionId, {
          goalId: run.goal.goalId,
          revision: run.goal.revision,
          question: "这处可以接受吗？",
        }),
      ).toMatchObject({ ok: false });
      expect(goals.isWaitingForUser(request.sessionId)).toBe(false);
      expect(goals.pendingQuestion(request.sessionId)).toBeUndefined();
      expect(run.askedThisTurn).toBe(false);
      expect(
        events.some(
          (event) => event.type === "goal_progress" && (event.waitingForUser || event.openQuestion),
        ),
      ).toBe(false);
      expect(manager.readSessionState(request.sessionId)?.goalLifecycle?.phase).toBe("active");
    } finally {
      persist.mockRestore();
      goals.end(run);
    }
  });

  test("interrupt-and-send during a background wait keeps the Goal active", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        subscribe: () => () => {},
        claimResults: () => undefined,
        hasPending: () => false,
        hasRunning: () => true,
        dropSession: () => {},
      },
    });
    await svc.start(request);
    providerSend = (args) => parkOnBackground(svc, args);
    try {
      await svc.send(request.sessionId, { text: "执行", goal: "等待方案" });
      expect(providerInputs).toHaveLength(1);
      await svc.interrupt(request.sessionId, 77, undefined, { keepGoal: true });
      expect(svc.getGoal(request.sessionId)).toMatchObject({ goal: "等待方案", paused: false });
    } finally {
      await svc.stopAll();
    }
  });

  test("running background work does not park a Goal that still has foreground work", async () => {
    let running = true;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        subscribe: () => () => {},
        claimResults: () => undefined,
        hasPending: () => false,
        hasRunning: () => running,
        listRunning: () => [{ kind: "job", label: "迁移脚本评审" }],
        dropSession: () => {},
      },
    });
    await svc.start(request);
    providerSend = async (args) => {
      const emit = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
      // Round 2 keeps working beside the job; rounds 1 and 3 just reply.
      if (providerInputs.length === 2)
        emit({
          type: "tool_use_start",
          toolCall: { id: "call-1", toolName: "Bash", arguments: { command: "bun test" } },
        } as StreamEvent);
      emit({ type: "text_delta", text: `第 ${providerInputs.length} 轮` });
    };
    try {
      const outcome = await svc.send(request.sessionId, { text: "执行", goal: "边等边做" });
      // Told once, worked, told again, then idle: the host parks on its behalf.
      expect(providerInputs).toHaveLength(3);
      expect(providerInputs[0]!.text).not.toContain("<background_work>");
      for (const input of providerInputs.slice(1)) {
        expect(input.text).toContain("<background_work>");
        expect(input.text).toContain("迁移脚本评审");
        expect(input.text).toContain("wait_for_background");
        expect(input.text).toContain("do not poll");
      }
      expect(outcome).toMatchObject({ reason: "completed", completionKind: "background_wait" });
      expect(new SessionManager().readSessionState(request.sessionId)?.goalLifecycle).toMatchObject(
        { phase: "waiting" },
      );
      running = false;
    } finally {
      await svc.stopAll();
    }
  });

  test("wait_for_background recognizes a live provider agent without parking after its process exits", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const owner = { ...request, kind: "claude-code" as const };
    try {
      await svc.start(owner);
      await svc.start({ ...owner, sessionId: "other" });
      let running = false;
      Object.defineProperty(liveSession(svc, owner.sessionId)!, "hasLiveBackgroundTask", {
        get: () => running,
      });
      Object.assign(liveSession(svc, "other")!, { hasLiveBackgroundTask: true });
      const replies: boolean[] = [];
      providerSend = async (args) => {
        const { goalId, revision } = svc.getGoal(owner.sessionId);
        const registry = args.registry as ToolRegistry;
        if (providerInputs.length === 1) {
          for (const live of [false, true, true, false, true]) {
            running = live;
            const result = await registry.executeTool("wait_for_background", { goalId, revision });
            replies.push(JSON.parse(result.result!).ok);
          }
          // No task callback arrives before the child exits. Only Host-owned
          // work with a wake path can outlive this provider turn.
          running = false;
          return;
        }
        await registry.executeTool("complete_goal", { goalId, revision });
      };
      await svc.send(owner.sessionId, { text: "execute", goal: "read agent result" });
      expect(replies).toEqual([false, true, true, false, true]);
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(streamEvents.filter((event) => event.type === "turn_complete")).toHaveLength(1);
      expect(
        streamEvents.some(
          (event) => event.type === "turn_complete" && event.completionKind === "background_wait",
        ),
      ).toBe(false);
    } finally {
      await svc.stopAll();
    }
  });

  test("wait_for_background is refused when nothing is running and the Goal keeps going", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        subscribe: () => () => {},
        claimResults: () => undefined,
        hasPending: () => false,
        hasRunning: () => false,
        dropSession: () => {},
      },
    });
    await svc.start(request);
    const replies: unknown[] = [];
    providerSend = async (args) => {
      const goal = svc.getGoal(request.sessionId);
      const registry = args.registry as ToolRegistry;
      if (providerInputs.length === 1) {
        // Codex can report a live terminal. It cannot wake this Goal.
        (args.hooks as { onEvent(event: StreamEvent): void }).onEvent({
          type: "runtime_background_terminals",
          terminals: [{ processId: "fixture" }],
          hasMore: false,
        });
        const refused = await registry.executeTool("wait_for_background", {
          goalId: goal.goalId,
          revision: goal.revision,
        });
        replies.push(JSON.parse(refused.result!));
        return;
      }
      await registry.executeTool("complete_goal", { goalId: goal.goalId, revision: goal.revision });
    };
    try {
      await svc.send(request.sessionId, { text: "执行", goal: "没有后台任务" });
      expect(replies).toMatchObject([{ ok: false }]);
      console.log("INPUTS", JSON.stringify(providerInputs.map((i) => i.text.slice(0, 80))));
      expect(providerInputs).toHaveLength(2);
      expect(providerInputs[1]!.text).not.toContain("<background_work>");
    } finally {
      await svc.stopAll();
    }
  });

  test("failed waiting persistence reports an error without busy-looping or claiming a wait", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        subscribe: () => () => {},
        claimResults: () => undefined,
        hasPending: () => false,
        hasRunning: () => true,
        dropSession: () => {},
      },
    });
    await svc.start(request);
    providerSend = (args) => parkOnBackground(svc, args);
    const persist = spyOn(SessionManager.prototype, "markGoalWaiting").mockReturnValue(false);
    try {
      const outcome = await svc.send(request.sessionId, { text: "执行", goal: "等待方案" });
      expect(outcome.reason).toBe("model_error");
      expect(providerInputs).toHaveLength(1);
      expect(svc.canResumeGoal(request.sessionId, 77)).toBe(false);
      expect(new SessionManager().readSessionState(request.sessionId)?.goalLifecycle?.phase).toBe(
        "active",
      );
      expect(streamEvents).toContainEqual(
        expect.objectContaining({
          type: "error",
          error: expect.stringContaining("Could not persist"),
        }),
      );
      expect(streamEvents.filter((event) => event.type === "turn_complete")).toMatchObject([
        { reason: "model_error" },
      ]);
    } finally {
      persist.mockRestore();
      await svc.stopAll();
    }
  });

  test("passes the preflight executable and environment to the actual runtime", async () => {
    const launch = { command: "/custom/version/bin/codex", env: { PATH: "/custom/version/bin" } };
    const cwdChecks: string[] = [];
    const svc = service({ external_agent_runtime: true }, undefined, {
      prepareRuntimeLaunch: async (cwd: string) => {
        cwdChecks.push(cwd);
        return launch;
      },
    });
    await svc.ensure(request);
    await svc.ensure(request);
    expect(cwdChecks).toEqual([request.cwd]);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.providerLaunch).toEqual(launch);
  });

  test("failed preflight never reserves a host session or starts a runtime", async () => {
    const svc = service({ external_agent_runtime: true }, undefined, {
      prepareRuntimeLaunch: async () => {
        throw new Error("Codex CLI was not found");
      },
    });
    await expect(svc.start(request)).rejects.toThrow(/Codex CLI was not found/);
    expect(claims).toEqual([]);
    expect(starts).toEqual([]);
    expect(released).toEqual([]);
  });

  test("revoked paired startup authority during preflight cannot reserve or spawn a runtime", async () => {
    let allowed = true;
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = service({ external_agent_runtime: true }, undefined, {
      prepareRuntimeLaunch: async () => {
        entered();
        await gate;
        return { command: "/test/bin/codex", env: {} };
      },
    });
    const starting = authorities.aroundStart(
      () => {
        if (!allowed) throw new Error("paired startup selection revoked");
      },
      (startAuthority) => svc.ensure({ ...request, startAuthority }),
    );
    await waiting;
    allowed = false;
    release();
    await expect(starting).rejects.toThrow("paired startup selection revoked");
    expect(starts).toEqual([]);
    expect(claims).toEqual([]);
    expect(released).toEqual([]);
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
  });

  test("revoked paired startup authority closes a provider still starting and releases its host", async () => {
    let allowed = true;
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerStart = async () => {
      entered();
      await gate;
    };
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const starting = authorities.aroundStart(
      () => {
        if (!allowed) throw new Error("paired startup selection revoked");
      },
      (startAuthority) => svc.ensure({ ...request, startAuthority }),
    );
    await waiting;
    allowed = false;
    release();
    await expect(starting).rejects.toThrow("paired startup selection revoked");
    expect(starts).toHaveLength(1);
    expect(closed).toEqual([request.sessionId]);
    expect(released).toEqual([request.sessionId]);
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
    expect(stateChanges.some((event) => event.active)).toBe(false);
  });

  test("startup authority fences reuse without becoming the live runtime's turn lease", async () => {
    let allowed = true;
    const svc = service({ external_agent_runtime: true });
    const ensure = () =>
      authorities.aroundStart(
        () => {
          if (!allowed) throw new Error("paired startup selection revoked");
        },
        (startAuthority) => svc.ensure({ ...request, startAuthority }),
      );
    const running = await ensure();
    allowed = false;
    await expect(ensure()).rejects.toThrow("paired startup selection revoked");
    expect(liveSession(svc, request.sessionId)).toBe(running);
    // Desktop may continue the already-created runtime after the phone disconnects.
    await expect(svc.send(request.sessionId, "desktop continuation", 77)).resolves.toMatchObject({
      ok: true,
    });
    expect(providerInputs).toHaveLength(1);
    expect(starts).toHaveLength(1);
    await svc.stopAll();
  });

  test("failed replacement preflight preserves the existing live runtime", async () => {
    let fail = false;
    const svc = service({ external_agent_runtime: true }, undefined, {
      prepareRuntimeLaunch: async () => {
        if (fail) throw new Error("Codex CLI was not found");
        return { command: "/test/bin/codex", env: {} };
      },
    });
    const original = await svc.start(request);
    fail = true;
    await expect(svc.start({ ...request, model: "replacement" })).rejects.toThrow(/not found/);
    expect(liveSession(svc, request.sessionId)).toBe(original);
    expect(closed).toEqual([]);
    expect(released).toEqual([]);
    expect(starts).toHaveLength(1);
  });

  test.each(["owner closes", "feature is disabled"])(
    "does not replace a runtime when its %s during preflight",
    async (change) => {
      const flags = { external_agent_runtime: true };
      let ownerClosed = false;
      let blockPreflight = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const preflightEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const svc = service(flags, undefined, {
        ownerAlive: () => !ownerClosed,
        prepareRuntimeLaunch: async () => {
          if (blockPreflight) {
            entered();
            await gate;
          }
          return { command: "/test/bin/codex", env: {} };
        },
      });
      const original = await svc.start(request);
      blockPreflight = true;
      const replacement = svc.start({ ...request, model: "replacement" });
      await preflightEntered;
      if (change === "owner closes") ownerClosed = true;
      else flags.external_agent_runtime = false;
      release();

      await expect(replacement).rejects.toThrow(
        change === "owner closes" ? /owner window closed/ : /disabled/,
      );
      expect(liveSession(svc, request.sessionId)).toBe(original);
      expect(closed).toEqual([]);
      expect(released).toEqual([]);
      expect(starts).toHaveLength(1);
      expect(claims).toHaveLength(1);
    },
  );

  test("refuses to start when the runtime flag is off", async () => {
    // Falling back to the native engine silently would leave a caller debugging
    // the wrong backend.
    const svc = service({ external_agent_runtime: false });
    expect(svc.isEnabled()).toBe(false);
    await expect(svc.start(request)).rejects.toThrow(/disabled|feature flag/i);
    expect(starts).toEqual([]);
  });

  test("exposes NO tools when only the runtime flag is on", async () => {
    // §20 wants the runtime trialable with no tool surface at all: the tool bridge
    // is the part that carries the security burden, so it gets its own flag.
    const svc = service({ external_agent_runtime: true, external_host_tools: false });
    const session = await svc.start(request);
    expect(svc.areHostToolsEnabled()).toBe(false);
    const exposure = starts[0]!.exposure as { toolNames: Set<string> };
    expect([...exposure.toolNames]).toEqual([]);
    expect(session.listTools()).toEqual([]);
  });

  test.each(["codex", "claude-code"] as const)(
    "%s uses the effective access mode for browser confirmations across restarts",
    async (kind) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      try {
        const full = { ...request, kind, permissionMode: "bypassPermissions" as const };
        await svc.ensure(full);
        const guidance = starts.at(-1)!.developerInstructions;
        expect(guidance).toContain("browser_tab_search");
        expect(guidance).not.toContain("request_approval");
        expect(guidance).toContain("Full access is active");
        expect(guidance).toContain("but it never authorizes one");
        expect(guidance).not.toContain("Hand the control to the user");
        expect(guidance).not.toContain("Ask at the point of commitment");
        await svc.ensure({ ...full, permissionMode: "default" });
        expect(starts.at(-1)!.developerInstructions).toContain(loadSection("control-surfaces"));
        expect(starts.at(-1)!.developerInstructions).toContain("request_approval");
        await svc.ensure({ ...full, planMode: true });
        const plan = starts.at(-1)!;
        if ((plan.exposure as { toolNames: Set<string> }).toolNames.has("browser_navigate"))
          expect(plan.developerInstructions).toContain(loadSection("control-surfaces"));
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("uses the reviewed allowlist when host tools are enabled", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const exposure = starts[0]!.exposure as { toolNames: Set<string>; argsPatterns: unknown };
    expect([...exposure.toolNames]).toEqual([
      ...FIRST_PHASE_EXPOSURE.toolNames,
      "MCPTool",
      ...EXTERNAL_GOAL_TOOLS,
    ]);
    expect(starts[0]?.configuredMcp).toBe(true);
    expect(exposure.argsPatterns).toBe(FIRST_PHASE_EXPOSURE.argsPatterns);
    const registry = starts[0]!.registry as {
      getToolDefinitions(): Array<{ name: string }>;
    };
    expect(registry.getToolDefinitions().map((tool) => tool.name)).toContain("DriveAgent");
    expect(registry.getToolDefinitions().map((tool) => tool.name)).toContain("DriveAgentJobs");
    expect(starts[0]!.developerInstructions).toContain(loadSection("control-surfaces"));
    expect(starts[0]!.developerInstructions).toContain('DriveAgent with cli="codex"');
    // A worker inherits this session's level; telling the model to pick
    // acceptEdits is what left its Bash calls denied in non-interactive runs.
    expect(starts[0]!.developerInstructions).toContain("Omit permissionMode to inherit");
    expect(starts[0]!.developerInstructions).not.toContain('permissionMode="acceptEdits"');
    expect(starts[0]!.developerInstructions).toContain("Use DriveAgent for other agent CLIs");
  });

  test.each(["claude-code", "codex"] as const)(
    "freezes the authorized memory index at %s startup",
    async (kind) => {
      let snapshot = "first memory index";
      const roots: string[] = [];
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        readMemoryIndex: async (scope: { projectDir: string }) => {
          roots.push(scope.projectDir);
          return snapshot;
        },
      });
      const start = { ...request, kind };
      await svc.ensure(start);
      snapshot = "updated memory index";
      await svc.ensure(start);
      await svc.send(start.sessionId, "continue");
      expect(roots).toEqual([request.cwd]);
      expect(starts).toHaveLength(1);
      expect(starts[0]!.developerInstructions).toContain("first memory index");
      expect(starts[0]!.developerInstructions).not.toContain("updated memory index");
      await svc.stopAll();
    },
  );

  test("skips the index before reading when the workspace is untrusted, Host tools are off or the preset suppresses memory", async () => {
    let reads = 0;
    const flags = { external_agent_runtime: true, external_host_tools: false };
    const svc = service(flags, undefined, {
      readMemoryIndex: async () => {
        reads++;
        return "private memory";
      },
    });
    await svc.start(request);
    flags.external_host_tools = true;
    trust = "untrusted";
    await svc.start({ ...request, sessionId: "untrusted-index" });
    trust = "trusted";
    await svc.start({
      ...request,
      sessionId: "preset-index",
      toolProfile: { preset: "pet-notice-reply", instructions: "interpret one reply" },
    });
    expect(reads).toBe(0);
    for (const args of starts) expect(args.developerInstructions).not.toContain("private memory");
    await svc.stopAll();
  });

  test("Claude Code gets guidance naming its own runtime and CLI (E07)", async () => {
    // The guidance is no longer Codex-only: Claude now receives it as an appended
    // system prompt, so it must not tell Claude it is a Codex runtime.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start({ ...request, kind: "claude-code", developerInstructions: "renderer ctx" });
    const text = starts[0]!.developerInstructions as string;
    expect(text).toContain(loadSection("control-surfaces"));
    expect(text).toContain('DriveAgent with cli="claude"');
    expect(text).toContain("Agent Runtime inside CodeShell");
    expect(text).not.toContain("Codex runtime");
    expect(text).not.toContain("in-app-browser plugin");
    expect(text).toContain("Use DriveAgent for other agent CLIs");
    expect(text.endsWith("renderer ctx")).toBe(true);
  });

  test("Computer Use reaches an ordinary session only, pinned to it and with guidance", async () => {
    const { initCuaComputerUse, resetCuaComputerUse } = await import("./computer-use/service.js");
    const { CuaDriverHost } = await import("./computer-use/cua-driver-host.js");
    const flags = {
      external_agent_runtime: true,
      external_host_tools: true,
      computer_use_cua_global: true,
    };
    const approve = async () => ({ approved: true });
    const hostServers = (index: number) =>
      (starts[index] as { hostMcpServers?: Array<{ name: string; env: Record<string, string> }> })
        .hostMcpServers;
    // No Host driver registered: nothing is declared, nothing is promised.
    await service(flags, approve).start(request);
    expect(hostServers(0)).toBeUndefined();
    expect(starts[0]!.developerInstructions).not.toContain("mcp__codeshell_computer__");

    const decision = initCuaComputerUse({
      flags,
      platform: "darwin",
      isPackaged: false,
      appPath: "/test/packages/desktop",
      isExecutable: () => true,
      mcpProxy: {
        command: "/app/electron",
        entryPath: "/app/out/cua-activity-proxy.cjs",
        socketPath: "/tmp/cs-act/activity.sock",
        token: "ACTIVITY-SECRET",
      },
      requireProxy: true,
      createHost: (options) => {
        const real = new CuaDriverHost({ ...options, socketPath: "/tmp/cs-cua/driver.sock" });
        return Object.assign(Object.create(real), {
          status: () => ({ ...real.status(), state: "running" }),
          stop: async () => {},
        });
      },
    });
    expect(decision.enabled).toBe(true);
    try {
      const svc = service(flags, approve);
      await svc.start({ ...request, sessionId: "s-cua-claude", kind: "claude-code" });
      const servers = hostServers(1);
      expect(servers?.map((server) => server.name)).toEqual(["codeshell_computer"]);
      expect(servers![0]!.env.CODE_SHELL_CUA_SESSION_ID).toBe("s-cua-claude");
      const text = starts[1]!.developerInstructions as string;
      expect(text).toContain("mcp__codeshell_computer__*");
      expect(text).toContain("built-in browser");

      // Restricted sessions keep the bridge as their only channel.
      await svc.start({ ...request, sessionId: "s-cua-plan", planMode: true });
      await svc.start({ ...request, sessionId: "s-cua-dontask", permissionMode: "dontAsk" });
      await service({ ...flags, computer_use_cua_global: false }, approve).start({
        ...request,
        sessionId: "s-cua-setting-off",
      });
      // Without an approval path there is nobody to ask.
      await service(flags).start({ ...request, sessionId: "s-cua-no-prompt" });
      for (const index of [2, 3, 4, 5]) {
        expect(hostServers(index)).toBeUndefined();
        expect(starts[index]!.developerInstructions).not.toContain("mcp__codeshell_computer__");
      }
    } finally {
      await resetCuaComputerUse();
    }
  });

  test("dontAsk disables approval prompts but preserves user questions", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, async () => ({
      approved: true,
      answer: "answer",
    }));
    await svc.start({ ...request, permissionMode: "dontAsk" });
    expect(starts[0]!.approvalPolicy).toBe("never");
    expect(starts[0]!.approvalBackend).toBeUndefined();
    const hooks = starts[0]!.hooks as Record<string, unknown>;
    expect(hooks.onNativeApproval).toBeUndefined();
    expect(hooks.onUserInput).toBeFunction();
  });

  test.each([
    { permissionMode: "default", hostMode: "default", pathAccess: "default" },
    { permissionMode: "acceptEdits", hostMode: "acceptEdits", pathAccess: "default" },
    { permissionMode: "bypassPermissions", hostMode: "acceptEdits", pathAccess: "full" },
    { permissionMode: "dontAsk", hostMode: "default", pathAccess: "default" },
    { permissionMode: "auto", hostMode: "default", pathAccess: "default" },
    { permissionMode: "plan", hostMode: "default", pathAccess: "default" },
  ] as const)(
    "binds $permissionMode to trusted host file access without bypassing the tool classifier",
    async ({ permissionMode, hostMode, pathAccess }) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      await svc.start({ ...request, permissionMode });

      expect(starts[0]!.permissionMode).toBe(hostMode);
      expect(starts[0]!.pathAccess).toBe(pathAccess);
    },
  );

  test.each([
    { permissionMode: "default", planMode: false, claudeMode: "default" },
    { permissionMode: "acceptEdits", planMode: false, claudeMode: "acceptEdits" },
    { permissionMode: "bypassPermissions", planMode: false, claudeMode: "bypassPermissions" },
    { permissionMode: "dontAsk", planMode: false, claudeMode: "dontAsk" },
    { permissionMode: "auto", planMode: false, claudeMode: "default" },
    { permissionMode: "default", planMode: true, claudeMode: "plan" },
    { permissionMode: "bypassPermissions", planMode: true, claudeMode: "plan" },
  ] as const)(
    "maps $permissionMode (plan=$planMode) to Claude's native $claudeMode mode (E08)",
    async ({ permissionMode, planMode, claudeMode }) => {
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      await svc.start({ ...request, kind: "claude-code", permissionMode, planMode });
      expect(
        claudePermissionModeFor({
          permissionMode: starts[0]!.nativePermissionMode,
          planMode: starts[0]!.planMode,
        }),
      ).toBe(claudeMode);
    },
  );

  test("Codex sessions carry no Claude permission mode", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    expect(starts[0]!.claudePermissionMode).toBeUndefined();
  });

  test("Claude's native permission prompts use the session's approval UI (E08)", async () => {
    const approvalRequests: Array<Record<string, unknown>> = [];
    const svc = service(
      { external_agent_runtime: true, external_host_tools: true },
      async (_sessionId, approvalRequest) => {
        approvalRequests.push(approvalRequest);
        return { approved: false, reason: "user said no" };
      },
    );
    await svc.start({ ...request, kind: "claude-code" });
    const hooks = starts[0]!.hooks as {
      onClaudePermissionPrompt?: (request: {
        toolName: string;
        input: Record<string, unknown>;
      }) => Promise<{ approved: boolean; reason?: string }>;
    };
    expect(hooks.onClaudePermissionPrompt).toBeFunction();
    expect(
      await hooks.onClaudePermissionPrompt!({
        toolName: "Bash",
        input: { command: "rm -rf build" },
      }),
    ).toEqual({ approved: false, reason: "user said no" });
    expect(approvalRequests).toEqual([
      {
        toolName: "Claude Code Bash",
        args: { command: "rm -rf build" },
        description: "Claude Code wants to use its native Bash tool.",
        riskLevel: "high",
      },
    ]);

    // After the session closes, nothing more is asked and the prompt fails closed.
    await svc.stop(request.sessionId);
    expect(
      await hooks.onClaudePermissionPrompt!({ toolName: "Bash", input: { command: "ls" } }),
    ).toMatchObject({ approved: false });
    expect(approvalRequests).toHaveLength(1);
  });

  test("dontAsk gives Claude no permission prompt hook", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, async () => ({
      approved: true,
    }));
    await svc.start({ ...request, kind: "claude-code", permissionMode: "dontAsk" });
    const hooks = starts[0]!.hooks as Record<string, unknown>;
    expect(hooks.onClaudePermissionPrompt).toBeUndefined();
  });

  test.each(["default", "acceptEdits", "bypassPermissions"] as const)(
    "%s propagates the selected file access to host tool execution",
    async (permissionMode) => {
      const cwd = join(testHome, "workspace");
      mkdirSync(cwd);
      const outside = join(testHome, "shared.txt");
      const sensitive = join(cwd, ".env");
      writeFileSync(outside, "synthetic outside file");
      writeFileSync(sensitive, "SYNTHETIC_TEST_VALUE=example");
      const approvalRequests: string[] = [];
      // Reads are never path-gated, so probe with writes and refuse only the
      // path-policy question.
      const svc = service(
        { external_agent_runtime: true, external_host_tools: true },
        async (_sessionId, approvalRequest) => {
          approvalRequests.push(approvalRequest.toolName);
          return { approved: approvalRequest.toolName !== "__ask_user__" };
        },
      );
      await svc.start({ ...request, cwd, permissionMode });
      // Runtime lifecycle hooks and Core tool hooks are separate contracts.
      const { hooks: _runtimeHooks, ...hostOptions } = starts[0]!;
      const host = createSessionToolHost(
        hostOptions as unknown as Parameters<typeof createSessionToolHost>[0],
      );
      try {
        expect(
          await host.execute({ id: "idle-read", name: "Read", input: { file_path: outside } }),
        ).toMatchObject({
          isError: true,
          error: "This runtime submission is no longer active.",
        });
        const results: Awaited<ReturnType<typeof host.execute>>[] = [];
        providerSend = async () => {
          for (const filePath of [outside, sensitive]) {
            results.push(
              await host.execute({
                id: filePath,
                name: "Write",
                input: { file_path: filePath, content: "updated" },
              }),
            );
          }
        };
        await svc.send(request.sessionId, { text: "Write fixture files", disableGoal: true });
        expect(results).toHaveLength(2);
        for (const [index, filePath] of [outside, sensitive].entries()) {
          const result = results[index]!;
          if (permissionMode === "bypassPermissions") {
            expect(result.isError).toBeFalsy();
            expect(readFileSync(filePath, "utf8")).toBe("updated");
          } else {
            expect(result.isError).toBe(true);
            expect(result.error).toContain("path approval denied");
            expect(readFileSync(filePath, "utf8")).not.toBe("updated");
          }
        }
        expect(approvalRequests).toEqual(
          permissionMode === "bypassPermissions" ? [] : ["__ask_user__", "__ask_user__"],
        );
        expect(host.toolContext.permissionMode).toBe(
          permissionMode === "default" ? "default" : "acceptEdits",
        );
        expect(
          await host.execute({ id: "late-read", name: "Read", input: { file_path: outside } }),
        ).toMatchObject({
          isError: true,
          error: "This runtime submission is no longer active.",
        });
      } finally {
        await host.dispose();
        await svc.stopAll();
      }
    },
  );

  test("full access preserves explicit host tool deny rules", async () => {
    const cwd = join(testHome, "workspace");
    mkdirSync(join(cwd, ".code-shell"), { recursive: true });
    writeFileSync(
      join(cwd, ".code-shell", "settings.json"),
      JSON.stringify({ permissions: { rules: [{ tool: "Read", decision: "deny" }] } }),
    );
    const filePath = join(cwd, ".env");
    writeFileSync(filePath, "SYNTHETIC_TEST_VALUE=example");
    let asked = false;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, async () => {
      asked = true;
      return { approved: true };
    });
    await svc.start({ ...request, cwd, permissionMode: "bypassPermissions" });
    const { hooks: _runtimeHooks, ...hostOptions } = starts[0]!;
    const host = createSessionToolHost(
      hostOptions as unknown as Parameters<typeof createSessionToolHost>[0],
    );
    try {
      let result: Awaited<ReturnType<typeof host.execute>> | undefined;
      providerSend = async () => {
        result = await host.execute({
          id: "denied-read",
          name: "Read",
          input: { file_path: filePath },
        });
      };
      await svc.send(request.sessionId, { text: "Read denied fixture", disableGoal: true });
      expect(result).toMatchObject({ isError: true, error: "Permission denied for tool: Read" });
      expect(asked).toBe(false);
      expect(
        await host.execute({ id: "late-read", name: "Read", input: { file_path: filePath } }),
      ).toMatchObject({
        isError: true,
        error: "This runtime submission is no longer active.",
      });
    } finally {
      await host.dispose();
      await svc.stopAll();
    }
  });

  describe("B-19 live external approvals", () => {
    const flags = { external_agent_runtime: true, external_host_tools: true };
    const full = { ...request, permissionMode: "bypassPermissions" as const };
    type Decision = { approved: boolean; failure?: string };
    type Approval = {
      requestApproval(
        request: {
          toolName: string;
          sessionId?: string;
          clientHosted?: boolean;
          replayed?: boolean;
          settled?: boolean;
        },
        options?: { requireExplicitApproval?: boolean; signal?: AbortSignal },
      ): Promise<Decision>;
    };
    const backend = (start: StartArgs) => start.approvalBackend as Approval;
    const demo = { toolName: "Demo" };
    const run = (svc: Service) =>
      svc.send(request.sessionId, { text: "approval boundary", disableGoal: true });
    const native = (start: StartArgs) =>
      (
        start.hooks as {
          onNativeApproval(request: { method: string; params: unknown }): Promise<string>;
        }
      ).onNativeApproval({ method: "item/commandExecution/requestApproval", params: {} });

    test.each([
      { permissionMode: "default", planMode: false, prompts: 1 },
      { permissionMode: "bypassPermissions", planMode: false, prompts: 0 },
      { permissionMode: "bypassPermissions", planMode: true, prompts: 0 },
    ] as const)(
      "Core Write under $permissionMode with plan=$planMode",
      async ({ permissionMode, planMode, prompts }) => {
        const cwd = join(testHome, "workspace");
        mkdirSync(join(cwd, ".code-shell"), { recursive: true });
        writeFileSync(
          join(cwd, ".code-shell", "settings.json"),
          JSON.stringify({
            permissions: { rules: [{ tool: "Write", decision: "ask" }] },
          }),
        );
        const file = join(cwd, "example.txt");
        const asked: string[] = [];
        const svc = service(flags, async (_, card) => {
          asked.push(card.toolName);
          return { approved: !planMode };
        });
        await svc.start({ ...request, cwd, permissionMode, planMode });
        const { hooks: _runtimeHooks, ...options } = starts[0]!;
        const approvals = spyOn(backend(starts[0]!), "requestApproval");
        const host = createSessionToolHost(
          options as unknown as Parameters<typeof createSessionToolHost>[0],
        );
        try {
          let result: Awaited<ReturnType<typeof host.execute>> | undefined;
          providerSend = async () => {
            result = await host.execute({
              id: "file",
              name: "Write",
              input: { file_path: file, content: "synthetic" },
            });
          };
          await run(svc);
          expect(asked).toEqual(prompts ? ["Write"] : []);
          expect(approvals).toHaveBeenCalledTimes(planMode ? 0 : 1);
          if (planMode) {
            expect(result?.isError).toBe(true);
            expect(existsSync(file)).toBe(false);
          } else {
            expect(result?.isError).toBeFalsy();
            expect(readFileSync(file, "utf8")).toBe("synthetic");
          }
        } finally {
          approvals.mockRestore();
          await host.dispose();
          await svc.stopAll();
        }
      },
    );

    test.each([
      { kind: "codex", permissionMode: "default", prompts: 1 },
      { kind: "codex", permissionMode: "bypassPermissions", prompts: 0 },
      { kind: "claude-code", permissionMode: "default", prompts: 1 },
      { kind: "claude-code", permissionMode: "bypassPermissions", prompts: 0 },
    ] as const)(
      "$kind routes sensitive browser requests through the live $permissionMode grant",
      async ({ kind, permissionMode, prompts }) => {
        const asked: string[] = [];
        const svc = service(
          flags,
          async (_, card) => {
            asked.push(card.toolName);
            return { approved: false };
          },
          { toolContextOverrides: () => ({ browser: {} }) },
        );
        await svc.start({ ...request, kind, permissionMode });
        const { hooks: _runtimeHooks, ...options } = starts[0]!;
        const host = createSessionToolHost(
          options as unknown as Parameters<typeof createSessionToolHost>[0],
        );
        try {
          const results: boolean[] = [];
          providerSend = async () => {
            const result = await host.execute({
              id: "browser-decision",
              name: "browser_act",
              input: { action: "request_approval", summary: "Submit registration to example.org" },
            });
            results.push(!!result.isError);
          };
          await run(svc);
          expect(asked).toEqual(prompts ? ["browser_act"] : []);
          expect(results).toEqual([prompts === 1]);
        } finally {
          await host.dispose();
          await svc.stopAll();
        }
      },
    );

    test("an idle runtime can only ask a person, even for a native call", async () => {
      const asked: string[] = [];
      const svc = service(flags, async (_, card) => {
        asked.push(card.toolName);
        return { approved: false };
      });
      try {
        await svc.start(full);
        expect((await backend(starts[0]!).requestApproval(demo)).approved).toBe(false);
        expect(await native(starts[0]!)).toBe("decline");
        expect(asked).toEqual(["Demo", "Codex native tool"]);
      } finally {
        await svc.stopAll();
      }
    });

    test("late provider callbacks, stale Host tool contexts and replays cannot join a successor", async () => {
      const svc = service(flags);
      const release = Promise.withResolvers<void>();
      let deferred!: Promise<Decision>;
      let oldTool!: {
        runToolWithTrace(
          id: string,
          operation: () => Promise<Decision>,
          name: string,
        ): Promise<Decision>;
      };
      const results: boolean[] = [];
      try {
        await svc.start(full);
        providerSend = async (start) => {
          oldTool = (start.captureRunContext as () => typeof oldTool)();
          deferred = release.promise.then(() => backend(start).requestApproval(demo));
        };
        await run(svc);
        providerSend = async (start) => {
          release.resolve();
          const tools = backend(start);
          results.push((await deferred).approved);
          results.push(
            (await oldTool.runToolWithTrace("old", () => tools.requestApproval(demo), "Demo"))
              .approved,
          );
          results.push((await tools.requestApproval({ ...demo, replayed: true })).approved);
          results.push((await tools.requestApproval({ ...demo, settled: true })).approved);
          results.push((await tools.requestApproval(demo)).approved);
        };
        await run(svc);
        expect(results).toEqual([false, false, false, false, true]);
      } finally {
        release.resolve();
        await svc.stopAll();
      }
    });

    test.each(["cancel", "timeout", "deny", "profile"] as const)(
      "a pending explicit decision respects %s",
      async (reason) => {
        const profile = { name: "worker", label: "Worker", basePreset: "general" as const };
        saveWorkspaceProfile(profile);
        const controller = new AbortController();
        const svc = service(flags, async () => {
          if (reason === "cancel") controller.abort();
          if (reason === "profile") saveWorkspaceProfile({ ...profile, permissionCeiling: "plan" });
          if (reason === "timeout") return { approved: false, failure: "timed_out" };
          return { approved: reason !== "deny" };
        });
        let decision: Decision | undefined;
        try {
          await svc.start({ ...full, workspaceProfile: profile.name });
          providerSend = async (start) => {
            decision = await backend(start).requestApproval(demo, {
              requireExplicitApproval: true,
              signal: controller.signal,
            });
          };
          await run(svc);
          expect(decision?.approved).toBe(false);
          if (reason === "timeout") expect(decision?.failure).toBe("timed_out");
          if (reason === "cancel") expect(decision?.failure).toBe("cancelled");
        } finally {
          await svc.stopAll();
        }
      },
    );

    test.each([
      { permission: "default", planMode: false, automatic: false },
      { permission: "default", planMode: true, automatic: false },
      { permission: "bypassPermissions", planMode: false, automatic: true },
      { permission: "bypassPermissions", planMode: true, automatic: false },
    ] as const)(
      "directory $permission with plan=$planMode gates the actual backend",
      async ({ permission, planMode, automatic }) => {
        const { admitRunSettings } = await import("@cjhyy/code-shell-host/session-v2");
        const result = admitRunSettings({
          session: { state: "registered", settings: { permission }, directoryVersion: 1 },
          version: 3,
          requested: planMode ? { permission: "plan", planMode: true } : {},
          defaults: { user: {} },
        });
        if (result.kind !== "admitted") throw Error("expected an admitted run");
        const asked: string[] = [];
        const svc = service(flags, async (_, card) => {
          asked.push(card.toolName);
          return { approved: false };
        });
        try {
          const { permissionMode, planMode: plan } = result.admission;
          await svc.start({ ...request, permissionMode, planMode: plan });
          let answer: Decision | undefined;
          providerSend = async (start) => {
            answer = await backend(start).requestApproval(demo);
          };
          await run(svc);
          expect(starts[0]!.sandbox).toBe(
            plan ? "read-only" : automatic ? "danger-full-access" : "workspace-write",
          );
          expect(answer?.approved).toBe(automatic);
          expect(asked).toEqual(automatic ? [] : ["Demo"]);
          expect(starts[0]!.pathAccess).toBe(automatic ? "full" : "default");
        } finally {
          await svc.stopAll();
        }
      },
    );

    test("full access approves tool requests in main while preserving user questions", async () => {
      const asked: string[] = [];
      const svc = service(flags, async (_, card) => {
        asked.push(card.toolName);
        return { approved: card.toolName === "__ask_user__", answer: "user answer" };
      });
      try {
        await svc.start(full);
        const results: unknown[] = [];
        providerSend = async (start) => {
          const tools = backend(start);
          results.push(
            await tools.requestApproval({ toolName: "DriveAgent" }),
            await native(start),
          );
          const context = start.contextOverrides as { askUser(question: string): Promise<string> };
          results.push(await context.askUser("Which format should the report use?"));
          results.push(await tools.requestApproval(demo, { requireExplicitApproval: true }));
          results.push(await tools.requestApproval({ toolName: "__ask_user__" }));
          results.push(await tools.requestApproval({ ...demo, clientHosted: true }));
          results.push(await tools.requestApproval(demo, { signal: AbortSignal.abort() }));
        };
        await run(svc);
        expect(results).toMatchObject([
          { approved: true },
          "accept",
          "user answer",
          { approved: false },
          { approved: true, answer: "user answer" },
          { approved: false },
          { approved: false },
        ]);
        expect(asked).toEqual(["__ask_user__", "Demo", "__ask_user__", "Demo"]);
      } finally {
        await svc.stopAll();
      }
    });

    test("full access can approve host tools without an attached approval UI only during a live turn", async () => {
      const svc = service(flags);
      try {
        await svc.start(full);
        const tools = backend(starts[0]!);
        const idle = await tools.requestApproval(demo);
        const results: Decision[] = [];
        providerSend = async (start) => {
          const approvals = backend(start);
          results.push(
            ...(await Promise.all([
              approvals.requestApproval(demo),
              approvals.requestApproval(demo),
            ])),
          );
          results.push(await approvals.requestApproval(demo, { requireExplicitApproval: true }));
          results.push(await approvals.requestApproval({ toolName: "__ask_user__" }));
          results.push(await approvals.requestApproval({ ...demo, sessionId: "another-session" }));
        };
        await run(svc);
        const after = await tools.requestApproval(demo);
        expect(results.map((x) => x.approved)).toEqual([true, true, false, false, false]);
        expect(results[0]).not.toBe(results[1]);
        expect([idle.approved, after.approved]).toEqual([false, false]);
        expect(
          streamEvents.filter(
            (e) => e.type === "approval_requested" || e.type === "approval_resolved",
          ),
        ).toEqual([]);
      } finally {
        await svc.stopAll();
      }
    });

    test("a read-only tool preset cannot borrow full access", async () => {
      const svc = service(flags, async () => ({ approved: false }));
      try {
        await svc.start({ ...full, toolProfile: { preset: "automation-read-only" } });
        let approved: boolean | undefined;
        providerSend = async (start) => {
          approved = (await backend(start).requestApproval(demo)).approved;
        };
        await run(svc);
        expect(starts[0]!.sandbox).toBe("read-only");
        expect(approved).toBe(false);
        expect(starts[0]!.pathAccess).toBe("default");
      } finally {
        await svc.stopAll();
      }
    });

    test.each(["same runtime", "replacement"] as const)(
      "an old presentation cannot borrow a new turn on the %s",
      async (replacement) => {
        const { nativeRuntimePolicy } = await import("./external-runtime-computer-use.js");
        const release = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const present = spyOn(nativeRuntimePolicy, "presentCodex").mockImplementationOnce(
          async (_, card) => {
            entered.resolve();
            await release.promise;
            return card;
          },
        );
        const svc = service(flags);
        let old!: Promise<Decision>;
        const decisions: boolean[] = [];
        try {
          await svc.start(full);
          providerSend = async (start) => {
            old = backend(start).requestApproval(demo);
            await entered.promise;
          };
          await run(svc);
          if (replacement === "replacement") {
            await svc.stop(request.sessionId);
            await svc.start(full);
          }
          providerSend = async (start) => {
            release.resolve();
            decisions.push(
              (await old).approved,
              (await backend(start).requestApproval(demo)).approved,
            );
          };
          await run(svc);
          expect(decisions).toEqual([false, true]);
        } finally {
          release.resolve();
          present.mockRestore();
          await svc.stopAll();
        }
      },
    );

    test.each(["profile", "missing", "trust", "disabled", "cancel", "terminal"] as const)(
      "rechecks %s after asynchronous card preparation",
      async (reason) => {
        const profile = { name: "worker", label: "Worker", basePreset: "general" as const };
        saveWorkspaceProfile(profile);
        const { nativeRuntimePolicy } = await import("./external-runtime-computer-use.js");
        const release = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const present = spyOn(nativeRuntimePolicy, "presentCodex").mockImplementationOnce(
          async (_, card) => {
            entered.resolve();
            await release.promise;
            return card;
          },
        );
        const liveFlags = { ...flags };
        const svc = service(liveFlags);
        try {
          await svc.start({ ...full, workspaceProfile: profile.name });
          let decision: Decision | undefined;
          providerSend = async (start) => {
            const controller = new AbortController();
            const pending = backend(start).requestApproval(demo, { signal: controller.signal });
            await entered.promise;
            if (reason === "profile")
              saveWorkspaceProfile({ ...profile, permissionCeiling: "default" });
            if (reason === "missing") deleteWorkspaceProfile(profile.name);
            if (reason === "disabled") liveFlags.external_agent_runtime = false;
            if (reason === "trust") trust = "untrusted";
            if (reason === "cancel") controller.abort();
            if (reason === "terminal")
              (start.hooks as { onEvent(event: StreamEvent): void }).onEvent({
                type: "turn_complete",
                reason: "completed",
              });
            release.resolve();
            decision = await pending;
          };
          await run(svc);
          expect(decision?.approved).toBe(false);
        } finally {
          release.resolve();
          present.mockRestore();
          await svc.stopAll();
        }
      },
    );

    test("the native input gate can receive only a current call, never an idle or narrowed one", async () => {
      const profile = { name: "worker", label: "Worker", basePreset: "general" as const };
      saveWorkspaceProfile(profile);
      const { nativeRuntimePolicy } = await import("./external-runtime-computer-use.js");
      const call = { serverName: "fixture", toolName: "Click" };
      const offer = spyOn(nativeRuntimePolicy, "offer").mockReturnValueOnce({
        instructions: "test",
        servers: [],
        gatedTools: [call],
      });
      const svc = service(flags);
      const results: boolean[] = [];
      try {
        await svc.start({ ...full, workspaceProfile: profile.name });
        const { onHostMcpApproval } = starts[0]!.hooks as {
          onHostMcpApproval(input: typeof call): Promise<boolean>;
        };
        results.push(await onHostMcpApproval(call));
        providerSend = async () => {
          results.push(await onHostMcpApproval(call));
          saveWorkspaceProfile({ ...profile, permissionCeiling: "default" });
          results.push(await onHostMcpApproval(call));
        };
        await run(svc);
        expect(results).toEqual([false, true, false]);
      } finally {
        offer.mockRestore();
        await svc.stopAll();
      }
    });

    test("an unanswered Host question is withdrawn with the provider turn", async () => {
      const gate = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      let withdrawn: AbortSignal | undefined;
      const svc = service(flags, async (_, card, options) => {
        if (card.toolName === "__ask_user__") asked.resolve();
        withdrawn = options?.signal;
        await gate.promise;
        return { approved: true, answer: "late" };
      });
      let answer!: Promise<string>;
      try {
        await svc.start(full);
        providerSend = async (start) => {
          const context = start.contextOverrides as { askUser(text: string): Promise<string> };
          answer = context.askUser("What format?");
          await asked.promise;
        };
        await run(svc);
        expect(withdrawn?.aborted).toBe(true);
        gate.resolve();
        await expect(answer).rejects.toThrow("revoked");
      } finally {
        gate.resolve();
        await svc.stopAll();
      }
    });

    test("a manual answer arriving during the next turn is stale", async () => {
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const svc = service(flags, async () => {
        entered.resolve();
        await gate.promise;
        return { approved: true };
      });
      try {
        await svc.start(full);
        let old!: Promise<Decision>;
        let accepted: boolean | undefined;
        providerSend = async (start) => {
          old = backend(start).requestApproval(demo, { requireExplicitApproval: true });
          await entered.promise;
        };
        await run(svc);
        providerSend = async () => {
          gate.resolve();
          accepted = (await old).approved;
        };
        await run(svc);
        expect(accepted).toBe(false);
      } finally {
        gate.resolve();
        await svc.stopAll();
      }
    });
  });

  test.each(["host free text", "host choices", "Codex input"])(
    "delivers %s through the approval bridge with renderer-readable question fields",
    async (source) => {
      const sent: Array<{
        channel: string;
        payload: {
          sessionId: string;
          requestId: string;
          request: Record<string, unknown>;
        };
      }> = [];
      const approvals = new ExternalRuntimeApprovals({
        windows: () =>
          [
            {
              isDestroyed: () => false,
              webContents: {
                id: 77,
                send: (channel: string, payload: (typeof sent)[number]["payload"]) =>
                  sent.push({ channel, payload }),
              },
            },
          ] as never,
        ownerWebContentsId: () => 77,
        approvalLog: { append: () => undefined, failed: () => undefined },
      });
      const svc = service(
        { external_agent_runtime: true, external_host_tools: true },
        (sessionId, questionRequest) => approvals.request(sessionId, questionRequest),
      );
      await svc.start(request);
      const question = "如果你已持有 501058，发我成本净值或目前亏损比例即可。";
      const choices = [
        { label: "按成本测算", description: "提供持仓成本" },
        { label: "按最新净值测算", description: "使用公开净值" },
      ];
      const options =
        source === "host free text"
          ? undefined
          : {
              header: "测算依据",
              options: choices,
              ...(source === "host choices" ? { multiSelect: true, optionsOnly: true } : {}),
            };
      let pending: Promise<unknown>;
      if (source === "Codex input") {
        const hooks = starts[0]!.hooks as {
          onUserInput: (input: { method: string; params: unknown }) => Promise<unknown>;
        };
        pending = hooks.onUserInput({
          method: "item/tool/requestUserInput",
          params: { questions: [{ id: "cost_basis", question, ...options }] },
        });
      } else {
        const context = starts[0]!.contextOverrides as {
          askUser: (question: string, options?: Record<string, unknown>) => Promise<string>;
        };
        pending = context.askUser(question, options);
      }

      expect(sent).toHaveLength(1);
      expect(sent[0]!.channel).toBe("externalRuntime:approvalRequest");
      expect(sent[0]!.payload.sessionId).toBe(request.sessionId);
      expect(sent[0]!.payload.request).toEqual({
        toolName: "__ask_user__",
        args: { ...options, question },
        description: question,
        riskLevel: "low",
      });
      expect(
        approvals.settle(sent[0]!.payload.requestId, { approved: true, answer: "1.25" }, 77),
      ).toBe(true);
      await expect(pending).resolves.toEqual(
        source === "Codex input" ? { answers: { cost_basis: { answers: ["1.25"] } } } : "1.25",
      );
      expect(approvals.pendingCount).toBe(0);
    },
  );

  test("resolves projectTrusted from the trust store, not a default", async () => {
    // `permissions` is the first DANGEROUS_PROJECT_FIELD: an untrusted project's
    // rules must be stripped, and only Desktop knows the answer.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    expect(starts[0]!.projectTrusted).toBe(true);

    trust = "untrusted";
    await svc.start({ ...request, sessionId: "sess-2" });
    expect(starts[1]!.projectTrusted).toBe(false);
  });

  test("persists the stable project binding resolved by Desktop main", async () => {
    const sessionId = "external-service-project-binding";
    const project = { projectId: "project-1", mainRootId: "root-1" };
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      readMainAuthority: () => ({ projectBinding: project, projectTrusted: trust === "trusted" }),
    });

    await svc.start({ ...request, sessionId });

    expect(new SessionManager().readSessionState(sessionId)?.project).toEqual(project);
  });

  test("claims the panel owner BEFORE starting the runtime", async () => {
    // A Panel tool call on the very first turn would otherwise find no owning
    // window and fail closed (§9.3.2).
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    expect(claims).toEqual([{ sessionId: "sess-1", webContentsId: 77 }]);
  });

  test("fallible preparation happens before the host session is registered", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      toolContextOverrides: () => {
        throw new Error("context setup failed");
      },
    });

    await expect(svc.start(request)).rejects.toThrow(/context setup failed/);
    expect(claims).toEqual([]);
    expect(starts).toEqual([]);
  });

  test("binding sidecar failures do not orphan or fail a live runtime", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      writeBinding: () => {
        throw new Error("sidecar disk full");
      },
    });

    await expect(svc.start(request)).resolves.toBeDefined();
    await expect(svc.send("sess-1", "still runs")).resolves.toMatchObject({ ok: true });
    expect(liveSession(svc, "sess-1")).toBeDefined();
    await svc.stop("sess-1");
  });

  test("closes a runtime whose owner window disappeared during startup", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      ownerAlive: () => starts.length === 0,
    });

    await expect(svc.start(request)).rejects.toThrow(/owner window closed/i);
    expect(closed).toEqual(["sess-1"]);
    expect(released).toEqual(["sess-1"]);
    expect(liveSession(svc, "sess-1")).toBeUndefined();
  });

  test("starts without an owner window, leaving invoke to fail closed", async () => {
    // Headless/mobile sessions have no renderer. That must not block the runtime —
    // only Panel.invoke is unavailable, which the bridge reports on its own.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start({ ...request, ownerWebContentsId: undefined });
    // Still registered (the session and its bucket must exist), just with no
    // owner — that is what makes Panel.invoke fail closed rather than broadcast.
    expect(claims).toEqual([{ sessionId: "sess-1", webContentsId: undefined }]);
    expect(starts).toHaveLength(1);
  });

  test("restarting the same session closes the previous one first", async () => {
    // Two runtimes writing one business session would interleave turns.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    await svc.start(request);
    expect(closed).toEqual(["sess-1"]);
    expect(starts).toHaveLength(2);
  });

  test("ensure reuses a matching runtime instead of restarting it", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    expect(svc.isCompatible(request)).toBe(false);
    const first = await svc.ensure(request);
    expect(svc.isCompatible(request)).toBe(true);
    expect(svc.isCompatible({ ...request, planMode: true })).toBe(false);
    expect(svc.isCompatible({ ...request, developerInstructions: "new renderer context" })).toBe(
      true,
    );
    const second = await svc.ensure(request);

    expect(second).toBe(first);
    expect(starts).toHaveLength(1);
    expect(closed).toEqual([]);
  });

  test("a Panel-first runtime receives the catalog brief and survives a workbench follow-up", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const { control } = controlOf(svc);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "external-catalog-")));
    const projectDir = join(root, "project");
    mkdirSync(projectDir);

    const projects = new ProjectStore({
      file: join(root, "projects.json"),
      recentsFile: join(root, "recents.json"),
      migrationMarkerFile: join(root, "migration.json"),
      noRepoPath: join(root, "no-repo"),
      resolveProjectRoot: (path) => path,
    });
    const project = await projects.createFromPath(projectDir);
    let brief = "Stay within the brief.";
    let title = "Draft";
    const readContext = createExternalRuntimeSessionContext(
      projects,
      async (projectId, sessionId) => {
        expect(projectId).toBe(project.id);
        expect(sessionId).toBe(request.sessionId);
        return {
          brief,
          rows: [
            { projectId, sessionId, title },
            { projectId, sessionId: "teammate", title: "Teammate" },
            { projectId, sessionId: "archived", title: "Archived Session", archivedAt: 1 },
            {
              projectId: "other-project",
              sessionId: "private-target",
              title: "Other project target",
            },
          ],
        };
      },
    );
    const runtimeWorkspace = { cwd: projectDir, mainRoot: projectDir, assertStartAuthority() {} };
    const modelKey = "codex/gpt-5.6-sol";
    const payload = { sessionId: request.sessionId, cwd: projectDir, modelKey };
    const launchWorkbench = () =>
      startExternalRendererSession(
        control,
        payload,
        request.ownerWebContentsId,
        () => {},
        readContext,
        async () => runtimeWorkspace,
      );

    try {
      await control.ensure({
        ...request,
        ...runtimeWorkspace,
        modelKey,
        model: "gpt-5.6-sol",
        ...(await readContext(request.sessionId, runtimeWorkspace.mainRoot)),
      });
      await control.send(request.sessionId, { text: "first prompt from Panel" });
      expect(starts[0]!.developerInstructions).toContain("Stay within the brief.");
      expect(starts[0]!.developerInstructions).toContain("Teammate: teammate");
      expect(starts[0]!.developerInstructions).not.toMatch(/Archived Session|Other project target/);

      title = "First user prompt";
      await launchWorkbench();
      await control.send(request.sessionId, { text: "next prompt from workbench" });
      expect(starts).toHaveLength(1);
      expect(closed).toEqual([]);

      brief = "Updated instructions.";
      await launchWorkbench();
      expect(starts).toHaveLength(2);
      expect(starts[1]!.developerInstructions).toContain("Updated instructions.");
      expect(closed).toEqual([request.sessionId]);
    } finally {
      await svc.stop(request.sessionId);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ensure replaces a runtime whose last turn failed on the provider", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.ensure(request);
    failNextSend = true;
    await expect(svc.send("sess-1", "first")).resolves.toMatchObject({
      ok: false,
      reason: "model_error",
    });

    // The renderer drops its binding on that failure and starts again. Handing
    // back the dead provider would fail every later turn the same way.
    expect(svc.isCompatible(request)).toBe(false);
    await svc.ensure(request);
    expect(starts).toHaveLength(2);
    expect(closed).toEqual(["sess-1"]);
    await expect(svc.send("sess-1", "second")).resolves.toMatchObject({ ok: true });
  });

  test("a main-originated turn announces its user message to the renderer", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.ensure(request);
    await svc.send("sess-1", {
      text: "full task",
      displayText: "【App】 short",
      clientMessageId: "c1",
    });
    // The chat renderer appends its own bubble before sending: no echo for it.
    await svc.send("sess-1", { text: "renderer turn", clientMessageId: "c2" });

    expect(emitted.filter((event) => event.type === "session_user_message")).toHaveLength(1);
  });

  test("serializes concurrent ensure calls into one runtime start", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const [first, second] = await Promise.all([svc.ensure(request), svc.ensure(request)]);

    expect(second).toBe(first);
    expect(starts).toHaveLength(1);
    expect(closed).toEqual([]);
  });

  test("ensure replaces a runtime when an execution setting changes", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.ensure(request);
    await svc.ensure({ ...request, permissionMode: "acceptEdits" });

    expect(starts).toHaveLength(2);
    expect(closed).toEqual(["sess-1"]);
  });

  test("notifies the owning renderer when a main-started runtime starts and stops", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.ensure(request);
    await svc.stop("sess-1");

    expect(stateChanges).toEqual([
      { sessionId: "sess-1", active: true, ownerWebContentsId: 77 },
      { sessionId: "sess-1", active: false, ownerWebContentsId: 77 },
    ]);
  });

  test("serializes concurrent starts for the same business session", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await Promise.all([svc.start(request), svc.start(request)]);

    expect(starts).toHaveLength(2);
    expect(closed).toEqual(["sess-1"]);
    expect(released).toEqual(["sess-1"]);
  });

  test("another window sends, steers and stops without restarting a live session", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    await svc.ensure({ ...request, ownerWebContentsId: 88 });
    await expect(svc.send("sess-1", "from another window", 88)).resolves.toMatchObject({ ok: true });
    await expect(svc.interrupt("sess-1", 88)).resolves.toBeUndefined();
    expect(starts).toHaveLength(1);
    expect(closed).toEqual([]);
    await svc.stop("sess-1", 88);
    expect(closed).toEqual(["sess-1"]);
  });

  test("another window keeps a running turn while its next one is prepared", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    providerSend = async () => {
      entered.resolve();
      await release.promise;
    };
    const first = svc.send("sess-1", "first", 77);
    await entered.promise;
    await svc.ensure({ ...request, ownerWebContentsId: 88 });
    const second = svc.send("sess-1", "second", 88);
    expect(closed).toEqual([]);
    release.resolve();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(starts).toHaveLength(1);
    await svc.stopAll();
  });

  test("a stop queued during a start closes the runtime once it is visible", async () => {
    let queuedStop: Promise<void> | undefined;
    const svc: ExternalRuntimeService = service(
      { external_agent_runtime: true, external_host_tools: true },
      undefined,
      {
        registerSession: () => {
          // Before the live entry is published: the stop must wait for it.
          queuedStop = svc.stop("sess-1", 88);
        },
      },
    );

    await svc.start(request);
    expect(queuedStop).toBeDefined();
    await queuedStop!;
    expect(liveSession(svc, "sess-1")).toBeUndefined();
    expect(closed).toEqual(["sess-1"]);
  });

  test("the owning renderer and trusted main-process callers keep control", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);

    await expect(svc.send("sess-1", "owner", 77)).resolves.toMatchObject({ ok: true });
    await expect(svc.interrupt("sess-1", 77)).resolves.toBeUndefined();
    await expect(svc.stop("sess-1")).resolves.toBeUndefined();
  });

  test("a window sends into a session Mimi started, without taking it over", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start({ ...request, ownerWebContentsId: undefined });
    await svc.ensure({ ...request, ownerWebContentsId: 77 });
    await expect(svc.send("sess-1", "from a window", 77)).resolves.toMatchObject({ ok: true });
    expect(starts).toHaveLength(1);
    expect(svc.view("sess-1")?.ownerWebContentsId).toBeUndefined();
    await svc.stop("sess-1", 77);
    expect(liveSession(svc, "sess-1")).toBeUndefined();
  });

  test("forwards translated events tagged with the session id", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    providerSend = async (args) => {
      (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent({
        type: "text_delta",
        text: "owned",
      });
    };
    await svc.send(request.sessionId, "accepted input");
    expect(emitted.filter((event) => event.type === "text_delta")).toEqual([
      { sessionId: "sess-1", type: "text_delta" },
    ]);
    // Streamed deltas are live-only; their merged run is journaled later.
    expect(streamEvents.find((event) => event.type === "text_delta")?.outputCursor).toBeUndefined();
    await svc.stopAll();
  });

  test("normalizes a provider session_started id to the CodeShell business id", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    providerSend = async (args) => {
      (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent({
        type: "session_started",
        sessionId: "provider-thread-id",
        promptTokens: 0,
      });
    };
    await svc.send(request.sessionId, "accepted input");
    const started = streamEvents.filter((event) => event.type === "session_started");
    expect(started).toHaveLength(2);
    for (const event of started)
      expect(event).toMatchObject({
        sessionId: "sess-1",
        runId: new SessionManager().readSessionState("sess-1")!.runId,
      });
    await svc.stopAll();
  });

  test("drops late events from a runtime after the business session is restarted", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const oldHooks = starts[0]!.hooks as { onEvent: (event: { type: string }) => void };

    await svc.start(request);
    providerSend = async (args) => {
      oldHooks.onEvent({ type: "text_delta", text: "stale" } as never);
      (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent({
        type: "text_delta",
        text: "current",
      });
    };
    emitted.length = 0;
    await svc.send(request.sessionId, "new accepted input");
    expect(emitted.filter((event) => event.type === "text_delta")).toEqual([
      { sessionId: "sess-1", type: "text_delta" },
    ]);
    expect(
      streamEvents.some((event) => event.type === "text_delta" && event.text === "stale"),
    ).toBe(false);
    await svc.stopAll();
  });

  test("drops provider events emitted while a stopped runtime is closing", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const hooks = starts[0]!.hooks as { onEvent: (event: { type: string }) => void };
    const runtime = liveSession(svc, "sess-1") as unknown as { close: () => Promise<void> };
    runtime.close = async () => hooks.onEvent({ type: "text_delta" });

    emitted.length = 0;
    await svc.stop("sess-1");

    expect(emitted).toEqual([]);
  });

  test("records an aborted terminal event when an active turn is stopped", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const runtime = liveSession(svc, "sess-1") as unknown as {
      send: () => Promise<{ done: Promise<void> }>;
    };
    let finishTurn!: () => void;
    const done = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    runtime.send = async () => ({ done });

    const sending = svc.send("sess-1", "running");
    await Promise.resolve();
    await svc.stop("sess-1");
    finishTurn();

    await expect(sending).resolves.toMatchObject({
      ok: false,
      reason: "aborted_streaming",
      streamed: true,
    });
    expect(emitted).toEqual([
      { sessionId: "sess-1", type: "session_started", eventSessionId: "sess-1" },
      { sessionId: "sess-1", type: "turn_complete" },
    ]);
  });

  test("serializes overlapping sends before resetting the shared turn recorder", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const runtime = liveSession(svc, "sess-1") as unknown as {
      send: (
        input: { text: string },
        onEvent?: (event: StreamEvent) => void,
      ) => Promise<{ done: Promise<void> }>;
    };
    const sent: string[] = [];
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    runtime.send = async (input, onEvent) => {
      sent.push(input.text);
      const done = input.text === "first" ? firstDone : Promise.resolve();
      return { done: done.then(() => onEvent?.({ type: "turn_complete", reason: "completed" })) };
    };

    const first = svc.send("sess-1", "first");
    await Promise.resolve();
    const second = svc.send("sess-1", "second");
    await Promise.resolve();
    expect(sent).toEqual(["first"]);

    finishFirst();
    await Promise.all([first, second]);
    expect(sent).toEqual(["first", "second"]);
  });

  test("waits for the launching turn before injecting a background completion", async () => {
    let listener:
      | ((
          sessionId: string,
          event: {
            type: "background_agent_completed";
            agentId: string;
            description: string;
            status: "completed";
            enqueuedAt: number;
          },
        ) => void)
      | undefined;
    const pending = new Map<string, string>();
    const dropped: string[] = [];
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        subscribe: (next: typeof listener) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        claimResults: (sessionId: string) => {
          const message = pending.get(sessionId);
          pending.delete(sessionId);
          return claimBackgroundMessage(message, (value) => pending.set(sessionId, value));
        },
        hasPending: (sessionId: string) => pending.has(sessionId),
        hasRunning: () => false,
        dropSession: (sessionId: string) => {
          dropped.push(sessionId);
          pending.delete(sessionId);
        },
      },
    });
    await svc.start(request);
    expect(
      (starts[0]!.contextOverrides as { externalRuntimeBackgroundDelivery?: boolean })
        .externalRuntimeBackgroundDelivery,
    ).toBe(true);

    const runtime = liveSession(svc, "sess-1") as unknown as {
      send: (
        input: { text: string; injected?: boolean },
        onEvent?: (event: StreamEvent) => void,
      ) => Promise<{ done: Promise<void> }>;
    };
    const sent: Array<{ text: string; injected?: boolean }> = [];
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    runtime.send = async (input, onEvent) => {
      sent.push(input);
      const done = input.text === "launch background review" ? firstDone : Promise.resolve();
      return { done: done.then(() => onEvent?.({ type: "turn_complete", reason: "completed" })) };
    };

    const launching = svc.send("sess-1", "launch background review");
    await Promise.resolve();
    pending.set("sess-1", '<agent-result job-id="cc-1">review complete</agent-result>');
    listener?.("sess-1", {
      type: "background_agent_completed",
      agentId: "cc-1",
      description: "review complete",
      status: "completed",
      enqueuedAt: Date.now(),
    });
    await Promise.resolve();

    expect(sent).toEqual([{ text: "launch background review" }]);
    expect(emitted).toContainEqual({
      sessionId: "sess-1",
      type: "background_agent_completed",
    });

    finishFirst();
    await launching;
    for (let index = 0; index < 10 && sent.length < 2; index += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      injected: true,
    });
    expect(sent[1]!.text).toContain("<system-reminder>");
    expect(sent[1]!.text).toContain("review complete");
    // The wake is a run of its own and its turn is counted like any other.
    for (let index = 0; index < 50; index += 1) {
      if (new SessionManager().readSessionState("sess-1")?.status === "completed") break;
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    expect(new SessionManager().readSessionState("sess-1")).toMatchObject({
      status: "completed",
      turnSeq: 2,
      turnCount: 2,
    });

    await svc.stopAll();
    expect(dropped).toContain("sess-1");
    expect(listener).toBeUndefined();
  });

  test("a provider turn with no terminal callback records one unknown outcome", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);

    emitted.length = 0;
    providerOmitsTerminal = true;
    const outcome = await svc.send("sess-1", "completed without callback");
    expect(emitted).toEqual([
      { sessionId: "sess-1", type: "session_started", eventSessionId: "sess-1" },
      { sessionId: "sess-1", type: "turn_complete" },
    ]);
    emitted.length = 0;
    await svc.stop("sess-1");

    expect(outcome).toMatchObject({ ok: false, reason: "replay_incomplete", streamed: true });
    expect(emitted).toEqual([]);
  });

  test("send() on an unknown session is an error, not a silent no-op", async () => {
    const svc = service({ external_agent_runtime: true });
    await expect(svc.send("nope", "hi")).rejects.toThrow(/no external runtime session/i);
  });

  test("stopAll closes every session", async () => {
    // Each session holds a child process and a listening port; neither dies with
    // the parent on Windows.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    await svc.start({ ...request, sessionId: "sess-b" });
    await svc.stopAll();
    expect(closed.sort()).toEqual(["sess-b", "sess-1"].sort());
    expect(liveSession(svc, "sess-1")).toBeUndefined();
  });

  test.each(["codex", "claude-code"] as const)(
    "%s keeps a turn and another window's queued input when the first window closes",
    async (kind) => {
      const windows = new Set([77, 88]);
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        ownerAlive: (id) => windows.has(id),
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      providerSend = async () => {
        entered.resolve();
        await release.promise;
      };
      await svc.start({ ...request, kind });
      const first = svc.send("sess-1", "first", 77);
      await entered.promise;
      await svc.ensure({ ...request, kind, ownerWebContentsId: 88 });
      const second = svc.send("sess-1", "second", 88);
      windows.delete(77);
      release.resolve();
      await expect(first).resolves.toMatchObject({ ok: true });
      await expect(second).resolves.toMatchObject({ ok: true });
      windows.clear();
      expect(svc.view("sess-1")?.live).toBe(true);
      expect(starts).toHaveLength(1);
      expect(closed).toEqual([]);
      await svc.stopAll();
      expect(closed).toEqual(["sess-1"]);
    },
  );

  test("stop() on an unknown session is a no-op", async () => {
    const svc = service({ external_agent_runtime: true });
    await expect(svc.stop("ghost")).resolves.toBeUndefined();
  });

  test("stopping releases the host registries", async () => {
    // registerSession touches several registries that different modules own.
    // If release is ever dropped, the browser bucket and the reserved session
    // survive for the life of the process, and a later session reusing the id
    // silently inherits them.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    await svc.stop("sess-1");
    expect(released).toEqual(["sess-1"]);
  });

  test("a close() that throws still releases", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const session = liveSession(svc, "sess-1") as unknown as { close: () => Promise<void> };
    session.close = () => Promise.reject(new Error("runtime died badly"));
    await expect(svc.stop("sess-1")).rejects.toThrow(/died badly/);
    // The throw propagates (callers should see it), but the leak does not.
    expect(released).toEqual(["sess-1"]);
    expect(liveSession(svc, "sess-1")).toBeUndefined();
  });

  test("a release failure still cancels approvals and removes the live session", async () => {
    let cancelled = 0;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      releaseSession: () => {
        throw new Error("release failed");
      },
      cancelApprovals: () => {
        cancelled += 1;
      },
    });
    await svc.start(request);

    await expect(svc.stop("sess-1")).rejects.toThrow(/release failed/);
    expect(cancelled).toBe(1);
    expect(closed).toEqual(["sess-1"]);
    expect(liveSession(svc, "sess-1")).toBeUndefined();
  });

  test("rechecks the history generation while Main acknowledges a session claim", async () => {
    const entered = Promise.withResolvers<void>();
    const allowClaim = Promise.withResolvers<void>();
    const svc = service({ external_agent_runtime: true }, undefined, {
      registerSession: async () => {
        entered.resolve();
        await allowClaim.promise;
      },
    });
    const start = svc.start(request);
    await entered.promise;
    const endRecovery = acquireOutputHistoryRecovery(request.sessionId);
    endRecovery();
    allowClaim.resolve();
    await expect(start).rejects.toThrow(/output recovery changed/i);
    expect(starts).toHaveLength(0);
    expect(released).toEqual([request.sessionId]);
  });

  test("replacement waits for Main to acknowledge the old owner's release", async () => {
    const entered = Promise.withResolvers<void>();
    const allowRelease = Promise.withResolvers<void>();
    const svc = service({ external_agent_runtime: true }, undefined, {
      releaseSession: async () => {
        entered.resolve();
        await allowRelease.promise;
      },
    });
    await svc.start(request);
    const replacement = svc.start({ ...request, model: "replacement" });
    await entered.promise;
    expect(claims).toHaveLength(1);
    expect(starts).toHaveLength(1);
    allowRelease.resolve();
    await replacement;
    expect(claims).toHaveLength(2);
    expect(starts).toHaveLength(2);
    await svc.stopAll();
  });

  test("restarting the same session releases before re-registering", async () => {
    // start() closes any previous session for the id; that path must release
    // too, or a restart leaves a stale owner claim pointing at an old window.
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    await svc.start(request);
    expect(released).toEqual(["sess-1"]);
    expect(claims).toHaveLength(2);
  });

  test("replacing a physical runtime keeps delegated work and delivers its result once", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    background.running.add(request.sessionId);

    await svc.start({ ...request, model: "replacement-model" });
    expect(background.running.has(request.sessionId)).toBe(true);
    expect(background.dropped).toEqual([]);
    expect(released).toEqual([request.sessionId]);

    background.complete(request.sessionId);
    await settleBackgroundWakeup();
    expect(providerInputs).toHaveLength(1);
    expect(providerInputs[0]).toMatchObject({ injected: true });
    expect(providerInputs[0]!.text).toContain("delegated result");
    expect(background.pending.size).toBe(0);

    await svc.stop(request.sessionId, 77);
    expect(background.dropped).toEqual([request.sessionId]);
  });

  test("only business-session close invokes a delegated job's actual abort handle", async () => {
    const background = backgroundDelivery();
    let aborted = 0;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: {
        ...background.delivery,
        dropSession(sessionId: string) {
          background.delivery.dropSession(sessionId);
          backgroundJobRegistry.dropForSession(sessionId);
        },
      },
    });
    await svc.start(request);
    backgroundJobRegistry.start("cc-preserved-runtime", request.sessionId, "delegated task", {
      kind: "drive-agent",
      abort: () => {
        aborted++;
      },
    });
    try {
      await svc.start(request);
      expect(aborted).toBe(0);
      expect(backgroundJobRegistry.get("cc-preserved-runtime")?.status).toBe("running");
      await svc.stop(request.sessionId, 77);
      expect(aborted).toBe(1);
      expect(backgroundJobRegistry.get("cc-preserved-runtime")).toBeUndefined();
    } finally {
      await svc.stopAll();
      backgroundJobRegistry.dropForSession(request.sessionId);
    }
  });

  test("a result queued between physical runtimes wakes the replacement exactly once", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    const old = liveSession(svc, request.sessionId)!;
    old.close = async () => background.complete(request.sessionId, "completed during replacement");

    await svc.start(request);
    await settleBackgroundWakeup();
    expect(background.dropped).toEqual([]);
    expect(providerInputs).toHaveLength(1);
    expect(providerInputs[0]!.text).toContain("completed during replacement");
    expect(background.pending.size).toBe(0);
    await svc.stopAll();
  });

  for (const failure of ["close", "start"] as const) {
    test(`a failed replacement ${failure} retains owner custody until explicit close`, async () => {
      const background = backgroundDelivery();
      const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
        backgroundWork: background.delivery,
      });
      await svc.start(request);
      background.running.add(request.sessionId);
      if (failure === "close") {
        liveSession(svc, request.sessionId)!.close = async () => {
          throw new Error("provider close failed");
        };
      } else {
        failNextStart = true;
      }

      await expect(svc.start(request)).rejects.toThrow(/failed/);
      expect(liveSession(svc, request.sessionId)).toBeUndefined();
      expect(background.running.has(request.sessionId)).toBe(true);
      expect(background.dropped).toEqual([]);
      await svc.stop(request.sessionId);
      expect(background.running.has(request.sessionId)).toBe(false);
      expect(background.dropped).toEqual([request.sessionId]);
      await svc.stopAll();
      expect(background.dropped).toHaveLength(1);
    });
  }

  test("a new Session's first run pins its digital human for instructions, memory and sources", async () => {
    saveWorkspaceProfile({
      name: "reviewer",
      label: "Reviewer",
      basePreset: "general",
      mainInstruction: "Review every change against the spec.",
      portableMemory: true,
    });
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.ensure({ ...request, workspaceProfile: "reviewer" });
    const sessions = new SessionManager();
    expect(sessions.readSessionState(request.sessionId)?.workspaceProfile).toBe("reviewer");
    expect(String(starts[0]!.developerInstructions)).toContain(
      "Review every change against the spec.",
    );
    expect(
      (starts[0]!.contextOverrides as { profileMemoryDir?: string }).profileMemoryDir,
    ).toContain("reviewer");
    const source = createExternalRuntimeSourceContext({
      sessionId: request.sessionId,
      cwd: request.cwd,
    });
    expect(source.workspaceProfileName).toBe("reviewer");

    // Main-originated callers carry no Profile; the persisted pin keeps the runtime.
    expect(svc.isCompatible(request)).toBe(true);
    await svc.ensure(request);
    expect(starts).toHaveLength(1);

    // An explicit switch persisted elsewhere rebuilds the runtime with the new role.
    saveWorkspaceProfile({ name: "writer", label: "Writer", basePreset: "general" });
    const state = sessions.readSessionState(request.sessionId)!;
    sessions.saveStateOrUpdateFields(state, { workspaceProfile: "writer" });
    expect(svc.isCompatible(request)).toBe(false);
    await svc.ensure(request);
    expect(starts).toHaveLength(2);
    expect(String(starts[1]!.developerInstructions)).toContain("writer");
    await svc.stopAll();
  });

  test("queued input keeps its selected digital human across ensure and submit", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    const { methods: commands } = createExternalRuntimeCommands(svc);
    for (const name of ["reviewer", "writer"]) {
      saveWorkspaceProfile({
        name,
        label: name,
        basePreset: "general",
        mainInstruction: "Role " + name,
      });
    }
    const roles: string[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    providerSend = async (args, input) => {
      roles.push(args.developerInstructions!.includes("Role writer") ? "writer" : "reviewer");
      if (input.text === "first") {
        entered.resolve();
        await release.promise;
      }
    };
    const id = request.sessionId;
    try {
      const reviewer = await commands.ensure({ ...request, workspaceProfile: "reviewer" });
      const first = svc.send(id, { text: "first", clientMessageId: "first" }, 77);
      await entered.promise;
      const queued = svc
        .send(id, { text: "queued", clientMessageId: "queued" }, 77)
        .catch((error: unknown) => error);
      const writer = await commands.ensure({ ...request, workspaceProfile: "writer" });
      release.resolve();
      await first;
      expect(await queued).toMatchObject({ code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
      await expect(
        commands.send(
          id,
          {
            text: "after ensure",
            clientMessageId: "stale",
            submissionTarget: reviewer.submissionTarget,
          },
          77,
        ),
      ).rejects.toMatchObject({ code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
      const renderer = createExternalRendererCommands({
        externalRuntimeControl: () => ({ ...commands, send: svc.sendWithHooks.bind(svc) }),
        externalRuntimeMirror: mirrorOf(svc),
      });
      expect(
        await renderer(
          "external/send",
          {
            sessionId: id,
            text: "old renderer selection",
            clientMessageId: "stale-renderer",
            submissionTarget: reviewer.submissionTarget,
          },
          77,
          () => {},
        ),
      ).toMatchObject({ ok: false, code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
      expect(roles).toEqual(["reviewer"]);

      const replacement = await commands.ensure({
        ...request,
        workspaceProfile: "writer",
        developerInstructions: "updated instructions",
      });
      expect(replacement.runtimeEpoch).not.toBe(writer.runtimeEpoch);
      expect(replacement.submissionTarget).toBe(writer.submissionTarget);
      const input = {
        text: "valid",
        clientMessageId: "same",
        submissionTarget: writer.submissionTarget,
      };
      const sent = await commands.send(id, input, 77);
      expect(sent.reason).toBe("completed");
      expect(await commands.send(id, input, 77)).toEqual(sent);
      expect(roles).toEqual(["reviewer", "writer"]);
      const users = new SessionManager()
        .resume(id)
        .transcript.getEvents("message")
        .filter(({ data }) => data.role === "user");
      expect(users.map(({ data }) => data.clientMessageId)).toEqual(["first", "same"]);
    } finally {
      release.resolve();
      await svc.stopAll();
    }
  });

  test("an unavailable digital human fails the start instead of widening to the default", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await expect(svc.ensure({ ...request, workspaceProfile: "missing-human" })).rejects.toThrow(
      /unavailable/,
    );
    expect(starts).toHaveLength(0);
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
  });

  test.each(["codex", "claude-code"] as const)(
    "%s resolves live tool overrides from its Session profile instead of the startup snapshot",
    async (kind) => {
      saveWorkspaceProfile({
        basePreset: "general",
        name: "reviewer",
        label: "Reviewer",
        skills: ["review"],
        plugins: ["review-tools"],
      });
      const svc = service({ external_agent_runtime: true, external_host_tools: true });
      try {
        await svc.start({ ...request, kind, workspaceProfile: "reviewer" });
        const readOverrides = starts[0]!.getProfileOverrides as () => unknown;
        expect(readOverrides()).toEqual({
          skills: { review: "on" },
          plugins: { "review-tools": "on" },
        });
        saveWorkspaceProfile({
          basePreset: "general",
          name: "reviewer",
          label: "Reviewer",
          skills: ["updated-review"],
        });
        expect(readOverrides()).toEqual({ skills: { "updated-review": "on" } });
        expect(starts).toHaveLength(1);

        // Deleting a selected profile cannot silently restore the project default.
        deleteWorkspaceProfile("reviewer");
        expect(readOverrides).toThrow(/unavailable/);
      } finally {
        await svc.stopAll();
      }
    },
  );

  test("lists the live runtimes a window owns so a reloaded renderer can recover Stop", async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    expect(mirrorOf(svc).ownedSessionIds(77)).toEqual([request.sessionId]);
    expect(mirrorOf(svc).ownedSessionIds(78)).toEqual([]);
    await svc.stop(request.sessionId, 77);
    expect(mirrorOf(svc).ownedSessionIds(77)).toEqual([]);
  });

  test("a background wake keeps its queue position ahead of later user input", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerSend = async (_args, input) => {
      if (input.text.startsWith("first turn")) await gate;
    };
    const first = svc.send(request.sessionId, "first turn");
    await settleBackgroundWakeup();
    background.complete(request.sessionId);
    const followUp = svc.send(request.sessionId, "follow-up");
    release();
    await first;
    await followUp;
    await settleBackgroundWakeup();
    // The result was drained for the wake; it must reach the provider before
    // the user's later turn, not be held in a turn queued behind it.
    const delivered = providerInputs.findIndex((input) => input.text.includes("delegated result"));
    const userTurn = providerInputs.findIndex((input) => input.text === "follow-up");
    expect(delivered).toBeGreaterThan(0);
    expect(delivered).toBeLessThan(userTurn);
    expect(background.pending.size).toBe(0);
    await svc.stopAll();
  });

  async function goalWaitingForBackgroundWork() {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    background.running.add(request.sessionId);
    await svc.send(request.sessionId, {
      text: "first turn",
      goal: { objective: "wait for delegated work", maxTurns: 5 },
    });
    expect(svc.getGoal(request.sessionId).paused).toBeFalsy();
    const gates = new Map<string, () => void>();
    providerSend = async (_args, input) => {
      const name = input.text.split("\n")[0]!;
      if (name.endsWith("gated")) await new Promise<void>((resolve) => gates.set(name, resolve));
    };
    const pause = async () => {
      const goal = svc.getGoal(request.sessionId);
      await svc.updateGoal(request.sessionId, {
        paused: true,
        expectedGoalId: goal.goalId!,
        expectedRevision: goal.revision!,
      });
    };
    return { background, svc, gates, pause };
  }

  test("a Goal paused before a queued background wake runs keeps the result queued", async () => {
    const { background, svc, gates, pause } = await goalWaitingForBackgroundWork();
    const second = svc.send(request.sessionId, { text: "second gated", disableGoal: true });
    await settleBackgroundWakeup();
    background.complete(request.sessionId);
    await pause();
    gates.get("second gated")!();
    await second;
    await settleBackgroundWakeup();
    expect(svc.getGoal(request.sessionId).paused).toBe(true);
    expect(providerInputs.some((input) => input.text.includes("delegated result"))).toBe(false);
    expect(background.pending.get(request.sessionId)).toBe("delegated result");
    await svc.stopAll();
  });

  test("a background wake never delivers after a pause made while later input ran", async () => {
    const { background, svc, gates, pause } = await goalWaitingForBackgroundWork();
    const second = svc.send(request.sessionId, { text: "second gated", disableGoal: true });
    await settleBackgroundWakeup();
    background.complete(request.sessionId);
    const third = svc.send(request.sessionId, { text: "third gated", disableGoal: true });
    gates.get("second gated")!();
    await second;
    await settleBackgroundWakeup();
    const pausedAt = providerInputs.length;
    await pause();
    gates.get("third gated")!();
    await third;
    await settleBackgroundWakeup();
    expect(svc.getGoal(request.sessionId).paused).toBe(true);
    expect(
      providerInputs.slice(pausedAt).some((input) => input.text.includes("delegated result")),
    ).toBe(false);
    await svc.stopAll();
  });

  test("a paused Goal stays paused when a result arrives; the next message resumes it with the result", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    providerSend = async () => {
      const live = svc.getGoal(request.sessionId);
      await svc.updateGoal(request.sessionId, {
        paused: true,
        expectedGoalId: live.goalId!,
        expectedRevision: live.revision!,
      });
    };
    await svc.send(request.sessionId, { text: "run one turn", goal: "paused goal" });
    providerSend = undefined;
    const goal = svc.getGoal(request.sessionId);
    expect(goal.paused).toBe(true);
    await svc.start(request);
    background.complete(request.sessionId);
    await settleBackgroundWakeup();
    expect(providerInputs).toHaveLength(1);
    expect(svc.getGoal(request.sessionId)).toEqual(goal);
    expect(background.pending.has(request.sessionId)).toBe(true);
    let resumed: ReturnType<typeof svc.getGoal> | undefined;
    providerSend = async () => {
      resumed ??= svc.getGoal(request.sessionId);
    };
    await svc.send(request.sessionId, "Review the background result", 77);
    await settleBackgroundWakeup();
    expect(providerInputs[1]!.text).toStartWith("Review the background result\n\n");
    expect(providerInputs[1]!.text).not.toContain("<codeshell_paused_goal>");
    expect(providerInputs[1]!.text).toContain("delegated result");
    expect(background.pending.size).toBe(0);
    expect(resumed).toMatchObject({ goalId: goal.goalId, paused: false });
    await svc.stopAll();
  });

  for (const change of [
    "trust",
    "permissions",
    "plan",
    "host-tools",
    "root",
    "project-binding",
  ] as const) {
    test(`a changed ${change} grant cancels background work instead of retaining it`, async () => {
      const background = backgroundDelivery();
      const flags = { external_agent_runtime: true, external_host_tools: true };
      let binding = { projectId: "project-a", mainRootId: "root-a" };
      const svc = service(flags, undefined, {
        backgroundWork: background.delivery,
        ...(change === "project-binding"
          ? {
              readMainAuthority: () => ({
                projectBinding: binding,
                projectTrusted: trust === "trusted",
              }),
            }
          : {}),
      });
      const original = { ...request, permissionMode: "acceptEdits" as const };
      await svc.start(original);
      background.running.add(request.sessionId);
      if (change === "trust") trust = "untrusted";
      if (change === "host-tools") flags.external_host_tools = false;
      if (change === "project-binding") binding = { ...binding, mainRootId: "root-b" };
      const next = {
        ...original,
        ...(change === "permissions" ? { permissionMode: "default" as const } : {}),
        ...(change === "plan" ? { planMode: true } : {}),
        ...(change === "root" ? { cwd: "/tmp/another-project" } : {}),
      };
      // Canonical Session guards may reject retargeting, but must not preserve
      // the old CLI while the newly requested root/binding fails to start.
      if (change === "root" || change === "project-binding")
        await expect(svc.ensure(next)).rejects.toThrow();
      else await svc.ensure(next);
      expect(background.running.has(request.sessionId)).toBe(false);
      expect(background.dropped).toContain(request.sessionId);
      expect(closed).toContain(request.sessionId);
      await svc.stopAll();
    });
  }

  test("a revoked retained grant is cancelled before a failed replacement preflight", async () => {
    const background = backgroundDelivery();
    let failPreflight = false;
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
      prepareRuntimeLaunch: async () => {
        if (failPreflight) throw new Error("replacement preflight failed");
        return { command: "/test/bin/codex" };
      },
    });
    await svc.start(request);
    background.running.add(request.sessionId);
    failNextStart = true;
    await expect(svc.start(request)).rejects.toThrow(/startup failed/);
    expect(background.running.has(request.sessionId)).toBe(true);
    trust = "untrusted";
    failPreflight = true;
    await expect(svc.start(request)).rejects.toThrow(/preflight failed/);
    expect(background.running.has(request.sessionId)).toBe(false);
    await svc.stopAll();
  });

  test("trust revocation immediately aborts a real delegated job while preflight is pending", async () => {
    const background = backgroundDelivery();
    let blocked = false,
      prepared!: () => void,
      release!: () => void,
      aborted = 0,
      interrupted = 0,
      approvalsCancelled = 0;
    providerInterrupt = async () => {
      interrupted++;
    };
    const entered = new Promise<void>((resolve) => {
      prepared = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      cancelApprovals: () => {
        approvalsCancelled++;
      },
      backgroundWork: {
        ...background.delivery,
        dropSession: (id: string) => {
          background.delivery.dropSession(id);
          backgroundJobRegistry.dropForSession(id);
        },
      },
      prepareRuntimeLaunch: async () => {
        if (blocked) {
          prepared();
          await gate;
        }
        return { command: "/test/bin/codex" };
      },
    });
    await svc.start(request);
    backgroundJobRegistry.start("cc-revocation-preflight", request.sessionId, "delegated", {
      kind: "drive-agent",
      abort: () => {
        aborted++;
      },
    });
    blocked = true;
    const replacing = svc.start(request);
    await entered;
    trust = "untrusted";
    const revoking = svc.revokeProjectTrust(request.cwd);
    expect(aborted).toBe(1);
    expect(interrupted).toBe(1);
    expect(approvalsCancelled).toBeGreaterThanOrEqual(1);
    release();
    await expect(replacing).rejects.toThrow(/trust was revoked/);
    await revoking;
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
    expect(starts).toHaveLength(1);
    expect(aborted).toBe(1);
    await svc.stopAll();
  });

  test("revocation while old provider close waits cannot launch trusted setup afterward", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    background.running.add(request.sessionId);
    let closing!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      closing = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    liveSession(svc, request.sessionId)!.close = async () => {
      closing();
      await gate;
    };
    const replacing = svc.start(request);
    await entered;
    trust = "untrusted";
    const revoking = svc.revokeProjectTrust(request.cwd);
    expect(background.running.has(request.sessionId)).toBe(false);
    release();
    await expect(replacing).rejects.toThrow(/authority changed while replacing/);
    await revoking;
    expect(starts).toHaveLength(1);
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
    await svc.stopAll();
  });

  test("a native approval reaches the prompt with a readable description and the patch's files", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const svc = service(
      { external_agent_runtime: true, external_host_tools: true },
      async (_sessionId, approvalRequest) => {
        seen.push(approvalRequest);
        // The user picks "allow for this session" on every card.
        return { approved: true, always: true, scope: "session" as const };
      },
    );
    await svc.start(request);
    const hooks = starts[0]!.hooks as {
      onNativeApproval(input: {
        method: string;
        params: unknown;
        fileChanges?: Array<{ path: string; kind: string }>;
      }): Promise<string>;
      onClaudePermissionPrompt(prompt: {
        toolName: string;
        input: Record<string, unknown>;
      }): Promise<{ approved: boolean; forSession?: boolean }>;
    };
    const params = { threadId: "t", turnId: "u", itemId: "fc1", startedAtMs: 1 };
    await expect(
      hooks.onNativeApproval({
        method: "item/fileChange/requestApproval",
        params,
        fileChanges: [{ path: "/repo/a.ts", kind: "update" }],
      }),
    ).resolves.toBe("accept");
    expect(seen).toEqual([
      {
        toolName: "Codex native tool",
        method: "item/fileChange/requestApproval",
        params,
        description: "Codex 想修改文件",
        args: { files: ["update /repo/a.ts"] },
        // A patch is approved one at a time: the card offers no session scope,
        // and a session answer is still only this patch.
        onceOnly: true,
      },
    ]);
    // A plain command is the one thing Codex remembers for its own session.
    await expect(
      hooks.onNativeApproval({
        method: "item/commandExecution/requestApproval",
        params: { ...params, command: "npm test" },
      }),
    ).resolves.toBe("acceptForSession");
    expect(seen[1]).not.toHaveProperty("onceOnly");
    // Claude Code's own tool: the grant is handed to the session's memory;
    // a computer-use call never is.
    expect(await hooks.onClaudePermissionPrompt({ toolName: "Bash", input: {} })).toEqual({
      approved: true,
      forSession: true,
    });
    expect(
      await hooks.onClaudePermissionPrompt({
        toolName: "mcp__codeshell_computer__click",
        input: {},
      }),
    ).toEqual({ approved: true, forSession: false });
    await svc.stopAll();
  });

  test("pending and future native approvals cannot accept after trust revocation", async () => {
    let release!: () => void,
      approvals = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, async () => {
      approvals++;
      await gate;
      return { approved: true };
    });
    await svc.start(request);
    const hooks = starts[0]!.hooks as {
      onNativeApproval(input: { method: string; params: unknown }): Promise<string>;
    };
    const pending = hooks.onNativeApproval({ method: "exec", params: {} });
    trust = "untrusted";
    const revoking = svc.revokeProjectTrust(request.cwd);
    release();
    expect(await pending).toBe("decline");
    expect(await hooks.onNativeApproval({ method: "exec", params: {} })).toBe("decline");
    expect(approvals).toBe(1);
    await revoking;
    await svc.stopAll();
  });

  test("revocation during provider startup cannot publish a newly stale runtime", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    background.running.add(request.sessionId);
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    providerStart = async () => {
      started();
      await gate;
    };
    const replacing = svc.start(request);
    await entered;
    trust = "untrusted";
    const revoking = svc.revokeProjectTrust(request.cwd);
    expect(background.running.has(request.sessionId)).toBe(false);
    release();
    await expect(replacing).rejects.toThrow(/authority changed while starting/);
    await revoking;
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
    await svc.stopAll();
  });

  test("queued input rechecks trust after asynchronous acceptance checks", async () => {
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start(request);
    background.running.add(request.sessionId);
    await expect(
      sendWith(svc, request.sessionId, "must not reach provider", 77, undefined, {
        beforeInput: async () => {
          trust = "untrusted";
        },
        accepted: () => {
          throw new Error("revoked input must not be accepted");
        },
      }),
    ).rejects.toThrow(/authority changed/);
    expect(providerInputs).toHaveLength(0);
    expect(background.running.has(request.sessionId)).toBe(false);
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
  });

  test("the trust-setting seam persists revocation and stops only the matching canonical workspace", async () => {
    const target = join(testHome, "target"),
      alias = join(testHome, "alias"),
      other = join(testHome, "other");
    mkdirSync(target);
    mkdirSync(other);
    symlinkSync(target, alias, "dir");
    const background = backgroundDelivery();
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      backgroundWork: background.delivery,
    });
    await svc.start({ ...request, cwd: target });
    await svc.start({ ...request, sessionId: "sess-other", cwd: other });
    background.running.add(request.sessionId);
    background.running.add("sess-other");
    const order: string[] = [];
    await setProjectTrustWithRevocation(alias, "untrusted", {
      setTrust: async () => {
        order.push("persist");
        trust = "untrusted";
      },
      revokeExternalRuntimeTrust: async (cwd) => {
        order.push("revoke");
        await svc.revokeProjectTrust(cwd);
      },
    });
    expect(order).toEqual(["persist", "revoke"]);
    expect(liveSession(svc, request.sessionId)).toBeUndefined();
    expect(liveSession(svc, "sess-other")).toBeDefined();
    expect(background.running.has(request.sessionId)).toBe(false);
    expect(background.running.has("sess-other")).toBe(true);
    await svc.stopAll();
  });
});

for (const stage of ["input", "delta", "terminal"] as const) {
  test(`actual disk ${stage} failure is sticky through swallowed producer callbacks and queued sends`, async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    const directory = join(testHome, "sessions", request.sessionId);
    const block = (file: string) => {
      renameSync(join(directory, file), join(directory, file + ".retained"));
      mkdirSync(join(directory, file));
    };
    if (stage === "input") block("transcript.jsonl");
    providerSend = async (args) => {
      const emit = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
      if (stage === "delta") block("output-journal.jsonl");
      try {
        emit({ type: "text_delta", text: "must not escape failed journal" });
      } catch {
        /* real adapters swallow */
      }
      if (stage === "terminal") block("transcript.jsonl");
      try {
        emit({ type: "turn_complete", reason: "completed" });
      } catch {
        /* real adapters swallow */
      }
    };
    const first = svc.send(request.sessionId, "first");
    const queued = svc.send(request.sessionId, "queued");
    expect(await first).toMatchObject({ ok: false, reason: "model_error" });
    expect(await queued).toMatchObject({ ok: false, reason: "model_error" });
    expect(providerInputs).toHaveLength(stage === "input" ? 0 : 1);
    expect(
      streamEvents.filter(
        (event) => event.type === "turn_complete" && event.reason === "completed",
      ),
    ).toHaveLength(0);
    expect(streamEvents.filter((event) => event.type === "turn_complete")).toEqual([
      expect.objectContaining({ reason: "model_error", outputRecovery: "incomplete" }),
    ]);
    expect(new SessionManager().readSessionState(request.sessionId)).toMatchObject({
      status: "model_error",
      outputRecoveryIncomplete: true,
    });
    await svc.stopAll();
  });
}

test("a captured old provider sink cannot enter the next run or its journal", async () => {
  const svc = service({ external_agent_runtime: true, external_host_tools: true });
  await svc.start(request);
  let old!: (event: StreamEvent) => void;
  providerSend = async (args) => {
    const emit = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
    if (providerInputs.length === 1) {
      old = emit;
      emit({ type: "text_delta", text: "first" });
    } else {
      old({ type: "text_delta", text: "STALE" });
      old({ type: "turn_complete", reason: "completed" });
      emit({ type: "text_delta", text: "second" });
    }
    emit({ type: "turn_complete", reason: "completed" });
  };
  expect((await svc.send(request.sessionId, "first")).ok).toBe(true);
  expect((await svc.send(request.sessionId, "second")).ok).toBe(true);
  const raw = readFileSync(
    join(testHome, "sessions", request.sessionId, "output-journal.jsonl"),
    "utf8",
  );
  expect(raw).not.toContain("STALE");
  expect(streamEvents.some((event) => event.type === "text_delta" && event.text === "STALE")).toBe(
    false,
  );
  expect(streamEvents.filter((event) => event.type === "turn_complete")).toHaveLength(2);
  await svc.stopAll();
});

test("duplicate client IDs return the original receipt while conflicting inputs leave healthy output unchanged", async () => {
  const svc = service({ external_agent_runtime: true, external_host_tools: true });
  await svc.start(request);
  const first = svc.send(request.sessionId, { text: "original", clientMessageId: "same" });
  const queuedDuplicate = svc.send(request.sessionId, {
    text: "original",
    clientMessageId: "same",
  });
  const original = await first;
  expect(original).toMatchObject({ ok: true });
  const file = join(testHome, "sessions", request.sessionId, "output-journal.jsonl");
  const before = readFileSync(file);
  expect(await queuedDuplicate).toEqual(original);
  await expect(
    svc.send(request.sessionId, { text: "different payload", clientMessageId: "same" }),
  ).rejects.toThrow(/already recorded/);
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(providerInputs).toHaveLength(1);
  expect(new SessionManager().readSessionState(request.sessionId)).toMatchObject({
    status: "completed",
  });
  expect(
    new SessionManager().readSessionState(request.sessionId)?.outputRecoveryIncomplete,
  ).not.toBe(true);
  await expect(
    svc.send(request.sessionId, { text: "new input", clientMessageId: "new" }),
  ).resolves.toMatchObject({ ok: true });
  expect(providerInputs).toHaveLength(2);
  await svc.stopAll();
});

test("operation receipts preserve 40000 characters, Goal input and the target across a cold reopen", async () => {
  const svc = service({ external_agent_runtime: true, external_host_tools: true });
  const input = { text: "original", operationId: "stable" };
  const text = "x".repeat(40_000);
  providerSend = async ({ hooks }) => hooks.onEvent?.({ type: "text_delta", text });
  try {
    await svc.ensure(request);
    const original = await svc.send(request.sessionId, input);
    expect(original.text).toBe(text);
    expect(original.receipt).toMatchObject({
      operationId: input.operationId,
      sessionId: request.sessionId,
    });
    expect(original.receipt?.turnId).toBeTruthy();
    expect(await svc.send(request.sessionId, input)).toEqual(original);
    await svc.stop(request.sessionId);
    await svc.ensureContinuation(request);
    expect(await svc.send(request.sessionId, input)).toEqual(original);
    await expect(
      svc.send(request.sessionId, { ...input, goal: "Different objective" }),
    ).rejects.toMatchObject({ code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT" });
    await svc.ensure({ ...request, model: "another" });
    await expect(svc.send(request.sessionId, input)).rejects.toMatchObject({
      code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT",
    });
    expect(providerInputs).toHaveLength(1);
  } finally {
    await svc.stopAll();
  }
});

test("large receipts reference the original run without truncating the returned answer", async () => {
  const svc = service({ external_agent_runtime: true, external_host_tools: true });
  const text = "x".repeat(270_000);
  const input = { text: "large result", clientMessageId: "large" };
  providerSend = async ({ hooks }) => {
    for (let i = 0; i < text.length; i += 8_000)
      hooks.onEvent?.({ type: "text_delta", text: text.slice(i, i + 8_000) });
  };
  try {
    await svc.ensure(request);
    const original = await svc.send(request.sessionId, input);
    expect(original).toMatchObject({ reason: "completed", receipt: { outputReferenced: true } });
    expect(original.text).toBeUndefined();
    await svc.stop(request.sessionId);
    await svc.ensureContinuation(request);
    expect(await svc.send(request.sessionId, input)).toEqual(original);
    expect(providerInputs).toHaveLength(1);
  } finally {
    await svc.stopAll();
  }
});

test("a provider start failure rejects queued reuse without marking a healthy journal incomplete", async () => {
  const svc = service({ external_agent_runtime: true, external_host_tools: true });
  await svc.start(request);
  failNextSend = true;
  const first = svc.send(request.sessionId, { text: "failed", clientMessageId: "failed" });
  const queued = svc.send(request.sessionId, { text: "queued", clientMessageId: "queued" });
  expect((await first).ok).toBe(false);
  const file = join(testHome, "sessions", request.sessionId, "output-journal.jsonl");
  const before = readFileSync(file);
  expect((await queued).ok).toBe(false);
  expect(providerInputs).toHaveLength(1);
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(
    new SessionManager().readSessionState(request.sessionId)?.outputRecoveryIncomplete,
  ).not.toBe(true);
  await svc.ensure(request);
  expect(
    (await svc.send(request.sessionId, { text: "replacement", clientMessageId: "fresh" })).ok,
  ).toBe(true);
  expect(providerInputs).toHaveLength(2);
  await svc.stopAll();
});

test("Goal finalization disk failure overrides an already computed successful provider outcome", async () => {
  let injected = false;
  const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
    emit: (_id: string, event: StreamEvent) => {
      streamEvents.push(event);
      if (!injected && event.type === "goal_progress" && event.gaps?.includes("目标已暂停")) {
        const path = join(testHome, "sessions", request.sessionId, "output-journal.jsonl");
        renameSync(path, path + ".retained");
        mkdirSync(path);
        injected = true;
      }
    },
  });
  await svc.start(request);
  providerSend = async (args) => {
    (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent({
      type: "text_delta",
      text: "provider succeeded",
    });
    (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent({
      type: "turn_complete",
      reason: "completed",
    });
  };
  const outcome = await svc.send(request.sessionId, {
    text: "run",
    goal: { objective: "unfinished", maxTurns: 1 },
  });
  expect(injected).toBe(true);
  expect(outcome).toMatchObject({ ok: false, reason: "model_error" });
  expect(providerInputs).toHaveLength(1);
  expect(
    streamEvents.filter((event) => event.type === "turn_complete" && event.reason === "completed"),
  ).toHaveLength(0);
  expect(new SessionManager().readSessionState(request.sessionId)).toMatchObject({
    status: "model_error",
    outputRecoveryIncomplete: true,
  });
  await svc.stopAll();
});

for (const mode of ["interrupt", "stop", "replace"] as const) {
  test(`Goal ${mode} after provider terminal but before done writes one aborted logical terminal`, async () => {
    const svc = service({ external_agent_runtime: true, external_host_tools: true });
    await svc.start(request);
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((done) => {
      entered = done;
    });
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    providerSend = async (args) => {
      const emit = (args.hooks as { onEvent: (event: StreamEvent) => void }).onEvent;
      emit({ type: "text_delta", text: "provider result" });
      emit({ type: "turn_complete", reason: "completed" });
      entered();
      await blocked;
    };
    const pending = svc.send(request.sessionId, {
      text: "Goal",
      goal: { objective: "unfinished", maxTurns: 2 },
    });
    await ready;
    if (mode === "interrupt") await svc.interrupt(request.sessionId);
    else if (mode === "stop") await svc.stop(request.sessionId);
    else await svc.start(request);
    release();
    expect(await pending).toMatchObject({ ok: false, reason: "aborted_streaming" });
    expect(streamEvents.filter((event) => event.type === "turn_complete")).toHaveLength(1);
    expect(new SessionManager().readSessionState(request.sessionId)?.status).toBe(
      "aborted_streaming",
    );
    await svc.stopAll();
  });
}

test("Mobile final synchronous authority fence runs after async validation and before canonical input/Goal/CLI", async () => {
  const s = service({ external_agent_runtime: true, external_host_tools: true });
  await s.start(request);
  const before = new SessionManager().resume("sess-1").transcript.getEvents().length;
  let allowed = true,
    ack = 0;
  await expect(
    sendWith(
      s,
      "sess-1",
      { text: "revoked", clientMessageId: "revoked-id", goal: "must not start" },
      77,
      undefined,
      {
        beforeInput: async () => {
          await Promise.resolve();
          allowed = false;
        },
        assertInputOwner: () => {
          if (!allowed) throw new Error("revoked socket");
        },
        accepted: () => {
          ack++;
        },
      },
    ),
  ).rejects.toThrow("revoked socket");
  expect(providerInputs).toEqual([]);
  expect(ack).toBe(0);
  expect(new SessionManager().resume("sess-1").transcript.getEvents().length).toBe(before);
  expect(s.getGoal("sess-1", 77).goal).toBeNull();
  expect(new SessionManager().readSessionState("sess-1")?.outputRecoveryIncomplete).toBeUndefined();
  const outcome = await s.send("sess-1", { text: "healthy", clientMessageId: "next-id" }, 77);
  expect(outcome.reason).toBe("completed");
  expect(providerInputs.length).toBe(1);
  await s.stopAll();
});

test("external acceptance observes actual durable input and start before the provider is called", async () => {
  const s = service({ external_agent_runtime: true });
  await s.start(request);
  let acknowledged = false;
  providerSend = async () => {
    expect(acknowledged).toBe(true);
  };
  await sendWith(
    s,
    "sess-1",
    { text: "accepted", clientMessageId: "stable-mobile" },
    77,
    undefined,
    {
      beforeInput: async () => {},
      assertInputOwner: () => {},
      accepted: () => {
        const sm = new SessionManager();
        expect(sm.readSessionState("sess-1")?.status).toBe("active");
        expect(sm.resume("sess-1").transcript.hasClientMessageId("stable-mobile")).toBe(true);
        expect(
          streamEvents.some((event) => event.type === "session_started" && !!event.outputCursor),
        ).toBe(true);
        expect(providerInputs.length).toBe(0);
        acknowledged = true;
      },
    },
  );
  expect(acknowledged).toBe(true);
  await s.stopAll();
});

test("Mimi stops the captured external input and preserves its accepted successor", async () => {
  const svc = service({ external_agent_runtime: true });
  await svc.start(request);
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  providerSend = async (_args, input) => {
    const first = input.text === "original";
    (first ? firstEntered : secondEntered).resolve();
    await (first ? releaseFirst : releaseSecond).promise;
  };
  let interrupts = 0;
  providerInterrupt = async () => {
    interrupts++;
    releaseFirst.resolve();
  };
  try {
    const first = svc.send("sess-1", { text: "original", clientMessageId: "work-a" }, 77);
    await firstEntered.promise;
    const target = svc.workGeneration("sess-1", "work-a")!;
    expect(target).toBeDefined();
    expect(
      await svc.controlDelegatedWork("sess-1", "work-a", target, "append", "work-b", "successor"),
    ).toBe(true);
    expect(await svc.controlDelegatedWork("sess-1", "work-a", target, "cancel", "stop-a", "")).toBe(
      true,
    );
    expect((await first).reason).toBe("aborted_streaming");
    await secondEntered.promise;
    expect(svc.workGeneration("sess-1", "work-b")).toBeDefined();
    expect(await svc.controlDelegatedWork("sess-1", "work-a", target, "cancel", "late", "")).toBe(
      false,
    );
    expect(interrupts).toBe(1);
    expect(providerInputs.map((input) => input.text)).toEqual(["original", "successor"]);
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await svc.stopAll();
  }
});

test("expected external run cancellation cannot borrow the same runtime's later run", async () => {
  const s = service({ external_agent_runtime: true });
  await s.start(request);
  let release!: () => void;
  providerSend = async () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const first = s.send("sess-1", { text: "first", clientMessageId: "first-cancel" }, 77);
  while (!release) await Promise.resolve();
  const captured = mirrorOf(s).captureActiveRun("sess-1", 77)!;
  release();
  await first;
  release = undefined as never;
  const second = s.send("sess-1", { text: "second", clientMessageId: "second-cancel" }, 77);
  while (!release) await Promise.resolve();
  let cancelled = 0;
  providerInterrupt = async () => {
    cancelled++;
  };
  await expect(s.interrupt("sess-1", 77, captured)).rejects.toThrow("changed before cancellation");
  expect(cancelled).toBe(0);
  // The Stop button names the run it was pressed for.
  const command = createExternalRendererCommands({
    externalRuntimeControl: () => s,
    externalRuntimeMirror: mirrorOf(s),
  });
  const stop = (expectedRunId: string) =>
    command(
      "external/interrupt",
      { sessionId: "sess-1", ifOwned: true, expectedRunId },
      77,
      () => {},
    );
  expect(await stop(captured.runId)).toEqual({ handled: true, stopped: false });
  expect(cancelled).toBe(0);
  expect(await stop(mirrorOf(s).captureActiveRun("sess-1", 77)!.runId)).toEqual({ handled: true });
  expect(cancelled).toBe(1);
  release();
  await second;
  await s.stopAll();
});

for (const change of ["delete", "recreate", "symlink"] as const) {
  test(`actual worktree ${change} after authority awaits blocks canonical input, Goal and CLI`, async () => {
    const main = join(testHome, "main");
    const cwd = join(testHome, "worktree");
    const retired = join(testHome, "retired-worktree");
    mkdirSync(main);
    mkdirSync(cwd);
    const project = await getProjectStore().createFromPath(main);
    const manager = new SessionManager();
    const bundle = manager.create(main, "codex/synthetic", "codex");
    const sessionId = bundle.state.sessionId;
    manager.migrateSessionMainRoot(
      sessionId,
      { projectId: project.id, mainRootId: project.roots[0]!.id },
      main,
    );
    const s = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      readMainAuthority: () => ({
        projectTrusted: trust === "trusted",
        projectBinding: { projectId: project.id, mainRootId: project.roots[0]!.id },
      }),
    });
    await s.start({ ...request, sessionId, cwd: main });
    manager.setSessionWorkspace(sessionId, {
      kind: "worktree",
      root: cwd,
      worktree: { path: cwd, branch: "fixture", baseRef: "main", createdBy: "codeshell" },
    });
    const authority = await mobileSessionCommandAuthority(sessionId);
    const before = manager.resume(sessionId).transcript.getEvents().length;
    let accepted = 0;
    try {
      await expect(
        sendWith(
          s,
          sessionId,
          { text: "must not run", clientMessageId: "revoked-worktree", goal: "must not start" },
          77,
          undefined,
          {
            beforeInput: async () => {
              await Promise.resolve();
              if (change === "delete") rmSync(cwd, { recursive: true });
              else {
                renameSync(cwd, retired);
                if (change === "recreate") mkdirSync(cwd);
                else symlinkSync(retired, cwd, "dir");
              }
            },
            assertInputOwner: authority.assertCurrent,
            accepted: () => {
              accepted++;
            },
          },
        ),
      ).rejects.toThrow();
      expect(providerInputs).toHaveLength(0);
      expect(accepted).toBe(0);
      expect(manager.resume(sessionId).transcript.getEvents().length).toBe(before);
      expect(s.getGoal(sessionId, 77).goal).toBeNull();
      if (change === "recreate")
        expect((await mobileSessionCommandAuthority(sessionId)).stamp).not.toBe(authority.stamp);
      else await expect(mobileSessionCommandAuthority(sessionId)).rejects.toThrow();
    } finally {
      await s.stopAll();
      await getProjectStore().remove(project.id);
    }
  });
}

test.each(["codex", "claude-code"] as const)(
  "%s refreshes Host visibility and refuses a changed primary workspace",
  async (kind) => {
    let workspace = legacySingleRootWorkspace(request.cwd);
    let profileMeta = { revision: 1 };
    const svc = service({ external_agent_runtime: true, external_host_tools: true }, undefined, {
      toolContextOverrides: () => ({
        workspace,
        toolVisibility: {
          cwd: request.cwd,
          hasGoal: true,
          behaviorProfile: "host-profile",
          profileMeta,
        },
      }),
    });
    try {
      await svc.start({ ...request, kind, hasGoal: true });
      const readVisibility = starts[0]!.getVisibility as () => ToolVisibilityInputs;
      expect(readVisibility()).toMatchObject({
        workspace,
        behaviorProfile: "host-profile",
        profileMeta: { revision: 1 },
        host: "desktop",
        isSubAgent: false,
        hasGoal: false,
      });
      profileMeta = { revision: 2 };
      await svc.send(request.sessionId, {
        text: "start persisted goal",
        goal: { objective: "pending goal", maxTurns: 1 },
      });
      expect(readVisibility()).toMatchObject({ hasGoal: true, profileMeta: { revision: 2 } });
      expect(starts).toHaveLength(1);
      workspace = legacySingleRootWorkspace(join(testHome, "different-root"));
      expect(readVisibility).toThrow(/workspace changed/);
    } finally {
      await svc.stopAll();
    }
  },
);

describe("a paused Goal, a working session, and replaced runtimes", () => {
  const flags = { external_agent_runtime: true, external_host_tools: true };

  test("a delegated continuation reports a Goal changed after the launch check", async () => {
    const svc = service(flags);
    const id = request.sessionId;
    await svc.start(request);
    try {
      const goals = new ExternalRuntimeGoals(() => {});
      const first = goals.start(id, "原目标")!;
      goals.end(first);
      const expected = { goalId: first.goal.goalId!, revision: first.goal.revision! };
      const replacement = goals.start(id, "新目标")!;
      goals.end(replacement);
      await expect(
        sendWith(svc, id, { text: "继续", clientMessageId: "old" }, undefined, expected, {}),
      ).rejects.toThrow(/Goal changed/);
      expect(svc.getGoal(id)).toMatchObject({ goal: "新目标", goalId: replacement.goal.goalId });
      expect(providerInputs).toHaveLength(0);
    } finally {
      await svc.stop(id);
    }
  });

  test("a cold delegated resume only drives the exact paused Goal it checked", async () => {
    const svc = service(flags);
    const id = request.sessionId;
    await svc.start(request);
    await svc.send(id, { text: "开始", goal: { objective: "做完", maxTurns: 1 } });
    const paused = svc.getGoal(id);
    expect(paused).toMatchObject({ paused: true, revision: 2 });
    const expected = { goalId: paused.goalId!, revision: 2, resumePaused: true as const };
    let duringRun: unknown;
    providerSend = async () => {
      duringRun = svc.getGoal(id);
    };
    await sendWith(svc, id, { text: "继续", clientMessageId: "verified" }, undefined, expected, {});
    expect(duringRun).toMatchObject({ goalId: paused.goalId, paused: false, revision: 3 });
    expect(svc.getGoal(id)).toMatchObject({ paused: true, revision: 4 });
    await expect(
      sendWith(svc, id, { text: "继续", clientMessageId: "stale" }, undefined, expected, {}),
    ).rejects.toThrow(/Goal changed/);
    expect(providerInputs).toHaveLength(2);
    await svc.stop(id);
  });

  test("a message sent after a limit pause resumes the Goal and is its input", async () => {
    const svc = service(flags);
    await svc.start(request);
    await svc.send(request.sessionId, { text: "开始", goal: { objective: "做完", maxTurns: 1 } });
    expect(svc.getGoal(request.sessionId)).toMatchObject({ paused: true, revision: 2 });
    expect(streamEvents.findLast((event) => event.type === "goal_progress")).toMatchObject({
      pauseReason: "turn_limit",
    });
    const paused = streamEvents.length;
    let duringRun: unknown;
    providerSend = async () => {
      duringRun = svc.getGoal(request.sessionId);
    };
    const outcome = await svc.send(request.sessionId, {
      text: "继续更新 server 和网页端",
      clientMessageId: "typed-after-pause",
    });
    expect(outcome.ok).toBe(true);
    // While the session works toward the Goal, the Goal is not paused.
    expect(duringRun).toMatchObject({ goal: "做完", paused: false, revision: 3 });
    expect(providerInputs[1]!.text).toContain("继续更新 server 和网页端");
    expect(providerInputs[1]!.text).toContain("<codeshell_goal>");
    const after = streamEvents.slice(paused);
    const resumed = after.findIndex((event) => event.type === "goal_updated");
    expect(after[resumed]).toMatchObject({ paused: false, revision: 3 });
    // Every client hears the resume before the run's own output.
    expect(resumed).toBeLessThan(after.findIndex((event) => event.type === "turn_complete"));
    expect(starts).toHaveLength(1);
    await svc.stop(request.sessionId);
  });

  test("a Stop pause is resumed by the next message, which drives the Goal again", async () => {
    const svc = service(flags);
    await svc.start(request);
    providerSend = async () => {
      await svc.interrupt(request.sessionId, 77);
    };
    await svc.send(request.sessionId, { text: "开始", goal: "用户会停下它" }, 77);
    expect(svc.getGoal(request.sessionId)).toMatchObject({ paused: true });
    let resumed: unknown;
    providerSend = async () => {
      resumed = svc.getGoal(request.sessionId).paused;
      await svc.interrupt(request.sessionId, 77);
    };
    await svc.send(request.sessionId, { text: "继续" }, 77);
    expect(providerInputs).toHaveLength(2);
    expect(providerInputs[1]!.text).toStartWith("继续");
    expect(providerInputs[1]!.text).not.toContain("<codeshell_paused_goal>");
    expect(providerInputs[1]!.injected).toBeFalsy();
    expect(resumed).toBe(false);
    await svc.stop(request.sessionId);
  });

  test("a changed Goal launch hint does not replace a live runtime", async () => {
    const svc = service(flags);
    const live = await svc.ensure({ ...request, hasGoal: true });
    expect(await svc.ensure({ ...request, hasGoal: false })).toBe(live);
    expect(starts).toHaveLength(1);
    expect(closed).toEqual([]);
    await svc.stopAll();
  });

  test("a turn queued behind a replaced runtime runs on its replacement", async () => {
    const svc = service(flags);
    await svc.start(request);
    let release!: () => void;
    let entered!: () => void;
    const running = new Promise<void>((resolve) => (entered = resolve));
    providerSend = async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
    };
    const first = svc.send(request.sessionId, { text: "正在跑的一轮" }, 77);
    await running;
    providerSend = undefined;
    const queued = svc.send(
      request.sessionId,
      {
        text: "排队中的委托",
        displayText: "排队中的委托",
        clientMessageId: "pet-delegation:queued",
      },
      77,
    );
    const replacement = svc.start({ ...request, developerInstructions: "new instructions" });
    await replacement;
    release();
    expect((await first).reason).toBe("aborted_streaming");
    expect(await queued).toMatchObject({ ok: true, reason: "completed" });
    expect(starts).toHaveLength(2);
    expect(providerInputs.map((input) => input.text)).toEqual(["正在跑的一轮", "排队中的委托"]);
    expect(
      streamEvents.some(
        (event) =>
          event.type === "session_user_message" &&
          event.clientMessageId === "pet-delegation:queued",
      ),
    ).toBe(true);
    await svc.stopAll();
  });

  test.each([{ kind: "claude-code" as const }, { model: "another-model" }])(
    "a changed delivery target rejects the old queued submission (%j)",
    async (change) => {
      const svc = service(flags);
      await svc.ensure(request);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      providerSend = async () => {
        entered.resolve();
        await release.promise;
      };
      const first = svc.send(request.sessionId, { text: "first" }, 77);
      await Promise.race([first, entered.promise]);
      const queued = svc.send(request.sessionId, "queued", 77);
      const settled = queued.catch((error: unknown) => error);
      try {
        await svc.ensure({ ...request, ...change });
        release.resolve();
        await first;
        expect(await settled).toMatchObject({ code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
        expect(providerInputs.map(({ text }) => text)).toEqual(["first"]);
      } finally {
        release.resolve();
        await svc.stopAll();
      }
    },
  );

  test("a turn queued behind a stopped runtime still fails, naming the stop", async () => {
    const svc = service(flags);
    await svc.start(request);
    let release!: () => void;
    let entered!: () => void;
    const running = new Promise<void>((resolve) => (entered = resolve));
    providerSend = async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
    };
    const first = svc.send(request.sessionId, { text: "正在跑的一轮" }, 77);
    await running;
    const queued = svc
      .send(request.sessionId, { text: "排队中的一轮" }, 77)
      .catch((error: unknown) => error);
    try {
      await svc.stop(request.sessionId, 77);
      expect(await queued).toMatchObject({
        code: "EXTERNAL_RUNTIME_SUBMISSION_STOPPED",
        message: expect.stringContaining("replaced before its queued turn"),
      });
    } finally {
      release();
      await first;
    }
    expect(providerInputs).toHaveLength(1);
  });

  test("queued input asks the provider to release an idle process", async () => {
    const svc = service(flags);
    await svc.start(request);
    expect(svc.yieldGoal(request.sessionId, 77)).toBe(false);
    expect(idleReleases).toEqual([true]);
    expect(await svc.releaseIdle(request.sessionId)).toBe(false);
    expect(idleReleases).toEqual([true, false]);
    await svc.stopAll();
  });
});

describe("Main's mirror and control", () => {
  const flags = { external_agent_runtime: true, external_host_tools: true };
  const ownedBy = (mirror: ExternalRuntimeMirror, id: number) => {
    try {
      mirror.assertOwner(request.sessionId, id);
      return true;
    } catch {
      return false;
    }
  };

  test("the mirror follows start, a running turn and stop synchronously", async () => {
    const svc = service(flags);
    const { mirror, control } = controlOf(svc);
    try {
      expect(mirror.view(request.sessionId)).toBeUndefined();
      const started = await control.ensure(request);
      expect(started.runtimeEpoch).toBe(mirror.runtimeEpoch(request.sessionId));
      expect(mirror.hasSession(request.sessionId)).toBe(true);
      expect(mirror.isSessionRunning(request.sessionId)).toBe(false);
      expect(mirror.ownedSessionIds(77)).toEqual([request.sessionId]);
      expect(mirror.getCwd(request.sessionId)).toBe(request.cwd);
      expect(ownedBy(mirror, 77)).toBe(true);
      expect(ownedBy(mirror, 78)).toBe(false);

      let release!: () => void;
      let entered!: () => void;
      const running = new Promise<void>((resolve) => (entered = resolve));
      providerSend = async () => {
        entered();
        await new Promise<void>((resolve) => (release = resolve));
      };
      const turn = control.send(request.sessionId, { text: "held" }, 77);
      await running;
      expect(mirror.isSessionRunning(request.sessionId)).toBe(true);
      expect(mirror.isRunActive(request.sessionId)).toBe(true);
      expect(mirror.captureActiveRun(request.sessionId, 77)).toEqual({
        runtimeEpoch: started.runtimeEpoch!,
        runId: expect.any(String),
      });
      release();
      await turn;
      expect(mirror.isSessionRunning(request.sessionId)).toBe(false);
      expect(mirror.captureActiveRun(request.sessionId, 77)).toBeUndefined();

      // A same-root restart keeps the window's claim while no runtime is live.
      const seen: Array<{ live?: boolean; retained?: boolean; fenced: boolean }> = [];
      const unsubscribe = mirror.subscribe(() => {
        const view = mirror.view(request.sessionId);
        seen.push({ live: view?.live, retained: view?.retained, fenced: !ownedBy(mirror, 78) });
      });
      await svc.start(request);
      unsubscribe();
      expect(seen).toContainEqual({ live: false, retained: true, fenced: true });
      expect(mirror.runtimeEpoch(request.sessionId)).toBeGreaterThan(started.runtimeEpoch!);

      await control.stop(request.sessionId, 77);
      expect(mirror.hasSession(request.sessionId)).toBe(false);
      expect(mirror.view(request.sessionId)).toBeUndefined();
      expect(mirror.ownedSessionIds(77)).toEqual([]);
      expect(ownedBy(mirror, 78)).toBe(true);
    } finally {
      await svc.stopAll();
    }
  });

  test("start authority is checked in Main first and answers callbacks only while the start runs", async () => {
    const svc = service(flags);
    const { control } = controlOf(svc);
    try {
      let allowed = false;
      let checks = 0;
      const authorize = () => {
        checks++;
        if (!allowed) throw new Error("caller authority withdrawn");
      };
      const refused = await control.ensure({ ...request, authorize }).then(
        () => "resolved",
        (error: Error) => error.message,
      );
      expect(refused).toBe("caller authority withdrawn");
      expect(checks).toBe(1);
      expect(starts).toHaveLength(0);

      allowed = true;
      let token: string | undefined;
      const traced = service(flags, undefined, {
        mainCallbacks: {
          authorizeStart: (startAuthority: string) => {
            token = startAuthority;
            return authorities.authorizeStart(startAuthority);
          },
          authorizeInput: (submission: string) => authorities.authorizeInput(submission),
          inputAccepted: (submission: string) => authorities.inputAccepted(submission),
        },
      });
      const wired = controlOf(traced);
      try {
        await wired.control.ensure({ ...request, authorize });
        expect(checks).toBeGreaterThan(2);
        expect(token).toBeString();
        const late = await authorities.authorizeStart(token!).then(
          () => "resolved",
          (error: Error) => error.message,
        );
        expect(late).toBe("external runtime start authority expired");
      } finally {
        await traced.stopAll();
      }
    } finally {
      await svc.stopAll();
    }
  });

  test("start requests are plain data: owner by id and tool presets by name", async () => {
    let ownerAlive = true;
    const svc = service(flags, undefined, { ownerAlive: () => ownerAlive });
    const { control } = controlOf(svc);
    try {
      const preset = {
        ...request,
        sessionId: "preset-session",
        ownerWebContentsId: undefined,
        toolProfile: { preset: "pet-notice-reply" as const, instructions: "Only JSON." },
      };
      expect(structuredClone(preset)).toEqual(preset);
      await control.ensure(preset);
      await control.ensure(preset);
      expect(starts).toHaveLength(1);
      // A different preset is a different configuration: only a restart changes it.
      await control.ensure({ ...preset, toolProfile: { preset: "pet-manager", tools: [] } });
      expect(starts).toHaveLength(2);

      await control.ensure(request);
      expect(await control.isCompatible(request)).toBe(true);
      ownerAlive = false;
      expect(await control.isCompatible(request)).toBe(false);
    } finally {
      await svc.stopAll();
    }
  });

  test("a private MessagePort carries runtime commands, views, typed failures and acknowledgements", async () => {
    const mirror = new ExternalRuntimeMirror();
    const { port1, port2 } = new MessageChannel();
    const host = serveExternalRuntimeControl(nodePrivatePort(port1), (callbacks) =>
      service(flags, undefined, { mainCallbacks: callbacks }),
    );
    let disconnected = 0;
    let connectionId: string | undefined;
    const client = connectExternalRuntimeControl(
      nodePrivatePort(port2),
      (route, input, signal) => {
        connectionId = input.connectionId;
        return host.call(route, input, signal);
      },
      9,
      () => true,
      mirror,
      () => {
        disconnected++;
      },
    );
    const allowProvider = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const calls: string[] = [];
    providerSend = async () => {
      entered.resolve();
      await allowProvider.promise;
    };
    try {
      const start = await client.control.ensure({
        ...request,
        authorize: () => {
          calls.push("start");
        },
      });
      expect(calls.length).toBeGreaterThan(1);
      expect(connectionId).toBeTruthy();
      const signal = new AbortController().signal;
      const command = { connectionId: connectionId!, method: "getGoal", args: [request.sessionId] };
      await rejects(host.call("external-runtime/session", command, signal), /connection or method/);
      await rejects(
        host.call("external-runtime/goal", { ...command, connectionId: "stale" }, signal),
        /connection or method/,
      );
      await rejects(
        host.call("external-runtime/session", { ...command, method: "stopAll" }, signal),
        /connection or method/,
      );
      await rejects(
        host.renderer(
          "external/send",
          { sessionId: "not-running", text: "unknown", ownerWebContentsId: 77 },
          78,
          () => {},
        ),
        /authorized project/,
      );
      await rejects(
        host.renderer("external/send", { sessionId: request.sessionId, text: "stale" }, 77, () => {
          throw Error("document gone");
        }),
        /document gone/,
      );
      expect(mirror.runtimeEpoch(request.sessionId)).toBe(start.runtimeEpoch);
      expect(mirror.view(request.sessionId)?.ownerWebContentsId).toBe(77);
      const send = client.control.send(
        request.sessionId,
        { text: "first", clientMessageId: "message" },
        77,
        undefined,
        {
          beforeInput: async () => {
            calls.push("input");
          },
          accepted: () => {
            calls.push("accepted");
          },
        },
      );
      await Promise.race([
        entered.promise,
        send.then(() => {
          throw Error("provider was never entered");
        }),
      ]);
      try {
        await rejects(client.control.ensureContinuation({ ...request, model: "different" }), {
          code: "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED",
        });
      } finally {
        allowProvider.resolve();
      }
      expect((await send).ok).toBe(true);
      expect(calls.filter((c) => c !== "start")).toEqual(["input", "accepted"]);
      expect(client.control.epoch).toBe(9);
      client.close();
      expect(disconnected).toBe(1);
      expect(mirror.hasSession(request.sessionId)).toBe(false);
      await rejects(client.control.getGoal(request.sessionId), /unavailable/);
    } finally {
      allowProvider.resolve();
      client.close();
      await host.close();
    }
  });

  test("disconnect releases a held workspace mutation and one waiting for its turn", async () => {
    const { port1, port2 } = new MessageChannel();
    const host = serveExternalRuntimeControl(nodePrivatePort(port1), (callbacks) =>
      service(flags, undefined, { mainCallbacks: callbacks }),
    );
    const client = connectExternalRuntimeControl(
      nodePrivatePort(port2),
      host.call,
      1,
      () => true,
      new ExternalRuntimeMirror(),
      () => {},
    );
    const held = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let queuedEntered = false;
    try {
      await client.control.ensure(request);
      const first = client.control.withWorkspaceMutation(
        request.sessionId,
        async (beforePersist) => {
          expect(beforePersist).toBeFunction();
          held.resolve();
          await finish.promise;
        },
        77,
      );
      await held.promise;
      const second = client.control.withWorkspaceMutation(
        request.sessionId,
        async () => {
          queuedEntered = true;
        },
        77,
      );
      const both = Promise.allSettled([first, second]);
      // Receive a later request's response so the second begin has reached the Host.
      await client.control.getGoal(request.sessionId, 77);
      client.close();
      await host.close();
      finish.resolve();
      expect((await both).map((v) => v.status)).toEqual(["rejected", "rejected"]);
      expect(queuedEntered).toBe(false);
    } finally {
      finish.resolve();
      client.close();
      await host.close();
    }
  });

  test("a workspace mutation runs in Main while a lease holds the Session", async () => {
    const svc = service(flags);
    const { mirror, control } = controlOf(svc);
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => "resolved",
        (error: Error) => error.message,
      );
    try {
      // No runtime: Main persists without a runtime step.
      let step: unknown = "unset";
      await control.withWorkspaceMutation(
        request.sessionId,
        async (beforePersist) => {
          step = beforePersist;
        },
        77,
      );
      expect(step).toBeUndefined();

      await control.ensure(request);
      const during = await control.withWorkspaceMutation(
        request.sessionId,
        () => outcome(control.send(request.sessionId, "during", 77)),
        77,
      );
      expect(during).not.toBe("resolved");
      // A failed mutation still releases the Session.
      const failed = control.withWorkspaceMutation(
        request.sessionId,
        async () => {
          throw new Error("disk full");
        },
        77,
      );
      expect(await outcome(failed)).toBe("disk full");
      await expect(control.send(request.sessionId, "after", 77)).resolves.toMatchObject({
        ok: true,
      });
      await control.withWorkspaceMutation(
        request.sessionId,
        async (beforePersist) => {
          await beforePersist!();
        },
        77,
      );
      expect(mirror.hasSession(request.sessionId)).toBe(false);
      expect(await outcome(authorities.authorizeInput("main-unknown"))).toBe(
        "external runtime submission expired",
      );
    } finally {
      await svc.stopAll();
    }
  });

  test("an interrupt captured against an earlier runtime epoch is rejected", async () => {
    const svc = service(flags);
    const { mirror, control } = controlOf(svc);
    let release!: () => void;
    let entered!: () => void;
    providerSend = async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
    };
    try {
      await control.ensure(request);
      let running = new Promise<void>((resolve) => (entered = resolve));
      const first = control.send(request.sessionId, { text: "first" }, 77);
      await running;
      const captured = mirror.captureActiveRun(request.sessionId, 77)!;
      release();
      await first;
      // A fresh runtime for the same Session: same kind of run, new epoch.
      await control.stop(request.sessionId, 77);
      await control.ensure(request);
      running = new Promise<void>((resolve) => (entered = resolve));
      const second = control.send(request.sessionId, { text: "second" }, 77);
      await running;
      let cancelled = 0;
      providerInterrupt = async () => {
        cancelled++;
      };
      const stale = {
        runtimeEpoch: captured.runtimeEpoch,
        runId: mirror.view(request.sessionId)!.runId!,
      };
      expect(stale.runtimeEpoch).not.toBe(mirror.runtimeEpoch(request.sessionId));
      await expect(control.interrupt(request.sessionId, 77, stale)).rejects.toThrow(
        "changed before cancellation",
      );
      expect(cancelled).toBe(0);
      release();
      await second;
    } finally {
      providerInterrupt = undefined;
      await svc.stopAll();
    }
  });
});

describe("Host creation authority", () => {
  const projectBinding = { projectId: "new-project", mainRootId: "mounted" };
  async function fixture(lostReplies = 1) {
    const { sessionRunAdmissions } = await import("./desktop-host/session-run-admission.js");
    const { SessionCreation } = await import("./desktop-host/session-creation.js");
    const { SessionTitles } = await import("./desktop-host/session-title.js");
    const { SessionV2Directory } = await import("@cjhyy/code-shell-host/session-v2");
    const cwd = realpathSync(testHome);
    const directory = new SessionV2Directory(join(cwd, "directory"), sessionsRoot());
    const writes: string[] = [];
    const errors: unknown[] = [];
    const creation = new SessionCreation(
      async (input) => {
        const result = directory.commitCreation(input);
        writes.push(result);
        if (writes.length <= lostReplies) throw Error("reply lost after commit");
        return result;
      },
      new SessionManager(),
      () => projectBinding,
      undefined,
      (error) => errors.push(error),
    );
    const prompts: string[] = [];
    const jobs: Promise<string>[] = [];
    const titles = new SessionTitles(
      async (input) => directory.generatedTitle(input),
      new SessionManager(),
      async () =>
        ({
          async createMessage({ messages, usagePurpose }: any) {
            expect(usagePurpose).toBe("title");
            prompts.push(messages[0].content);
            return {
              text: "“CLI 标题”",
              usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            };
          },
        }) as never,
      () => {},
    );
    const svc = service({ external_agent_runtime: true }, undefined, {
      creation: {
        external: creation.external.bind(creation),
        failed: creation.failed,
        isConflict: creation.isConflict.bind(creation),
        confirmRuntime: async (event) => directory.confirmRuntime(event),
        async externalDraft(sessionId, inputId, token) {
          const { rememberMobileInput } =
            await import("../host/composition/mobile-input-evidence.js");
          return rememberMobileInput(directory, sessionsRoot(), { sessionId, inputId, token });
        },
      },
      titles: {
        generate(input: Parameters<typeof titles.generate>[0]) {
          const job = titles.generate(input);
          jobs.push(job);
          return job;
        },
      },
      readMainAuthority: () => ({ projectTrusted: true, projectBinding }),
    });
    const { control, mirror } = controlOf(svc);
    const workspace = { cwd, mainRoot: cwd, assertStartAuthority() {} };
    const scope = (sessionId: string) => ({
      sessionId,
      hostId: directory.hostId,
      projectId: projectBinding.projectId,
    });
    const record = (sessionId: string) =>
      directory.sessionRecord(scope(sessionId), ["mounted"], cwd);
    const serviceAdmission = sessionRunAdmissions({
      hostId: async () => directory.hostId,
      registeredProject: async (id) => directory.registeredProject(id) ?? null,
      record: async (key) => record(key.sessionId),
      authority: async () => ({
        mainRoot: cwd,
        projectId: projectBinding.projectId,
        rootId: "mounted",
        assertCurrent() {},
      }),
      exists: (id) => !!new SessionManager().readSessionState(id)?.sessionV2Creation?.ready,
      trusted: () => true,
      noRepo: () => false,
      userHome: () => cwd,
      readFile: () => "{}",
    });
    return {
      serviceAdmission,
      creation,
      directory,
      svc,
      control,
      mirror,
      workspace,
      scope,
      record,
      cwd,
      prompts,
      jobs,
      writes,
      errors,
    };
  }

  for (const kind of ["codex", "claude-code"] as const) {
    test(
      kind + " phone launch waits for the original input, even with an immediate reply",
      async () => {
        const f = await fixture();
        const sessionId = "phone-draft";
        const key = { ...f.scope(sessionId), inputId: "first-input", operationId: "operation" };
        const modelKey = kind + "/fixture";
        const root = {
          rootId: "mounted",
          cwd: f.cwd,
          identity: "mount",
          settings: { model: modelKey },
        };
        const bridge = { panelOwnerWebContentsId: () => 77, isSessionRunning: () => false };
        try {
          const reserved = f.directory.inputReservation(
            key,
            ["mounted"],
            "mobile:device",
            "digest",
            true,
            root,
            [root],
          );
          if (reserved?.kind !== "reserved") throw Error("missing draft");
          await startMobileExternalRuntime(
            {
              control: () => f.control,
              mirror: f.mirror,
              bridge: () => bridge,
              history: async () => [],
              windows: () => [{ isDestroyed: () => false, webContents: { id: 77 } } as never],
            },
            {
              sessionId,
              modelKey,
              cwd: f.cwd,
              mainRoot: f.cwd,
              owner: 77,
              createNew: true,
              assertCurrent() {},
            },
          );
          expect(f.record(sessionId)).toBeNull();
          providerSend = async (args) => {
            const { onEvent } = args.hooks as { onEvent(event: StreamEvent): void };
            onEvent({ type: "text_delta", text: "short reply" });
          };
          const result = await f.svc.send(
            sessionId,
            { text: "question", clientMessageId: key.inputId, sessionInputToken: reserved.token },
            77,
          );
          expect(result.reason).toBe("completed");
          expect(f.errors).toEqual([]);
          expect(await Promise.all(f.jobs)).toEqual(["saved"]);
          expect(f.record(sessionId)).toMatchObject({
            directoryVersion: 2,
            settings: root.settings,
            source: { origin: "mobile", runtime: kind },
            projectId: projectBinding.projectId,
          });
          expect(f.directory.rememberInput(key, reserved.token, null)).toBe(result.receipt?.turnId);
          expect(f.writes).toEqual([]);
        } finally {
          await f.svc.stopAll();
          f.directory.close();
        }
      },
    );

    test(
      kind +
        " retries a failed start, registers before any output and titles only the first committed turn",
      async () => {
        const f = await fixture();
        const { readPublishedOutputStream } = await import("@cjhyy/code-shell-core/internal");
        const { SessionHistoryIndex } =
          await import("../../../host/src/services/session-history-index.js");
        const index = new SessionHistoryIndex(join(testHome, "history"), sessionsRoot());
        const id = "fresh-cli";
        const modelKey = kind + "/fixture";
        const scope = f.scope(id);
        const launch = () =>
          startExternalRendererSession(
            f.control,
            {
              sessionId: id,
              modelKey,
              cwd: f.cwd,
              permissionMode: "default",
              planMode: kind === "claude-code",
              creation: { origin: "automation" },
            },
            77,
            () => {},
            async () => ({ developerInstructions: "", workspaceProfile: undefined }),
            async () => f.workspace,
            async (request) => {
              const { admission } = await f.serviceAdmission.admit(request);
              return {
                admission,
                assertCurrent: () => f.serviceAdmission.assertCurrent(request, admission),
              };
            },
          );
        try {
          failNextStart = true;
          await expect(launch()).rejects.toThrow("startup failed");
          const manager = new SessionManager();
          const created = manager.readSessionState(id)!;
          expect(f.record(id)).toBeNull();
          expect(f.writes).toEqual([]);
          await launch();
          await launch();
          expect(starts).toHaveLength(2);
          const second = await f.serviceAdmission.admit({
            sessionId: id,
            version: 3,
            requested: { permission: "bypassPermissions" },
          });
          expect(second.admission).toMatchObject({
            model: modelKey,
            permissionMode: kind === "claude-code" ? "plan" : "default",
          });
          expect(f.writes).toEqual(["created", "duplicate"]);
          expect(f.record(id)).toMatchObject({
            source: { origin: "desktop", runtime: kind },
            directoryVersion: 1,
            createdAt: created.startedAt,
            settings: { model: modelKey, permission: kind === "claude-code" ? "plan" : "default" },
            projectId: projectBinding.projectId,
          });
          expect(f.directory.registeredProject(id)).toBe(projectBinding.projectId);
          const identity = f.directory.historyIdentity(scope, ["mounted"], f.cwd)!;
          expect(identity).toBe(created.sessionV2Creation!.coverage);
          const stream = () => readPublishedOutputStream(sessionsRoot(), id, {}, () => {});
          expect(stream()).toMatchObject({ status: "absent", coverageIdentity: identity });
          expect(index.project(id, identity).status).toBe("empty");
          providerSend = async (args) => {
            const { onEvent } = args.hooks as { onEvent(event: StreamEvent): void };
            onEvent({ type: "text_delta", text: "可见回答" });
          };
          const sent = await f.svc.send(
            id,
            { text: "hidden framing", displayText: "可见问题", clientMessageId: "question" },
            77,
          );
          expect(sent.reason).toBe("completed");
          expect(await Promise.all(f.jobs)).toEqual(["saved"]);
          expect(f.prompts).toEqual(["User: 可见问题\n\nAssistant: 可见回答\n\nTitle:"]);
          const state = manager.readSessionState(id)!;
          expect(state.title).toBe("CLI 标题");
          expect(state.tokenUsage.totalTokens).toBeGreaterThanOrEqual(3);
          expect(f.record(id)?.directoryVersion).toBe(2);
          const start = streamEvents.find((event) => event.type === "session_started")!;
          expect(start).toMatchObject({ sessionId: id, createdSessionAt: created.startedAt });
          expect(typeof start.outputCursor).toBe("string");
          const published = stream();
          if (published.status !== "ok") throw Error(published.status);
          expect(published.coverageIdentity).toBe(identity);
          expect(published.incarnation).not.toBe(identity);
          expect(index.project(id, identity)).toMatchObject({
            status: "ok",
            incarnation: published.incarnation,
          });
          const journal = readOutputJournal(sessionsRoot(), id, { maxFrames: 64 });
          if (journal.status !== "ok") throw Error(journal.status);
          expect(
            journal.frames.filter((frame) => frame.event.type === "session_title"),
          ).toHaveLength(1);
          expect(
            journal.frames.find((frame) => frame.event.type === "session_started")?.cursor,
          ).toBe(start.outputCursor);
          await f.svc.send(id, { text: "second" }, 77);
          expect(f.jobs).toHaveLength(1);
          expect(
            streamEvents.filter((e) => e.type === "session_started").at(-1)?.createdSessionAt,
          ).toBeUndefined();
          await f.svc.stop(id);
          await launch();
          expect(f.writes).toHaveLength(2);
          expect(f.errors).toEqual([]);
        } finally {
          await f.svc.stopAll();
          index.close();
          f.directory.close();
        }
      },
    );
  }

  test("automation waits for durable acceptance, replays its occurrence without resending or relaunching", async () => {
    const f = await fixture();
    const id = "scheduled-cli";
    const submission = createExternalRuntimeHostSubmission({
      control: () => f.control,
      mirror: f.mirror,
      ownerWindow: () => undefined,
      initialContext: async () => {
        expect(f.record(id)).toBeNull();
        return undefined;
      },
      resolveStartWorkspace: async () => f.workspace,
    });
    const run = () =>
      submission.runAutomation({
        sessionId: id,
        text: "scheduled",
        modelKey: "codex/fixture",
        clientMessageId: "occurrence-1",
        newSession: { cwd: f.cwd },
      });
    try {
      providerStart = async () => {
        expect(f.record(id)).toBeNull();
      };
      providerSend = async () => {
        expect(f.record(id)?.source).toEqual({ origin: "automation", runtime: "codex" });
      };
      expect(await run()).toMatchObject({ ok: true });
      expect(f.record(id)).toMatchObject({
        projectId: projectBinding.projectId,
        directoryVersion: 1,
        source: { origin: "automation", runtime: "codex" },
      });
      expect(await run()).toMatchObject({ ok: true });
      expect(starts).toHaveLength(1);
      expect(providerInputs).toHaveLength(1);
      expect(f.writes).toEqual(["created", "duplicate"]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.svc.stopAll();
      f.directory.close();
    }
  });

  test("unconfirmed start retries only the storage receipt while a conflict closes its CLI", async () => {
    const f = await fixture(3);
    const sessionId = "lost-reply";
    const start = () =>
      f.svc.ensure({
        ...request,
        sessionId,
        cwd: f.cwd,
        model: "fixture",
        modelKey: "codex/fixture",
        creation: { origin: "desktop", settings: {} },
      });
    try {
      await expect(start()).rejects.toThrow("reply lost");
      expect(f.record(sessionId)?.directoryVersion).toBe(1);
      await start();
      expect(starts).toHaveLength(1);
      expect(f.writes).toEqual(["created", "duplicate", "duplicate", "duplicate"]);
      await f.svc.stop(sessionId);
      renameSync(join(sessionsRoot(), sessionId), join(sessionsRoot(), "old-cli"));
      await expect(start()).rejects.toThrow("identity conflict");
      expect(f.record(sessionId)).toBeNull();
      expect(f.writes.at(-1)).toBe("conflict");
      expect(mirrorOf(f.svc).hasSession(sessionId)).toBe(false);
    } finally {
      await f.svc.stopAll();
      f.directory.close();
    }
  });

  test("reopening an existing unregistered CLI never generates a creation receipt", async () => {
    const f = await fixture();
    const id = "legacy-cli";
    try {
      new SessionManager().create(
        f.cwd,
        "codex/fixture",
        "codex",
        id,
        null,
        "desktop",
        "work",
        false,
        undefined,
        { project: projectBinding },
      );
      await f.svc.ensure({
        ...request,
        cwd: f.cwd,
        sessionId: id,
        creation: { origin: "desktop", settings: {} },
      });
      await f.svc.send(id, "resume", 77);
      expect(f.writes).toEqual([]);
      expect(f.record(id)).toBeNull();
      expect(
        streamEvents.find((e) => e.type === "session_started")?.createdSessionAt,
      ).toBeUndefined();
    } finally {
      await f.svc.stopAll();
      f.directory.close();
    }
  });
});

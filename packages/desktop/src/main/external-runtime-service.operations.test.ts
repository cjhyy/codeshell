import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import type { StreamEvent } from "@cjhyy/code-shell-core";

// Exercise the real Desktop recorder, owner lease and operation ledger with a
// fake provider. Neither the provider binary nor a network connection is needed.
const surfaces = [
  [globalThis, "fetch"],
  [http, "request"],
  [http, "get"],
  [https, "request"],
  [https, "get"],
  [net, "connect"],
  [net, "createConnection"],
  [net.Socket.prototype, "connect"],
] as const;
const originals = surfaces.map(([target, key]) => ({
  target: target as unknown as Record<string, unknown>,
  key,
  descriptor: Object.getOwnPropertyDescriptor(target, key),
}));
let deniedNetwork = 0;
for (const { target, key } of originals)
  target[key] = () => {
    deniedNetwork++;
    throw new Error("external service operations fixture denied outbound network");
  };
syncBuiltinESMExports();
expect(() => fetch("https://outside.invalid/probe")).toThrow("denied outbound");
expect(() => https.get("https://outside.invalid/probe")).toThrow("denied outbound");

const { SessionManager, UsageLedger, sessionsRoot } = await import("@cjhyy/code-shell-core");
const { saveWorkspaceProfile } = await import("@cjhyy/code-shell-core/internal");
const runtimeExports = {
  ...(await import("@cjhyy/code-shell-capability-coding/external-runtimes")),
};
type StartArgs = Parameters<typeof runtimeExports.startExternalRuntimeSession>[0];
type RunContext = NonNullable<ReturnType<NonNullable<StartArgs["captureRunContext"]>>>;
let providerBody:
  | ((args: StartArgs, emit: (event: StreamEvent) => void) => Promise<void>)
  | undefined;
type PermissionMode = "bypassPermissions" | "acceptEdits" | "auto" | "default" | "plan";
let turns = 0;
let lastStart: StartArgs;
mock.module("@cjhyy/code-shell-capability-coding/external-runtimes", () => ({
  ...runtimeExports,
  startExternalRuntimeSession: async (args: StartArgs) => {
    lastStart = args;
    return {
      kind: args.kind,
      businessSessionId: args.businessSessionId,
      runtimeSessionId: "fixture-provider-session",
      listTools: () => [],
      close: async () => {},
      interrupt: async () => {},
      send: async (_input: unknown, onEvent: (event: any) => void) => {
        turns++;
        await providerBody?.(args, onEvent);
        onEvent({ type: "turn_complete", reason: "completed" });
        return { done: Promise.resolve() };
      },
    };
  },
}));
const { ExternalRuntimeService } = await import("./external-runtime-service.js");
const { HostRunOperations } = await import("../host/composition/run-operations.js");
const { RunOperationStorage } = await import("../host/composition/run-operation-storage.js");
const { ExternalRuntimeMirror, createExternalRuntimeHostSubmission, externalPermissionMode } =
  await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
let home: string, previousHome: string | undefined, cwd: string;
let svc: InstanceType<typeof ExternalRuntimeService>;
/** Main's mirror of `svc`, wired the way the module wires it. */
let mirror: InstanceType<typeof ExternalRuntimeMirror>;
const events: any[] = [];
/** The probe's queuedAtTerminal as each terminal is published (when the notices sample it). */
const queuedAtTerminal: Array<number | undefined> = [];
const sessionId = "external-operation-service";
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "codeshell-external-service-ops-"));
  previousHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(home, "home");
  cwd = join(home, "workspace");
  mkdirSync(cwd);
  turns = 0;
  events.length = 0;
  queuedAtTerminal.length = 0;
  providerBody = undefined;
  await startService();
});
async function startService(
  deps: Partial<ConstructorParameters<typeof ExternalRuntimeService>[0]> = {},
  kind: "codex" | "claude-code" = "codex",
) {
  svc = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    registerSession: () => {},
    releaseSession: () => {},

    emit: (_sessionId, event, queue) => {
      if (event.type === "turn_complete") {
        expect(queue).toBe(mirror.noticeProbe(sessionId)?.queuedAtTerminal);
        queuedAtTerminal.push(queue);
      }
      events.push(event);
    },
    readMainAuthority: () => ({ projectTrusted: false }),
    prepareRuntimeLaunch: async () => ({ command: "/fixture/codex", env: { PATH: "/fixture" } }),
    ...deps,
  });
  mirror = new ExternalRuntimeMirror();
  svc.subscribeViews((id, view) => mirror.apply(id, view));
  await svc.start({ kind, sessionId, cwd });
}
afterEach(async () => {
  await svc.stopAll();
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});
afterAll(() => {
  mock.module("@cjhyy/code-shell-capability-coding/external-runtimes", () => runtimeExports);
  try {
    expect(deniedNetwork).toBe(2);
  } finally {
    for (const { target, key, descriptor } of originals) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    }
    syncBuiltinESMExports();
  }
});

function capture(args: StartArgs): RunContext {
  const context = args.captureRunContext?.();
  if (!context) throw new Error("Fixture has no current Host submission");
  return context;
}
function plan(context: Pick<RunContext, "originClientMessageId">) {
  return {
    sessionId,
    intentId: `${context.originClientMessageId}:github.create_issue`,
    service: "github",
    action: "create_issue",
    channel: "remote-link",
    account: null,
    target: null,
    parameters: null,
    postcondition: null,
  };
}
async function unknownWrite(args: StartArgs) {
  const context = capture(args);
  const ledger = context.operations!.controller.ledger;
  const receipt = ledger.prepare(plan(context));
  const claim = ledger.claim(receipt.id);
  expect(claim.claimed).toBe(true);
  ledger.settle(receipt.id, claim.receipt.attemptId, "unknown", { error: "transient" });
  await context.operations!.onToolFailure?.();
}
function lastTerminal() {
  return events.filter((event) => event.type === "turn_complete").at(-1);
}

test("an unknown Host write stops Goal continuation and agrees with the returned terminal", async () => {
  providerBody = unknownWrite;
  const outcome = await svc.send(sessionId, {
    text: "perform this user action",
    clientMessageId: "original-user",
    goal: { objective: "perform and verify", maxTurns: 2 },
  });
  expect(outcome.reason).toBe("unverified_write");
  expect(outcome.ok).toBe(false);
  expect(turns).toBe(1);
  expect(lastTerminal().reason).toBe(outcome.reason);
  expect(new SessionManager().readSessionState(sessionId)?.status).toBe("unverified_write");
});

test("rejected accounting custody remains retryable without replacing a healthy CLI", async () => {
  expect((await svc.send(sessionId, { text: "initial", disableGoal: true })).reason).toBe(
    "completed",
  );
  const sessions = new SessionManager();
  const costState = sessions.readSessionState(sessionId)!.costState!;
  const ledgerPath = join(sessionsRoot(), sessionId, "usage");
  const usage = new UsageLedger({ sessionsRoot: sessionsRoot() });
  usage.adoptSession(sessionId, costState, sessionsRoot());
  usage.begin(usage.owner(sessionId, "paid-history", [], "main", sessionsRoot()), {
    provider: "fixture",
    model: "fixture",
  });
  sessions.updateSessionState(sessionId, {
    costState: { ...costState, sessionScopeId: "0".repeat(64) },
  });
  const ledgerSnapshot = () =>
    readdirSync(ledgerPath, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => readFileSync(join(file.parentPath, file.name)).toString());
  const ledger = ledgerSnapshot();
  const originalStart = lastStart;
  for (let retry = 0; retry < 2; retry++) {
    const outcome = await svc.send(sessionId, { text: "retry", disableGoal: true });
    expect(outcome.reason).toBe("model_error");
    expect(events.filter((event) => event.type === "error").at(-1)?.error).toContain("Native");
    expect(sessions.readSessionState(sessionId)?.costState).toEqual({
      ...costState,
      sessionScopeId: "0".repeat(64),
    });
    expect(ledgerSnapshot()).toEqual(ledger);
    expect(turns).toBe(1);
  }
  sessions.updateSessionState(sessionId, { costState });
  expect((await svc.send(sessionId, { text: "repaired", disableGoal: true })).reason).toBe(
    "completed",
  );
  expect(lastStart).toBe(originalStart);
  expect(turns).toBe(2);
});

test("a later Goal cannot declare completion while its Session has an unresolved write", async () => {
  providerBody = unknownWrite;
  expect(
    (
      await svc.send(sessionId, {
        text: "first write",
        clientMessageId: "first",
        disableGoal: true,
      })
    ).reason,
  ).toBe("unverified_write");
  let completed: any;
  providerBody = async (args) => {
    const goal = svc.getGoal(sessionId);
    const result = await args.registry.executeTool("complete_goal", {
      goalId: goal.goalId,
      revision: goal.revision,
      summary: "claimed complete",
    });
    completed = JSON.parse(String(result.result));
  };
  const outcome = await svc.send(sessionId, {
    text: "finish the saved work",
    clientMessageId: "followup",
    goal: { objective: "verify before completing", maxTurns: 2 },
  });
  expect(completed.ok).toBe(false);
  expect(outcome.reason).toBe("unverified_write");
  expect(turns).toBe(2);
  expect(lastTerminal().reason).toBe(outcome.reason);
  expect(events.filter((event) => event.type === "goal_completed")).toEqual([]);
});

test("injected wakeups reuse the durable real-user intent across sends and runtime restart", async () => {
  let physicalWrites = 0;
  const origins: string[] = [];
  providerBody = async (args) => {
    const context = capture(args);
    origins.push(context.originClientMessageId);
    const receipt = await context.operations!.controller.run(plan(context), {
      assertAuthorized: context.assertCurrent,
      preflight: async () => {},
      validate: async () => {},
      authorize: async () => true,
      execute: async () => {
        physicalWrites++;
        return { id: "created-once" };
      },
      verify: async () => true,
    });
    expect(receipt.state).toBe("verified");
  };
  const send = (input: any) => svc.send(sessionId, { ...input, disableGoal: true });
  expect((await send({ text: "create once", clientMessageId: "real-user" })).reason).toBe(
    "completed",
  );
  expect(
    (await send({ text: "background task completed", injected: true, clientMessageId: "forged" }))
      .reason,
  ).toBe("completed");
  await svc.stop(sessionId);
  await svc.start({ kind: "codex", sessionId, cwd });
  expect((await send({ text: "continue saved goal", injected: true })).reason).toBe("completed");
  expect(origins).toEqual(["real-user", "real-user", "real-user"]);
  expect(physicalWrites).toBe(1);
  expect(lastStart.settingsScope).toBe("full");
  expect(lastStart.projectTrusted).toBe(false);
});

test("a first injected reminder has a live read context but no write authority", async () => {
  providerBody = async (args) => {
    const context = capture(args);
    expect(context.originClientMessageId).toBe("");
    expect(context.operations).toBeUndefined();
    context.assertCurrent();
  };
  expect(
    (
      await svc.send(sessionId, {
        text: "background reminder",
        injected: true,
        clientMessageId: "cannot-mint-user-intent",
        disableGoal: true,
      })
    ).reason,
  ).toBe("completed");
});

test("new lease initialization failure never reuses the previous run's uncertain terminal", async () => {
  providerBody = unknownWrite;
  expect(
    (
      await svc.send(sessionId, {
        text: "first write",
        clientMessageId: "first",
        disableGoal: true,
      })
    ).reason,
  ).toBe("unverified_write");
  const noticesBefore = events.filter((event) => event.type === "error").length;
  const manager = new SessionManager();
  manager.updateSessionState(sessionId, {
    costState: {
      ...manager.readSessionState(sessionId)!.costState,
      accountingSessionId: "invalid",
    },
  });
  const outcome = await svc.send(sessionId, {
    text: "second submission",
    clientMessageId: "second",
    disableGoal: true,
  });
  expect(outcome.reason).toBe("model_error");
  expect(lastTerminal().reason).toBe("model_error");
  expect(turns).toBe(1);
  expect(events.filter((event) => event.type === "error").length).toBe(noticesBefore + 1);
});

/** Provider turns that wait for `release`; `entered` resolves as each one starts. */
function heldTurns() {
  const releases: Array<() => void> = [];
  const waiting: Array<() => void> = [];
  providerBody = () =>
    new Promise<void>((resolve) => {
      releases.push(resolve);
      waiting.shift()?.();
    });
  return {
    entered: () => new Promise<void>((resolve) => waiting.push(resolve)),
    release: () => releases.shift()?.(),
  };
}
const idleProbe = { queuedAtTerminal: 0 };

test("each terminal samples the user turns still queued behind it", async () => {
  expect(mirror.noticeProbe(sessionId)).toEqual(idleProbe);
  const turns = heldTurns();
  const firstEntered = turns.entered();
  const first = svc.send(sessionId, { text: "first", disableGoal: true });
  const second = svc.send(sessionId, { text: "second", disableGoal: true });
  await firstEntered;
  const secondEntered = turns.entered();
  turns.release();
  await first;
  await secondEntered;
  turns.release();
  await second;
  expect(queuedAtTerminal).toEqual([1, 0]);
  expect(mirror.noticeProbe(sessionId)).toEqual(idleProbe);
  expect(mirror.noticeProbe("not-started")).toBeUndefined();
});

test("busy is what was queued at the terminal, even once the next turn has started", async () => {
  const { createExternalSessionCatalog } = await import("@cjhyy/code-shell-pet/host");
  const catalog = createExternalSessionCatalog({
    runtime: () => mirror,
    readState: () => undefined,
  });
  const atTerminal: boolean[] = [];
  const realEmit = events.push.bind(events);
  events.push = (...items: any[]) => {
    for (const item of items)
      if (item.type === "turn_complete") atTerminal.push(catalog.get(sessionId)!.busy);
    return realEmit(...items);
  };
  try {
    const turns = heldTurns();
    const firstEntered = turns.entered();
    const first = svc.send(sessionId, { text: "first", disableGoal: true });
    const second = svc.send(sessionId, { text: "second", disableGoal: true });
    await firstEntered;
    const secondEntered = turns.entered();
    // Terminal event, then the submission settles, then the next queued turn starts.
    turns.release();
    await first;
    await secondEntered;
    // Only now does the (late) watcher read busy for the first turn.
    expect(mirror.noticeProbe(sessionId)).toEqual({ queuedAtTerminal: 1 });
    expect(catalog.get(sessionId)?.busy).toBe(true);
    turns.release();
    await second;
    expect(catalog.get(sessionId)?.busy).toBe(false);
    expect(atTerminal).toEqual([true, false]);
  } finally {
    events.push = realEmit as typeof events.push;
  }
});

test("a failed turn's terminal counts the turn queued behind it", async () => {
  const turns = heldTurns();
  const firstEntered = turns.entered();
  const failing = providerBody!;
  providerBody = async (args) => {
    await failing(args);
    throw new Error("provider process exited");
  };
  const first = svc.send(sessionId, { text: "first", disableGoal: true });
  const second = svc.send(sessionId, { text: "second", disableGoal: true });
  await firstEntered;
  turns.release();
  const outcomes = await Promise.all([first, second]);
  // The failure's terminal is busy; the faulted runtime publishes nothing more
  // (a replacement starts with an empty queue, below).
  expect(outcomes.map((outcome) => outcome.reason)).toEqual(["model_error", "model_error"]);
  expect(queuedAtTerminal).toEqual([1]);
  // A send that never reached the queue counts nothing.
  await expect(svc.send("not-started", "hello")).rejects.toThrow();
});

test("an interrupt drains the queued turns it cancels", async () => {
  const turns = heldTurns();
  const firstEntered = turns.entered();
  const sends = [1, 2, 3].map((n) => svc.send(sessionId, { text: `turn ${n}`, disableGoal: true }));
  await firstEntered;
  const interrupting = svc.interrupt(sessionId);
  turns.release();
  await interrupting;
  await Promise.allSettled(sends);
  // Cancelled at once: the interrupted turn's terminal leaves nothing queued behind it.
  expect(queuedAtTerminal[0]).toBe(0);
  expect(mirror.noticeProbe(sessionId)).toEqual(idleProbe);
});

test("a replaced runtime starts with an empty queue", async () => {
  const turns = heldTurns();
  const firstEntered = turns.entered();
  const first = svc.send(sessionId, { text: "first", disableGoal: true });
  const second = svc.send(sessionId, { text: "second", disableGoal: true });
  await firstEntered;
  const stopping = svc.stop(sessionId);
  turns.release();
  await stopping;
  expect(mirror.noticeProbe(sessionId)).toBeUndefined();
  await Promise.allSettled([first, second]);
  providerBody = undefined;
  await svc.start({ kind: "codex", sessionId, cwd });
  expect(mirror.noticeProbe(sessionId)).toEqual(idleProbe);
});

/** Bound chat replies into the real service; the Session's setting is `stored()`. */
function boundReplies(stored: () => PermissionMode) {
  type Deps = Parameters<typeof createExternalRuntimeHostSubmission>[0];
  const control = {
    epoch: 1,
    lookupSubmission: async () => undefined,
    prepareSubmission: async (
      {
        authorize: _authorize,
        ...request
      }: Parameters<typeof svc.prepareSubmission>[0] & {
        authorize?: unknown;
      },
      ...rest: [any, any, boolean]
    ) => {
      const prepared = await svc.prepareSubmission(request, ...rest);
      return "receipt" in prepared ? prepared : { started: {} };
    },
    send: async (id: string, input: any, _owner: unknown, goal: any, hooks: any) => {
      await hooks.beforeInput();
      return svc.send(id, input, undefined, goal);
    },
  };
  return createExternalRuntimeHostSubmission({
    admitRun: async () => ({
      admission: {
        permissionMode: stored(),
        planMode: stored() === "plan",
        modelExplicit: false,
      },
      assertCurrent: async () => {},
    }),
    control: () => control as unknown as ReturnType<Deps["control"]>,
    mirror,
    ownerWindow: () => undefined,
    initialContext: async () => undefined,
    resolveStartWorkspace: async () => ({ cwd, mainRoot: cwd, assertStartAuthority() {} }),
  });
}

test("the owner's reply from a chat uses the runtime the window already started", async () => {
  const sessionId = "owner-chat-reply";
  let stored: PermissionMode = "default";
  const { runBound } = boundReplies(() => stored);
  for (stored of ["bypassPermissions", "acceptEdits", "auto", "default", "plan"] as const) {
    await svc.start({
      kind: "codex",
      sessionId,
      cwd,
      mainRoot: cwd,
      model: "fixture",
      modelKey: "codex/fixture",
      permissionMode: externalPermissionMode(stored),
      planMode: stored === "plan",
    });
    const running = lastStart;
    const sent = turns;
    expect(
      await runBound({ sessionId, text: "继续", clientMessageId: stored, fromOwner: true }),
    ).toMatchObject({ started: true });
    expect(lastStart === running).toBe(true);
    expect(turns).toBe(sent + 1);
  }
});

test("a digital human limited to plan mode still answers its owner's chat in plan mode", async () => {
  const sessionId = "owner-chat-plan-human";
  saveWorkspaceProfile({
    basePreset: "general",
    name: "planner",
    label: "planner",
    permissionCeiling: "plan",
  });
  await svc.start({
    kind: "codex",
    sessionId,
    cwd,
    mainRoot: cwd,
    model: "fixture",
    modelKey: "codex/fixture",
    profileChoice: { kind: "profile", name: "planner" },
    permissionMode: "plan",
    planMode: true,
  });
  let stored: PermissionMode = "plan";
  const { runBound } = boundReplies(() => stored);
  const reply = (clientMessageId: string) =>
    runBound({ sessionId, text: "继续", clientMessageId, fromOwner: true });
  expect(await reply("plan")).toMatchObject({ started: true });
  expect(lastStart).toMatchObject({ planMode: true, sandbox: "read-only" });
  stored = "bypassPermissions";
  expect(await reply("full")).toMatchObject({
    started: false,
    reason: expect.stringContaining('at most "plan"'),
  });
});

test("the owner's chat reply resumes a paused Goal with the Session's setting at that moment", async () => {
  const sessionId = "owner-chat-goal";
  const runtime = { kind: "codex", sessionId, cwd, mainRoot: cwd } as const;
  await svc.start({
    ...runtime,
    model: "fixture",
    modelKey: "codex/fixture",
    permissionMode: "bypassPermissions",
  });
  providerBody = async () => {
    const goal = svc.getGoal(sessionId);
    await svc.updateGoal(sessionId, {
      paused: true,
      expectedGoalId: goal.goalId!,
      expectedRevision: goal.revision!,
    });
  };
  await svc.send(sessionId, { text: "start", goal: { objective: "finish", maxTurns: 1 } });
  expect(svc.getGoal(sessionId)).toMatchObject({ paused: true });
  // The owner lowered the Session since: the runtime that is still connected must not go on as it was.
  let pausedInTurn: boolean | undefined;
  providerBody = async () => {
    pausedInTurn ??= svc.getGoal(sessionId).paused === true;
  };
  const { runBound } = boundReplies(() => "default");
  const result = await runBound({
    sessionId,
    text: "继续",
    clientMessageId: "goal",
    fromOwner: true,
  });
  expect(result).toMatchObject({ started: true });
  expect(lastStart.nativePermissionMode).toBe("default");
  expect(pausedInTurn).toBe(false);
});

/** The Host's custody of a ledger whose key the system keychain protects from this process. */
async function keychainLedger() {
  const key = { wrapped: "enc:fixture-keychain", secret: "5f".repeat(32) };
  const storage = new RunOperationStorage(sessionsRoot());
  let reachable = true;
  const request = async (command: string, input: any) => {
    if (!reachable) throw new Error("Operation Host unavailable");
    return command === "operations/endRun"
      ? storage.end(input.token, input.seal)
      : storage.run(input);
  };
  const custody = new HostRunOperations(
    Promise.resolve({ request } as never),
    async () => key,
    () => ({ assertCurrent() {} }),
  );
  // An ordinary Session wrote first, which is what put the Host's key into the ledger.
  const run = { sessionId: "ordinary", runId: "ordinary", ephemeral: true as const };
  const args = [{ ...plan({ originClientMessageId: "ordinary" }), sessionId: "ordinary" }];
  await custody.open("ordinary", "ordinary", () => true).run({ ...run, method: "prepare", args });
  const read = () =>
    JSON.parse(readFileSync(join(sessionsRoot(), ".operations", "ledger.json"), "utf8"));
  expect(read().key).toBe(key.wrapped);
  return {
    custody,
    disconnect() {
      reachable = false;
    },
    states: () => Object.values<any>(read().records).map((receipt) => receipt.state),
  };
}
const issueCall = { provider: "github", action: "create_issue" };
const answer = (text: string): typeof providerBody => {
  return async (_args, emit) => emit({ type: "text_delta", text });
};
const say = (clientMessageId: string) =>
  svc.send(sessionId, { text: "hello", clientMessageId, disableGoal: true });
/** One GitHub write through the Session's own controller; `reply` is what the provider answers. */
function write(reply: () => Promise<{ id: string }>): typeof providerBody {
  return async (args, emit) => {
    const context = capture(args);
    const receipt = await context.operations!.controller.run(plan(context), {
      assertAuthorized: context.assertCurrent,
      preflight: async () => {},
      validate: async () => {},
      authorize: async () => true,
      execute: reply,
      verify: async () => true,
    });
    if (receipt.state !== "verified") await context.operations!.onToolFailure?.();
    emit({ type: "text_delta", text: receipt.state });
  };
}

test("Stop does not wait for the Host to answer about earlier writes", async () => {
  const host = await keychainLedger();
  await svc.stopAll();
  await startService({ operationLedger: host.custody });
  providerBody = write(async () => {
    throw new Error("The reply was lost");
  });
  expect(await say("lost")).toMatchObject({ reason: "unverified_write" });
  await svc.stopAll();
  const asked = Promise.withResolvers<void>();
  // The Host is asked and never answers, as while the keychain waits for the user.
  const run = () => {
    asked.resolve();
    return new Promise<never>(() => {});
  };
  await startService({ operationLedger: { open: () => ({ run, close() {} }) } });
  const stopped = say("stopped");
  await asked.promise;
  await svc.interrupt(sessionId);
  expect(await stopped).toMatchObject({ reason: "aborted_streaming" });
  expect(turns).toBe(1);
  // The next turn asks again, so the earlier write stays reported.
  await svc.stopAll();
  await startService({ operationLedger: host.custody });
  providerBody = answer("later");
  expect(await say("later")).toMatchObject({ reason: "unverified_write" });
});

for (const kind of ["codex", "claude-code"] as const) {
  test(`a ${kind} Session keeps answering beside a ledger only the Host can open`, async () => {
    await svc.stopAll();
    await startService({ operationLedger: (await keychainLedger()).custody }, kind);
    for (const text of ["first", "second"]) {
      providerBody = answer(text);
      expect(await say(text)).toMatchObject({ ok: true, reason: "completed", text });
    }
    expect(turns).toBe(2);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(new SessionManager().readSessionState(sessionId)).toMatchObject({ status: "completed" });
  });

  test(`a ${kind} Session writes through the Host and reports what stays unverified`, async () => {
    const host = await keychainLedger();
    await svc.stopAll();
    await startService({ operationLedger: host.custody }, kind);
    providerBody = write(async () => ({ id: "created" }));
    expect(await say("written")).toMatchObject({ reason: "completed", text: "verified" });
    providerBody = write(async () => {
      throw new Error("The reply was lost");
    });
    expect(await say("lost")).toMatchObject({ ok: false, reason: "unverified_write" });
    expect(host.states()).toEqual(["planned", "verified", "unknown"]);
    // It stays reported on later turns, after a restart included, and never blocks them.
    for (const text of ["later", "restarted"]) {
      providerBody = answer(text);
      expect(await say(text)).toMatchObject({ ok: false, reason: "unverified_write" });
      await svc.stopAll();
      await startService({ operationLedger: host.custody }, kind);
    }
    expect(turns).toBe(4);
  });

  test(`a ${kind} Session still reports a sent write once the Host stops answering`, async () => {
    const host = await keychainLedger();
    await svc.stopAll();
    await startService({ operationLedger: host.custody }, kind);
    providerBody = async (args, emit) => {
      const toolCall = { id: "write", toolName: "LinkAction", args: issueCall };
      emit({ type: "tool_use_start", toolCall });
      await write(async () => {
        host.disconnect();
        return { id: "created" };
      })!(args, () => {});
      const result = JSON.stringify({ kind: "error", error: "The outcome is unknown" });
      emit({ type: "tool_result", result: { id: "write", toolName: "LinkAction", result } });
    };
    expect(await say("sent")).toMatchObject({ ok: false, reason: "unverified_write" });
    providerBody = answer("later");
    expect(await say("later")).toMatchObject({ ok: false, reason: "unverified_write" });
    expect(turns).toBe(2);
  });
}

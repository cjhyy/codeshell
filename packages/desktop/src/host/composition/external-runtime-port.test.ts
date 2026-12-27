import { rejects } from "node:assert/strict";
import { expect, test } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { nodePrivatePort } from "../native-peer.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { ExternalProjectTrust } from "./external-project-trust.js";
import { HostedExternalRuntimeScopes } from "./external-runtime-scopes.js";
import { HostedExternalRuntimePorts } from "./external-runtime-port.js";
import {
  NativeExternalRuntimePorts,
  type ExternalRuntimePortBinding,
} from "../../main/desktop-host/external-runtime-authority-port.js";
import { isDesktopHostControl } from "../../shared/desktop-host-protocol.js";

function fixture(
  id: string,
  changes: Partial<ExternalRuntimePortBinding> = {},
  drain: () => Promise<void> = async () => {},
) {
  const history: unknown[] = [];
  const main = new NativeExternalRuntimePorts();
  const fence = new OutputHistoryFence();
  const trust = new ExternalProjectTrust(async () => "trusted");
  const host = new HostedExternalRuntimePorts(drain, fence, trust);
  const binding: ExternalRuntimePortBinding = {
    sessionId: id,
    cwd: "/fixture/worktree",
    mainRoot: "/fixture/project",
    ownerWebContentsId: 17,
    assertCurrent() {},
    executeTool: async () => ({ ok: true }),
    services: {
      readMainAuthority: (mainRoot) => {
        history.push(["read", mainRoot]);
        return { projectTrusted: false };
      },
      registerSession: (...args) => history.push(["claim", ...args]),
      releaseSession: (session) => history.push(["release", session]),
      cancelApprovals: (session) => {
        history.push(["cancel", session]);
      },
      requestApproval: async (session, request) => {
        history.push(["ask", session, request]);
        return { approved: true, scope: "once" };
      },
      mimiTools: () => ({
        report: (event) => history.push(["report", event]),
        readNotice: async (session, action, args) => {
          history.push(["notice", session, action, args]);
          return { notices: [] };
        },
      }),
    },
    ...changes,
  };
  const { port1, port2 } = new MessageChannel();
  const server = main.open(binding, nodePrivatePort(port1));
  host.bind(id, binding.sessionId, binding.mainRoot, nodePrivatePort(port2));
  return {
    host,
    main,
    binding,
    fence,
    trust,
    client: host.get(id),
    server,
    beginTurn: () => host.get(id).forTurn(server.beginTurn().id),
    history,
    close: () => {
      host.close();
      main.disconnect();
    },
  };
}

test("private control accepts exactly one Main-issued authority id", () => {
  const msg = {
    type: "external-runtime-port",
    id: crypto.randomUUID(),
    sessionId: "owned",
    mainRoot: "/owned",
  };
  const released = { type: "owner", sessionId: "owned", webContentsId: null };
  expect(isDesktopHostControl(released)).toBe(true);
  expect(isDesktopHostControl({ ...released, externalRelease: true })).toBe(false);
  expect(isDesktopHostControl(msg)).toBe(true);
  expect(isDesktopHostControl({ type: "external-runtime-control-port" })).toBe(true);
  expect(isDesktopHostControl({ type: "external-runtime-control-port", sessionId: "other" })).toBe(
    false,
  );
  for (const other of [
    { ...msg, sessionId: "../other" },
    { ...msg, mainRoot: "" },
    { ...msg, id: 7 },
    { ...msg, id: "" },
    { type: msg.type },
  ])
    expect(isDesktopHostControl(other)).toBe(false);
});

test("the starting window guards admission, while project trust guards every turn", async () => {
  let windowOpen = true;
  let trusted = true;
  const checks = {
    assertStartingWindow() {
      if (!windowOpen) throw Error("window closed");
    },
    assertCurrent() {
      if (!trusted) throw Error("project revoked");
    },
  };
  const live = fixture("live", checks);
  const starting = fixture("starting", checks);
  try {
    await live.client.register();
    const turn = live.beginTurn();
    windowOpen = false;
    await rejects(starting.client.register(), /window closed/);
    expect(await turn.requestApproval({ toolName: "Read" })).toMatchObject({
      approved: true,
    });
    await live.client.readAuthority();
    const next = live.beginTurn();
    expect(await next.requestApproval({ toolName: "Read" })).toMatchObject({
      approved: true,
    });
    trusted = false;
    await rejects(next.requestApproval({ toolName: "Read" }), /project revoked/);
    expect(() => live.beginTurn()).toThrow("project revoked");
    await live.client.release();
    expect(live.history.filter((row) => Array.isArray(row) && row[0] === "release")).toHaveLength(1);
  } finally {
    live.close();
    starting.close();
  }
});

test("private session authority keeps owner, approval UI and acknowledgements scoped and releases once", async () => {
  const a = fixture("a"),
    b = fixture("b");
  try {
    expect(await a.client.readAuthority()).toEqual({ projectTrusted: false });
    await rejects(
      a.client.forTurn("missing").requestApproval({ toolName: "Read" }),
      /not registered/,
    );
    await Promise.all([a.client.register(), a.client.register(), b.client.register()]);
    const turn = a.beginTurn();
    let checks = 0,
      accepted = 0;
    await a.server.callbacks.aroundStart(
      () => {
        checks++;
      },
      async (token) => {
        await a.client.authorizeStart(token!);
        await rejects(b.client.authorizeStart(token!), /expired/);
      },
    );
    expect(checks).toBe(2);
    let previous = "";
    await a.server.callbacks.aroundSubmission(
      {
        beforeInput: async () => {},
        accepted: () => {
          accepted++;
        },
      },
      async (token) => {
        previous = token!;
        a.client.inputAccepted(previous);
        await a.client.readAuthority();
        expect(accepted).toBe(0);
        await a.client.authorizeInput(previous);
        await rejects(b.client.authorizeInput(previous), /expired/);
        a.client.inputAccepted(previous);
        a.client.inputAccepted(previous);
        await a.client.readAuthority();
      },
    );
    expect(accepted).toBe(1);
    await rejects(a.client.authorizeInput(previous), /expired/);
    await turn.requestApproval({
      toolName: "Panel",
      args: { action: "list" },
      sessionId: "other",
    });
    expect(await turn.readNotice("pet.notices.query", { limit: 1 })).toEqual({ notices: [] });
    expect(a.history).toContainEqual(["notice", "a", "pet.notices.query", { limit: 1 }]);
    await turn.report({
      reportId: "r",
      message: "finished",
      createdAt: 1,
      ...{ sessionId: "other" },
    });
    expect(a.history).toContainEqual([
      "report",
      { reportId: "r", message: "finished", createdAt: 1, sessionId: "a" },
    ]);
    const prompt = a.history.find((row) => Array.isArray(row) && row[0] === "ask") as unknown[];
    expect(prompt[1]).toBe("a");
    expect(prompt[2]).not.toHaveProperty("sessionId");
    await a.client.release();
    await a.client.release();
    await rejects(a.client.register(), /retired/);
    expect(a.history.filter((row) => Array.isArray(row) && row[0] === "claim")).toEqual([
      ["claim", "a", "/fixture/worktree", 17],
    ]);
    expect(a.history.slice(-2)).toEqual([
      ["cancel", "a"],
      ["release", "a"],
    ]);
    expect(b.history).toEqual([["claim", "b", "/fixture/worktree", 17]]);
  } finally {
    a.close();
    b.close();
  }
});

test("progress, approval waits, output drain and results use the owning concurrent call", async () => {
  const order: string[] = [];
  let start!: () => void, resume!: () => void;
  const started = new Promise<void>((r) => {
    start = r;
  });
  const block = new Promise<void>((r) => {
    resume = r;
  });
  const f = fixture(
    "tools",
    {
      executeTool: async (req, call) => {
        const name = String(req.args.label);
        call.streamCallback?.({ type: "text_delta", text: name });
        if (name === "first") {
          const wait = call.beginUserDecisionWait?.();
          await call.beforeUserDecision?.(wait?.signal);
          order.push("ask");
          start();
          await block;
          wait?.finish();
        }
        return { ok: true, result: name };
      },
    },
    async () => {
      order.push("drained");
    },
  );
  const request = (label: string) => ({
    name: "Panel",
    args: { label },
    modelSupportsVision: false,
  });
  const events: string[] = [];
  try {
    await f.client.register();
    const turn = f.beginTurn();
    const first = turn.executeTool(request("first"), {
      streamCallback: (e) => {
        if (e.type === "text_delta") events.push("1:" + e.text);
      },
      beginUserDecisionWait: () => {
        order.push("wait");
        return {
          signal: new AbortController().signal,
          finish: () => {
            order.push("resumed");
          },
        };
      },
    });
    await started;
    expect(
      await turn.executeTool(request("second"), {
        streamCallback: (e) => {
          if (e.type === "text_delta") events.push("2:" + e.text);
        },
      }),
    ).toMatchObject({ ok: true, result: "second" });
    resume();
    expect(await first).toMatchObject({ ok: true, result: "first" });
    expect(events).toEqual(["1:first", "2:second"]);
    expect(order).toEqual(["wait", "drained", "ask", "resumed"]);
    await turn.requestApproval({ toolName: "Read" });
    expect(order.at(-1)).toBe("drained");
  } finally {
    resume();
    f.close();
  }
});

test("disconnect aborts the actual operation and retires a registered Main reservation", async () => {
  let start!: () => void, aborted!: () => void;
  const started = new Promise<void>((r) => {
    start = r;
  });
  const observed = new Promise<void>((r) => {
    aborted = r;
  });
  const f = fixture("lost", {
    executeTool: async (_, call) => {
      start();
      await new Promise<void>((r) =>
        call.signal!.addEventListener(
          "abort",
          () => {
            aborted();
            r();
          },
          { once: true },
        ),
      );
      return { ok: true, result: "late" };
    },
  });
  try {
    await f.client.register();
    const turn = f.beginTurn();
    const pending = turn.executeTool({ name: "Panel", args: {}, modelSupportsVision: false }, {});
    await started;
    f.server.close();
    await rejects(pending, /disconnect/);
    await observed;
    expect(f.history.slice(-2)).toEqual([
      ["cancel", "lost"],
      ["release", "lost"],
    ]);
    expect(() => f.host.get("lost")).toThrow(/disconnected/);
  } finally {
    f.close();
  }
});

test("replacing a physical turn withdraws its active effects and queued requests cannot borrow the new owner", async () => {
  let calls = 0;
  let enter!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const f = fixture("epoch", {
    executeTool: async (_, control) => {
      calls++;
      enter();
      await new Promise<void>((r) =>
        control.signal!.addEventListener("abort", () => r(), { once: true }),
      );
      return { ok: true, result: "old result" };
    },
  });
  try {
    await f.client.register();
    const old = f.server.beginTurn();
    const stale = f.client.forTurn(old.id);
    const request = { name: "Panel", args: {}, modelSupportsVision: false };
    const pending = stale.executeTool(request, {});
    await entered;
    const fresh = f.beginTurn();
    await rejects(pending);
    old.finish();
    await rejects(stale.executeTool(request, {}), /turn expired/);
    await rejects(stale.requestApproval({ toolName: "Panel" }), /turn expired/);
    await rejects(stale.cancelApprovals(), /turn expired/);
    expect(await fresh.requestApproval({ toolName: "Panel" })).toMatchObject({ approved: true });
    expect(calls).toBe(1);
  } finally {
    f.close();
  }
});

test("the Host rejects external input during recovery and an old approval after trust changes", async () => {
  const f = fixture("external-guarded");
  try {
    await f.client.register();
    const turn = f.beginTurn();
    f.fence.hold("external-guarded", "owned-recovery");
    await rejects(f.client.authorizeInput("unused"), /recovery/);
    f.fence.release("external-guarded", "old-release");
    await rejects(f.client.readAuthority(), /recovery/);
    f.fence.release("external-guarded", "owned-recovery");
    await f.client.readAuthority();
    const settle = f.trust.changing("/fixture/project");
    settle();
    await rejects(turn.requestApproval({ toolName: "Panel" }), /trust changed/);
    expect(f.history.some((row) => Array.isArray(row) && row[0] === "ask")).toBe(false);
  } finally {
    f.close();
  }
});

test("trust revocation rejects an in-flight durable read and overlapping writes remain closed", async () => {
  const old = Promise.withResolvers<"trusted">();
  let reads = 0;
  const cache = new ExternalProjectTrust(async () => (++reads === 1 ? old.promise : "untrusted"));
  const session = cache.watch("/fixture/project");
  const initial = session.capture().trusted();
  const settleFirst = cache.changing("/fixture/project");
  const settleSecond = cache.changing("/fixture/project");
  old.resolve("trusted");
  await rejects(initial, /trust changed/);
  settleFirst();
  expect(await session.capture().trusted()).toBe(false);
  expect(reads).toBe(1);
  settleSecond();
  expect(await session.capture().trusted()).toBe(false);
  expect(await session.capture().trusted()).toBe(false);
  expect(reads).toBe(2);
  session.release();
});

test("native provider declarations come from the pinned Main session and presentation expires with its turn", async () => {
  const presented: string[] = [];
  const f = fixture("offer-owner", {
    nativePolicy: {
      offer: () => ({ servers: [], instructions: "native feature", gatedTools: [] }),
      presentClaude: (id, prompt) => {
        presented.push(id);
        return { toolName: prompt.toolName, onceOnly: true };
      },
      presentCodex: (id, card) => {
        presented.push(id);
        return card;
      },
    },
  });
  try {
    await f.client.readAuthority();
    expect(await f.client.nativeOffer()).toMatchObject({ instructions: "native feature" });
    await f.client.register();
    const lease = f.server.beginTurn();
    const turn = f.client.forTurn(lease.id);
    expect(await turn.presentClaude({ toolName: "pick", input: {} })).toMatchObject({
      onceOnly: true,
    });
    expect(await turn.presentCodex({ toolName: "pick", sessionId: "other" })).toMatchObject({
      sessionId: "offer-owner",
    });
    const card = await turn.presentClaude({ toolName: "pick", input: {} });
    await turn.requestApproval(card);
    expect(f.history).toContainEqual([
      "ask",
      "offer-owner",
      expect.objectContaining({ toolName: "pick", onceOnly: true }),
    ]);
    lease.finish();
    await rejects(turn.presentCodex({ toolName: "pick" }), /expired/);
    expect(presented).toEqual(["offer-owner", "offer-owner", "offer-owner"]);
  } finally {
    f.close();
  }
});

test("an approval still names the MCP server and its tool when it reaches Main", async () => {
  const f = fixture("mcp");
  try {
    await f.client.register();
    const mcp = { server: "微信", tool: "send" };
    await f.beginTurn().requestApproval({ toolName: "mcp____send_1a2b3c4d", mcp });
    expect(f.history).toContainEqual(["ask", "mcp", expect.objectContaining({ mcp })]);
  } finally {
    f.close();
  }
});

test("Host can open only one physical turn and aborting it retires its native effects", async () => {
  const f = fixture("physical");
  const controller = new AbortController();
  try {
    await rejects(f.client.openTurn(controller.signal), /not registered/);
    await f.client.register();
    const finish = await f.client.openTurn(controller.signal);
    const old = f.client.currentTurn();
    await rejects(f.client.openTurn(controller.signal), /already active/);
    expect(await old.requestApproval({ toolName: "Read" })).toMatchObject({ approved: true });
    controller.abort();
    expect(() => f.client.currentTurn()).toThrow(/no admitted/);
    await finish();
    await rejects(old.requestApproval({ toolName: "Read" }), /expired/);
    const endNext = await f.client.openTurn(new AbortController().signal);
    await finish();
    expect(await f.client.currentTurn().requestApproval({ toolName: "Read" })).toMatchObject({
      approved: true,
    });
    await endNext();
  } finally {
    f.close();
  }
});

test("overlapping admissions keep the incumbent window, physical turn and release order", async () => {
  const f = fixture("owned");
  const events: string[] = [];
  const scopes = new HostedExternalRuntimeScopes(f.host, async () => {
    events.push("drain");
  });
  const request = {
    kind: "codex" as const,
    sessionId: "owned",
    cwd: f.binding.cwd,
    mainRoot: f.binding.mainRoot,
    ownerWebContentsId: 17,
  };
  const candidate = () => {
    const pair = new MessageChannel();
    const id = crypto.randomUUID();
    const native = f.main.open(f.binding, nodePrivatePort(pair.port1), true);
    const bound = native.waitUntilBound();
    f.host.bind(id, "owned", request.mainRoot, nodePrivatePort(pair.port2));
    return { id, bound };
  };
  try {
    await f.server.waitUntilBound();
    await rejects(
      scopes.withStart("owned", { ...request, sessionId: "foreign" }, async () => {}),
      /match/,
    );
    await scopes.withStart("owned", request, async () => {
      await scopes.register("owned", request.cwd, 17);
    });
    await rejects(
      scopes.withStart("owned", request, async () => {}),
      /consumed/,
    );
    const releaseOld = await scopes.forSession("owned").port.openTurn(new AbortController().signal);
    const blocked = candidate();
    await blocked.bound;
    await rejects(
      scopes.withStart(blocked.id, request, () => scopes.register("owned", request.cwd, 17)),
      /registration/,
    );
    expect(scopes.forSession("owned").port).toBe(f.client);
    await releaseOld();
    const next = candidate();
    await next.bound;
    await scopes.withStart(next.id, request, async () => {
      await scopes.release("owned");
      await scopes.register("owned", request.cwd, 17);
    });
    expect(scopes.forSession("owned").port).toBe(f.host.get(next.id));
    await scopes.release("owned");
    expect(events).toEqual(["drain", "drain"]);
    expect(f.history.filter((entry) => Array.isArray(entry) && entry[0] === "claim")).toHaveLength(
      2,
    );
    expect(
      f.history.filter((entry) => Array.isArray(entry) && entry[0] === "release"),
    ).toHaveLength(2);
  } finally {
    f.close();
  }
});

test("a delegated worker can request a decision after its parent turn ends until the worker closes", async () => {
  let drains = 0;
  const f = fixture("owned", {}, async () => {
    drains++;
  });
  try {
    await f.client.readAuthority();
    await f.client.register();
    const finish = await f.client.openTurn(new AbortController().signal);
    const worker = await f.client.openDelegatedApprovalScope(async ({ toolName, args, signal }) =>
      f.client.approval().requestApproval({ toolName, args }, signal),
    );
    await finish();
    expect(() => f.client.currentTurn()).toThrow();
    const input = { toolName: "shell", args: { command: "fixture" }, reason: "owned worker" };
    expect(await worker.request(input)).toMatchObject({ approved: true });
    expect(drains).toBe(1);
    worker.close();
    expect(() => worker.request(input)).toThrow(/expired/);
    await rejects(
      f.client.openDelegatedApprovalScope(async () => ({ approved: true })),
      /turn/,
    );
    expect(f.history.filter((row) => Array.isArray(row) && row[0] === "ask")).toHaveLength(1);
  } finally {
    f.close();
  }
});

test("Main's run admission refusal reaches the Host before an external run claims the Session", async () => {
  let workerRunning = true;
  const a = fixture("a", {
    services: {
      readMainAuthority: () => ({ projectTrusted: false }),
      registerSession: () => {},
      releaseSession: () => {},
      assertRunAdmissible: () => {
        if (workerRunning) throw new Error("该会话正在执行上一轮任务");
      },
    },
  });
  try {
    await rejects(a.client.admitRun(), /not registered/);
    await a.client.register();
    await rejects(a.client.admitRun(), /该会话正在执行上一轮任务/);
    workerRunning = false;
    await a.client.admitRun();
  } finally {
    a.close();
  }
});

test("an interactive Main handler asks through its own Host turn, without forwarding a claimed address", async () => {
  const { createExternalMainToolDispatch, delegateExternalMainTools } =
    await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
  const { externalAskUser } =
    await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
  const { BUILTIN_TOOLS } = await import("@cjhyy/code-shell-core/extension");
  const original = BUILTIN_TOOLS.find((t) => t.definition.name === "Panel")!;
  const handler: typeof original = {
    ...original,
    executeOnInteractiveHost: async (_, ctx) => ({
      ok: true,
      result: await ctx.askUser!("choose", { header: "header", toolCallId: "untrusted" }),
    }),
  };
  const dispatch = createExternalMainToolDispatch(
    [handler],
    (owner) =>
      ({
        cwd: "/fixture",
        sessionId: "session",
        askUser: owner ?? (async () => "unrecorded"),
      }) as never,
    () => () => true,
  );
  const f = fixture("main-question", { executeTool: dispatch });
  try {
    await f.client.register();
    const signal = new AbortController();
    const finish = await f.client.openTurn(signal.signal);
    const events: import("@cjhyy/code-shell-core").StreamEvent[] = [];
    const prompts: unknown[] = [];
    const askUser = externalAskUser(
      "session",
      async (_id, card) => {
        prompts.push(card.args);
        return { approved: true, answer: "confirmed" };
      },
      () => ({
        origin: { runId: "owner", generation: 1 },
        signal: signal.signal,
        current: () => !signal.signal.aborted,
      }),
      (event) => {
        events.push(event);
        return event.type === "tool_use_start" ? signal.signal : true;
      },
    );
    const [tool] = delegateExternalMainTools([handler], (request, call) =>
      f.client.currentTurn().executeTool(request, call),
    );
    const result = await tool!.execute({}, { askUser } as never);
    expect(result).toMatchObject({ ok: true, result: "confirmed" });
    const [start, end] = events;
    if (start?.type !== "tool_use_start") throw Error("No question");
    expect(start.toolCall.id).not.toBe("untrusted");
    expect(prompts).toEqual([
      { question: "choose", header: "header", toolCallId: start.toolCall.id },
    ]);
    expect(end).toMatchObject({
      runId: "owner",
      result: { id: start.toolCall.id, question: { status: "answered", answer: "confirmed" } },
    });
    await finish();
  } finally {
    f.close();
  }
});

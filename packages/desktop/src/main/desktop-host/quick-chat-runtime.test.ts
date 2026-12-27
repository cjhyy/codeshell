import { test, expect } from "bun:test";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { historyPorts, hello, result } from "./session-history-ports.fixture.js";
import { SessionCreation } from "./session-creation.js";
import { quickChatStorage } from "../../host/composition/quick-chat-storage.js";
import { sessionFileOperations } from "../../host/composition/session-files.js";
import { HostApprovalState } from "./approval-state.js";
import { ingressMethods } from "./ingress-methods.js";
import { workbenchAttachments } from "./quick-chat-attachments.js";
import { desktopQuickChats } from "./quick-chat-runtime.js";
import type { QuickChatWorker } from "./quick-chat-runtime.js";
import type { BusinessGrant } from "../../host/composition/business-calls.js";

const { fixture, storage, cleanup, connect } = historyPorts();
const open = "session-v2/sessions/openQuickChat";
const submit = "session-v2/sessions/submitInput";
const dispose = "sessions/deleteFiles";
const grant = (): BusinessGrant => ({
  requestId: randomUUID(),
  permit: new Int32Array(new SharedArrayBuffer(4)),
  signal: new AbortController().signal,
  assertCurrent() {},
});

async function setup(draft = false) {
  const f = await fixture();
  const parentId = draft ? "s-test-" + randomUUID() : f.scope.sessionId;
  const { db } = storage();
  const root = f.manager.getStorageDir();
  const state = { model: "first", trusted: true, approvals: undefined as HostApprovalState | undefined };
  const calls: string[] = [];
  const runs: unknown[] = [];
  const worker: QuickChatWorker = {
    async quickChatsReady() {},
    async cancelQuickChat(id, turn) {
      calls.push("stop:" + id);
      return { stopped: turn === "run" };
    },
    async disposeQuickChat(id) {
      calls.push("dispose:" + id);
      await files[dispose]({ sessionId: id }, grant());
    },
    async rendererCommand(request, current, check, _sent, progress) {
      const { sessionId, sessionInputToken, clientMessageId } = request.params;
      if (!progress?.quickChat) throw Error("missing parent binding");
      current();
      await progress.quickChat.assertCurrent();
      check?.();
      runs.push({ params: request.params, settings: progress.quickChat.admission });
      progress.handedOff();
      appendFileSync(
        join(root, String(sessionId), "transcript.jsonl"),
        JSON.stringify({
          id: "run-" + clientMessageId,
          type: "message",
          timestamp: Date.now(),
          data: { role: "user", content: "text", clientMessageId, sessionInputToken },
        }) + "\n",
      );
      progress.accepted();
    },
  };
  const storageOwner = Promise.resolve(db);
  const bind = () => desktopQuickChats({
    onDesktopViewsGone: (id) => state.approvals?.declineUnattendedQuickChat(id),
    storage: storageOwner,
    root,
    worker: () => worker,
    snapshotUrl: new URL("./quick-chat-snapshot-worker.ts", import.meta.url),
    creation: new SessionCreation(
      (input) => db.request("session-v2/commitCreation", input),
      f.manager,
    ),
    admissions: {
      async admit(request) {
        expect(request.sessionId).toBe(parentId);
        if (!draft) expect(request.requested).toEqual({});
        return {
          admission: {
            model: (request.requested.model as string | undefined) ?? state.model,
            permissionMode: request.requested.permission === "plan" ? "plan" : "default",
            planMode: false,
            modelExplicit: true,
            registration: "parent",
            settingsRevision: state.model,
          },
        };
      },
      async assertCurrent(request, checked) {
        if (
          request.sessionId !== parentId ||
          !state.trusted ||
          checked.settingsRevision !== state.model
        )
          throw Error("parent changed");
      },
    },
  });
  const quickChat = bind();
  const files = sessionFileOperations(
    storageOwner,
    async () => {},
    undefined,
    undefined,
    quickChat.service,
  );
  const { desktop, server, methods, phone, mobile } = f.endpoints(
    {
      ...f.adapter,
      prepareDesktopDraft: (...args) => db.request("session-v2/prepareDesktopDraft", args),
      stageDraftSettings: (...args) => db.request("session-v2/stageDraftSettings", args),
      quickChat,
      inputReservation: (...args) => db.request("session-v2/inputReservation", args),
      inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
      rejectInput: (...args) => db.request("session-v2/rejectInput", args),
    },
    true,
    true,
    async () => {
      throw Error("ordinary path");
    },
  );
  result(await desktop("initialize", hello));
  const start = async () => {
    const view = sessionV3[open].result.parse(result(await desktop(open, f.scope)));
    if (view.kind !== "open") throw Error("missing native view");
    const sessionId = view.childSessionId;
    cleanup.push(() => rmSync(join(root, sessionId), { recursive: true, force: true }));
    const target = { kind: "quickChat", ref: view.ref };
    const send = (inputId: string) =>
      desktop(submit, {
        ...f.scope,
        sessionId,
        operationId: inputId,
        inputId,
        channel: "session",
        input: { text: "hi", target },
      });
    return { sessionId, send, target, view };
  };
  return { f, parentId, state, calls, runs, desktop, start, files, root, server, methods, phone, mobile, bind, quickChat };
}

test("the settings of a quick chat are asked from its main chat while somebody has it open", async () => {
  const { f, parentId, desktop, start, quickChat } = await setup();
  const { sessionId, view } = await start();
  expect(await quickChat.settingsRequest(sessionId)).toEqual({
    sessionId: parentId, version: 3, requested: {},
  });
  expect(await quickChat.settingsRequest(parentId)).toBeUndefined();
  const { ref, viewId } = view;
  result(await desktop("session-v2/sessions/closeQuickChat", { ...f.scope, ref, viewId }));
  expect(await quickChat.settingsRequest(sessionId)).toBeUndefined();
});

test("a replacement Host retires interrupted children once and keeps published views reattachable", async () => {
  const { f, calls, bind, start, root } = await setup();
  const store = quickChatStorage(Promise.resolve(storage().db));
  const access = {
    ...f.scope, rootId: f.rootId, cwd: f.main, identity: "fixture", principal: "desktop",
  };
  const parent = await store.inspect(access);
  if (!parent) throw Error("missing parent");
  const reserve = async () => {
    const child = await store.begin(access, parent.incarnation);
    if (child?.kind !== "create") throw Error("missing reservation");
    return child;
  };
  // Crash before deleting a retired child, then after reserving its replacement.
  const closing = await reserve();
  await store.retire(closing.ref);
  const abandoned = await reserve();
  const openView = await start();
  for (const child of [closing, abandoned]) {
    expect(calls.filter((call) => call === "dispose:" + child.sessionId)).toHaveLength(1);
    expect(await store.retire(child.ref)).toBeNull();
  }
  // Lose the Host, keeping the same SQLite database and the published fork.
  const replacement = bind().service;
  const client = { ...access, connection: new AbortController().signal };
  const [first, second] = await Promise.all([
    replacement.open(client, openView.view.ref), replacement.open(client),
  ]);
  for (const view of [first, second])
    expect(view).toMatchObject({ kind: "open", ref: openView.view.ref, sessionId: openView.sessionId });
  expect(calls).not.toContain("dispose:" + openView.sessionId);
  expect(existsSync(join(root, openView.sessionId, "state.json"))).toBe(true);
});

test("Quick Chat follows only the proven draft's current choices and refuses external models", async () => {
  const { f, desktop, parentId, runs, root, quickChat } = await setup(true);
  const prepare = "session-v2/sessions/prepareDraft";
  const scope = { ...f.scope, sessionId: parentId };
  const proof = sessionV3[prepare].result.parse(result(await desktop(prepare, scope)));
  const choices = (model: string, permission = "plan", draftId = proof.draftId) =>
    desktop(prepare, { ...scope, draftId, settings: { model, permission } });
  expect(await choices("native", "plan", "stale")).toMatchObject({ error: { code: -32025 } });
  expect(await choices("native", "invalid")).toHaveProperty("error");
  expect(result(await choices("codex/test"))).toEqual(proof);
  expect(result(await desktop(open, proof))).toEqual({ kind: "unsupported", operation: "quickChat" });
  expect(runs).toHaveLength(0);
  expect(result(await choices("custom-native"))).toEqual(proof);
  const view = sessionV3[open].result.parse(result(await desktop(open, proof)));
  if (view.kind !== "open") throw Error("missing draft view");
  const sessionId = view.childSessionId;
  cleanup.push(() => rmSync(join(root, sessionId), { recursive: true, force: true }));
  for (const model of ["custom-native", "codex/test", "another-native"]) {
    if (runs.length) expect(result(await choices(model))).toEqual(proof);
    const inputId = model.replace("/", "-");
    const reply = await desktop(submit, {
      ...scope, sessionId, operationId: inputId, inputId, channel: "session",
      input: { text: "question", target: { kind: "quickChat", ref: view.ref } },
    });
    if (model === "codex/test") {
      expect(reply).toMatchObject({ error: { code: -32024 } });
      expect(result(await desktop(open, proof))).toMatchObject({ kind: "unsupported" });
      // A model change can block the next input, never output or control of
      // a turn that already went to the native worker.
      expect(await desktop("session-v2/sessions/open", { hostId: scope.hostId, sessionId }))
        .toHaveProperty("result");
      expect(await desktop("session-v2/sessions/getInputReceipt", {
        ...scope, sessionId, inputId: "custom-native", operationId: "custom-native",
      })).toMatchObject({ result: { status: "accepted" } });
      const stop = (ref: string) => desktop("session-v2/sessions/stop", {
        ...scope, sessionId, expectedRunId: "run", target: { kind: "quickChat", ref },
      });
      expect(await stop("wrong")).toHaveProperty("error");
      expect(await stop(view.ref)).toEqual({ result: { stopped: true } });
      expect(runs).toHaveLength(1);
      continue;
    }
    expect(result(reply)).toMatchObject({ receipt: { status: "accepted" } });
    expect(runs.at(-1)).toMatchObject({ settings: { model, permissionMode: "plan" } });
    expect(await quickChat.settingsRequest(sessionId)).toMatchObject({
      sessionId: parentId, requested: { model, permission: "plan" }, created: { mainRoot: f.main },
    });
  }
  expect(runs).toHaveLength(2);
  expect(existsSync(join(root, parentId))).toBe(false);
});

test("switching away from a supported model preserves the private output subscription", async () => {
  const { f, start, server, state, root, methods } = await setup();
  const { sessionId, view } = await start();
  const frames: { method: string; params: { subscriptionId?: string } }[] = [];
  const update = Promise.withResolvers<string>();
  const peer = connect(server, 2, frames, (port) => {
    port.addEventListener("message", ({ data }) => {
      if (data.method === "host/streamResync" || data.method === "session-v2/session/unsubscribed")
        update.resolve(data.method);
      if (data.method === "session-v2/item/completed" && data.params.item.type === "agentMessage")
        update.resolve(data.params.item.text.text);
    });
  });
  result(await peer("initialize", hello));
  result(await peer(open, { ...f.scope, ref: view.ref }));
  const runId = "private-turn";
  f.manager.startSessionRun(f.manager.readSessionState(sessionId)!, runId);
  const journal = new SessionOutputJournal(root, sessionId, runId);
  journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
  journal.append({
    type: "session_user_message", sessionId, runId, clientMessageId: "earlier", text: "question",
  });
  const address = { hostId: f.scope.hostId, sessionId };
  const read = "session-v2/sessions/open";
  const { incarnation, watermark } = sessionV3[read].result.parse(result(await peer(read, address)));
  const sub = "session-v2/sessions/subscribe";
  const request = { ...address, incarnation, since: watermark };
  const { subscriptionId } = sessionV3[sub].result.parse(result(await peer(sub, request)));
  result(await peer("session-v2/sessions/changes", request));
  expect(frames.at(-1)).toMatchObject({ method: "session-v2/synchronized", params: { subscriptionId } });

  state.model = "codex/test";
  expect(result(await peer(open, f.scope))).toMatchObject({ kind: "unsupported" });
  const event = { type: "turn_complete", runId, reason: "completed", text: "still live" } as const;
  const outputCursor = journal.append(event);
  methods.liveSource!.publish(sessionId, { ...event, outputCursor });
  expect(await update.promise).toBe(event.text);
  expect(frames).toContainEqual(expect.objectContaining({
    method: "session-v2/item/completed", params: expect.objectContaining({ subscriptionId }),
  }));
});

test("a paired viewer joins the desktop child without borrowing a window or another socket", async () => {
  const { f, calls, runs, start, desktop, mobile, phone } = await setup();
  const { sessionId, target, view } = await start();
  const { hostId } = f.scope;
  const connectPhone = () => {
    const lifetime = new AbortController();
    const authority = {
      ...phone(),
      version: 3 as const,
      connection: lifetime.signal,
      historyVisible: async (id: string) => id === f.scope.sessionId,
      writable: (id: string) => id === f.scope.sessionId,
    };
    return { lifetime, authority };
  };
  const { lifetime, authority } = connectPhone();
  const other = connectPhone().authority;
  const key = { ...f.scope, sessionId, operationId: "phone", inputId: "phone" };
  const input = { ...key, channel: "session", input: { text: "from phone", target } };
  const stop = "session-v2/sessions/stop";
  const cancel = { ...f.scope, sessionId, target, expectedRunId: "run" };
  const receipt = "session-v2/sessions/getInputReceipt";
  const read = "session-v2/sessions/open";
  const address = { hostId, sessionId };
  expect(
    await mobile("session-v2/sessions/inputCapabilities", { hostId }, authority),
  ).toMatchObject({ result: { quickChat: true, drafts: false } });
  expect(await mobile(open, f.scope, { ...authority, writable: () => false })).toHaveProperty(
    "error",
  );
  expect(await mobile(open, { ...f.scope, draftId: "forged" }, authority)).toHaveProperty("error");
  const joined = sessionV3[open].result.parse(result(await mobile(open, f.scope, authority)));
  if (joined.kind !== "open") throw Error("missing phone view");
  expect(joined.childSessionId).toBe(sessionId);
  expect(joined.ref).toBe(view.ref);
  expect(joined.viewId).not.toBe(view.viewId);
  expect(await mobile(read, address, authority)).toHaveProperty("result");
  expect(
    await mobile(
      submit,
      { ...input, input: { ...input.input, attachments: [{ path: "/private" }] } },
      authority,
    ),
  ).toHaveProperty("error");
  expect(await mobile(submit, input, authority)).toMatchObject({
    result: { receipt: { status: "accepted" } },
  });
  expect(await mobile(submit, input, authority)).toMatchObject({
    result: { receipt: { status: "accepted" } },
  });
  expect(await mobile(receipt, key, authority)).toMatchObject({ result: { status: "accepted" } });
  expect(await mobile(stop, cancel, authority)).toEqual({ result: { stopped: true } });
  lifetime.abort();
  for (const viewer of [other, authority]) {
    for (const [method, params] of [
      [submit, input],
      [receipt, key],
      [stop, cancel],
      [read, address],
    ] as const)
      expect(await mobile(method, params, viewer)).toHaveProperty("error");
  }
  expect(runs).toHaveLength(1);
  expect(calls).toEqual(["stop:" + sessionId]);
  const restored = sessionV3[open].result.parse(
    result(await mobile(open, { ...f.scope, ref: view.ref }, other)),
  );
  if (restored.kind !== "open") throw Error("missing restored view");
  const close = "session-v2/sessions/closeQuickChat";
  result(await desktop(close, { ...f.scope, ref: view.ref, viewId: view.viewId }));
  expect(calls).toHaveLength(1);
  result(await mobile(close, { ...f.scope, ref: view.ref, viewId: restored.viewId }, other));
  expect(calls.at(-1)).toBe("dispose:" + sessionId);
});

test("each child run gets current parent choices, and parent deletion seals the view first", async () => {
  const { f, state, calls, runs, start, files, root } = await setup();
  const { sessionId, send } = await start();
  for (const model of ["first", "second"]) {
    state.model = model;
    expect(result(await send(model))).toMatchObject({ receipt: { status: "accepted" } });
    expect(runs.at(-1)).toMatchObject({
      params: {
        task: "hi",
        sessionId,
        requireExisting: true,
        requireUnarchived: true,
        behaviorMode: "quickChatRestricted",
      },
      settings: { model, permissionMode: "default" },
    });
  }
  state.trusted = false;
  expect(result(await send("revoked"))).toMatchObject({ receipt: { status: "rejected" } });
  expect(runs).toHaveLength(2);
  state.trusted = true;
  await files[dispose]({ sessionId: f.scope.sessionId }, grant());
  expect(calls).toEqual(["stop:" + sessionId, "dispose:" + sessionId]);
  expect(existsSync(join(root, sessionId))).toBe(false);
  expect(existsSync(join(root, f.scope.sessionId))).toBe(false);
  expect(await send("late")).toHaveProperty("error");
});

test("a private child accepts decisions only while this document holds its view", async () => {
  const { desktop, methods, server, f, start, state } = await setup();
  const { sessionId, view } = await start();
  const peer = connect(server, 2);
  result(await peer("initialize", hello));
  const dispatched: string[] = [];
  const commands = ingressMethods(
    async (request, current, check) => {
      current();
      check();
      dispatched.push(request.method);
      return request.quickChat;
    },
    async () => "hidden",
    undefined,
    undefined,
    methods.commands,
    methods,
  );
  async function answer(webContentsId: number, method = "agent/approve") {
    const guard = server.captureOperation(
      { webContentsId, frameToken: "fixture", frameGeneration: 1, windowKind: "workbench" },
      sessionId,
    );
    try {
      return await commands.get(method)!.run(guard, {
        sessionId,
        requestId: "r",
        decision: { approved: true },
        quickChat: true,
      });
    } finally {
      guard.release?.();
    }
  }
  state.model = "codex/test";
  expect(result(await desktop(open, f.scope))).toMatchObject({ kind: "unsupported" });
  await expect(answer(2)).rejects.toThrow();
  await expect(answer(1, "agent/steer")).rejects.toThrow();
  expect(await answer(1)).toBe(true);
  expect(await answer(1, "agent/approvalKeepWaiting")).toBe(true);
  result(
    await desktop("session-v2/sessions/closeQuickChat", {
      ...f.scope,
      viewId: view.viewId,
      ref: view.ref,
    }),
  );
  await expect(answer(1)).rejects.toThrow();
  expect(dispatched).toEqual(["agent/approve", "agent/approvalKeepWaiting"]);
});

test("phone-only approvals are declined on the original route unless viewed or retired", async () => {
  const { f, root, server, methods, phone, mobile, desktop, state } = await setup();
  result(await desktop("initialize", { protocolVersions: ["2.0"] }));
  const viewer = {
    ...phone(),
    version: 3 as const,
    connection: new AbortController().signal,
    historyVisible: async (id: string) => id === f.scope.sessionId,
    writable: (id: string) => id === f.scope.sessionId,
  };
  const joined = sessionV3[open].result.parse(result(await mobile(open, f.scope, viewer)));
  if (joined.kind !== "open") throw Error("missing mobile view");
  const sessionId = joined.childSessionId;
  cleanup.push(() => rmSync(join(root, sessionId), { recursive: true, force: true }));
  const declined: unknown[] = [];
  let published: Promise<void> | undefined;
  const approvals = new HostApprovalState(() => false, Date.now, undefined, {
    views: () => methods,
    publish: (...args) => {
      published = server.notifyQuickChatApproval(...args);
    },
    decline: (route) => declined.push(route),
  });
  state.approvals = approvals;
  const request = (requestId: string) => {
    const params = {
      sessionId, requestId, connectionId: "route", generation: 7,
      request: { toolName: "Read" }, expiresAt: Date.now() + 60000,
    };
    const message = { jsonrpc: "2.0", method: "agent/approvalRequest", params };
    approvals.observe({ message, line: JSON.stringify(message) });
    return published;
  };
  await request("alone");
  expect(declined).toMatchObject([{ sessionId, requestId: "alone", connectionId: "route", generation: 7 }]);
  const stale = request("stale");
  approvals.reset(8);
  await stale;
  expect(declined).toHaveLength(1);
  const view = sessionV3[open].result.parse(result(await desktop(open, f.scope)));
  if (view.kind !== "open") throw Error("missing desktop view");
  expect(view.childSessionId).toBe(sessionId);
  const second = sessionV3[open].result.parse(result(await desktop(open, f.scope)));
  if (second.kind !== "open") throw Error("missing second view");
  await request("shared");
  expect(declined).toHaveLength(1);
  result(await desktop("session-v2/sessions/closeQuickChat", {
    ...f.scope, viewId: view.viewId, ref: view.ref,
  }));
  expect(declined).toHaveLength(1);
  // Only the phone remains. The prompt already delivered to the desktop
  // must be answered exactly once, with its original worker route.
  result(await desktop("session-v2/sessions/closeQuickChat", {
    ...f.scope, viewId: second.viewId, ref: second.ref,
  }));
  expect(declined).toHaveLength(2);
  expect(declined[1]).toMatchObject({ sessionId, requestId: "shared", connectionId: "route", generation: 7 });
  await request("alone-again");
  expect(declined).toHaveLength(3);
  expect(declined[2]).toMatchObject({ sessionId, requestId: "alone-again" });
});

test("private approval notifications and recovery stay on viewing ports", async () => {
  const { server, methods, f, start } = await setup();
  const { sessionId } = await start();
  const notices: unknown[] = [];
  const otherNotices: unknown[] = [];
  const peer = connect(server, 2, notices);
  const other = connect(server, 3, otherNotices);
  for (const port of [peer, other]) result(await port("initialize", { protocolVersions: ["2.0"] }));
  result(await peer("initialize", hello));
  result(await other("initialize", hello));
  const view = sessionV3[open].result.parse(result(await peer(open, f.scope)));
  if (view.kind !== "open") throw Error("missing view");
  expect(view.childSessionId).toBe(sessionId);
  let published: Promise<void> | undefined;
  const approvals = new HostApprovalState(() => false, Date.now, undefined, {
    views: () => methods,
    publish: (...args) => {
      published = server.notifyQuickChatApproval(...args);
    },
    decline: () => { throw Error("viewing window can approve"); },
  });
  const snapshot = async (webContentsId: number) => {
    const guard = server.captureOperation(
      { webContentsId, frameToken: "fixture", frameGeneration: 1, windowKind: "workbench" },
      sessionId,
    );
    try {
      return await approvals.method.run(guard, {});
    } finally {
      guard.release?.();
    }
  };
  const params = {
    sessionId,
    requestId: "q",
    request: { toolName: "Read" },
    expiresAt: Date.now() + 60000,
  };
  const message = { jsonrpc: "2.0", method: "agent/approvalRequest", params };
  approvals.observe({ message, line: JSON.stringify(message) });
  await published;
  // Round trips on the same ports put delivery ahead of our assertions.
  await peer("links/listLocalProviders", {});
  await other("links/listLocalProviders", {});
  expect(notices).toContainEqual(message);
  expect(otherNotices).not.toContainEqual(message);
  expect(await snapshot(2)).toMatchObject({ pending: [{ sessionId, requestId: "q" }] });
  expect(await snapshot(3)).toMatchObject({ pending: [] });
  expect(approvals.native["approvals/replay"]({ scope: "mimi" })).toEqual([]);
  result(
    await peer("session-v2/sessions/closeQuickChat", {
      ...f.scope,
      viewId: view.viewId,
      ref: view.ref,
    }),
  );
  expect(await snapshot(2)).toMatchObject({ pending: [] });
  expect(await snapshot(1)).toMatchObject({ pending: [{ sessionId }] });
  f.manager.saveStateOrUpdateFields(f.state, { archivedAt: Date.now() });
  expect(await snapshot(1)).toMatchObject({ pending: [] });
  const resolved = {
    jsonrpc: "2.0",
    method: "agent/approvalResolved",
    params: { sessionId, requestId: "q" },
  };
  approvals.observe({ message: resolved, line: JSON.stringify(resolved) });
  await published;
  await peer("links/listLocalProviders", {});
  expect(notices).not.toContainEqual(resolved);
});

test("only the viewing document may stage an image and closing removes its private directory", async () => {
  const { f, start, desktop, methods, server } = await setup();
  const { sessionId, view } = await start();
  const routes = workbenchAttachments(() => server, methods);
  const cwd = f.main;
  const caller = {
    webContentsId: 1,
    frameToken: "fixture",
    frameGeneration: 1,
    windowKind: "workbench",
  } as const;
  const stage = routes["attachments/stage"];
  const image = {
    cwd,
    sessionId,
    origin: "paste" as const,
    dataUrl:
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  await expect(stage(image, grant())).rejects.toThrow();
  await expect(
    stage({ ...image, caller: { ...caller, frameGeneration: 2 } }, grant()),
  ).rejects.toThrow();
  const peer = connect(server, 2);
  result(await peer("initialize", hello));
  const other = { ...caller, webContentsId: 2 };
  await expect(stage({ ...image, caller: other }, grant())).rejects.toThrow();
  await expect(
    stage({ ...image, caller, cwd: join(f.base, "worktree") }, grant()),
  ).rejects.toThrow();
  const dir = join(cwd, ".code-shell", "attachments", sessionId);
  expect(existsSync(dir)).toBe(false);
  const item = await stage({ ...image, caller }, grant());
  expect(existsSync(dir)).toBe(true);
  const mark = routes["attachments/markSent"];
  await expect(
    mark({ cwd, caller: other, sessionId, attachments: [item] }, grant()),
  ).rejects.toThrow();
  await mark({ cwd, caller, sessionId, attachments: [item] }, grant());
  expect(await routes["attachments/inspect"]({ cwd }, grant())).toEqual([]);
  await expect(routes["attachments/inspect"]({ cwd, sessionId }, grant())).rejects.toThrow();
  await expect(routes["attachments/cleanup"]({ cwd, sessionId }, grant())).rejects.toThrow();
  expect(existsSync(item.absPath)).toBe(true);
  expect(await routes["images/read"]({ cwd, path: item.absPath }, grant())).toBeNull();
  expect(
    await routes["images/read"]({ cwd, path: item.absPath, sessionId: f.scope.sessionId }, grant()),
  ).toBeNull();
  result(
    await desktop("session-v2/sessions/closeQuickChat", {
      ...f.scope,
      viewId: view.viewId,
      ref: view.ref,
    }),
  );
  expect(existsSync(dir)).toBe(false);
  await expect(stage({ ...image, caller }, grant())).rejects.toThrow();
  expect(existsSync(dir)).toBe(false);
});

test("an external parent returns unsupported before creating a child or switching runtime", async () => {
  const { desktop, f, state, calls, runs } = await setup();
  state.model = "codex/gpt-5";
  expect(result(await desktop(open, f.scope))).toEqual({
    kind: "unsupported",
    operation: "quickChat",
  });
  expect(calls).toEqual([]);
  expect(runs).toEqual([]);
});

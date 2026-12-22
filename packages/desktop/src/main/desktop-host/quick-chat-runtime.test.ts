import { test, expect } from "bun:test";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { historyPorts, hello, result } from "./session-history-ports.fixture.js";
import { SessionCreation } from "./session-creation.js";
import { sessionFileOperations } from "../../host/composition/session-files.js";
import { desktopQuickChats } from "./quick-chat-runtime.js";
import type { QuickChatWorker } from "./quick-chat-runtime.js";
import type { BusinessGrant } from "../../host/composition/business-calls.js";

const { fixture, storage, cleanup } = historyPorts();
const open = "session-v2/sessions/openQuickChat";
const submit = "session-v2/sessions/submitInput";
const dispose = "sessions/deleteFiles";
const grant = (): BusinessGrant => ({
  requestId: randomUUID(),
  permit: new Int32Array(new SharedArrayBuffer(4)),
  signal: new AbortController().signal,
  assertCurrent() {},
});

async function setup() {
  const f = await fixture();
  const { db } = storage();
  const root = f.manager.getStorageDir();
  const state = { model: "first", trusted: true };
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
  const quickChat = desktopQuickChats({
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
        expect(request.sessionId).toBe(f.scope.sessionId);
        expect(request.requested).toEqual({});
        return {
          admission: {
            model: state.model,
            permissionMode: "default",
            planMode: false,
            modelExplicit: true,
            registration: "parent",
            settingsRevision: state.model,
          },
        };
      },
      async assertCurrent(request, checked) {
        if (
          request.sessionId !== f.scope.sessionId ||
          !state.trusted ||
          checked.settingsRevision !== state.model
        )
          throw Error("parent changed");
      },
    },
  });
  const files = sessionFileOperations(
    storageOwner,
    async () => {},
    undefined,
    undefined,
    quickChat.service,
  );
  const { desktop } = f.endpoints(
    {
      ...f.adapter,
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
    return { sessionId, send, target };
  };
  return { f, state, calls, runs, desktop, start, files, root };
}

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

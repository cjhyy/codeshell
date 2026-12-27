import { expect, test } from "bun:test";
import {
  sessionHostInitialize,
  sessionHistoryReadMethods,
} from "@cjhyy/code-shell-core/session-v2";
import { RevokedSessions, SessionClient } from "@cjhyy/code-shell-session-client";
import { DesktopSessionPort, SessionInputScopes } from "./session-port.js";
import { memorySessionInputAttempts } from "./session-input-attempts.js";

const hostId = "host";
const parent = { projectId: "project", sessionId: "parent" };
const child = "qchat-child";
const target = { kind: "quickChat" as const, ref: "opaque" };
const stop = "session-v2/sessions/stop";
const open = "session-v2/sessions/openQuickChat";
const close = "session-v2/sessions/closeQuickChat";
const submit = "session-v2/sessions/submitInput";
const pending = { operationId: "input", inputId: "input", text: "hello" };
const key = {
  hostId,
  projectId: parent.projectId,
  sessionId: child,
  operationId: "input",
  inputId: "input",
};

async function setup() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.params);
  const disk = memorySessionInputAttempts();
  const flags = { supported: true, refuse: false, unsupportedAt: "" };
  const port = new DesktopSessionPort(
    1,
    async (method, params, check) => {
      check();
      calls.push({ method, params });
      if (flags.unsupportedAt === method) throw Object.assign(Error("unsupported"), { code: -32024 });
      switch (method) {
        case "initialize":
          return sessionHostInitialize(
            3,
            hostId,
            {
              inputReceipts: true,
              ordinaryInput: true,
            },
            sessionHistoryReadMethods,
          );
        case "session-v2/sessions/inputCapabilities":
          return { hostId, drafts: true, goals: true, quickChat: flags.supported };
        case "session-v2/sessions/prepareDraft":
          return { hostId, projectId: params.projectId, sessionId: params.sessionId, draftId: "proof" };
        case "session-v2/sessions/discardDraft":
          if (flags.refuse) throw Object.assign(Error("first input in flight"), { code: -32010 });
          return { discarded: true };
        case open:
          if (flags.refuse) throw Object.assign(Error("expired"), { code: -32010 });
          return {
            hostId,
            sessionId: params.sessionId,
            projectId: params.projectId,
            kind: "open",
            childSessionId: child,
            ref: target.ref,
            viewId: "view-" + sent(open).length,
          };
        case "session-v2/sessions/getInputReceipt":
          return { ...key, status: "missing" };
        case submit:
          return { receipt: { ...key, status: "accepted", turnId: "turn" } };
        case stop:
          return { stopped: true };
        case close:
          return { closed: true };
        default:
          throw Error(method);
      }
    },
    disk,
    new SessionInputScopes(),
    new RevokedSessions(),
  );
  const client = new SessionClient({ profile: "desktop", clock: { schedule: () => () => {} } });
  await client.connect({ request: (m, p) => port.run(m, p), listen: () => () => {} }, "window");
  return { port, client, sent, flags };
}

test("a view grant stays on the port that opened it, including a draft before its first run", async () => {
  const { port, client, sent } = await setup();
  const sessionId = port.createDraftId(parent.projectId);
  const view = await client.openQuickChat({ ...parent, sessionId });
  if (view.kind !== "open") throw Error("missing Quick Chat view");
  expect(sent(open)).toEqual([{ hostId, ...parent, sessionId, draftId: "proof" }]);
  const other = await setup();
  const command = { ...key, channel: "session" as const, input: { target, text: "hello" } };
  await expect(other.port.run(submit, command)).rejects.toThrow();
  expect(other.sent(submit)).toHaveLength(0);
  await expect(
    port.run(submit, {
      ...command,
      input: { ...command.input, target: { ...target, ref: "bad" } },
    }),
  ).rejects.toThrow();
  expect((await view.submit(pending)).receipt.status).toBe("accepted");
  expect(sent(submit)).toEqual([command]);
  expect(await view.stop("turn")).toEqual({ stopped: true });
  expect(sent(stop)).toEqual([
    { hostId, projectId: parent.projectId, sessionId: child, expectedRunId: "turn", target },
  ]);
  await view.close();
  expect(sent(close)).toEqual([
    { hostId, ...parent, sessionId, ref: target.ref, viewId: "view-1" },
  ]);
  await expect(port.run(submit, command)).rejects.toThrow();
  expect(sent(submit)).toHaveLength(1);
  expect(sent("session-v2/sessions/inputCapabilities")).toHaveLength(1);
});

test("a draft synchronizes the parent's current choices before opening and each quick input", async () => {
  const { port, client, sent } = await setup();
  const sessionId = port.createDraftId(parent.projectId);
  const prepare = "session-v2/sessions/prepareDraft";
  const scope = { ...parent, sessionId };
  let model = "first";
  const view = await client.openQuickChat({
    ...scope,
    draftSettings: () => ({ model, permission: "plan" }),
  });
  if (view.kind !== "open") throw Error("missing Quick Chat view");
  expect(sent(prepare).at(-1)).toEqual({
    ...scope, hostId, draftId: "proof", settings: { model, permission: "plan" },
  });
  model = "second";
  await view.submit(pending);
  expect(sent(prepare).at(-1)).toEqual({
    ...scope, hostId, draftId: "proof", settings: { model, permission: "plan" },
  });
  expect(sent(submit)[0]?.input).toEqual({ text: "hello", target });
  await view.close();
});

for (const method of ["session-v2/sessions/getInputReceipt", submit]) {
  test(`unsupported at ${method} retains the view and releases the unsent claim`, async () => {
    const { client, flags, sent } = await setup();
    const view = await client.openQuickChat(parent);
    if (view.kind !== "open") throw Error("missing view");
    flags.unsupportedAt = method;
    await expect(view.submit(pending)).rejects.toMatchObject({ code: -32024, delivery: "not_sent" });
    expect(view.connected()).toBe(true);
    expect(client.localInputs(child, parent.projectId)).toEqual([]);
    expect(sent(submit)).toHaveLength(method === submit ? 1 : 0);
    flags.unsupportedAt = "";
    expect((await view.submit(pending)).receipt.status).toBe("accepted");
    await view.close();
    expect(sent(close)).toHaveLength(1);
  });
}

test("discard uses the issued proof, keeps refused drafts and revokes their views on success", async () => {
  const { port, sent, client, flags } = await setup();
  const method = "session-v2/sessions/discardDraft";
  const local = port.createDraftId(parent.projectId);
  await port.discardDraft(local);
  expect(sent(method)).toEqual([]);
  await expect(port.workDraft(local, parent.projectId)).rejects.toThrow();
  await expect(port.discardDraft(parent.sessionId)).rejects.toThrow();
  const sessionId = port.createDraftId(parent.projectId);
  const view = await client.openQuickChat({ ...parent, sessionId });
  if (view.kind !== "open") throw Error("missing Quick Chat");
  flags.refuse = true;
  await expect(port.discardDraft(sessionId)).rejects.toThrow();
  expect(await port.workDraft(sessionId, parent.projectId)).toMatchObject({ draftId: "proof" });
  flags.refuse = false;
  await port.discardDraft(sessionId);
  expect(sent(method)).toEqual(Array(2).fill({
    ...parent, hostId, sessionId, draftId: "proof",
  }));
  await expect(view.submit(pending)).rejects.toThrow();
  expect(sent(submit)).toEqual([]);
});

test("unsupported and expired Quick Chats never invalidate or send to the parent", async () => {
  const old = await setup();
  old.flags.supported = false;
  expect(await old.client.openQuickChat(parent)).toEqual({
    kind: "unsupported",
    operation: "quickChat",
  });
  expect(old.sent(open)).toHaveLength(0);
  const { port, flags, sent } = await setup();
  flags.refuse = true;
  await expect(port.run(open, { ...parent, hostId, ref: "expired" })).rejects.toThrow();
  flags.refuse = false;
  expect(await port.run(open, { ...parent, hostId })).toMatchObject({ kind: "open" });
  expect(sent(submit)).toHaveLength(0);
});

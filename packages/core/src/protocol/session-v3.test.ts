import { expect, test } from "bun:test";
import {
  encodeSessionInputIntent,
  negotiateSessionVersion,
  SessionNegotiation,
  sessionHostInitialize,
  isSessionMethod,
  sessionPayload,
  sessionV3JsonSchema,
  sessionV3,
  supportedSessionVersions,
} from "./session-v2.js";
import {
  sessionAttachmentParamsV3,
  sessionPermissionModes,
  sessionSource,
  sessionV3Methods,
  sessionV3Notifications,
  sessionVersion3,
} from "./session-v3.js";
import { sessionItem, sessionTurn } from "./session-v3-items.js";
import snapshot from "../../../../tests/fixtures/session-v3.schema.json";

test("work input identity excludes the live project directory", () => {
  const targets = [{ sessionId: "peer", title: "Before", workspaceRoot: "/workspace" }];
  const input = { task: "send", projectId: "project", sessionMessageTargets: targets };
  const encode = (fields: typeof input | Record<string, string>) =>
    encodeSessionInputIntent({ channel: "work", input: fields });
  expect(encode(input)).toBe(encode({ task: "send", projectId: "project" }));
  expect(input.sessionMessageTargets).toBe(targets);
  expect(encode(input)).not.toBe(encode({ ...input, projectId: "another" }));
  expect(encode(input)).not.toBe(encode({ ...input, task: "send again" }));
  const native = encodeSessionInputIntent({ channel: "native", input });
  expect(native).not.toBe(
    encodeSessionInputIntent({ channel: "native", input: { task: "send", projectId: "project" } }),
  );
  const nested = (title: string) =>
    encodeSessionInputIntent({
      channel: "work",
      input: { task: "send", attachments: [{ sessionMessageTargets: title }] },
    });
  expect(nested("new")).not.toBe(nested("old"));
});

test("work input identity ignores only top-level history handoff across page changes", () => {
  const input = { task: "go", model: "codex/test", initialContext: "recent" };
  const expanded = { ...input, initialContext: "older and recent" };
  const work = encodeSessionInputIntent({ channel: "work", input });
  expect(encodeSessionInputIntent({ channel: "work", input: expanded })).toBe(work);
  expect(
    encodeSessionInputIntent({ channel: "work", input: { task: "go", model: "codex/test" } }),
  ).toBe(work);
  expect(input.initialContext).toBe("recent");
  expect(
    encodeSessionInputIntent({ channel: "work", input: { ...expanded, task: "stop" } }),
  ).not.toBe(work);
  for (const channel of ["native", "mobile", "external"] as const) {
    expect(encodeSessionInputIntent({ channel, input })).not.toBe(
      encodeSessionInputIntent({ channel, input: expanded }),
    );
  }
  const nested = (initialContext: string) =>
    encodeSessionInputIntent({
      channel: "work",
      input: { task: "go", attachments: [{ initialContext }] },
    });
  expect(nested("recent")).not.toBe(nested("older and recent"));
});

const address = { hostId: "host-1", sessionId: "session-1" };
const base = {
  itemId: "call-1",
  turnId: "run-1",
  ordinal: 4,
  ordinalInFrame: 0,
  updatedOrdinal: 9,
  status: "completed",
  source: { channel: "native" },
} as const;
const stats = { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 };
const entry = {
  hostId: "host-1",
  projectId: "project-1",
  sessionId: "session-1",
  kind: "work",
  source: { runtime: "codex", origin: "cli-room" },
  title: "placeholder",
  titleSource: "generated",
  createdAt: 1,
  lastActivityAt: 2,
  runState: "idle",
  settings: {},
  effective: { model: "placeholder-model" },
  pendingQuestions: 0,
  pendingApprovals: 0,
} as const;

test("draft admission has no client-chosen path, binding or proof", () => {
  const { params, result } = sessionV3["session-v2/sessions/prepareDraft"];
  const scope = { hostId: "host", projectId: "project", sessionId: "s-local" };
  expect(params.parse(scope)).toEqual(scope);
  for (const field of ["cwd", "rootId", "token", "draftId", "principal"])
    expect(params.safeParse({ ...scope, [field]: "forged" }).success).toBe(false);
  expect(result.safeParse({ ...scope, draftId: "" }).success).toBe(false);
  const discard = sessionV3["session-v2/sessions/discardDraft"].params;
  expect(discard.safeParse(scope).success).toBe(false);
  expect(discard.safeParse({ ...scope, draftId: "proof", cwd: "/forged" }).success).toBe(false);
  expect(discard.parse({ ...scope, draftId: "proof" })).toMatchObject(scope);
});

test("only Host can choose a child, bind a view or delegate its execution", () => {
  const parent = { ...address, projectId: "project" };
  const open = sessionV3["session-v2/sessions/openQuickChat"];
  expect(open.params.parse(parent)).toEqual(parent);
  for (const key of ["cwd", "childSessionId", "viewId", "model", "proofId", "principal"])
    expect(open.params.safeParse({ ...parent, [key]: "forged" }).success).toBe(false);
  const grant = { ref: "reference", viewId: "view" };
  expect(
    open.result.safeParse({ ...parent, ...grant, kind: "open", childSessionId: "qchat-one" })
      .success,
  ).toBe(true);
  expect(
    open.result.safeParse({ ...parent, ...grant, kind: "open", childSessionId: "main" }).success,
  ).toBe(false);
  const close = sessionV3["session-v2/sessions/closeQuickChat"];
  expect(close.params.safeParse({ ...parent, ref: grant.ref }).success).toBe(false);
  expect(close.params.parse({ ...parent, ...grant })).toEqual({ ...parent, ...grant });
  const submit = sessionV3["session-v2/sessions/submitInput"].params;
  const input = { text: "hello", target: { kind: "quickChat", ref: grant.ref } };
  const message = {
    ...parent,
    sessionId: "qchat-one",
    channel: "session",
    operationId: "op",
    inputId: "in",
    input,
  };
  expect(submit.parse(message)).toEqual(message);
  expect(submit.safeParse({ ...message, sessionId: parent.sessionId }).success).toBe(false);
  for (const field of [
    "action",
    "viewId",
    "cwd",
    "permissionMode",
    "model",
    "behaviorMode",
    "ephemeral",
  ])
    expect(submit.safeParse({ ...message, input: { ...input, [field]: "forged" } }).success).toBe(
      false,
    );
  const stop = sessionV3["session-v2/sessions/stop"];
  expect(stop.params.safeParse({ ...parent, ...grant }).success).toBe(false);
  expect(stop.params.safeParse({ ...parent, expectedRunId: "r" }).success).toBe(true);
});

test("writer recovery accepts only a session generation and an explicit retry or fork", () => {
  const { params, result } = sessionV3["session-v2/sessions/resolveWriter"];
  const address = { hostId: "host", sessionId: "source" };
  const request = { ...address, createdAt: 1, operationId: "request", action: "retry" };
  expect(params.safeParse(request).success).toBe(true);
  expect(params.safeParse({ ...request, action: "fork" }).success).toBe(true);
  for (const patch of [
    { action: "takeover" },
    { createdAt: undefined },
    { threadId: "chosen-by-client" },
    { input: { text: "send" } },
  ])
    expect(params.safeParse({ ...request, ...patch }).success).toBe(false);
  expect(result.safeParse({ ...address, outcome: { kind: "forked" } }).success).toBe(false);
  expect(
    result.safeParse({ ...address, outcome: { kind: "forked", sessionId: "child" } }).success,
  ).toBe(true);
});

test("a peer gets the newest version it offers, and nothing below 3", () => {
  expect(supportedSessionVersions).toEqual([4, sessionVersion3]);
  for (const versions of [[3], [3, 2], [2, 3]]) expect(negotiateSessionVersion(versions)).toBe(3);
  for (const versions of [[4], [4, 3], [3, 4], [1, 4]])
    expect(negotiateSessionVersion(versions)).toBe(4);
  for (const versions of [[], [2], [1, 5]])
    expect(negotiateSessionVersion(versions)).toBeUndefined();
  expect(Object.keys(sessionV3).sort()).toEqual(
    [
      "initialize",
      "session-v2/projects/list",
      "session-v2/sessions/bots",
      "session-v2/sessions/inputCapabilities",
      "session-v2/sessions/control",
      "session-v2/sessions/queue",
      "session-v2/sessions/resolveWriter",
      "session-v2/sessions/runtimeCapabilities",
      "session-v2/sessions/prepareDraft",
      "session-v2/sessions/discardDraft",
      "session-v2/sessions/openQuickChat",
      "session-v2/sessions/closeQuickChat",
      "session-v2/sessions/stop",
      "session-v2/sessions/submitInput",
      "session-v2/sessions/getInputReceipt",
      ...Object.keys(sessionV3Methods),
    ].sort(),
  );
  for (const method of Object.keys(sessionV3)) expect(isSessionMethod(method)).toBe(true);
  for (const invalid of ["__proto__", "constructor", "session-v2/unknown", null])
    expect(isSessionMethod(invalid)).toBe(false);
});

test("v3 initialize reports version 3 with push and page capabilities", () => {
  const capabilities = {
    methods: ["session-v2/sessions/open", "session-v2/sessions/changes"],
    push: false,
    maxTurnsPage: 100,
    maxItemsPage: 200,
  };
  const result = sessionV3.initialize.result;
  expect(result.safeParse({ sessionVersion: 3, hostId: "h", capabilities }).success).toBe(true);
  expect(result.safeParse({ sessionVersion: 2, hostId: "h", capabilities }).success).toBe(false);
  expect(
    result.safeParse({
      sessionVersion: 3,
      hostId: "h",
      capabilities: { ...capabilities, methods: ["session-v2/unknown"] },
    }).success,
  ).toBe(false);
  expect(
    result.safeParse({
      sessionVersion: 3,
      hostId: "h",
      capabilities: { ...capabilities, maxTurnsPage: 101 },
    }).success,
  ).toBe(false);
  const { push: _push, ...withoutPush } = capabilities;
  expect(
    result.safeParse({ sessionVersion: 3, hostId: "h", capabilities: withoutPush }).success,
  ).toBe(false);
});

test("items are strict per type", () => {
  const command = {
    ...base,
    type: "commandExecution",
    toolCallId: "call-1",
    toolName: "Bash",
    args: { value: { command: "placeholder" } },
    command: { text: "placeholder" },
    result: { text: "x".repeat(65536), truncated: true, totalLength: 70000 },
    exitCode: 0,
  };
  expect(sessionItem.safeParse(command).success).toBe(true);
  expect(sessionItem.safeParse({ ...command, extra: 1 }).success).toBe(false);
  expect(sessionItem.safeParse({ ...command, type: "unknownKind" }).success).toBe(false);
  expect(sessionItem.safeParse({ ...command, status: "done" }).success).toBe(false);
  expect(sessionItem.safeParse({ ...command, result: { text: "x".repeat(65537) } }).success).toBe(
    false,
  );
  // An agent message carries no tool fields.
  expect(
    sessionItem.safeParse({ ...base, type: "agentMessage", text: { text: "a" }, toolName: "Bash" })
      .success,
  ).toBe(false);
  expect(
    sessionItem.safeParse({
      ...base,
      type: "subAgent",
      agentKind: "externalCli",
      workId: "work-1",
      cli: "codex",
      description: "placeholder",
      childCount: 0,
      worktree: { branch: "placeholder-branch", disposition: "discarded" },
    }).success,
  ).toBe(true);
  expect(
    sessionItem.safeParse({
      ...base,
      type: "subAgent",
      agentKind: "remote",
      description: "",
      childCount: 0,
    }).success,
  ).toBe(false);
  expect(
    sessionItem.safeParse({
      ...base,
      status: "waiting",
      type: "approval",
      requestId: "req-1",
      toolName: "Bash",
      action: { text: "placeholder" },
      decidedBy: { kind: "user", surface: "mobile" },
    }).success,
  ).toBe(true);
  expect(
    sessionItem.safeParse({
      ...base,
      type: "approval",
      requestId: "req-1",
      toolName: "Bash",
      action: { text: "placeholder" },
      decidedBy: { kind: "user" },
    }).success,
  ).toBe(false);
  expect(
    sessionItem.safeParse({
      ...base,
      type: "userMessage",
      text: { text: "hello" },
      attachments: [{ attachmentId: "not-an-attachment", name: "a", mime: "image/png", size: 1 }],
    }).success,
  ).toBe(false);
});

test("a turn requires its stats and rejects unknown status", () => {
  const turn = { turnId: "run-1", ordinal: 1, updatedOrdinal: 1, status: "inProgress", stats };
  expect(sessionTurn.safeParse(turn).success).toBe(true);
  expect(sessionTurn.safeParse({ ...turn, status: "active" }).success).toBe(false);
  const { stats: _stats, ...bare } = turn;
  expect(sessionTurn.safeParse(bare).success).toBe(false);
  expect(
    sessionTurn.safeParse({ ...turn, stats: { ...stats, byType: { notAType: 1 } } }).success,
  ).toBe(false);
});

test("read parameters enforce the page limits", () => {
  const turns = sessionV3["session-v2/turns/list"].params;
  expect(turns.safeParse(address).success).toBe(true);
  expect(turns.safeParse({ ...address, limit: 100, itemsView: "summary" }).success).toBe(true);
  expect(turns.safeParse({ ...address, limit: 101 }).success).toBe(false);
  expect(turns.safeParse({ ...address, itemsView: "everything" }).success).toBe(false);
  const items = sessionV3["session-v2/items/list"].params;
  expect(items.safeParse({ ...address, limit: 200, parentItemId: "agent-1" }).success).toBe(true);
  expect(items.safeParse({ ...address, limit: 201 }).success).toBe(false);
  expect(items.safeParse({ ...address, updatedAfter: 3 }).success).toBe(false);
  const read = sessionV3["session-v2/items/read"].params;
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `item-${i}`);
  expect(read.safeParse({ ...address, turnId: "run-1", itemIds: ids(100) }).success).toBe(true);
  expect(read.safeParse({ ...address, turnId: "run-1", itemIds: [] }).success).toBe(false);
  expect(read.safeParse({ ...address, turnId: "run-1", itemIds: ids(101) }).success).toBe(false);
  const range = { field: "result", offset: 0, length: 262144 };
  expect(read.safeParse({ ...address, turnId: "run-1", itemIds: ids(1), range }).success).toBe(
    true,
  );
  expect(read.safeParse({ ...address, turnId: "run-1", itemIds: ids(2), range }).success).toBe(
    false,
  );
  expect(
    read.safeParse({
      ...address,
      turnId: "run-1",
      itemIds: ids(1),
      range: { ...range, length: 262145 },
    }).success,
  ).toBe(false);
  expect(
    read.safeParse({
      ...address,
      turnId: "run-1",
      itemIds: ids(1),
      range: { ...range, field: "diff" },
    }).success,
  ).toBe(false);
  expect(
    read.safeParse({
      ...address,
      turnId: "run-1",
      itemIds: ids(1),
      range: { ...range, field: "diff", path: "src/placeholder.ts" },
    }).success,
  ).toBe(true);
});

test("changes pages either continue from a position or tell the client to reset", () => {
  const { params, result } = sessionV3["session-v2/sessions/changes"];
  const stream = { ...address, incarnation: "first" };
  for (const since of [0, 12, "opaque-cursor"]) {
    expect(params.safeParse({ ...address, since }).success).toBe(false);
    expect(params.safeParse({ ...stream, since }).success).toBe(true);
  }
  for (const since of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, "", "x".repeat(1025), undefined])
    expect(params.safeParse({ ...stream, since }).success).toBe(false);
  expect(params.safeParse({ ...stream, since: 1, limit: 501 }).success).toBe(false);
  expect(params.safeParse({ ...stream, since: 0, incarnation: "" }).success).toBe(false);
  const page = {
    reset: false,
    turns: [],
    items: [],
    removed: [{ turnId: "run-1", itemId: "run-1:agentMessage:0", removedOrdinal: 7 }],
    next: 14,
    more: false,
  };
  expect(result.safeParse(page).success).toBe(true);
  expect(result.safeParse({ ...page, next: "cursor", more: true }).success).toBe(true);
  const removed = Array.from({ length: 500 }, (_, n) => ({
    turnId: "t",
    itemId: String(n).padStart(3, "0"),
    removedOrdinal: 1,
  }));
  const item = { ...base, type: "agentMessage", text: { text: "answer" } };
  expect(result.safeParse({ ...page, removed }).success).toBe(true);
  for (const fields of [
    { more: true },
    { next: "cursor" },
    { next: 6 },
    { more: true, next: "cursor", removed: [] },
    { removed, items: [item] },
    { items: [{ ...item, ordinal: 10 }] },
    { items: [item, item] },
    { removed: removed.slice(0, 2).reverse() },
    { removed: [{ ...removed[0], removedOrdinal: 0 }] },
    { items: [item], removed: [{ turnId: item.turnId, itemId: item.itemId, removedOrdinal: 11 }] },
  ])
    expect(result.safeParse({ ...page, ...fields }).success).toBe(false);
  expect(result.safeParse({ reset: true, watermark: 20 }).success).toBe(true);
  expect(result.safeParse({ reset: true, watermark: 20, items: [] }).success).toBe(false);
  expect(result.safeParse({ ...page, historicalGap: true }).success).toBe(false);
});

test("open returns the session row, a watermark and what can still be answered", () => {
  const { params, result } = sessionV3["session-v2/sessions/open"];
  expect(
    params.safeParse({ ...address, initialTurnsPage: { limit: 20, itemsView: "summary" } }).success,
  ).toBe(true);
  const opened = {
    session: entry,
    incarnation: "incarnation-1",
    turns: [],
    watermark: 0,
    pending: { questions: [], approvals: [{ requestId: "r", turnId: "t", itemId: "r" }] },
  };
  expect(result.safeParse(opened).success).toBe(true);
  const { watermark: _watermark, ...noWatermark } = opened;
  expect(result.safeParse(noWatermark).success).toBe(false);
  expect(
    result.safeParse({ ...opened, session: { ...entry, source: { runtime: "native" } } }).success,
  ).toBe(false);
  expect(
    result.safeParse({
      ...opened,
      session: {
        ...entry,
        source: { runtime: "other", runtimeName: "placeholder", origin: "hub" },
      },
    }).success,
  ).toBe(true);
});

test("settings and metadata writes need an operation id and at least one change", () => {
  const settings = sessionV3["session-v2/sessions/updateSettings"].params;
  expect(settings.safeParse({ ...address, operationId: "op-1", model: "m" }).success).toBe(true);
  expect(settings.safeParse({ ...address, operationId: "op-1" }).success).toBe(false);
  expect(settings.safeParse({ ...address, model: "m" }).success).toBe(false);
  // A lone `null` clears one field; an omitted field is left alone.
  for (const field of ["permission", "model", "effort"])
    expect(settings.safeParse({ ...address, operationId: "op-1", [field]: null }).success).toBe(
      true,
    );
  expect(
    settings.safeParse({ ...address, operationId: "op-1", model: "m", effort: null }).success,
  ).toBe(true);
  expect(settings.safeParse({ ...address, operationId: "op-1", model: "" }).success).toBe(false);
  expect(settings.safeParse({ ...address, operationId: "op-1", model: undefined }).success).toBe(
    false,
  );
  // Results and directory rows never carry null: an absent field follows the defaults.
  const written = sessionV3["session-v2/sessions/updateSettings"].result;
  const choices = { settings: {}, effective: { model: "m" }, directoryVersion: 3 };
  expect(written.safeParse(choices).success).toBe(true);
  expect(written.safeParse({ ...choices, settings: { model: null } }).success).toBe(false);
  const meta = sessionV3["session-v2/sessions/updateMeta"].params;
  expect(meta.safeParse({ ...address, operationId: "op-1", customTitle: null }).success).toBe(true);
  expect(meta.safeParse({ ...address, operationId: "op-1", pinned: true }).success).toBe(true);
  expect(meta.safeParse({ ...address, operationId: "op-1" }).success).toBe(false);
});

test("subscriptions, linked sessions and attachments are addressed by item", () => {
  const subscribe = sessionV3["session-v2/sessions/subscribe"].params;
  expect(
    subscribe.safeParse({
      ...address,
      incarnation: "first",
      since: 5,
      view: "summary",
      fullTurnIds: ["run-1"],
    }).success,
  ).toBe(true);
  expect(subscribe.safeParse({ ...address, since: 0 }).success).toBe(false);
  expect(subscribe.safeParse({ ...address, incarnation: "first", since: "cursor" }).success).toBe(
    false,
  );
  const linked = sessionV3["session-v2/sessions/openLinked"];
  expect(linked.params.safeParse({ ...address, turnId: "run-1", itemId: "work-1" }).success).toBe(
    true,
  );
  expect(linked.params.safeParse({ ...address, itemId: "work-1" }).success).toBe(false);
  expect(linked.result.safeParse({ status: "starting" }).success).toBe(true);
  expect(
    linked.result.safeParse({ status: "ready", sessionId: "linked-1", projectId: "p" }).success,
  ).toBe(true);
  expect(linked.result.safeParse({ status: "ready" }).success).toBe(false);
  expect(linked.result.safeParse({ status: "unavailable", reason: "takeover" }).success).toBe(
    false,
  );
  const attachment = {
    ...address,
    turnId: "run-1",
    itemId: "client-1",
    attachmentId: "att_0123456789abcdef_01234567-89ab-cdef-0123-456789abcdef",
  };
  expect(sessionAttachmentParamsV3.safeParse(attachment).success).toBe(true);
  expect(sessionAttachmentParamsV3.safeParse({ ...attachment, after: "cursor" }).success).toBe(
    false,
  );
  const { turnId: _turnId, ...noTurn } = attachment;
  expect(sessionAttachmentParamsV3.safeParse(noTurn).success).toBe(false);
});

test("notifications carry a per-subscription sequence and item addresses", () => {
  const delta = sessionV3Notifications["session-v2/item/agentMessage/delta"];
  const body = { subscriptionId: "sub-1", n: 1, turnId: "run-1", itemId: "run-1:agentMessage:0" };
  expect(delta.safeParse({ ...body, offset: 0, delta: "hi" }).success).toBe(true);
  expect(delta.safeParse({ ...body, delta: "hi" }).success).toBe(false);
  expect(delta.safeParse({ ...body, n: 0, offset: 0, delta: "hi" }).success).toBe(false);
  expect(
    sessionV3Notifications["session-v2/item/removed"].safeParse({
      subscriptionId: "sub-1",
      n: 2,
      turnId: "run-1",
      itemIds: ["run-1:agentMessage:0"],
      removedOrdinal: 8,
    }).success,
  ).toBe(true);
  expect(
    sessionV3Notifications["session-v2/synchronized"].safeParse({
      subscriptionId: "sub-1",
      n: 3,
      watermark: 8,
    }).success,
  ).toBe(true);
  expect(
    sessionV3Notifications["session-v2/session/upserted"].safeParse({
      subscriptionId: "dir-1",
      n: 1,
      session: entry,
      directoryVersion: 4,
    }).success,
  ).toBe(true);
  expect(
    sessionV3Notifications["session-v2/session/status"].safeParse({
      subscriptionId: "sub-1",
      n: 4,
      status: {
        sessionId: "session-1",
        runState: "running",
        backgroundWork: [{ workId: "work-1", phase: "placeholder", waitingApproval: true }],
        pending: { questions: [], approvals: [] },
      },
    }).success,
  ).toBe(true);
  expect("session-v2/sessions/changed" in sessionV3Notifications).toBe(false);
});

// Regenerate after a contract change:
//   bun -e 'import {sessionV3JsonSchema as s} from "./packages/core/src/protocol/session-v2.ts";
//   await Bun.write("tests/fixtures/session-v3.schema.json", JSON.stringify(s(), null, 2) + "\n")'
test("the published snapshot covers the negotiated methods and notifications", () => {
  const schema = sessionV3JsonSchema() as unknown as {
    properties: Record<string, { properties?: Record<string, unknown> }>;
  };
  expect(schema).toEqual(snapshot as never);
  const { version3, notifications3 } = schema.properties;
  expect(Object.keys(version3!.properties!).sort()).toEqual(Object.keys(sessionV3).sort());
  expect(Object.keys(notifications3!.properties!).sort()).toEqual(
    Object.keys(sessionV3Notifications).sort(),
  );
});

test("an unprovable origin is stated as unknown and a source still names its runtime", () => {
  const check = (value: unknown) => sessionSource.safeParse(value).success;
  expect(check({ runtime: "native", origin: "unknown" })).toBe(true);
  expect(check({ runtime: "other", runtimeName: "sample", origin: "unknown" })).toBe(true);
  expect(check({ origin: "unknown" })).toBe(false);
  expect(check({ runtime: "unknown", origin: "desktop" })).toBe(false);
  expect(check({ runtime: "native", origin: "legacy" })).toBe(false);
  expect(sessionPermissionModes).toEqual([
    "default",
    "acceptEdits",
    "dontAsk",
    "bypassPermissions",
    "auto",
    "plan",
  ]);
});

// Version 2 stays as published until step 9 removes it. Its payloads and every
// definition they reference must not move when version 3 changes.
test("other runtimes carry their actual name", () => {
  const source = { runtime: "other", origin: "cli-room" };
  const check = (value: unknown) => sessionSource.safeParse(value).success;
  expect(check(source)).toBe(false);
  expect(check({ ...source, runtimeName: "sample" })).toBe(true);
  expect(check({ ...source, runtimeName: "" })).toBe(false);
});

test("cumulative argument notifications require a replacement offset", () => {
  const args = sessionV3Notifications["session-v2/item/toolCall/argsDelta"];
  const body = {
    subscriptionId: "sub",
    n: 1,
    turnId: "r",
    itemId: "t",
    args: { value: { key: "中" } },
  };
  expect(args.safeParse(body).success).toBe(false);
  expect(args.safeParse({ ...body, offset: 0 }).success).toBe(true);
  expect(args.safeParse({ ...body, offset: -1 }).success).toBe(false);
});

test("file changes retain the destination and distinguish whole content from unified diffs", () => {
  const parse = (file: object) =>
    sessionItem.safeParse({ ...base, type: "fileChange", scope: "tool", files: [file] });
  const file = { path: "a.ts", movePath: "b.ts", diff: { text: "x" } };
  for (const diffFormat of ["content", "unified"]) {
    const change = { ...file, diffFormat };
    expect(parse(change)).toMatchObject({ success: true, data: { files: [change] } });
  }
  expect(parse({ ...file, movePath: "" }).success).toBe(false);
  expect(parse({ ...file, diffFormat: "unknown" }).success).toBe(false);
});

test("schema enforces UTF-8 field, argument, and diff limits", () => {
  const big = "中".repeat(30000);
  const check = (fields: object) =>
    sessionItem.safeParse({ ...base, type: "toolCall", ...fields }).success;
  expect(check({ result: { text: big } })).toBe(false);
  expect(check({ result: { text: "x", truncated: true } })).toBe(false);
  expect(check({ result: { text: "中", truncated: true, totalLength: 2 } })).toBe(false);
  expect(check({ args: { value: { big } } })).toBe(false);
  expect(check({ args: { preview: big, truncated: true, totalLength: 100000 } })).toBe(false);
  const files = Array.from({ length: 5 }, (_, i) => ({
    path: String(i),
    diff: { text: "😀".repeat(16384) },
  }));
  expect(check({ type: "fileChange", scope: "turn", files })).toBe(false);
  expect(check({ type: "fileChange", scope: "turn", files: files.slice(0, 4) })).toBe(true);
  const delta = sessionV3Notifications["session-v2/item/agentMessage/delta"];
  expect(
    delta.safeParse({ subscriptionId: "s", n: 1, turnId: "r", itemId: "m", offset: 0, delta: big })
      .success,
  ).toBe(false);
});

test("items/read validates byte ranges including their end position", () => {
  const check = (text: string, totalLength: number, end = true) =>
    sessionV3Methods["session-v2/items/read"].result.safeParse({
      data: [],
      missing: [],
      range: { status: "ok", field: "text", text, offset: 7, totalLength, end },
    }).success;
  expect(check("中".repeat(90000), 270007)).toBe(false);
  expect(check("😀", 9)).toBe(false);
  expect(check("😀", 11)).toBe(true);
  expect(check("😀", 12, false)).toBe(true);
  expect(check("😀", 12, true)).toBe(false);
});

test("summary payloads enforce the smaller UTF-8 budgets", () => {
  const check = (type: string, text: string) =>
    sessionTurn.safeParse({
      turnId: "r",
      ordinal: 1,
      updatedOrdinal: 2,
      status: "completed",
      stats,
      itemsView: "summary",
      items: [{ ...base, type, text: { text } }],
    }).success;
  expect(check("userMessage", "中".repeat(342))).toBe(false);
  expect(check("agentMessage", "😀".repeat(513))).toBe(false);
  expect(check("agentMessage", "😀".repeat(512))).toBe(true);
});

test("every item carries its position inside the frame that created it", () => {
  const message = { ...base, type: "agentMessage", text: { text: "x" } };
  const check = (ordinalInFrame: unknown) =>
    sessionItem.safeParse({ ...message, ordinalInFrame }).success;
  expect(check(0)).toBe(true);
  expect(check(11)).toBe(true);
  for (const bad of [undefined, null, -1, 1.5, "1", Number.NaN]) expect(check(bad)).toBe(false);
  const { ordinalInFrame: _, ...missing } = { ...message, ordinalInFrame: 0 };
  expect(sessionItem.safeParse(missing).success).toBe(false);
  expect(base.ordinalInFrame).toBe(0);
});

test("目录元数据要求团队与角色成对，拒绝注入简报或身份", () => {
  const params = sessionV3["session-v2/sessions/updateMeta"].params;
  const key = { hostId: "host", sessionId: "lead", operationId: "update" };
  expect(
    params.safeParse({ ...key, team: { id: "edit", role: "lead" }, modelSource: "profile" })
      .success,
  ).toBe(true);
  for (const patch of [
    { team: { id: "edit" } },
    { team: { role: "lead" } },
    { sessionBrief: "private" },
    { profileChoice: { kind: "none" } },
    { modelSource: "other" },
  ])
    expect(params.safeParse({ ...key, pinned: true, ...patch }).success).toBe(false);
});

test("Bot reads share the negotiated directory grant without changing the strict v3 handshake", () => {
  const session = new SessionNegotiation();
  const method = "session-v2/sessions/bots";
  const request = { sessionVersions: [3] };
  const hello = sessionHostInitialize(3, "h", {}, [], { push: false });
  expect(hello.capabilities.methods.map(String)).not.toContain(method);
  expect(session.methodAvailable(method)).toBe(false);
  session.begin(request)(hello);
  expect(session.methodAvailable(method)).toBe(true);
  const grant = session.readGrant(method);
  expect(grant).toBe(session.readGrant("session-v2/sessions/list"));
  session.begin(request)(sessionHostInitialize(3, "h", {}));
  expect(session.methodAvailable(method)).toBe(false);
  expect(session.acceptsResult(method, {}, grant)).toBe(false);
  expect(
    sessionV3[method].params.safeParse({
      hostId: "h",
      projectId: "p",
      kind: "catalog",
      cwd: "/not-a-grant",
    }).success,
  ).toBe(false);
});

test("a version 3 peer never sees a turn's model or sources, and other payloads pass through untouched", () => {
  const plain = {
    turnId: "t",
    ordinal: 1,
    updatedOrdinal: 1,
    status: "completed",
    stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
  };
  const turn = {
    ...plain,
    model: { id: "m", name: "M", effort: "high" },
    sources: [{ url: "https://example.com/" }],
  };
  for (const payload of [{ turn }, { turns: [turn, plain] }, { data: [turn] }]) {
    expect(JSON.stringify(sessionPayload(3, payload))).not.toMatch(/"(model|sources)"/);
    expect(sessionPayload(4, payload)).toBe(payload);
  }
  expect(sessionPayload(3, { turns: [turn], next: 2 })).toEqual({ turns: [plain], next: 2 });
  const directory = { data: [{ model: "a setting, not a turn" }] };
  expect(sessionPayload(3, directory)).toBe(directory);
});

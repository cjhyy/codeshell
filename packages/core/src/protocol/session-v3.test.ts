import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  negotiateSessionVersion,
  sessionMethodAvailable,
  sessionMethodsForVersion,
  sessionReadMethods,
  sessionV2,
  sessionV2JsonSchema,
  sessionV3,
  sessionVersion,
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
import snapshot from "../../../../tests/fixtures/session-v2.schema.json";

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

test("version 2 keeps its constant, method list and method table", () => {
  expect(sessionVersion).toBe(2);
  expect(sessionVersion3).toBe(3);
  expect([...supportedSessionVersions]).toEqual([2, 3]);
  expect([...sessionReadMethods]).toEqual([
    "session-v2/projects/list",
    "session-v2/sessions/list",
    "session-v2/sessions/readOutput",
    "session-v2/sessions/readItem",
  ]);
  expect(Object.keys(sessionV2).sort()).toEqual(
    [
      "initialize",
      "session-v2/resolve",
      "session-v2/sessions/submitInput",
      "session-v2/sessions/getInputReceipt",
      "session-v2/projects/list",
      "session-v2/sessions/list",
      "session-v2/sessions/readOutput",
      "session-v2/sessions/readItem",
    ].sort(),
  );
  expect(sessionV2.initialize.result.shape.sessionVersion.value).toBe(2);
});

test("a peer gets the highest version both sides support, or none", () => {
  expect(negotiateSessionVersion([2])).toBe(2);
  expect(negotiateSessionVersion([3, 2])).toBe(3);
  expect(negotiateSessionVersion([2, 3], [2])).toBe(2);
  expect(negotiateSessionVersion([3], [2])).toBeUndefined();
  expect(negotiateSessionVersion([1, 4])).toBeUndefined();
  expect(negotiateSessionVersion([])).toBeUndefined();
});

test("v3 methods are unavailable under version 2 and retired v2 reads under version 3", () => {
  for (const method of [
    "session-v2/sessions/open",
    "session-v2/turns/list",
    "session-v2/items/list",
    "session-v2/items/read",
    "session-v2/sessions/changes",
    "session-v2/sessions/subscribe",
    "session-v2/sessions/unsubscribe",
    "session-v2/sessions/subscribeDirectory",
    "session-v2/sessions/updateSettings",
    "session-v2/sessions/updateMeta",
    "session-v2/sessions/openLinked",
  ]) {
    expect(sessionMethodAvailable(method, 2)).toBe(false);
    expect(sessionMethodAvailable(method, 3)).toBe(true);
    expect(method in sessionV2).toBe(false);
  }
  for (const method of [
    "session-v2/sessions/readOutput",
    "session-v2/sessions/readItem",
    "session-v2/resolve",
  ]) {
    expect(sessionMethodAvailable(method, 2)).toBe(true);
    expect(sessionMethodAvailable(method, 3)).toBe(false);
  }
  for (const method of [
    "session-v2/sessions/submitInput",
    "session-v2/sessions/getInputReceipt",
    "session-v2/projects/list",
    "session-v2/sessions/list",
  ]) {
    expect(sessionMethodAvailable(method, 2)).toBe(true);
    expect(sessionMethodAvailable(method, 3)).toBe(true);
  }
  expect(sessionMethodAvailable("session-v2/unknown", 3)).toBe(false);
  expect(sessionMethodsForVersion(2)).toEqual(
    Object.keys(sessionV2).filter((m) => m !== "initialize"),
  );
  // `sessions/list` has one name and two shapes: v2 rows are not v3 rows.
  expect(sessionV3["session-v2/sessions/list"]).toBe(sessionV3Methods["session-v2/sessions/list"]);
  expect(sessionV3["session-v2/sessions/list"]).not.toBe(sessionV2["session-v2/sessions/list"]);
  expect(sessionV3["session-v2/sessions/submitInput"]).toBe(
    sessionV2["session-v2/sessions/submitInput"],
  );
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
      capabilities: { ...capabilities, methods: ["session-v2/sessions/readOutput"] },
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
//   bun -e 'import {sessionV2JsonSchema as s} from "./packages/core/src/protocol/session-v2.ts";
//   await Bun.write("tests/fixtures/session-v2.schema.json", JSON.stringify(s(), null, 2) + "\n")'
test("the published snapshot covers both protocol versions", () => {
  const schema = sessionV2JsonSchema() as unknown as {
    properties: Record<string, { properties?: Record<string, unknown> }>;
  };
  expect(schema).toEqual(snapshot as never);
  const { version2, version3, notifications3 } = schema.properties;
  expect(Object.keys(version2!.properties!).sort()).toEqual(Object.keys(sessionV2).sort());
  expect(Object.keys(version3!.properties!).sort()).toEqual(Object.keys(sessionV3).sort());
  expect(Object.keys(notifications3!.properties!).sort()).toEqual(
    Object.keys(sessionV3Notifications).sort(),
  );
  expect("session-v2/sessions/open" in version2!.properties!).toBe(false);
  expect("session-v2/sessions/readOutput" in version3!.properties!).toBe(false);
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
test("the version 2 payloads of the snapshot are frozen", () => {
  type Node = Record<string, unknown>;
  const document = sessionV2JsonSchema() as unknown as {
    properties: { version2: Node };
    $defs: Record<string, Node>;
  };
  const inline = (node: unknown, seen: readonly string[] = []): unknown => {
    if (Array.isArray(node)) return node.map((entry) => inline(entry, seen));
    if (!node || typeof node !== "object") return node;
    const ref = (node as Node).$ref;
    if (typeof ref === "string") {
      const name = ref.slice(ref.lastIndexOf("/") + 1);
      // Definition names are renumbered by unrelated additions; contents are compared.
      return seen.includes(name) ? { cycle: true } : inline(document.$defs[name], [...seen, name]);
    }
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [key, inline(value, seen)]),
    );
  };
  const digest = createHash("sha256")
    .update(JSON.stringify(inline(document.properties.version2)))
    .digest("hex");
  expect(digest).toBe("874bee6dc45c1d63bf0e51829c86be12becb3101f6c01bd6b5c6412321b577e5");
});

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

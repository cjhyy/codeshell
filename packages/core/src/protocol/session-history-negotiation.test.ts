import { expect, test } from "bun:test";
import {
  isSessionHistoryReadMethod,
  SessionNegotiation,
  sessionHistoryEnvelopeBytes,
  sessionHistoryReadMethods,
  sessionHostInitialize,
  sessionHostMethodAvailable,
  sessionInputMethods,
  sessionReadMethods,
  sessionV3ReadMethods,
  type SessionV3Result,
  validateSessionV3HostResult,
} from "./session-v2.js";

const hostId = "host";
const projects = "session-v2/projects/list";
const open = "session-v2/sessions/open";
const turns = "session-v2/turns/list";
const items = "session-v2/items/list";
const read = "session-v2/items/read";
const changes = "session-v2/sessions/changes";
const history = [open, turns, items, read, changes] as const;
const hello = { sessionVersions: [2, 3] };
type Offer = SessionV3Result<"initialize">;
const offer = (...methods: Offer["capabilities"]["methods"]): Offer => ({
  sessionVersion: 3,
  hostId,
  capabilities: { methods, push: false, maxTurnsPage: 100, maxItemsPage: 200 },
});

test("历史读取的信封按 JSON 转义后的 UTF-8 字节计量，不含结果值", () => {
  expect(sessionHistoryEnvelopeBytes).toBeFunction();
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const result = { text: "文\n字" };
  for (const id of [
    0,
    -1,
    Number.MIN_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    1.5,
    "request-42",
    "汉é字",
    '"\\\b\f\n\r\t\u0000\u001f',
    "\ud800",
    "\udfff",
    "\ud83d\ude00",
    "a".repeat(256),
    "\u0001".repeat(256),
  ]) {
    expect(sessionHistoryEnvelopeBytes(id)).toBe(
      bytes({ jsonrpc: "2.0", id, result }) - bytes(result),
    );
  }
  expect(sessionHistoryEnvelopeBytes("a".repeat(256))).toBe(291);
  expect(sessionHistoryEnvelopeBytes("\u0001".repeat(256))).toBe(1571);
});

test("a Host opts into only the history methods it serves, independently of input", () => {
  expect(sessionHostInitialize(3, hostId, {})).toEqual(offer(projects));
  expect(sessionHistoryReadMethods).toEqual(history);
  expect(
    [projects, ...sessionV3ReadMethods, ...sessionInputMethods].filter(isSessionHistoryReadMethod),
  ).toEqual([...history]);
  const input = { inputReceipts: true, ordinaryInput: true } as const;
  const v2 = sessionHostInitialize(2, hostId, input, history);
  expect(v2.capabilities).toEqual({
    methods: [...sessionReadMethods],
    maxPageFrames: 64,
    ...input,
  });
  for (const subset of [[], [open, items], history] as const) {
    const result = sessionHostInitialize(3, hostId, input, subset);
    expect(result.capabilities).toEqual({ ...offer(projects, ...subset).capabilities, ...input });
    for (const method of history) {
      expect(sessionHostMethodAvailable(method, 2, subset)).toBe(false);
      expect(sessionHostMethodAvailable(method, 3)).toBe(false);
      expect(sessionHostMethodAvailable(method, 3, subset)).toBe(subset.some((m) => m === method));
    }
    for (const method of [projects, ...sessionInputMethods]) {
      expect(sessionHostMethodAvailable(method, 3, subset)).toBe(true);
    }
  }
});

test("even an untyped Host cannot enable the whole v3 table or reuse v2 sessions/list", () => {
  const methods = [...sessionV3ReadMethods, turns, "session-v2/resolve"];
  // @ts-expect-error A string containing a method name is not a method list.
  expect(sessionHostInitialize(3, hostId, {}, "session-v2/sessions/openLinked")).toEqual(
    offer(projects),
  );
  // @ts-expect-error Exercise the runtime boundary with an invalid Host configuration.
  expect(sessionHostInitialize(3, hostId, {}, methods)).toEqual(offer(projects, ...history));
  const session = new SessionNegotiation();
  const directory = [
    "session-v2/sessions/list",
    "session-v2/sessions/updateMeta",
    "session-v2/sessions/updateSettings",
  ];
  const push = [
    "session-v2/sessions/subscribe",
    "session-v2/sessions/unsubscribe",
    "session-v2/sessions/subscribeDirectory",
    "session-v2/sessions/unsubscribeDirectory",
  ];
  expect(session.begin(hello)(offer(...sessionV3ReadMethods))).toBe(true);
  for (const method of methods) {
    const supported = history.some((name) => name === method);
    expect(session.methodAvailable(method)).toBe(supported || directory.includes(method));
    // @ts-expect-error The synchronous dispatch gate must enforce the same restriction at runtime.
    expect(sessionHostMethodAvailable(method, 3, methods)).toBe(supported);
    if (supported || directory.includes(method) || push.includes(method)) continue;
    expect(session.acceptsResult(method, {})).toBe(false);
    expect(() => validateSessionV3HostResult(method, {})).toThrow("Unavailable session method");
  }
});

test("a project reply cannot outlive a withdrawn grant, even if it is restored", () => {
  const session = new SessionNegotiation();
  const result = { hostId, projects: [] };
  expect(session.begin(hello)(offer(projects))).toBe(true);
  const grant = session.readGrant(projects);
  expect(session.begin(hello)(offer(projects, turns))).toBe(true);
  expect(session.acceptsResult(projects, result, grant)).toBe(true);
  expect(session.begin(hello)(offer(turns))).toBe(true);
  expect(session.acceptsResult(projects, result, grant)).toBe(false);
  expect(session.begin(hello)(offer(projects))).toBe(true);
  expect(session.acceptsResult(projects, result, grant)).toBe(false);
  expect(session.acceptsResult(projects, result, session.readGrant(projects))).toBe(true);
});

test("only a validated, current hello replaces the connection's snapshot", () => {
  const session = new SessionNegotiation();
  const reply = offer(turns);
  expect(session.begin(hello)(reply, hostId)).toBe(true);
  reply.capabilities.methods.splice(0, 1, projects);
  const check = () => {
    expect(session.version).toBe(3);
    expect(session.acceptsResult(projects, { hostId, projects: [] })).toBe(false);
    expect(session.acceptsResult(turns, { data: [] })).toBe(true);
    expect(session.acceptsResult(items, { data: [] })).toBe(false);
  };
  check();
  const earlier = session.begin(hello);
  expect(() => session.begin(hello)(offer(items), "wrong-host")).toThrow();
  expect(earlier(offer(projects))).toBe(false);
  for (const [params, result] of [
    [{ sessionVersions: [] }, offer(items)],
    [{ sessionVersions: [4] }, offer(items)],
    [hello, sessionHostInitialize(2, hostId, {})],
    [
      hello,
      { ...offer(), capabilities: { ...offer().capabilities, methods: ["session-v2/resolve"] } },
    ],
    [hello, { ...offer(items), extra: true }],
  ]) {
    expect(() => session.begin(params)(result)).toThrow();
    check();
  }
  const stale = session.begin(hello);
  expect(session.begin(hello)(offer(items))).toBe(true);
  expect(stale(offer(turns))).toBe(false);
  expect(session.acceptsResult(items, { data: [] })).toBe(true);
  expect(session.acceptsResult(turns, { data: [] })).toBe(false);
  expect(session.begin({ sessionVersions: [2] })(sessionHostInitialize(2, hostId, {}))).toBe(true);
  expect(session.acceptsResult("session-v2/sessions/list", {})).toBe(true);
  expect(session.acceptsResult(items, { data: [] })).toBe(false);
});

test("turn pages, item pages, open and detail results use their own strict schema", () => {
  const item = {
    type: "agentMessage",
    itemId: "i",
    turnId: "t",
    source: { channel: "native" },
    text: { text: "answer" },
    status: "completed",
    ordinal: 1,
    ordinalInFrame: 0,
    updatedOrdinal: 1,
  };
  const turn = {
    turnId: "t",
    status: "completed",
    ordinal: 1,
    updatedOrdinal: 1,
    stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
  };
  const results = {
    [open]: {
      session: {
        hostId,
        sessionId: "s",
        projectId: "p",
        kind: "work",
        source: { runtime: "native", origin: "desktop" },
        title: "test",
        titleSource: "custom",
        createdAt: 1,
        lastActivityAt: 1,
        runState: "idle",
        settings: {},
        effective: {},
        pendingQuestions: 0,
        pendingApprovals: 0,
      },
      incarnation: "first",
      turns: [turn],
      watermark: 1,
      pending: { questions: [], approvals: [] },
    },
    [turns]: { data: [turn] },
    [items]: { data: [item] },
    [read]: { data: [item], missing: [] },
    [changes]: { reset: false, turns: [turn], items: [item], removed: [], next: 1, more: false },
  };
  for (const method of history) {
    validateSessionV3HostResult(method, results[method]);
    for (const other of history) {
      if (method !== other)
        expect(() => validateSessionV3HostResult(method, results[other])).toThrow();
    }
  }
});

test("v3 目录协商在不能推送的连接上只开放列表与写入", () => {
  const subscription = "session-v2/sessions/subscribeDirectory";
  const list = "session-v2/sessions/list";
  for (const push of [false, true]) {
    const directory = { push };
    const response = sessionHostInitialize(3, hostId, {}, [], directory);
    expect(response.capabilities.methods).toContain(list);
    expect(sessionHostMethodAvailable(list, 3, [], directory)).toBe(true);
    expect(sessionHostMethodAvailable(subscription, 3, [], directory)).toBe(push);
    expect(response.capabilities.methods.some((m) => m === subscription)).toBe(push);
    expect(response.capabilities.methods.some((m) => m === "session-v2/sessions/open")).toBe(false);
  }
});

test("changes needs its own continuous v3 grant on the same Host even without push", () => {
  const session = new SessionNegotiation();
  const page = { reset: false, turns: [], items: [], removed: [], next: 0, more: false };
  expect(session.begin(hello)(offer(changes))).toBe(true);
  const grant = session.readGrant(changes);
  expect(grant).toBeDefined();
  expect(session.acceptsResult(changes, page, grant)).toBe(true);
  expect(session.begin(hello)({ ...offer(changes), hostId: "replacement" })).toBe(true);
  expect(session.acceptsResult(changes, page, grant)).toBe(false);
});

test("session push is an independent physical connection grant", () => {
  const session = new SessionNegotiation();
  const sub = "session-v2/sessions/subscribe";
  const unsub = "session-v2/sessions/unsubscribe";
  const live = sessionHostInitialize(3, hostId, {}, history, undefined, true);
  expect(live.capabilities.push).toBe(true);
  expect(session.begin(hello)(live)).toBe(true);
  expect(session.methodAvailable(sub)).toBe(true);
  expect(session.methodAvailable(unsub)).toBe(true);
  expect(session.methodAvailable("session-v2/sessions/subscribeDirectory")).toBe(false);
  const previous = session.readGrant(sub);
  session.begin(hello)(live);
  const grant = session.readGrant(sub);
  expect(grant).not.toBe(previous);
  for (const push of [true, false]) {
    session.begin(hello)(sessionHostInitialize(3, hostId, {}, history, { push }));
    expect(session.methodAvailable(sub)).toBe(false);
    expect(session.methodAvailable(changes)).toBe(true);
  }
  session.begin(hello)(live);
  expect(session.readGrant(sub)).not.toBe(grant);
  session.begin(hello)(offer(sub, unsub));
  expect(session.methodAvailable(sub)).toBe(false);
  expect(sessionHostMethodAvailable(sub, 2, history, { push: true }, true)).toBe(false);
});

test("all text streams enforce the same UTF-8 chunk ceiling", async () => {
  const { sessionV3Notifications } = await import("./session-v2.js");
  for (const key of [
    "session-v2/item/agentMessage/delta",
    "session-v2/item/reasoning/delta",
    "session-v2/item/commandExecution/outputDelta",
  ] as const) {
    const parse = (delta: string) =>
      sessionV3Notifications[key].safeParse({
        subscriptionId: "s",
        n: 1,
        turnId: "r",
        itemId: "i",
        offset: 0,
        delta,
      }).success;
    const exact = "😀".repeat(4096);
    expect(parse(exact)).toBe(true);
    expect(parse(exact + "a")).toBe(false);
  }
});

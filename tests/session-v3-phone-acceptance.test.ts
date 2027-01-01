import { expect, test } from "bun:test";
import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { SessionClient } from "@cjhyy/code-shell-session-client";
import { MobileSessionReads } from "../packages/web/src/hooks/mobileSessionReads.js";
import { historyPorts } from "../packages/desktop/src/main/desktop-host/session-history-ports.fixture.js";
import { desktopTransport, phoneSocket, workTurn } from "./helpers/session-v3-phone-host.js";

// Step 7 acceptance (plan §9 row 7) against one real Desktop v3 Host: the
// phone's reader (summary first page, folded turns) and the desktop's shared
// client (full view) read the same journal through their own transports.
const { fixture, storage: hostStorage, cleanup } = historyPorts();

type Clock = { schedule(ms: number, run: () => void): () => void; fire(): void };
function manualClock(): Clock {
  const timers = new Set<() => void>();
  return {
    schedule(_ms, run) {
      timers.add(run);
      return () => timers.delete(run);
    },
    fire() {
      const due = [...timers];
      timers.clear();
      for (const run of due) run();
    },
  };
}
const settle = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 5));
};
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!check()) throw new Error("Timed out waiting for " + what);
}
const auth = (hostId: string, device = "phone-a") =>
  ({
    type: "auth.ok",
    sessionReadHostId: hostId,
    device: { id: device, name: "Phone fixture", createdAt: 1 },
  }) as Extract<MobileServerEvent, { type: "auth.ok" }>;
const storage = () => {
  const values = new Map<string, string>();
  return () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
};
/** Item identity and content, ordered as each client displays them. */
const ordered = (items: readonly SessionItem[]) =>
  [...items].sort(
    (a, b) =>
      a.ordinal - b.ordinal ||
      a.ordinalInFrame - b.ordinalInFrame ||
      a.itemId.localeCompare(b.itemId),
  );

test("phone and desktop read identical items from one fixture after a network drop and reconnect", async () => {
  const f = await fixture();
  const { server, methods, phone } = f.endpoints(f.adapter, true, true);
  const { sessionId, hostId } = f.address;
  const root = f.manager.getStorageDir();
  const run = (runId: string) => {
    f.manager.startSessionRun(f.state, runId);
    workTurn(root, sessionId, runId);
  };
  run("turn-one");

  // Desktop: the shared client in full view over its MessagePort.
  const desktop = new SessionClient({ profile: "desktop", clock: manualClock() });
  let port = desktopTransport(server, 21, 1);
  await desktop.connect(port.transport, "desktop-fixture");
  const desktopView = await desktop.open(sessionId);
  await until(() => desktopView.state.phase === "ready", "desktop open");

  // Phone: the production reader over its Session socket, polling (no push).
  const clock = manualClock();
  const socket = phoneSocket({ methods, hostId, authority: () => phone("a") });
  const reads = new MobileSessionReads(storage(), { clock });
  reads.connect(
    auth(hostId),
    socket.open((e) => reads.observe(e)),
  );
  await until(() => reads.getSnapshot().sessions.length === 1, "phone directory");
  await reads.select(
    sessionId,
    () => {},
    () => {},
  );
  expect(reads.getSnapshot().selection?.phase).toBe("ready");

  // Both drop; a second turn with a command and a file change lands offline.
  reads.disconnect();
  socket.drop();
  port.close();
  run("turn-two");

  port = desktopTransport(server, 21, 2);
  await desktop.connect(port.transport, "desktop-fixture");
  reads.connect(
    auth(hostId),
    socket.open((e) => reads.observe(e)),
  );
  await settle();
  await reads.refresh();
  const phoneState = () => reads.getSnapshot().selection?.session;
  await until(() => phoneState()?.turns.length === 2, "phone reconnect");
  const desktopState = () => desktop.current!.state;
  await desktopView.refresh();
  await until(() => desktopState().turns.length === 2, "desktop reconnect");

  // Same turns, same ids, order and fields.
  expect(phoneState()!.turns.map((t) => t.turnId)).toEqual(
    desktopState().turns.map((t) => t.turnId),
  );
  // `itemsView` is how much each client loaded: summary on the phone, full on the desktop.
  // A summary says where the steps are that it leaves out.
  const turn = ({ itemsView: _view, steps: _steps, ...rest }: SessionTurn) => rest;
  expect(phoneState()!.turns.map(turn)).toEqual(desktopState().turns.map(turn));

  // The phone opens every turn (deferred output), then each item.
  for (const turn of phoneState()!.turns) await reads.expand(turn.turnId);
  const desktopItems = ordered(desktopState().items);
  const phoneItems = ordered(phoneState()!.items);
  expect(phoneItems.map((i) => i.itemId)).toEqual(desktopItems.map((i) => i.itemId));
  expect(desktopItems.map((i) => i.type)).toEqual(
    expect.arrayContaining(["commandExecution", "fileChange", "agentMessage", "userMessage"]),
  );
  expect(desktopItems.filter((i) => i.turnId === "turn-two").length).toBeGreaterThanOrEqual(5);
  for (const item of desktopItems) {
    const read = await reads.readItem(item.turnId, item.itemId);
    expect(read).toEqual(item);
  }
  // Without the deferred fields the listing already matches the desktop items.
  const fields = new Set(["result", "error", "files", "args", "command", "text"]);
  const shape = (item: SessionItem) =>
    Object.fromEntries(Object.entries(item).filter(([key]) => !fields.has(key)));
  expect(phoneItems.map(shape)).toEqual(desktopItems.map(shape));

  reads.disconnect(true);
  port.close();
  desktop.dispose();
});

test("the phone's first page and live summary carry no tool detail until a turn is opened", async () => {
  const f = await fixture();
  const { server, methods, phone } = f.endpoints(f.adapter, true, true);
  const { sessionId, hostId } = f.address;
  const root = f.manager.getStorageDir();
  f.manager.startSessionRun(f.state, "turn-one");
  workTurn(root, sessionId, "turn-one");

  const socket = phoneSocket({ methods, hostId, authority: () => phone("a"), live: true });
  const reads = new MobileSessionReads(storage(), { clock: manualClock() });
  reads.connect(
    auth(hostId),
    socket.open((e) => reads.observe(e)),
  );
  await until(() => reads.getSnapshot().sessions.length === 1, "phone directory");
  await reads.select(
    sessionId,
    () => {},
    () => {},
  );
  await until(() => socket.methods().includes("session-v2/sessions/subscribe"), "summary watch");
  await settle();
  // The first page: everything the Host sent before the live turn.
  const firstPage = structuredClone(socket.frames);
  const controls = () => reads.getSnapshot().selection?.session?.pending?.subagents;
  const grant = {
    itemId: "agent",
    parentSessionId: sessionId,
    childSessionId: "child",
    attempt: crypto.randomUUID(),
    canGuide: true,
    canStop: true,
  };
  methods.liveSource!.updateSubagents({ sessionId, subagents: [grant] });
  await until(() => controls()?.[0]?.attempt === grant.attempt, "live child control");
  expect(controls()).toEqual([grant]);
  methods.liveSource!.updateSubagents({ sessionId, subagents: [] });
  await until(() => !controls()?.length, "finished child has no control");
  expect(JSON.stringify(reads.getSnapshot().selection?.session?.items)).not.toContain(
    grant.attempt,
  );
  expect(
    socket.requests.find((r) => r.method === "session-v2/sessions/subscribe")?.params,
  ).toMatchObject({ view: "summary" });
  expect(
    socket.requests.find((r) => r.method === "session-v2/sessions/open")?.params,
  ).toMatchObject({ initialTurnsPage: { itemsView: "summary" } });

  // A second turn runs live: reasoning, a command with output, an edit, a diff.
  f.manager.startSessionRun(f.state, "turn-two");
  workTurn(root, sessionId, "turn-two", (event) =>
    server.notifyOutput({ origin: "worker", envelope: { sessionId, event } }),
  );
  await until(
    () =>
      reads
        .getSnapshot()
        .selection?.session?.turns.some(
          (t) => t.turnId === "turn-two" && t.status === "completed",
        ) === true,
    "live turn",
  );
  const live = socket.frames.filter((f) => f.type === "session.v2.notification");
  expect(JSON.stringify(live)).toContain("turn-two");

  const toolTypes = new Set([
    "commandExecution",
    "fileChange",
    "fileRead",
    "search",
    "webSearch",
    "mcpToolCall",
    "toolCall",
    "subAgent",
    "todoList",
    "reasoning",
  ]);
  const items = (frames: unknown) => {
    const found: { type: string; turnId?: string }[] = [];
    JSON.stringify(frames, (_key, value) => {
      if (
        value &&
        typeof value === "object" &&
        typeof value.itemId === "string" &&
        typeof value.type === "string"
      )
        found.push(value);
      return value;
    });
    return found;
  };
  const leaks = (frames: unknown) =>
    ["secret output", "bun test", "private reasoning", "@@ -1", "edited turn", "old_string"].filter(
      (text) => JSON.stringify(frames).includes(text),
    );
  // §13.11: the first page has no tool item at all; the summary watch pushes
  // tools as slim items (type, status, position) without any body.
  expect(items(firstPage).filter((i) => toolTypes.has(i.type))).toEqual([]);
  expect(items(firstPage).map((i) => i.type)).toEqual(
    expect.arrayContaining(["userMessage", "agentMessage"]),
  );
  const before = structuredClone(socket.frames);
  const body = ["command", "args", "result", "error", "files", "diff", "cwd", "exitCode"];
  for (const item of items(before).filter((i) => toolTypes.has(i.type))) {
    expect(Object.keys(item).filter((key) => body.includes(key))).toEqual([]);
    if (item.type === "reasoning") expect(item).toMatchObject({ text: { text: "" } });
  }
  expect(
    items(before)
      .filter((i) => i.turnId === "turn-two")
      .map((i) => i.type),
  ).toEqual(expect.arrayContaining(["commandExecution", "fileChange"]));
  expect(leaks(before)).toEqual([]);
  expect(
    before.filter(
      (f) =>
        f.type === "session.v2.notification" && /reasoning|patch|outputDelta|args/i.test(f.method),
    ),
  ).toEqual([]);
  expect(socket.methods().filter((m) => m.startsWith("session-v2/items/"))).toEqual([]);

  // Opening a turn lists its items without output; opening an item reads it.
  const sent = socket.frames.length;
  await reads.expand("turn-one");
  const list = socket.requests.filter((r) => r.method === "session-v2/items/list");
  expect(list).toHaveLength(1);
  expect(list[0]!.params).toMatchObject({ turnId: "turn-one", deferOutput: true });
  const listing = socket.frames.slice(sent);
  expect(items(listing).map((i) => i.type)).toEqual(
    expect.arrayContaining(["commandExecution", "fileChange"]),
  );
  // An opened turn keeps commands, arguments and reasoning; results and diffs stay deferred.
  expect(
    leaks(listing).filter((t) => t === "secret output" || t === "@@ -1" || t === "edited turn"),
  ).toEqual([]);
  expect(socket.methods()).not.toContain("session-v2/items/read");
  const command = reads
    .getSnapshot()
    .selection!.session!.items.find(
      (i) => i.turnId === "turn-one" && i.type === "commandExecution",
    )!;
  const read = await reads.readItem("turn-one", command.itemId);
  expect(socket.requests.filter((r) => r.method === "session-v2/items/read")).toHaveLength(1);
  expect(JSON.stringify(read)).toContain("secret output turn-one");
  reads.disconnect(true);
});

test("an IM reply re-arms the shared goal once and clears its open question", async () => {
  const { boundSessionInputs } =
    await import("../packages/desktop/src/main/desktop-host/bound-session-inputs.js");
  const { SessionManager } = await import("../packages/core/src/session/session-manager.js");
  const { resolveRunGoal, captureRunGoalWrite } =
    await import("../packages/core/src/engine/run-goal.js");
  const f = await fixture();
  const { db } = hostStorage();
  const source: import("../packages/desktop/src/main/desktop-host/session-v2-methods.js").SessionV2Storage =
    {
      ...f.adapter,
      inputReservation: (...args) => db.request("session-v2/inputReservation", args),
      inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
      rejectInput: (...args) => db.request("session-v2/rejectInput", args),
    };
  f.turn("first", "done");
  f.manager.saveStateOrUpdateFields(f.state, { status: "completed" });
  const sid = f.address.sessionId;
  const manager = new SessionManager(f.manager.getStorageDir());
  const state = manager.readSessionState(sid)!;
  const goal = { goalId: "goal", revision: 1, objective: "finish" };
  expect(manager.saveActiveGoal(state, goal)).toBe(true);
  expect(manager.markGoalWaiting(state, goal, "user", { question: { text: "继续吗？" } })).toBe(
    true,
  );
  const { methods, phone } = f.endpoints(source, true, true);
  let turns = 0;
  const im = boundSessionInputs({
    sessions: methods,
    authority: { ...phone(), key: "im-bound", principal: "im-bound", version: 3 },
    hostId: source.hostId,
    ready: () => true,
    startWorker() {},
    idle: async () => true,
    async dispatch(params, ctx) {
      turns++;
      ctx.progress.handedOff();
      const options = params as Parameters<typeof captureRunGoalWrite>[1];
      const admitted = resolveRunGoal({
        options: { ...options, goalWrite: captureRunGoalWrite(manager, options) },
        session: manager.resume(sid),
        sessionManager: manager,
        configGoal: undefined,
        isSubAgent: false,
        sid,
        onStream: undefined,
      });
      if (admitted.normalizedGoal?.goalId === goal.goalId) ctx.progress.accepted();
      return { ok: true };
    },
  });
  cleanup.push(im.close);
  await im.enqueue({
    sessionId: sid,
    clientMessageId: "im-session:wechat:reply",
    text: "继续",
    fromOwner: true,
  });
  await im.resume();
  await im.resume();
  expect(turns).toBe(1);
  const current = manager.readSessionState(sid)?.goalLifecycle;
  expect(current).toMatchObject({ goalId: goal.goalId, phase: "active" });
  expect(current?.phase === "active" && current.question).toBeUndefined();
});

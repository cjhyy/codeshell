// A Hub stopped mid-reply after accepting input: the real output writer has
// flushed a text_delta but no terminal frame. On restart the Host answers
// running=false. Reopening or reconnecting must allow exactly one follow-up.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  buildWrappedOnStream,
  createRunOutputJournalPolicy,
} from "../../core/src/engine/run-stream.js";
import { SessionLiveDecisions, SessionLiveSource } from "../../host/dist/index.session-v2.js";
import { isHubHistoryMethod } from "../../server/src/serve/hub-session-history.js";
import {
  createHubSessionInput,
  type HubSessionConnection,
} from "../../server/src/serve/hub-session-input.js";
import { createSessionIndex } from "../../server/src/session-index.js";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { useHubController } from "./useHubController.js";

type Request = { id: string; method: string; params: Record<string, unknown> };
type Reply = { result?: unknown; error?: unknown; run?: { finish(rejection?: string): unknown } } | undefined;

const hubProject = "fixture-hub-project";
const sessionId = "restart-chat";
const submit = "session-v2/sessions/submitInput";
const originalFetch = globalThis.fetch;
const OriginalSocket = globalThis.WebSocket;
const cleanups: Array<() => Promise<void> | void> = [];

/** User and reply texts the Hub shows from its shared v3 feed, in order. */
function shownRows(app: ReturnType<typeof useHubController>, type?: "agentMessage") {
  const feed = app.sessionFeed;
  return [
    ...(feed?.items ?? []).flatMap((item) =>
      (item.type === "userMessage" || item.type === "agentMessage") && (!type || item.type === type)
        ? [item.text.text]
        : [],
    ),
    ...(type ? [] : (feed?.optimistic ?? []).map((input) => input.text)),
  ];
}

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static respond?: (request: Request, socket: Socket) => unknown;
  readyState = 0;
  onclose?: (event: { code: number }) => void;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  send(raw: string) {
    const response = Socket.respond?.(JSON.parse(raw) as Request, this);
    if (response instanceof Promise)
      void response.then(
        (answer) => answer !== undefined && this.readyState === 1 && this.deliver(answer),
      );
    else if (response !== undefined) queueMicrotask(() => this.deliver(response));
  }
}

/** The real Hub stack, dispatched per socket as headless-server does: v3
 * directory and history reads, then the Session input handler. A restart
 * replaces the SessionManager, index and handler over the same storage. */
function realHub(root: string, running: (sessionId: string) => boolean) {
  const cwd = join(root, "work");
  const data = join(root, "data");
  const storage = join(root, "sessions");
  mkdirSync(cwd);
  const start = () => {
    const sessions = new SessionManager(storage);
    const index = createSessionIndex(storage, { historyDirectory: join(data, "session-v2") });
    const input = createHubSessionInput(data, cwd, hubProject, sessions, undefined, () => index);
    return { sessions, index, input };
  };
  let stack = start();
  let rejectNext = false;
  const fixtureConnection: HubSessionConnection = {};
  const stop = async () => {
    stack.input.close();
    await stack.index.close();
  };
  cleanups.push(() => stop());
  const decisions = new SessionLiveDecisions({ publish: () => true });
  const source = new SessionLiveSource();
  const sockets = new WeakMap<
    Socket,
    { connection: HubSessionConnection; waiting: Map<unknown, (reply: unknown) => void> }
  >();
  const bind = (socket: Socket) => {
    let bound = sockets.get(socket);
    if (bound) return bound;
    const connection: HubSessionConnection = {};
    const waiting = new Map<unknown, (reply: unknown) => void>();
    const login = { username: "fixture", isAuthorized: () => socket.readyState !== 3 };
    connection.directory = stack.input.connectDirectory!(connection, {
      login,
      source,
      decisions,
      backlogged: () => false,
      live: (id) => ({ running: running(id), pendingApprovals: 0, pendingQuestions: 0 }),
      send: (line) => {
        const message = JSON.parse(line) as { id?: unknown };
        const answer = waiting.get(message.id);
        waiting.delete(message.id);
        if (answer) answer(message);
        else if (socket.readyState === 1) queueMicrotask(() => socket.deliver(message));
        return true;
      },
    });
    cleanups.push(() => connection.directory?.close());
    bound = { connection, waiting };
    sockets.set(socket, bound);
    return bound;
  };
  let pending = 0;
  const track = <T,>(work: Promise<T>) => {
    pending++;
    return work.finally(() => pending--);
  };
  return {
    cwd,
    rejectOnce() { rejectNext = true; },
    /** Waits until every read the Hub started has answered (index reads take real time). */
    async settled() {
      for (let quiet = 0, i = 0; quiet < 3 && i < 500; i++) {
        for (let j = 0; j < 12; j++) await flushMicrotasks();
        quiet = pending ? 0 : quiet + 1;
        await new Promise((resolve) => setTimeout(resolve, pending ? 10 : 1));
      }
    },
    get sessions() {
      return stack.sessions;
    },
    ask: (method: string, params: unknown) =>
      stack.input.handle(method, params, "fixture", fixtureConnection) as Reply,
    restart: async () => {
      await stop();
      stack = start();
    },
    /** One browser request; undefined when the Hub does not own the method. */
    answer(request: Request, socket: Socket, onRun?: (run: unknown) => void): unknown {
      const { id, method, params } = request;
      const { connection, waiting } = bind(socket);
      if (connection.directory?.handles(method))
        return track(
          new Promise((resolve) => {
            waiting.set(id, resolve);
            void connection.directory!.handle(method, id, params);
          }),
        );
      if (isHubHistoryMethod(method) && stack.input.history)
        return track(
          stack.input.history
            .read({ method, id, params }, connection, {
              username: "fixture",
              isAuthorized: () => socket.readyState !== 3,
            })
            .then((line) => JSON.parse(line) as unknown),
        );
      const reply = stack.input.handle(method, params, "fixture", connection) as Reply;
      if (!reply) return undefined;
      if (reply.run) {
        onRun?.(reply.run);
        const reason = rejectNext ? "settings changed" : undefined;
        rejectNext = false;
        return { id, result: reply.run.finish(reason) };
      }
      return { id, ...reply };
    },
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = OriginalSocket;
  setApiProject(null);
  setApiWorkspace(undefined);
});

function environment() {
  ensureMiniDom();
  Socket.instances = [];
  Socket.respond = undefined;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  setApiProject("12345678-1234-1234-1234-1234567890ab");
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  let location = new URL("http://localhost/");
  for (const [target, name, descriptor] of [
    [window, "location", { get: () => location }],
    [globalThis, "location", { get: () => location }],
    [
      window,
      "history",
      {
        value: {
          state: null,
          replaceState(_s: unknown, _u: string, url: string | URL) {
            location = new URL(String(url), location);
          },
        },
      },
    ],
  ] as const) {
    const previous = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, ...descriptor });
    cleanups.push(() => {
      if (previous) Object.defineProperty(target, name, previous);
      else delete (target as Record<string, unknown>)[name];
    });
  }
}

/** Real Hub stack (input handler, SQLite directory, session index) and output writer. */
async function interruptedHub(terminal: boolean, cold: boolean) {
  environment();
  const root = mkdtempSync(join(tmpdir(), "hub-restart-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let live = !cold;
  const real = realHub(root, (id) => id === sessionId && live);
  const { cwd, ask } = real;
  const hello = ask("initialize", {
    sessionVersions: [3],
    ordinaryInput: true,
    inputReceipts: true,
  })!.result as { hostId: string };
  const key = {
    hostId: hello.hostId,
    sessionId,
    projectId: hubProject,
    operationId: "op-A",
    inputId: "in-A",
  };
  const receipt = () =>
    (real.ask("session-v2/sessions/getInputReceipt", key)!.result as { status: string }).status;
  const start = ask(submit, { ...key, channel: "native", input: { task: "A" } })!
    .run as unknown as {
    finish(): unknown;
    workerParams: { workspaceContext: { sessionMainRootId: string }; sessionInputToken: string };
  };
  start.finish();
  const { workspaceContext, sessionInputToken } = start.workerParams;
  const sessions = real.sessions;
  const bundle = sessions.create(cwd, "fixture", "openai", sessionId);
  sessions.saveStateOrUpdateFields(bundle.state, {
    project: { projectId: hubProject, mainRootId: workspaceContext.sessionMainRootId },
    sessionV2CreatedAt: bundle.state.startedAt,
  });
  const anchor = bundle.transcript.append("message", {
    role: "user",
    content: "A",
    clientMessageId: "in-A",
    sessionInputToken,
  });
  sessions.startSessionRun(bundle.state, anchor.id, "in-A");
  expect(receipt()).toBe("accepted");

  const seen: string[] = [];
  const stream = buildWrappedOnStream({
    getSession: () => bundle,
    setLatestTodos: () => {},
    userOnStream: (event) => void seen.push(event.type),
    outputJournal: {
      ...createRunOutputJournalPolicy(
        sessions,
        () => bundle,
        () => anchor.id,
      ),
      deltaFlushMs: 15,
    },
  });
  stream({ type: "session_started", sessionId, promptTokens: 1 });
  stream({ type: "stream_request_start", turnNumber: 1 });
  stream({ type: "text_delta", text: "part one" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(seen).toContain("output_checkpoint");
  if (terminal) {
    stream({ type: "turn_complete", reason: "completed" });
    stream.finish();
  }
  // The process stops: a new SessionManager, index and input handler, no live run.
  const restart = async () => {
    await real.restart();
    expect(receipt()).toBe("accepted");
  };
  if (cold) await restart();

  let revision = live ? 1 : 0;
  const writes: string[] = [];
  const idleAnswers: number[] = [];
  Socket.respond = (request, socket) => {
    const { id, method, params } = request;
    if (method === "serve/sessionRunStatus") {
      const ids = params.sessionIds as string[];
      if (ids.includes(sessionId) && !live) idleAnswers.push(revision);
      return {
        id,
        result: {
          revision,
          sessions: ids.map((item) => ({ sessionId: item, running: item === sessionId && live })),
        },
      };
    }
    if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
    if (method === "agent/query") return { id, result: { type: "sessions", data: [] } };
    if (method === submit || method === "agent/run") writes.push(method);
    const out = real.answer(request, socket);
    if (process.env.DBG_HUB)
      void Promise.resolve(out).then((o) =>
        console.log(
          "DBGQ",
          Socket.instances.indexOf(socket),
          method,
          JSON.stringify(o).slice(0, 300),
        ),
      );
    return out;
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const step = (fn: () => unknown) =>
    act(async () => {
      await fn();
      await real.settled();
    });
  const socket = () => Socket.instances.at(-1)!;
  const open = () =>
    step(() => {
      socket().readyState = 1;
      socket().onopen?.();
    });
  const select = () => step(() => app().selectSession(sessionId));
  await open();
  await select();
  return {
    app,
    select,
    writes,
    idleAnswers,
    reconnect: async () => {
      live = false;
      revision = 0;
      await restart();
      await step(() => {
        socket().close();
        app().retryConnection();
      });
      await open();
    },
    attempt: async () => {
      await step(() => app().setDraft("follow up"));
      let sent = false;
      await step(() => {
        sent = app().send();
      });
      return sent;
    },
    text: () => shownRows(app(), "agentMessage").join(""),
  };
}

for (const cold of [true, false])
  for (const terminal of [true, false])
    test(`real output writer after restart: ${terminal ? "completed" : "interrupted"} reply, ${cold ? "new page" : "reconnect"}`, async () => {
      const f = await interruptedHub(terminal, cold);
      if (!cold) {
        expect(f.app().running).toBe(true);
        await f.reconnect();
      }
      await f.select();
      expect(f.idleAnswers).toEqual([0, 0]);
      expect(f.app().loading).toBe(false);
      expect(f.app().uncertain).toBe(false);
      expect(f.app().approvals).toHaveLength(0);
      // Durable fragments stay; only the replayed run state yields to the Host.
      expect(f.text()).toBe("part one");
      expect(f.app().chat.run).toBe(terminal ? "completed" : "idle");
      expect(f.app().sessionFeed?.turns.map((turn) => turn.status)).toEqual([
        terminal ? "completed" : "inProgress",
      ]);
      expect(f.writes).toEqual([]);
      expect(await f.attempt()).toBe(true);
      // The follow-up is sent once; nothing replays the original input.
      expect(f.writes).toEqual([submit]);
      expect(await f.attempt()).toBe(false);
      expect(f.writes).toEqual([submit]);
    });

type ReceiptMode = "held" | "failFirst" | "unknown";

/** Input A sent from this page stays unverified across a real Hub restart. */
async function unverifiedInput(
  terminal: boolean,
  mode: ReceiptMode,
  hostRunning = false,
  statusUnanswered = false,
) {
  environment();
  const root = mkdtempSync(join(tmpdir(), "hub-receipt-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let restarted = false;
  const real = realHub(root, () => restarted && hostRunning);
  const { cwd } = real;
  const writes: Array<{ params: Record<string, unknown>; run: unknown }> = [];
  const held: unknown[] = [];
  let receiptReads = 0;
  const statusRequests: Request[] = [];
  Socket.respond = (request, socket) => {
    const { id, method, params } = request;
    if (method === "serve/sessionRunStatus" && restarted && statusUnanswered) {
      statusRequests.push(request);
      return undefined;
    }
    if (method === "serve/sessionRunStatus")
      return {
        id,
        result: {
          revision: 0,
          sessions: (params.sessionIds as string[]).map((item) => ({
            sessionId: item,
            running: restarted && hostRunning,
          })),
        },
      };
    if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
    if (method === "agent/query") return { id, result: { type: "sessions", data: [] } };
    const reply = real.answer(request, socket, (run) => writes.push({ params, run }));
    if (method === "session-v2/sessions/getInputReceipt" && restarted) {
      receiptReads++;
      const answer = reply as { result?: object };
      if (mode === "unknown")
        return { id, result: { ...answer.result, status: "unknown", turnId: undefined } };
      if ((mode === "held" || mode === "failFirst") && receiptReads === 1)
        return {
          id,
          error: { code: -32000, message: "Hub session request could not be verified" },
        };
      if (mode === "held") {
        held.push(reply);
        return undefined;
      }
    }
    return reply;
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const step = (fn: () => unknown) =>
    act(async () => {
      await fn();
      await real.settled();
    });
  const socket = () => Socket.instances.at(-1)!;
  const connect = () =>
    step(() => {
      socket().readyState = 1;
      socket().onopen?.();
    });
  const attempt = async (text: string, queue?: boolean) => {
    await step(() => app().setDraft(text));
    let sent = false;
    await step(() => {
      sent = app().send(queue ? { queue } : undefined);
    });
    return sent;
  };
  await connect();
  const id = app().activeId;
  expect(await attempt("A")).toBe(true);
  expect(app().uncertain).toBe(true);
  // The worker records A and streams part of a reply before the Hub stops.
  const { params, run } = writes[0]!;
  const { workerParams } = run as {
    workerParams: { workspaceContext: { sessionMainRootId: string }; sessionInputToken: string };
  };
  const sessions = real.sessions;
  const bundle = sessions.create(cwd, "fixture", "openai", id);
  sessions.saveStateOrUpdateFields(bundle.state, {
    project: { projectId: hubProject, mainRootId: workerParams.workspaceContext.sessionMainRootId },
    sessionV2CreatedAt: bundle.state.startedAt,
  });
  const anchor = bundle.transcript.append("message", {
    role: "user",
    content: "A",
    clientMessageId: params.inputId,
    sessionInputToken: workerParams.sessionInputToken,
  });
  sessions.startSessionRun(bundle.state, anchor.id, String(params.inputId));
  const stream = buildWrappedOnStream({
    getSession: () => bundle,
    setLatestTodos: () => {},
    userOnStream: () => {},
    outputJournal: {
      ...createRunOutputJournalPolicy(
        sessions,
        () => bundle,
        () => anchor.id,
      ),
      deltaFlushMs: 15,
    },
  });
  await step(() =>
    socket().deliver({
      method: "serve/sessionStatus",
      params: { sessionId: id, running: true, revision: 7 },
    }),
  );
  stream({ type: "session_started", sessionId: id, promptTokens: 1 });
  stream({ type: "stream_request_start", turnNumber: 1 });
  stream({ type: "text_delta", text: "part one" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  if (terminal) {
    stream({ type: "turn_complete", reason: "completed" });
    stream.finish();
  }
  await step(() => socket().close());
  await real.restart();
  restarted = true;
  globalThis.fetch = (async () =>
    Response.json({
      sessions: [{ sessionId: id, running: false, cwd, startedAt: 1 }],
    })) as typeof fetch;
  await step(() => app().retryConnection());
  await connect();
  expect(receiptReads).toBe(1);
  if (mode === "held") await step(() => app().selectSession(id));
  return {
    app,
    step,
    attempt,
    socket,
    id,
    statusRequests,
    /** Answer held run-status requests for this Session. */
    answerStatus: (requests: Request[], revision: number, running: boolean) =>
      step(() => {
        for (const request of requests)
          socket().deliver({
            id: request.id,
            result: { revision, sessions: [{ sessionId: id, running }] },
          });
      }),
    rejectOnce: real.rejectOnce,
    keys: () => writes.map(w => w.params.inputId),
    tasks: () => writes.map((write) => (write.params.input as { task: string }).task),
    rows: () => shownRows(app()),
    releaseReceipts: () =>
      step(() => {
        for (const answer of held.splice(0)) socket().deliver(answer);
      }),
    status: (running: boolean, revision: number) =>
      step(() =>
        socket().deliver({
          method: "serve/sessionStatus",
          params: { sessionId: id, running, revision },
        }),
      ),
  };
}

for (const terminal of [false, true])
  test(`a late accepted receipt after restart unlocks one follow-up (${terminal ? "completed" : "interrupted"})`, async () => {
    const f = await unverifiedInput(terminal, "held");
    expect(f.rows()).toEqual(["A", "part one"]);
    // Until the receipt is verified the replayed run and the input stay protected.
    expect(f.app().uncertain).toBe(true);
    expect(await f.attempt("follow")).toBe(false);
    await f.releaseReceipts();
    expect(f.app().uncertain).toBe(false);
    expect(f.app().chat.run).toBe(terminal ? "completed" : "idle");
    expect(f.rows()).toEqual(["A", "part one"]);
    expect(await f.attempt("follow")).toBe(true);
    expect(f.tasks()).toEqual(["A", "follow"]);
  });

test("a receipt verified only by the periodic retry after restart unlocks one follow-up", async () => {
  const f = await unverifiedInput(false, "failFirst");
  expect(f.app().uncertain).toBe(true);
  expect(await f.attempt("follow")).toBe(false);
  await f.step(() => new Promise((resolve) => setTimeout(resolve, 2_700)));
  expect(f.app().uncertain).toBe(false);
  expect(f.app().chat.run).toBe("idle");
  expect(await f.attempt("follow")).toBe(true);
  expect(f.tasks()).toEqual(["A", "follow"]);
});

test("an accepted receipt does not unlock a Session the Host still runs", async () => {
  const f = await unverifiedInput(false, "held", true);
  await f.releaseReceipts();
  expect(f.app().uncertain).toBe(false);
  expect(f.app().chat.run).toBe("running");
  expect(await f.attempt("follow")).toBe(false);
  expect(f.tasks()).toEqual(["A"]);
});

test.each(["next", "retry"])("a rejected Hub head stays visible without blocking %s", async action => {
  const f = await unverifiedInput(false, "held");
  await f.status(true, 5);
  await f.releaseReceipts();
  expect(await f.attempt("refused", true)).toBe(true);
  f.rejectOnce();
  await f.status(false, 6);
  const failed = f.app().turnQueue?.state?.entries[0];
  expect(failed).toMatchObject({ status: "failed", retryable: true, ownDevice: true });
  // The harness does not execute a subsequent run. Its receipt remains
  // unknown, so exercise these two independent actions on fresh fixtures.
  if (action === "next") expect(await f.attempt("next")).toBe(true);
  else await f.step(() => f.app().turnQueue!.retry(failed!.id));
  await f.status(false, 7);
  await f.status(false, 8);
  expect(f.tasks()).toEqual(["A", "refused", action === "next" ? "next" : "refused"]);
  expect(new Set(f.keys()).size).toBe(3);
});

test.each(["claim", "submit-cancel", "submit-retry"])("Hub switches sessions with an outstanding queue %s", async phase => {
  const f = await unverifiedInput(false, "held");
  await f.status(true, 5);
  await f.releaseReceipts();
  expect(await f.attempt("waiting", true)).toBe(true);
  const item = f.app().turnQueue!.state!.entries[0]!;
  const socket = f.socket();
  const normal = Socket.respond!;
  const sent: unknown[] = [];
  let delayed: Promise<unknown> | undefined;
  const resolutions: unknown[] = [];
  Socket.respond = (request, target) => {
    const action = request.method === "session-v2/sessions/queue"
      ? request.params.action as { kind: string; outcome?: string } : undefined;
    if (action?.kind === "resolve") resolutions.push(action.outcome);
    if (request.method === submit) {
      sent.push(request.params.inputId);
      if (phase !== "claim" && !delayed) {
        // Lose the message after it leaves the page, before any Host reservation.
        delayed = Promise.resolve({ id: request.id, error: { code: -32603, message: "unknown" } });
        return;
      }
    }
    const reply = normal(request, target);
    if (action?.kind === "claim" && phase === "claim" && !delayed) {
      // The real directory writer commits before the page gets its token.
      delayed = Promise.resolve(reply);
      return;
    }
    return reply;
  };
  await f.status(false, 6);
  expect(delayed).toBeDefined();
  const response = await delayed!;
  await f.step(() => f.app().newSession());
  expect(f.app().activeId).not.toBe(f.id);
  expect(f.socket()).toBe(socket);
  await f.step(() => socket.deliver(response));
  expect(resolutions).toEqual([phase === "claim" ? "queued" : "unconfirmed"]);
  expect(sent).toEqual(phase === "claim" ? [] : [item.clientMessageId]);
  // Keep A busy on re-selection so we can inspect the actual stored head.
  await f.status(true, 7);
  await f.step(() => f.app().selectSession(f.id));
  const head = f.app().turnQueue?.state?.entries[0];
  expect(head).toMatchObject({ id: item.id, status: phase === "claim" ? "queued" : "uncertain" });
  if (phase !== "claim") {
    expect(head).toMatchObject({ removable: true, retryable: true });
    await f.status(false, 8);
    expect(sent).toEqual([item.clientMessageId]);
    if (phase === "submit-retry") {
      await f.step(() => f.app().turnQueue!.retry(item.id));
      await f.releaseReceipts();
      await f.status(false, 9);
      expect(sent).toEqual([item.clientMessageId, item.clientMessageId]);
      expect(f.tasks()).toEqual(["A", "waiting"]);
      return;
    }
    await f.step(() => f.app().turnQueue!.cancel(item.id));
    expect(f.app().turnQueue?.state?.entries ?? []).toEqual([]);
    expect(f.tasks()).toEqual(["A"]);
  } else {
    expect(sent).toEqual([]);
    await f.status(false, 8);
    expect(f.tasks()).toEqual(["A", "waiting"]);
  }
  await f.status(false, 9);
  expect(sent).toEqual([item.clientMessageId]);
});

test("explicitly queued Hub work waits for the new run to end and drains only once", async () => {
  const f = await unverifiedInput(false, "held");
  await f.status(true, 5);
  expect(await f.attempt("blocked", true)).toBe(false);
  await f.releaseReceipts();
  expect(await f.attempt("follow", true)).toBe(true);
  expect(f.tasks()).toEqual(["A"]);
  expect(f.app().turnQueue?.state?.entries.map(e => e.text)).toEqual(["follow"]);
  await f.status(false, 6);
  expect(f.tasks()).toEqual(["A", "follow"]);
  await f.status(false, 7);
  expect(f.tasks()).toEqual(["A", "follow"]);
});

test("an accepted receipt does not undo a newer run start", async () => {
  const f = await unverifiedInput(false, "held");
  await f.status(true, 5);
  await f.releaseReceipts();
  expect(f.app().chat.run).toBe("running");
  expect(await f.attempt("follow")).toBe(false);
  // The newer run ends: input opens again, once.
  await f.status(false, 6);
  expect(f.app().chat.run).toBe("idle");
  expect(await f.attempt("follow")).toBe(true);
  expect(f.tasks()).toEqual(["A", "follow"]);
});

test("an unknown receipt after restart keeps the input protected", async () => {
  const f = await unverifiedInput(false, "unknown");
  expect(f.app().uncertain).toBe(true);
  expect(f.app().running).toBe(true);
  expect(await f.attempt("follow")).toBe(false);
  expect(f.tasks()).toEqual(["A"]);
});

test("a receipt accepted while another Session is shown applies when it is selected again", async () => {
  const f = await unverifiedInput(false, "held");
  await f.step(() => f.app().newSession());
  await f.releaseReceipts();
  await f.step(() => f.app().selectSession(f.id));
  expect(f.app().uncertain).toBe(false);
  expect(f.app().chat.run).toBe("idle");
  expect(await f.attempt("follow")).toBe(true);
  expect(f.tasks()).toEqual(["A", "follow"]);
});

// After the receipt is accepted a history refresh can land before the Host's
// answer to the new status query. Idle states from before the confirmation,
// known or still in flight, must not unlock the replayed run.
for (const earlier of ["known", "in flight"] as const)
  test(`an idle state ${earlier} before the receipt does not unlock the replayed run`, async () => {
    const f = await unverifiedInput(false, "held", false, true);
    const before = f.statusRequests.splice(0);
    expect(before.length).toBeGreaterThan(0);
    if (earlier === "known") await f.answerStatus(before, 0, false);
    await f.releaseReceipts();
    expect(f.app().uncertain).toBe(false);
    const after = f.statusRequests.splice(0);
    expect(after).toHaveLength(1);
    if (earlier === "in flight") await f.answerStatus(before, 0, false);
    await f.step(() => f.socket().deliver({ method: "serve/sessionsChanged", params: {} }));
    expect(f.app().chat.run).toBe("running");
    expect(await f.attempt("follow")).toBe(false);
    // The answer requested after the confirmation decides: idle, once.
    await f.answerStatus(after, 1, false);
    expect(f.app().chat.run).toBe("idle");
    expect(await f.attempt("follow")).toBe(true);
    expect(f.tasks()).toEqual(["A", "follow"]);
  });

test("a failed status query after the receipt keeps the run protected until the Host answers", async () => {
  const f = await unverifiedInput(false, "held", false, true);
  await f.answerStatus(f.statusRequests.splice(0), 0, false);
  await f.releaseReceipts();
  const after = f.statusRequests.splice(0);
  await f.step(() => {
    for (const request of after)
      f.socket().deliver({ id: request.id, error: { code: -32603, message: "try later" } });
  });
  await f.step(() => f.socket().deliver({ method: "serve/sessionsChanged", params: {} }));
  expect(f.app().chat.run).toBe("running");
  expect(await f.attempt("follow")).toBe(false);
  // Selecting the conversation again asks the Host once more.
  await f.step(() => f.app().selectSession(f.id));
  await f.answerStatus(f.statusRequests.splice(0), 2, false);
  expect(f.app().chat.run).toBe("idle");
  expect(await f.attempt("follow")).toBe(true);
  expect(f.tasks()).toEqual(["A", "follow"]);
});

test("a newer busy broadcast outranks the idle answer to the post-receipt query", async () => {
  const f = await unverifiedInput(false, "held", false, true);
  await f.answerStatus(f.statusRequests.splice(0), 0, false);
  await f.releaseReceipts();
  await f.status(true, 3);
  await f.answerStatus(f.statusRequests.splice(0), 1, false);
  expect(f.app().chat.run).toBe("running");
  expect(await f.attempt("follow")).toBe(false);
  await f.status(false, 4);
  expect(await f.attempt("follow")).toBe(true);
  expect(f.tasks()).toEqual(["A", "follow"]);
});

type Fixture = Awaited<ReturnType<typeof unverifiedInput>>;
const outputPage = "session-v2/sessions/changes";
const runStatus = "serve/sessionRunStatus";

/** From now on every request waits; replies go out only when the test says. */
function inOrder(f: Fixture) {
  const normal = Socket.respond!;
  const queue: Request[] = [];
  const sent: Request[] = [];
  let restoring = false;
  Socket.respond = (request, socket) => {
    sent.push(request);
    if (request.method === "initialize") restoring = true;
    if (request.method === runStatus) restoring = false;
    if (
      restoring ||
      (![outputPage, runStatus, submit, "session-v2/sessions/getInputReceipt"].includes(
        request.method,
      ) &&
        request.params.type !== "compact")
    )
      return normal(request, socket);
    queue.push(request);
    return undefined;
  };
  const reply = (request: Request, fail: boolean) =>
    f.step(async () =>
      f
        .socket()
        .deliver(
          fail
            ? { id: request.id, error: { code: -32603, message: "temporary" } }
            : await normal(request, f.socket()),
        ),
    );
  return {
    queue,
    methods: () => queue.map((request) => request.method),
    /** Input that left this page: ordinary input or a compaction command. */
    writes: () =>
      sent.filter((request) => request.method === submit || request.params.type === "compact"),
    next: () => reply(queue.shift()!, false),
    answer: (method: string, fail = false) => {
      const index = queue.findIndex((request) => request.method === method);
      expect(index).toBeGreaterThanOrEqual(0);
      return reply(queue.splice(index, 1)[0]!, fail);
    },
    drain: async (fail = false) => {
      for (let i = 0; i < 20 && queue.length; i++) {
        const request = queue.shift()!;
        await reply(
          request,
          fail && (request.method === outputPage || request.method === runStatus),
        );
      }
      expect(queue).toHaveLength(0);
    },
  };
}

/** The first receipt check after restart fails; the user selects the still
 * visible conversation again and its replies arrive in request order until
 * the receipt is accepted. History and run state are then read again. */
async function acceptedOnReselect(terminal: boolean, text: string) {
  const f = await unverifiedInput(terminal, "failFirst");
  expect(f.app().uncertain).toBe(true);
  expect(f.rows()).toEqual(["A", "part one"]);
  await f.step(() => f.app().setDraft(text));
  const rpc = inOrder(f);
  await f.step(() => void f.app().selectSession(f.id));
  for (let i = 0; i < 10 && f.app().uncertain; i++) await rpc.next();
  expect(f.app().uncertain).toBe(false);
  expect(rpc.methods()).toEqual([outputPage, runStatus]);
  return { f, rpc };
}

for (const kind of ["message", "command"] as const)
  for (const order of ["history first", "state first", "both fail", "newer busy"] as const)
    test(`a ${kind} waits for the Host's state after reselecting a confirmed interrupted run (${order})`, async () => {
      const text = kind === "command" ? "  /compact  " : "  follow up\n  ";
      const { f, rpc } = await acceptedOnReselect(false, text);
      const submitDraft = () =>
        f.step(() => {
          if (kind === "command") f.app().compaction!.submit();
          else f.app().send();
        });
      const closed = async () => {
        expect(f.app().chat.run).toBe("running");
        expect(f.app().running).toBe(true);
        await submitDraft();
        expect(rpc.writes()).toHaveLength(0);
        expect(f.app().draft).toBe(text);
      };
      // The receipt is confirmed; neither read has answered yet.
      await closed();
      if (order === "history first") {
        await rpc.answer(outputPage);
        await closed();
      }
      if (order === "both fail") {
        await rpc.drain(true);
        await closed();
        // No retry loop: the page waits for the user.
        expect(rpc.queue).toHaveLength(0);
        await f.step(() => void f.app().selectSession(f.id));
        await closed();
      }
      if (order === "newer busy") {
        await f.status(true, 3);
        await rpc.drain();
        await closed();
        await f.status(false, 4);
      }
      if (order === "state first") await rpc.answer(runStatus);
      await rpc.drain();
      expect(f.app().chat.run).toBe("idle");
      expect(f.rows()).toEqual(["A", "part one"]);
      // Nothing is sent on the user's behalf; one action sends once.
      expect(rpc.writes()).toHaveLength(0);
      expect(f.app().draft).toBe(text);
      await submitDraft();
      await rpc.drain();
      expect(rpc.writes()).toHaveLength(1);
      expect(rpc.writes()[0]!.params.sessionId).toBe(f.id);
      expect(f.app().draft).toBe("");
    });

for (const kind of ["message", "command"] as const)
  test(`a ${kind} continues a completed run as soon as its receipt is confirmed on reselect`, async () => {
    const text = kind === "command" ? "/compact" : "follow up";
    const { f, rpc } = await acceptedOnReselect(true, text);
    expect(f.app().chat.run).toBe("completed");
    await f.step(() => {
      if (kind === "command") f.app().compaction!.submit();
      else f.app().send();
    });
    await rpc.drain();
    expect(rpc.writes()).toHaveLength(1);
    // A command has started, or the next message is still unverified.
    if (kind === "message") expect(f.app().uncertain).toBe(true);
    else expect(f.app().chat.run).not.toBe("idle");
  });

// After a confirmed idle state the user sends; a newer run start arrives while
// the input is still being prepared. Nothing leaves the page and the composer
// keeps what was sent and what was typed since.
for (const who of ["this", "another"] as const)
  test(`a message being prepared when ${who} Session starts running`, async () => {
    const f = await unverifiedInput(false, "held");
    await f.releaseReceipts();
    expect(f.app().chat.run).toBe("idle");
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) =>
      init?.method === "PUT" && String(input).includes("/uploads/")
        ? Response.json({ id: "kept-file", name: "kept.txt", mimeType: "text/plain", size: 4 })
        : previousFetch(input, init)) as typeof fetch;
    const text = "  next step\n  ";
    await f.step(() => f.app().setDraft(text));
    await f.step(() => f.app().addFiles([new File(["kept"], "kept.txt")] as unknown as FileList));
    const rpc = inOrder(f);
    // v3 already knows the project. The final admission check happens
    // synchronously before submission, with the uploaded file still in the draft.
    await f.step(() =>
      f.socket().deliver({
        method: "serve/sessionStatus",
        params: {
          sessionId: who === "this" ? f.id : "other-chat",
          running: true,
          revision: 3,
        },
      }),
    );
    await f.step(() => {
      expect(f.app().send()).toBe(who === "another");
    });
    if (who === "another") {
      expect(rpc.writes().map((request) => request.params.input)).toEqual([
        { task: text.trim(), displayText: text.trim(), uploadIds: ["kept-file"] },
      ]);
      return;
    }
    const kept = { text, files: ["kept-file"] };
    const composer = () => ({ text: f.app().draft, files: f.app().files.map((file) => file.id) });
    expect(rpc.writes()).toHaveLength(0);
    expect(composer()).toEqual(kept);
    expect(f.app().uncertain).toBe(false);
    expect(f.app().chat.run).toBe("running");
    expect(f.rows()).toEqual(["A", "part one"]);
    // The run ends: still nothing is sent until the user asks, then once.
    await f.status(false, 4);
    await rpc.drain();
    expect(rpc.writes()).toHaveLength(0);
    expect(composer()).toEqual(kept);
    await f.step(() => void f.app().send());
    for (let i = 0; i < 10 && rpc.queue.some((request) => request.method !== submit); i++)
      await rpc.next();
    expect(rpc.writes().map((request) => request.params.input)).toEqual([
      { task: kept.text.trim(), displayText: kept.text.trim(), uploadIds: ["kept-file"] },
    ]);
  });

for (const who of ["this", "another"] as const)
  test(`/compact after ${who} Session starts running again`, async () => {
    const f = await unverifiedInput(false, "held");
    await f.releaseReceipts();
    expect(f.app().chat.run).toBe("idle");
    await f.step(() => f.app().setDraft("  /compact  "));
    const rpc = inOrder(f);
    await f.step(() =>
      f.socket().deliver({
        method: "serve/sessionStatus",
        params: {
          sessionId: who === "this" ? f.id : "other-chat",
          running: true,
          revision: 3,
        },
      }),
    );
    await f.step(() => f.app().compaction!.submit());
    if (who === "another") {
      expect(rpc.writes().map((request) => request.params.sessionId)).toEqual([f.id]);
      expect(f.app().draft).toBe("");
      return;
    }
    expect(rpc.writes()).toHaveLength(0);
    expect(f.app().draft).toBe("  /compact  ");
    await f.status(false, 4);
    await rpc.drain();
    expect(rpc.writes()).toHaveLength(0);
    await f.step(() => f.app().compaction!.submit());
    expect(rpc.writes().map((request) => request.params.sessionId)).toEqual([f.id]);
  });

/** The connection drops while both reads after the confirmation are pending;
 * their replies are lost with it. A late reply on the old socket is ignored. */
async function reconnect(f: Fixture, rpc: ReturnType<typeof inOrder>) {
  const lost = f.socket();
  const stale = rpc.queue.splice(0).find((request) => request.method === runStatus);
  await f.step(() => lost.close());
  await f.step(() => f.app().retryConnection());
  await f.step(() => {
    f.socket().readyState = 1;
    f.socket().onopen?.();
  });
  expect(f.socket()).not.toBe(lost);
  expect(rpc.methods()[0]).toBe(runStatus);
  if (stale)
    await f.step(() =>
      lost.deliver({
        id: stale.id,
        result: { revision: 99, sessions: [{ sessionId: f.id, running: false }] },
      }),
    );
}

for (const kind of ["message", "command"] as const)
  for (const order of [
    "pending",
    "state fails",
    "both fail",
    "busy then older idle",
    "twice",
    "fresh idle",
  ] as const)
    test(`a ${kind} after reconnecting a confirmed interrupted run waits for this connection (${order})`, async () => {
      const text = kind === "command" ? "  /compact  " : "  follow up\n  ";
      const { f, rpc } = await acceptedOnReselect(false, text);
      const submitDraft = () =>
        f.step(() => {
          if (kind === "command") f.app().compaction!.submit();
          else f.app().send();
        });
      const closed = async () => {
        expect(f.app().chat.run).toBe("running");
        expect(f.app().running).toBe(true);
        await submitDraft();
        expect(rpc.writes()).toHaveLength(0);
        expect(f.app().draft).toBe(text);
      };
      await reconnect(f, rpc);
      if (order === "twice") await reconnect(f, rpc);
      // Losing the connection is no evidence that the run ended.
      expect({
        rows: f.rows(),
        phase: f.app().sessionFeed?.phase,
        error: f.app().sessionFeed?.error,
      }).toEqual({ rows: ["A", "part one"], phase: "ready", error: undefined });
      await closed();
      if (order === "state fails") {
        // Everything but the state answers, the history last.
        await rpc.answer(runStatus, true);
        for (let i = 0; i < 12 && rpc.queue.some((request) => request.method !== outputPage); i++) {
          const index = rpc.queue.findIndex((request) => request.method !== outputPage);
          await rpc.answer(rpc.queue[index]!.method);
        }
        await closed();
        await rpc.drain();
        await closed();
      }
      if (order === "both fail") {
        await rpc.drain(true);
        await closed();
        expect(rpc.queue).toHaveLength(0);
      }
      if (order === "state fails" || order === "both fail") {
        // Selecting the conversation again asks this connection once more.
        await f.step(() => void f.app().selectSession(f.id));
        await closed();
      }
      if (order === "busy then older idle") {
        await f.status(true, 6);
        await rpc.drain();
        await closed();
        await f.status(false, 7);
      }
      await rpc.drain();
      expect(f.app().chat.run).toBe("idle");
      expect(rpc.writes()).toHaveLength(0);
      expect(f.app().draft).toBe(text);
      await submitDraft();
      await rpc.drain();
      expect(rpc.writes()).toHaveLength(1);
      expect(rpc.writes()[0]!.params.sessionId).toBe(f.id);
      expect(f.app().draft).toBe("");
    });

for (const kind of ["message", "command"] as const)
  test(`a ${kind} continues a completed run right after reconnecting`, async () => {
    const text = kind === "command" ? "/compact" : "follow up";
    const { f, rpc } = await acceptedOnReselect(true, text);
    await reconnect(f, rpc);
    expect(f.app().chat.run).toBe("completed");
    // Commands also wait for this connection's ownership answer.
    await rpc.drain();
    expect(f.app().chat.run).toBe("completed");
    await f.step(() => {
      if (kind === "command") f.app().compaction!.submit();
      else f.app().send();
    });
    await rpc.drain();
    expect(rpc.writes()).toHaveLength(1);
  });

test("reconnecting keeps protection to the Session whose run is unconfirmed", async () => {
  const { f, rpc } = await acceptedOnReselect(false, "kept");
  await f.step(() => f.app().newSession());
  await reconnect(f, rpc);
  await f.step(() => f.app().setDraft("fresh draft"));
  await f.step(() => void f.app().send());
  for (let i = 0; i < 10 && !rpc.writes().length && rpc.queue.length; i++) await rpc.next();
  expect(rpc.writes().map((request) => request.params.input)).toEqual([
    { task: "fresh draft", displayText: "fresh draft" },
  ]);
  // Back on the replayed conversation: closed until this connection answers.
  await f.step(() => void f.app().selectSession(f.id));
  expect(f.app().draft).toBe("kept");
});

import { expect, test } from "bun:test";
import { HostApprovalState } from "./approval-state.js";
import { ingressMethods } from "./ingress-methods.js";
import type { DesktopHostServer } from "./server.js";
import type { SessionV2Storage } from "./session-v2-methods.js";
import { hello, historyPorts, result } from "./session-history-ports.fixture.js";

// Synthetic placeholder data only. A background result wakes a Session that no
// window owns (after a restart, or once its window closed) and asks a person.
const { fixture, connect } = historyPorts();
const subscribe = "session-v2/sessions/subscribe";
const unsubscribe = "session-v2/sessions/unsubscribe";
const other = "0f8fad5b-d9cb-469f-a165-70867728950e";

async function host() {
  const f = await fixture();
  f.turn("first", "text");
  const ref: { server?: DesktopHostServer } = {};
  const approvals = new HostApprovalState(
    (id, window) => ref.server!.answers(id, window),
    Date.now,
    undefined,
    undefined,
    (id) => ref.server!.approvalRequested(id),
  );
  const { dispatchApproval, observeWorkerLine } = approvals.workerObservers(
    { recordWindowDecision() {} },
    () => {},
  );
  const observe = (method: string, params: object) => {
    const message = { jsonrpc: "2.0", method, params };
    observeWorkerLine({ message, line: JSON.stringify(message) });
  };
  /** What reached the worker, in order. */
  const executed: unknown[] = [];
  let hold: Promise<void> | undefined;
  const commands = ingressMethods(
    async (request, current, beforeDispatch) => {
      await hold;
      beforeDispatch();
      current();
      if (request.method !== "agent/approve" && request.method !== "agent/approvalKeepWaiting")
        return executed.push(request.method);
      const outcome = await dispatchApproval(
        request.method,
        request.params,
        async (params) => {
          executed.push((params as { requestId: string }).requestId);
          return { status: "result", result: { ok: true } };
        },
        (line) => observeWorkerLine({ message: JSON.parse(line), line }),
      );
      if (outcome.status !== "result") throw Error("refused");
      return outcome.result;
    },
    async () => "visible",
    undefined,
    undefined,
    undefined,
    undefined,
    (id, window) => ref.server!.answers(id, window),
  );
  const { server } = f.endpoints(
    f.adapter as SessionV2Storage,
    true,
    true,
    undefined,
    undefined,
    undefined,
    [...commands, ["agent/pendingApprovals", approvals.method]],
    (id) => approvals.waiting(id),
  );
  ref.server = server;
  const { hostId, sessionId } = f.address;
  const window = async (id: number) => {
    const notices: { method: string; params: unknown }[] = [];
    const call = connect(server, id, notices);
    result(await call("initialize", { protocolVersions: ["2.0"] }));
    result(await call("initialize", hello));
    const subscriptions: string[] = [];
    return {
      call,
      changes: () =>
        notices.filter((n) => n.method === "agent/approvalsChanged").map((n) => n.params),
      view: async () => {
        const { incarnation, watermark } = result(
          await call("session-v2/sessions/open", { hostId, sessionId }),
        ) as { incarnation: string; watermark: unknown };
        const reply = result(
          await call(subscribe, {
            hostId,
            sessionId,
            incarnation,
            since: watermark,
            view: "full",
          }),
        ) as { subscriptionId: string };
        subscriptions.push(reply.subscriptionId);
        await tick();
      },
      leave: async () => {
        result(await call(unsubscribe, { hostId, subscriptionId: subscriptions.pop()! }));
        await tick();
      },
      cards: async () =>
        (
          result(await call("agent/pendingApprovals", {})) as {
            pending: { requestId: string }[];
          }
        ).pending.map((entry) => entry.requestId),
      approve: (requestId = "r", target = sessionId) =>
        call("agent/approve", {
          sessionId: target,
          requestId,
          decision: { approved: true },
        }),
    };
  };
  return {
    server,
    sessionId,
    executed,
    window,
    ask: (requestId = "r") =>
      observe("agent/approvalRequest", {
        sessionId,
        requestId,
        request: { toolName: "Write", description: "placeholder" },
      }),
    hold: (until: Promise<void>) => (hold = until),
  };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const refused = { error: { code: -32010 } };

test("a background turn's request is answered by the window showing the Session, and only by it", async () => {
  const h = await host();
  const viewer = await h.window(5);
  const elsewhere = await h.window(6);
  await viewer.view();
  h.ask();
  await tick();

  expect(viewer.changes()).toEqual([{ requested: true }]);
  expect(elsewhere.changes()).toEqual([]);
  expect(await viewer.cards()).toEqual(["r"]);
  expect(await elsewhere.cards()).toEqual([]);

  expect(await elsewhere.approve()).toMatchObject(refused);
  expect(h.executed).toEqual([]);
  expect(await viewer.approve()).toEqual({ result: { ok: true } });
  // A retry finds nothing left to answer.
  expect(await viewer.approve()).toHaveProperty("error");
  expect(await viewer.cards()).toEqual([]);
  expect(h.executed).toEqual(["r"]);
});

test("opening the Session after a cold start, and leaving it, gives and withdraws the request", async () => {
  const h = await host();
  h.ask();
  const window = await h.window(5);
  expect(await window.cards()).toEqual([]);
  expect(await window.approve()).toMatchObject(refused);
  await window.view();
  expect(window.changes().length).toBeGreaterThan(0);
  expect(await window.cards()).toEqual(["r"]);
  const before = window.changes().length;
  await window.leave();
  expect(window.changes().length).toBeGreaterThan(before);
  expect(await window.cards()).toEqual([]);
  expect(await window.approve()).toMatchObject(refused);
  await window.view();
  expect(await window.approve()).toEqual({ result: { ok: true } });
  expect(h.executed).toEqual(["r"]);
});

test("two windows showing the Session settle one request once", async () => {
  const h = await host();
  const [a, b] = [await h.window(5), await h.window(6)];
  await a.view();
  await b.view();
  h.ask();
  const replies = await Promise.all([a.approve(), b.approve()]);
  expect(replies.filter((reply) => "result" in reply)).toHaveLength(1);
  expect(h.executed).toEqual(["r"]);
});

test("an owner alone answers; its release passes the request to the window still showing the Session", async () => {
  const h = await host();
  const [owner, viewer] = [await h.window(5), await h.window(6)];
  await viewer.view();
  h.server.setOwner(h.sessionId, 5);
  h.ask();
  await tick();
  expect(viewer.changes()).toEqual([]);
  expect(await owner.cards()).toEqual(["r"]);
  expect(await viewer.approve()).toMatchObject(refused);

  h.server.setOwner(h.sessionId, null);
  await tick();
  expect(owner.changes()).toEqual([{ requested: false }]);
  expect(await owner.cards()).toEqual([]);
  expect(await owner.approve()).toMatchObject(refused);
  // Taking the Session ended the other window's live view; showing it again counts.
  await viewer.view();
  expect(await viewer.cards()).toEqual(["r"]);
  expect(await viewer.approve()).toEqual({ result: { ok: true } });
  expect(h.executed).toEqual(["r"]);
});

test("an answer on its way is dropped when the window leaves, loses or never had the Session", async () => {
  const h = await host();
  const window = await h.window(5);
  await window.view();
  h.ask();
  for (const lose of [
    () => window.leave(),
    async () => h.server.setOwner(h.sessionId, 6),
    async () => h.server.setDeleting(h.sessionId, true),
  ]) {
    const gate = Promise.withResolvers<void>();
    h.hold(gate.promise);
    const reply = window.approve();
    await tick();
    await lose();
    gate.resolve();
    expect(await reply).toMatchObject(refused);
    h.server.setDeleting(h.sessionId, false);
    h.server.setOwner(h.sessionId, null);
    await window.view();
  }
  expect(await window.approve("r", other)).toMatchObject(refused);
  expect(h.executed).toEqual([]);
});

test("showing an unowned Session grants its requests, not its other owner commands or a shared view", async () => {
  const h = await host();
  const window = await h.window(5);
  await window.view();
  h.ask();
  for (const method of ["agent/cancel", "agent/steer"])
    expect(await window.call(method, { sessionId: h.sessionId })).toMatchObject(refused);
  h.server.setStreamView(h.sessionId, true);
  expect(await window.approve()).toMatchObject(refused);
  expect(await window.cards()).toEqual([]);
  expect(h.executed).toEqual([]);
});

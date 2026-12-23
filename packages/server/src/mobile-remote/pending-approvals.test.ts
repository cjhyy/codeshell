import { describe, expect, test } from "bun:test";
import { PendingMobileApprovals } from "./pending-approvals.js";

function approvalRequestLine(sessionId: string, requestId: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "agent/approvalRequest",
    params: {
      sessionId,
      requestId,
      request: {
        toolName: "AskUserQuestion",
        description: "Pick a deployment target",
        args: {
          question: "Deploy where?",
          options: ["staging", "production"],
          optionsOnly: true,
        },
        riskLevel: "low",
      },
    },
  });
}

describe("PendingMobileApprovals", () => {
  test("only human decisions are pending or replayed after reconnect", () => {
    const pending = new PendingMobileApprovals();
    for (const toolName of [
      "__workspace_action__",
      "__browser_action__",
      "__credential_action__",
      "__host_action__",
      "__panel_action__",
      "__ask_user__",
      "Edit",
    ]) {
      const request = JSON.parse(approvalRequestLine("session", toolName));
      request.params.request.toolName = toolName;
      pending.observeOutboundLine(JSON.stringify(request));
      if (toolName === "__panel_action__") expect(pending.pendingSessions(["session"])).toEqual([]);
    }
    expect(pending.replayAllLines()).toEqual(pending.replayLines("session"));
    expect(pending.replayLines("session").map((line) => JSON.parse(line).params.requestId)).toEqual(
      ["__ask_user__", "Edit"],
    );
  });

  test("reconnect replays only requests before the worker's absolute deadline", () => {
    let now = 1_000;
    const pending = new PendingMobileApprovals(() => now);
    const request = JSON.parse(approvalRequestLine("s1", "ask-1"));
    Object.assign(request.params, { connectionId: "worker", generation: 2, expiresAt: 2_000 });
    const line = JSON.stringify(request);
    pending.observeOutboundLine(line);
    expect(pending.find("s1", "ask-1")).toEqual({
      sessionId: "s1",
      requestId: "ask-1",
      connectionId: "worker",
      generation: 2,
      expiresAt: 2_000,
    });
    expect(pending.pendingSessions(["s2"])).toEqual([]);
    expect(pending.pendingSessions(["s2", "s1"])).toEqual(["s1"]);
    now = 1_999;
    expect(pending.replayLines("s1")).toEqual([line]);
    now = 2_000;
    expect(pending.pendingSessions(["s1"])).toEqual([]);
    expect(pending.find("s1", "ask-1")).toBeUndefined();
    expect(pending.replayLines("s1")).toEqual([]);
    expect(pending.replayAllLines()).toEqual([]);
    pending.observeOutboundLine(line);
    expect(pending.replayAllLines()).toEqual([]);
  });

  test("a delayed resolution cannot remove another session or worker generation's request", () => {
    const pending = new PendingMobileApprovals();
    const request = (sessionId: string, generation: number) => {
      const frame = JSON.parse(approvalRequestLine(sessionId, "same-id"));
      Object.assign(frame.params, { connectionId: "worker", generation });
      return JSON.stringify(frame);
    };
    const first = request("s1", 2);
    const second = request("s2", 3);
    pending.observeOutboundLine(first);
    pending.observeOutboundLine(second);
    pending.observeOutboundLine(
      JSON.stringify({
        method: "agent/approvalResolved",
        params: { sessionId: "s1", requestId: "same-id" },
      }),
    );
    expect(pending.replayAllLines()).toEqual([first, second]);
    const resolve = (sessionId: string, generation: number) =>
      pending.observeOutboundLine(
        JSON.stringify({
          method: "agent/approvalResolved",
          params: { sessionId, requestId: "same-id", connectionId: "worker", generation },
        }),
      );
    resolve("s1", 1);
    expect(pending.replayAllLines()).toEqual([first, second]);
    resolve("s1", 2);
    expect(pending.replayAllLines()).toEqual([second]);
  });

  test("replays an asynchronous question after its run ends until it is answered or cancelled", () => {
    const pending = new PendingMobileApprovals();
    const request = JSON.parse(approvalRequestLine("s1", "ask-later"));
    request.params.request.toolName = "__ask_user__";
    request.params.request.args.asynchronous = true;
    const line = JSON.stringify(request);
    pending.observeOutboundLine(line);

    for (const event of [
      { type: "turn_complete", reason: "completed" },
      { type: "error", message: "later run failed" },
    ]) {
      pending.observeOutboundLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "agent/streamEvent",
          params: { sessionId: "s1", event },
        }),
      );
      expect(pending.replayLines("s1")).toEqual([line]);
      expect(pending.replayAllLines()).toEqual([line]);
    }

    pending.observeOutboundLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "agent/approvalResolved",
        params: { sessionId: "s1", requestId: "ask-later", approved: true, answer: "staging" },
      }),
    );
    expect(pending.replayAllLines()).toEqual([]);

    pending.observeOutboundLine(line);
    pending.observeOutboundLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "agent/approvalResolved",
        params: { sessionId: "s1", requestId: "ask-later", approved: false },
      }),
    );
    expect(pending.replayAllLines()).toEqual([]);
  });

  test("snapshots all unresolved sessions without replaying resolved or closed requests", () => {
    const pending = new PendingMobileApprovals();
    const first = approvalRequestLine("s1", "one");
    const second = approvalRequestLine("s2", "two");
    pending.observeOutboundLine(first);
    pending.observeOutboundLine(second);
    pending.observeOutboundLine(second);
    expect(pending.replayAllLines()).toEqual([first, second]);
    const snapshot = pending.replayAllLines();
    pending.resolve("one");
    pending.forgetSession("s2");
    expect(pending.replayAllLines()).toEqual([]);
    expect(snapshot).toEqual([first, second]);
  });

  test("a dead worker or a new generation cannot replay the previous worker's approvals", () => {
    const pending = new PendingMobileApprovals();
    const old = approvalRequestLine("same-session", "reused-id");
    pending.setWorkerState(1, true);
    pending.observeOutboundLine(old);
    pending.setWorkerState(1, true);
    expect(pending.replayAllLines()).toEqual([old]);
    pending.setWorkerState(1, false);
    expect(pending.replayAllLines()).toEqual([]);
    pending.setWorkerState(2, true);
    pending.observeOutboundLine(old);
    pending.setWorkerState(3, true);
    expect(pending.replayAllLines()).toEqual([]);
    const current = approvalRequestLine("current-session", "reused-id");
    pending.observeOutboundLine(current);
    expect(pending.replayAllLines()).toEqual([current]);
    expect(pending.replayLines("same-session")).toEqual([]);
  });

  test("ignores JSON scalars and malformed records without losing a pending approval", () => {
    const pending = new PendingMobileApprovals();
    const line = approvalRequestLine("session", "pending");
    pending.observeOutboundLine(line);

    for (const invalid of ["null", "[]", "42", '"noise"', "broken", '{"params":null}']) {
      expect(() => pending.observeOutboundLine(invalid)).not.toThrow();
    }
    expect(pending.replayLines("session")).toEqual([line]);
  });

  test("replays pending approval requests only for the selected session", () => {
    const pending = new PendingMobileApprovals();
    const line = approvalRequestLine("s2", "ask-1");

    pending.observeOutboundLine(line);

    expect(pending.replayLines("s1")).toEqual([]);
    expect(pending.replayLines("s2")).toEqual([line]);
  });

  test("does not replay an approval after it resolves", () => {
    const pending = new PendingMobileApprovals();
    pending.observeOutboundLine(approvalRequestLine("s2", "ask-1"));

    pending.observeOutboundLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "agent/approvalResolved",
        params: { sessionId: "s2", requestId: "ask-1", approved: true },
      }),
    );

    expect(pending.replayLines("s2")).toEqual([]);
  });

  test("direct resolve clears approvals resolved through the typed mobile path", () => {
    const pending = new PendingMobileApprovals();
    pending.observeOutboundLine(approvalRequestLine("s2", "ask-1"));

    pending.resolve("ask-1");

    expect(pending.replayLines("s2")).toEqual([]);
  });

  test("a sub-agent's one-way browser notices never leave its parent waiting", () => {
    // The kernel sends these without a route or deadline and never resolves them.
    const pending = new PendingMobileApprovals();
    for (const action of ["activate", "release"])
      pending.observeOutboundLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "agent/approvalRequest",
          params: {
            sessionId: "parent",
            requestId: `child-${action}`,
            childHost: { sourceSessionId: "child", bindingId: "binding", [action]: true },
            request: { toolName: "__browser_action__", args: { action }, riskLevel: "low" },
          },
        }),
      );

    expect(pending.pendingSessions(["parent"])).toEqual([]);
    expect(pending.replayAllLines()).toEqual([]);
  });

  test("without ids it lists every session still waiting for a person", () => {
    let now = 1_000;
    const pending = new PendingMobileApprovals(() => now);
    pending.observeOutboundLine(approvalRequestLine("waiting", "ask-1"));
    const dated = JSON.parse(approvalRequestLine("dated", "ask-2"));
    dated.params.expiresAt = 2_000;
    pending.observeOutboundLine(JSON.stringify(dated));
    pending.observeOutboundLine(approvalRequestLine("answered", "ask-3"));
    pending.resolve("ask-3", { sessionId: "answered" });

    expect(pending.pendingSessions().sort()).toEqual(["dated", "waiting"]);
    now = 2_000;
    expect(pending.pendingSessions()).toEqual(["waiting"]);
  });
});

test("an unnamed legacy ending never clears two sessions sharing a request id", () => {
  const pending = new PendingMobileApprovals();
  const first = approvalRequestLine("s1", "same");
  const second = approvalRequestLine("s2", "same");
  pending.observeOutboundLine(first);
  pending.observeOutboundLine(second);
  pending.resolve("same");
  expect(pending.replayAllLines()).toEqual([first, second]);
  pending.resolve("same", { sessionId: "s1" });
  pending.resolve("same");
  expect(pending.replayAllLines()).toEqual([]);
});

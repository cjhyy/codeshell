import { describe, expect, test } from "bun:test";
import type { ApprovalLogDecision } from "../../shared/approval-log.js";
import { parseWorkerLine } from "../worker-line.js";
import { HostApprovalState } from "./approval-state.js";

const frame = (method: string, params: Record<string, unknown>) =>
  parseWorkerLine(JSON.stringify({ jsonrpc: "2.0", method, params }));
const requested = (sessionId: string, requestId: string, request: Record<string, unknown>) =>
  frame("agent/approvalRequest", { sessionId, requestId, request });
const resolved = (sessionId: string, requestId: string) =>
  frame("agent/approvalResolved", { sessionId, requestId });
const bash = {
  toolName: "Bash",
  args: { command: "ls -la" },
  description: "List",
  riskLevel: "low",
};
function accepted(
  sessionId: string,
  requestId: string,
  decision: unknown = { approved: true },
): ApprovalLogDecision {
  return { sessionId, requestId, decision, via: { kind: "desktop" }, at: 42 };
}

describe("HostApprovalState log entries", () => {
  test("carry what the Host saw of the request, also after Core resolved it", () => {
    let now = 1_000;
    const state = new HostApprovalState(
      () => true,
      () => now,
    );
    state.observe(requested("s1", "r1", bash));
    state.observe(resolved("s1", "r1"));
    expect(state.native["approvals/find"]({ sessionId: "s1", requestId: "r1" })).toBeUndefined();
    expect(state.logEntry(accepted("s1", "r1"))).toEqual({
      at: 42,
      via: { kind: "desktop" },
      sessionId: "s1",
      requestId: "r1",
      result: "approved",
      toolName: "Bash",
      summary: "ls -la",
    });
    // A request of the same id in another Session is a different request.
    expect(state.logEntry(accepted("s2", "r1"))).toMatchObject({ toolName: "", summary: "" });
    now += 9 * 60_000;
    expect(state.logEntry(accepted("s1", "r1"))).toMatchObject({ toolName: "Bash" });
    now += 2 * 60_000;
    expect(state.logEntry(accepted("s1", "r1"))).toMatchObject({ toolName: "", summary: "" });
  });

  test("never keep the Host's own requests, so they cannot push out a person's", () => {
    let now = 0;
    const state = new HostApprovalState(
      () => true,
      () => now,
    );
    state.observe(requested("s1", "person-1", bash));
    // Nobody decides these: the Host answers them itself.
    for (let i = 0; i < 1_000; i++)
      state.observe(
        requested("s2", `browser-${i}`, {
          toolName: "__browser_action__",
          args: { action: "click" },
        }),
      );
    state.observe(requested("s2", "panel-1", { toolName: "__panel_action__", args: {} }));
    now += 60 * 60_000; // an hour on, the person decides
    expect(state.logEntry(accepted("s1", "person-1"))).toMatchObject({
      toolName: "Bash",
      summary: "ls -la",
    });
    // A model question is a person's to answer, so it is kept.
    state.observe(
      requested("s1", "q1", {
        toolName: "__ask_user__",
        args: { question: "Ship it?" },
        description: "Ship it?",
      }),
    );
    expect(state.logEntry(accepted("s1", "q1", { approved: true, answer: "yes" }))).toMatchObject({
      result: "answered",
      toolName: "__ask_user__",
      summary: "Ship it?",
      answer: "yes",
    });
  });

  test("keep a worker's requests briefly after it exits, and drop a deleted Session's", () => {
    let now = 0;
    const state = new HostApprovalState(
      () => true,
      () => now,
    );
    state.observe(requested("s1", "r1", bash));
    state.observe(requested("s2", "r2", bash));
    state.reset(1);
    expect(state.logEntry(accepted("s1", "r1"))).toMatchObject({ toolName: "Bash" });
    state.forgetSession("s1");
    expect(state.logEntry(accepted("s1", "r1"))).toMatchObject({ toolName: "" });
    expect(state.logEntry(accepted("s2", "r2"))).toMatchObject({ toolName: "Bash" });
    now += 11 * 60_000;
    expect(state.logEntry(accepted("s2", "r2"))).toMatchObject({ toolName: "" });
  });

  test("over the limit, forget settled requests first and people still waiting last", () => {
    const state = new HostApprovalState(() => true);
    state.observe(requested("s1", "waiting", bash));
    for (let i = 0; i < 999; i++) {
      state.observe(requested("s1", `done-${i}`, bash));
      state.observe(resolved("s1", `done-${i}`));
    }
    state.observe(requested("s1", "late-1", bash));
    state.observe(requested("s1", "late-2", bash));
    expect(state.logEntry(accepted("s1", "waiting"))).toMatchObject({ toolName: "Bash" });
    // The two settled the earliest made room.
    expect(state.logEntry(accepted("s1", "done-0"))).toMatchObject({ toolName: "" });
    expect(state.logEntry(accepted("s1", "done-1"))).toMatchObject({ toolName: "" });
    expect(state.logEntry(accepted("s1", "done-2"))).toMatchObject({ toolName: "Bash" });
    expect(state.logEntry(accepted("s1", "late-2"))).toMatchObject({ toolName: "Bash" });
  });

  test("remember a bounded number of requests, the people waiting longest going first", () => {
    const state = new HostApprovalState(() => true);
    for (let i = 0; i < 1_100; i++) state.observe(requested("s1", `r${i}`, bash));
    expect(state.logEntry(accepted("s1", "r0"))).toMatchObject({ toolName: "" });
    expect(state.logEntry(accepted("s1", "r1099"))).toMatchObject({ toolName: "Bash" });
    // The live queue itself is unchanged by the log's memory.
    expect(state.native["approvals/replay"]({ scope: "session", sessionId: "s1" })).toHaveLength(
      1_100,
    );
  });
});

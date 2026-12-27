/**
 * An approval router's failure modes are asymmetric: denying when it should
 * have asked is an annoyance, approving when it could not ask is a security
 * hole. Every "cannot ask" path below is asserted to deny.
 */
import { describe, expect, test } from "bun:test";
import { approvalLogSink } from "../shared/approval-log.js";
import {
  ExternalRuntimeApprovals,
  EXTERNAL_APPROVAL_ID_PREFIX,
  isExternalApprovalRequestId,
  parseExternalApprovalDecision,
  settleWindowDecision,
  type ExternalApprovalEvent,
  type ExternalApprovalRequest,
} from "./external-runtime-approvals.js";
import { askUserApprovalRequest } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

interface FakeWindow {
  isDestroyed(): boolean;
  webContents: { id: number; send(channel: string, payload: unknown): void };
}

function fakeWindow(id: number, sent: Array<{ channel: string; payload: unknown }> = []) {
  const window: FakeWindow = {
    isDestroyed: () => false,
    webContents: { id, send: (channel, payload) => void sent.push({ channel, payload }) },
  };
  return { window, sent };
}

function router(windows: FakeWindow[], owner?: (sessionId: string) => number | undefined) {
  return new ExternalRuntimeApprovals({
    approvalLog: noLog,
    windows: () => windows as never,
    ...(owner ? { ownerWebContentsId: owner } : {}),
  });
}

const request = { toolName: "Bash", riskLevel: "high" as const };
/** Tests that are not about the approval log still have to say where it goes. */
const noLog = { append: () => {}, failed: () => {} };
/** The log is written after the answer is delivered. */
const delivered = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ExternalRuntimeApprovals", () => {
  test("paired replay and decisions require both the selected Session and its owner", async () => {
    const owner = fakeWindow(1);
    const other = fakeWindow(2);
    const events: ExternalApprovalEvent[] = [];
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [owner.window, other.window] as never,
      ownerWebContentsId: (sessionId) => (sessionId === "other-owner" ? 2 : 1),
      onPendingChange: (event) => events.push(event),
    });
    const selected = approvals.request("selected", request);
    const sameOwner = approvals.request("same-owner", request);
    const otherOwner = approvals.request("other-owner", request);
    const selectedId = (owner.sent[0]!.payload as { requestId: string }).requestId;
    const sameOwnerId = (owner.sent[1]!.payload as { requestId: string }).requestId;
    const otherOwnerId = (other.sent[0]!.payload as { requestId: string }).requestId;
    expect(approvals.pendingForSession("selected", 1)).toEqual([
      { sessionId: "selected", requestId: selectedId, request, source: "external-runtime" },
    ]);
    expect(approvals.pendingForSession("selected", 2)).toEqual([]);
    expect(approvals.settleForSession("selected", sameOwnerId, { approved: true }, 1)).toBe(false);
    expect(approvals.settleForSession("selected", otherOwnerId, { approved: true }, 1)).toBe(false);
    expect(approvals.settleForSession("selected", selectedId, { approved: true }, 2)).toBe(false);
    expect(approvals.pendingCount).toBe(3);
    expect(
      approvals.settleForSession("selected", selectedId, { approved: true, answer: "Yes" }, 1),
    ).toBe(true);
    await expect(selected).resolves.toEqual({ approved: true, answer: "Yes" });
    expect(approvals.pendingForSession("selected", 1)).toEqual([]);
    expect(events[0]).toEqual({
      type: "requested",
      sessionId: "selected",
      requestId: selectedId,
      ownerWebContentsId: 1,
      request,
    });
    expect(events[3]).toEqual({
      type: "resolved",
      sessionId: "selected",
      requestId: selectedId,
      ownerWebContentsId: 1,
      cause: "answered",
      approved: true,
      answer: "Yes",
    });
    approvals.cancelSession("same-owner");
    approvals.releaseWindow(2);
    await expect(sameOwner).resolves.toMatchObject({ approved: false });
    await expect(otherOwner).resolves.toMatchObject({ approved: false });
    expect(events.slice(4)).toEqual([
      {
        type: "resolved",
        sessionId: "same-owner",
        requestId: sameOwnerId,
        ownerWebContentsId: 1,
        cause: "cancelled",
        approved: false,
      },
      {
        type: "resolved",
        sessionId: "other-owner",
        requestId: otherOwnerId,
        ownerWebContentsId: 2,
        cause: "cancelled",
        approved: false,
      },
    ]);
    expect(approvals.settleForSession("selected", selectedId, { approved: false }, 1)).toBe(false);
  });

  test("observer failures cannot settle or strand the original approval", async () => {
    const { window, sent } = fakeWindow(1);
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [window] as never,
      onPendingChange: () => {
        throw new Error("phone disconnected");
      },
    });
    const pending = approvals.request("selected", request);
    const requestId = (sent[0]!.payload as { requestId: string }).requestId;
    expect(approvals.pendingForSession("selected", 1)).toHaveLength(1);
    expect(approvals.settleForSession("selected", requestId, { approved: false }, 1)).toBe(true);
    await expect(pending).resolves.toEqual({ approved: false });
    expect(approvals.pendingCount).toBe(0);
  });

  test("failed desktop delivery never advertises a mobile prompt", async () => {
    const events: ExternalApprovalEvent[] = [];
    const broken = fakeWindow(1);
    broken.window.webContents.send = () => {
      throw new Error("owner closed");
    };
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [broken.window] as never,
      onPendingChange: (event) => events.push(event),
    });
    await expect(approvals.request("selected", request)).resolves.toMatchObject({
      approved: false,
    });
    expect(events).toEqual([]);
    expect(approvals.pendingForSession("selected", 1)).toEqual([]);
  });

  test("timed out prompts retire from mobile observers without a decision", async () => {
    const { window, sent } = fakeWindow(1);
    const events: ExternalApprovalEvent[] = [];
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [window] as never,
      timeoutMs: 5,
      onPendingChange: (event) => events.push(event),
    });
    const pending = approvals.request("selected", request);
    const requestId = (sent[0]!.payload as { requestId: string }).requestId;
    await expect(pending).resolves.toEqual({ approved: false, reason: "approval timed out" });
    expect(events[1]).toEqual({
      type: "resolved",
      sessionId: "selected",
      requestId,
      ownerWebContentsId: 1,
      cause: "timed_out",
    });
    expect(approvals.pendingForSession("selected", 1)).toEqual([]);
    expect(approvals.settleForSession("selected", requestId, { approved: true }, 1)).toBe(false);
  });

  test("Host transport can distinguish a missing answer from explicit denial", async () => {
    const { window, sent } = fakeWindow(1);
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [window] as never,
      timeoutMs: 5,
    });
    const pending = approvals.request("selected", { ...request, reportFailure: true });
    expect((sent[0]!.payload as { request: object }).request).not.toHaveProperty("reportFailure");
    await expect(pending).resolves.toMatchObject({ approved: false, failure: "timed_out" });

    const denied = approvals.request("selected", { ...request, reportFailure: true });
    const requestId = (sent[2]!.payload as { requestId: string }).requestId;
    approvals.settleForSession("selected", requestId, { approved: false }, 1);
    await expect(denied).resolves.toEqual({ approved: false });
  });

  test("parses only the bounded renderer decision fields", () => {
    expect(
      parseExternalApprovalDecision({
        approved: true,
        reason: "ok",
        scope: "session",
        pathScope: "dir",
        ignored: "value",
      }),
    ).toEqual({ approved: true, reason: "ok", always: true, scope: "session", pathScope: "dir" });
    // "Remember" is derived here, as the preload derives it for a native
    // session: never taken from the payload, never set on a refusal or on once.
    expect(parseExternalApprovalDecision({ approved: true, scope: "once", always: true })).toEqual({
      approved: true,
      scope: "once",
    });
    expect(parseExternalApprovalDecision({ approved: false, scope: "session" })).toEqual({
      approved: false,
      scope: "session",
    });
    expect(
      parseExternalApprovalDecision({
        approved: true,
        reason: "x".repeat(512 * 1024 + 1),
        answer: "x".repeat(512 * 1024 + 1),
      }),
    ).toEqual({ approved: true });
  });
  test("sends the prompt to the renderer and resolves with the decision", async () => {
    const { window, sent } = fakeWindow(1);
    const approvals = router([window]);

    const pending = approvals.request("sess-1", request);
    expect(approvals.hasPendingSession("sess-1")).toBe(true);
    expect(approvals.hasPendingSession("other-session")).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.channel).toBe("externalRuntime:approvalRequest");

    const payload = sent[0]!.payload as { requestId: string; sessionId: string };
    expect(payload.sessionId).toBe("sess-1");
    expect(approvals.settle(payload.requestId, { approved: true })).toBe(true);
    await expect(pending).resolves.toMatchObject({ approved: true });
    expect(approvals.hasPendingSession("sess-1")).toBe(false);
    expect(sent[1]).toEqual({
      channel: "externalRuntime:approvalResolved",
      payload: { sessionId: "sess-1", requestId: payload.requestId, approved: true },
    });
  });

  test("another window receives the same runtime prompt without a second Host request", async () => {
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    const windows = [a.window, b.window];
    const events: ExternalApprovalEvent[] = [];
    const approvals = new ExternalRuntimeApprovals({
      windows: () => windows as never,
      ownerWebContentsId: () => 1,
      approvalLog: noLog,
      onPendingChange: (event) => events.push(event),
    });
    const pending = approvals.forRuntime("codex", "/repo").request("s", request);
    const id = approvals.pendingForWindow(1)[0]!.requestId;
    windows.shift();
    approvals.releaseWindow(1);
    expect(b.sent).toEqual(a.sent);
    expect(approvals.pendingForWindow(1)).toEqual([]);
    expect(approvals.pendingForWindow(2)[0]!.requestId).toBe(id);
    expect(approvals.pendingForSession("s", 2)).toEqual([]);
    expect(approvals.settleForSession("s", id, { approved: true }, 2)).toBe(false);
    expect(approvals.settle(id, { approved: true }, 1)).toBe(false);
    expect(approvals.settle(id, { approved: true }, 2)).toBe(true);
    expect(approvals.settle(id, { approved: false }, 2)).toBe(false);
    await expect(pending).resolves.toEqual({ approved: true });
    expect(events.map((e) => e.type)).toEqual(["requested", "resolved"]);
  });

  test("a reopened workbench can answer old and new runtime prompts after the last window closed", async () => {
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    const windows = [a.window];
    const approvals = router(windows);
    const runtime = approvals.forRuntime("claude-code", "/repo");
    const existing = runtime.request("s", request);
    const restricted = runtime.request("s", { ...request, windowOnly: true });
    windows.pop();
    approvals.releaseWindow(1);
    await expect(restricted).resolves.toMatchObject({ approved: false });
    const next = runtime.request("other", request);
    const aborted = new AbortController();
    const cancelled = runtime.request("gone", request, { signal: aborted.signal });
    aborted.abort();
    await expect(cancelled).resolves.toMatchObject({ approved: false });
    expect(approvals.pendingCount).toBe(2);
    windows.push(b.window);
    expect(approvals.restoreForWindow(1)).toEqual([]);
    const restored = approvals.restoreForWindow(2);
    expect(restored).toHaveLength(2);
    expect(restored[0]).toMatchObject(a.sent[0]!.payload as object);
    expect(approvals.restoreForWindow(2)).toEqual(restored);
    expect(b.sent).toEqual([]);
    for (const { requestId } of approvals.pendingForWindow(2))
      expect(approvals.settle(requestId, { approved: false }, 2)).toBe(true);
    await expect(Promise.all([existing, next])).resolves.toEqual([
      { approved: false }, { approved: false },
    ]);
  });

  test("a prompt without a workbench still expires or stops with the Session", async () => {
    const approvals = new ExternalRuntimeApprovals({
      windows: () => [], approvalLog: noLog, timeoutMs: 10,
    });
    const runtime = approvals.forRuntime("codex", "/repo");
    const deadline = runtime.request("s", request);
    const cancelled = runtime.request("stopped", request);
    approvals.cancelSession("stopped");
    await expect(cancelled).resolves.toMatchObject({ approved: false, reason: expect.stringContaining("session closed") });
    await expect(deadline).resolves.toMatchObject({ approved: false, reason: "approval timed out" });
    expect(approvals.pendingCount).toBe(0);
  });

  test("denies when there is no window to ask", async () => {
    // The important direction: unable to prompt must never mean "allowed".
    const approvals = router([]);
    const decision = await approvals.request("sess-1", request);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/no window/i);
  });

  test("ignores destroyed windows", async () => {
    const dead: FakeWindow = {
      isDestroyed: () => true,
      webContents: { id: 9, send: () => throwIfCalled() },
    };
    function throwIfCalled(): never {
      throw new Error("sent to a destroyed window");
    }
    const approvals = router([dead]);
    await expect(approvals.request("sess-1", request)).resolves.toMatchObject({ approved: false });
  });

  test("denies immediately when prompt delivery throws", async () => {
    const broken: FakeWindow = {
      isDestroyed: () => false,
      webContents: {
        id: 9,
        send: () => {
          throw new Error("renderer disappeared");
        },
      },
    };
    const approvals = router([broken]);

    await expect(approvals.request("sess-1", request)).resolves.toMatchObject({
      approved: false,
      reason: "approval prompt could not be delivered",
    });
    expect(approvals.pendingCount).toBe(0);
  });

  test("prefers the session's owning window", () => {
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    const approvals = router([a.window, b.window], () => 2);
    void approvals.request("sess-1", request);
    expect(a.sent).toHaveLength(0);
    expect(b.sent).toHaveLength(1);
  });

  test("falls back to another window when the owner is gone", () => {
    // Unlike Panel.invoke, prompting the "wrong" window is safe — the user can
    // decline. Broadcasting a mutating tool would EXECUTE it per window.
    const a = fakeWindow(1);
    const approvals = router([a.window], () => 999);
    void approvals.request("sess-1", request);
    expect(a.sent).toHaveLength(1);
  });

  test("settling an unknown id is ignored, not an error", () => {
    const approvals = router([fakeWindow(1).window]);
    expect(approvals.settle("nope", { approved: true })).toBe(false);
  });

  test("a second decision for the same prompt is ignored", async () => {
    const { window, sent } = fakeWindow(1);
    const approvals = router([window]);
    const pending = approvals.request("sess-1", request);
    const { requestId } = sent[0]!.payload as { requestId: string };

    expect(approvals.settle(requestId, { approved: true })).toBe(true);
    // A duplicate must not flip an already-granted decision, nor throw.
    expect(approvals.settle(requestId, { approved: false })).toBe(false);
    await expect(pending).resolves.toMatchObject({ approved: true });
  });

  test("any prompt window can settle it once, and nothing else can", async () => {
    const owner = fakeWindow(1);
    const other = fakeWindow(2);
    const approvals = router([owner.window, other.window], () => 1);
    const pending = approvals.request("sess-1", request);
    const { requestId } = owner.sent[0]!.payload as { requestId: string };

    expect(approvals.settle(requestId, { approved: true }, 3)).toBe(false);
    expect(approvals.pendingCount).toBe(1);
    expect(approvals.settle(requestId, { approved: false }, 2)).toBe(true);
    expect(approvals.settle(requestId, { approved: true }, 1)).toBe(false);
    await expect(pending).resolves.toMatchObject({ approved: false });
    // The window the prompt was sent to retires its card.
    expect(owner.sent.at(-1)).toMatchObject({
      channel: "externalRuntime:approvalResolved",
      payload: { requestId, approved: false },
    });
  });

  test("closing a session denies its pending prompts", async () => {
    // Otherwise the tool call behind the prompt stays parked forever, holding
    // whatever it acquired, with no runtime left to consume an answer.
    const { window, sent } = fakeWindow(1);
    const approvals = router([window]);
    const pending = approvals.request("sess-1", request);
    expect(approvals.pendingCount).toBe(1);

    approvals.cancelSession("sess-1");
    await expect(pending).resolves.toMatchObject({ approved: false });
    expect(approvals.pendingCount).toBe(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      channel: "externalRuntime:approvalResolved",
      payload: { sessionId: "sess-1", approved: false },
    });
  });

  test("stopping a turn keeps a background worker's prompt; ending the session does not", async () => {
    const { window } = fakeWindow(1);
    const approvals = router([window]);
    const worker = approvals.request("sess-1", request, {
      signal: new AbortController().signal,
      detached: true,
    });
    const own = approvals.request("sess-1", request);
    approvals.cancelSession("sess-1", { keepDetached: true });
    await expect(own).resolves.toMatchObject({ approved: false });
    expect(approvals.pendingCount).toBe(1);
    approvals.cancelSession("sess-1");
    await expect(worker).resolves.toMatchObject({ approved: false });
    expect(approvals.pendingCount).toBe(0);
  });

  test("reload recovery returns only the owning window's truly unresolved requests", async () => {
    const owner = fakeWindow(1);
    const other = fakeWindow(2);
    const approvals = router([owner.window, other.window], (sessionId) =>
      sessionId === "one" ? 1 : 2,
    );
    const first = approvals.request("one", request);
    const second = approvals.request("two", request);
    const firstId = (owner.sent[0]!.payload as { requestId: string }).requestId;
    expect(approvals.pendingForWindow(1)).toEqual([
      { sessionId: "one", requestId: firstId, request, source: "external-runtime" },
    ]);
    expect(approvals.pendingForWindow(2)).toHaveLength(1);
    expect(approvals.pendingForWindow(3)).toEqual([]);
    expect(approvals.settle(firstId, { approved: true, answer: "Read only" }, 3)).toBe(false);
    expect(approvals.pendingForWindow(1)).toHaveLength(1);
    expect(approvals.settle(firstId, { approved: true, answer: "Read only" }, 1)).toBe(true);
    expect(approvals.pendingForWindow(1)).toEqual([]);
    expect(owner.sent.at(-1)).toMatchObject({
      channel: "externalRuntime:approvalResolved",
      payload: { requestId: firstId, answer: "Read only" },
    });
    expect(other.sent).toHaveLength(1);
    approvals.releaseWindow(2);
    await expect(first).resolves.toMatchObject({ answer: "Read only" });
    await expect(second).resolves.toMatchObject({ approved: false });
    expect(approvals.pendingForWindow(2)).toEqual([]);
  });

  test("timeout retires the card, excludes it from recovery, and rejects a late answer", async () => {
    const { window, sent } = fakeWindow(1);
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [window] as never,
      timeoutMs: 5,
    });
    const pending = approvals.request("one", {
      toolName: "__ask_user__",
      args: { question: "Choose" },
    });
    const requestId = (sent[0]!.payload as { requestId: string }).requestId;
    await expect(pending).resolves.toEqual({ approved: false, reason: "approval timed out" });
    expect(sent[1]).toEqual({
      channel: "externalRuntime:approvalResolved",
      payload: { sessionId: "one", requestId },
    });
    expect(approvals.pendingForWindow(1)).toEqual([]);
    expect(approvals.settle(requestId, { approved: true }, 1)).toBe(false);
    expect(sent).toHaveLength(2);
  });

  test("a recreated router cannot reuse an old transcript card's request id", () => {
    const first = fakeWindow(1);
    const second = fakeWindow(1);
    const a = router([first.window]);
    const b = router([second.window]);
    void a.request("same-session", request);
    void b.request("same-session", request);
    expect((first.sent[0]!.payload as { requestId: string }).requestId).not.toBe(
      (second.sent[0]!.payload as { requestId: string }).requestId,
    );
    a.releaseWindow(1);
    b.releaseWindow(1);
  });

  test("closing one session leaves another's prompt alone", async () => {
    const { window, sent } = fakeWindow(1);
    const approvals = router([window]);
    const keep = approvals.request("sess-keep", request);
    void approvals.request("sess-drop", request);

    approvals.cancelSession("sess-drop");
    expect(approvals.pendingCount).toBe(1);

    const kept = sent[0]!.payload as { requestId: string };
    approvals.settle(kept.requestId, { approved: true });
    await expect(keep).resolves.toMatchObject({ approved: true });
  });

  test("carries the decision details back verbatim", async () => {
    // scope / pathScope drive "don't ask again" — dropping them silently would
    // make the user re-answer every call.
    const { window, sent } = fakeWindow(1);
    const approvals = router([window]);
    const pending = approvals.request("sess-1", request);
    const { requestId } = sent[0]!.payload as { requestId: string };
    approvals.settle(requestId, { approved: true, scope: "session", pathScope: "dir" });
    await expect(pending).resolves.toEqual({
      approved: true,
      scope: "session",
      pathScope: "dir",
    });
  });

  test("main reads every pending prompt with its deadline, for Mimi's decision prompts", async () => {
    const owner = fakeWindow(1);
    const other = fakeWindow(2);
    let clock = 1_000;
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [owner.window, other.window] as never,
      ownerWebContentsId: (sessionId) => (sessionId === "two" ? 2 : 1),
      timeoutMs: 60_000,
      now: () => clock,
    });
    const first = approvals.request("one", request);
    clock = 2_000;
    void approvals.request("two", { toolName: "__ask_user__", args: { question: "Pick" } });
    const firstId = (owner.sent[0]!.payload as { requestId: string }).requestId;
    const secondId = (other.sent[0]!.payload as { requestId: string }).requestId;
    expect(firstId.startsWith(EXTERNAL_APPROVAL_ID_PREFIX)).toBe(true);
    expect(isExternalApprovalRequestId(firstId)).toBe(true);
    expect(isExternalApprovalRequestId("req-1")).toBe(false);
    expect(approvals.pendingAll()).toEqual([
      { sessionId: "one", requestId: firstId, request, createdAt: 1_000, expiresAt: 61_000 },
      {
        sessionId: "two",
        requestId: secondId,
        request: { toolName: "__ask_user__", args: { question: "Pick" } },
        createdAt: 2_000,
        expiresAt: 62_000,
      },
    ]);
    // Main answers without a window id (an IM reply has none).
    expect(approvals.settle(firstId, { approved: true })).toBe(true);
    await expect(first).resolves.toEqual({ approved: true });
    expect(approvals.pendingAll().map((entry) => entry.requestId)).toEqual([secondId]);
    approvals.cancelSession("two");
    expect(approvals.pendingAll()).toEqual([]);
  });

  test("several observers each hear every change; one failing never stops the others", async () => {
    const { window, sent } = fakeWindow(1);
    const mobile: ExternalApprovalEvent[] = [];
    const mimi: ExternalApprovalEvent[] = [];
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [window] as never,
      onPendingChange: (event) => {
        mobile.push(event);
        throw new Error("phone disconnected");
      },
    });
    const unsubscribeBroken = approvals.subscribe(() => {
      throw new Error("observer bug");
    });
    const unsubscribe = approvals.subscribe((event) => mimi.push(event));
    const pending = approvals.request("one", request);
    const { requestId } = sent[0]!.payload as { requestId: string };
    expect(approvals.settle(requestId, { approved: false, reason: "no" })).toBe(true);
    await expect(pending).resolves.toEqual({ approved: false, reason: "no" });
    expect(mobile.map((event) => event.type)).toEqual(["requested", "resolved"]);
    expect(mimi).toEqual(mobile);
    expect(mimi[1]).toMatchObject({ type: "resolved", cause: "answered", approved: false });
    unsubscribe();
    unsubscribeBroken();
    void approvals.request("one", request);
    expect(mimi).toHaveLength(2);
    expect(mobile).toHaveLength(3);
    approvals.cancelSession("one");
  });

  test("main can expire a prompt exactly as its own timer would", async () => {
    const { window, sent } = fakeWindow(1);
    const events: ExternalApprovalEvent[] = [];
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [window] as never,
      onPendingChange: (event) => events.push(event),
    });
    const pending = approvals.request("one", request);
    const { requestId } = sent[0]!.payload as { requestId: string };
    expect(approvals.expire(requestId)).toBe(true);
    await expect(pending).resolves.toEqual({ approved: false, reason: "approval timed out" });
    expect(sent[1]).toEqual({
      channel: "externalRuntime:approvalResolved",
      payload: { sessionId: "one", requestId },
    });
    expect(events[1]).toEqual({
      type: "resolved",
      sessionId: "one",
      requestId,
      ownerWebContentsId: 1,
      cause: "timed_out",
    });
    expect(approvals.expire(requestId)).toBe(false);
  });

  test("a withdrawn prompt is retired on the desktop and for every observer, and a late answer is ignored", async () => {
    const owner = fakeWindow(1);
    const events: ExternalApprovalEvent[] = [];
    const approvals = new ExternalRuntimeApprovals({
      approvalLog: noLog,
      windows: () => [owner.window] as never,
      ownerWebContentsId: () => 1,
      onPendingChange: (event) => events.push(event),
    });
    const worker = new AbortController();
    const delegated = approvals.request("sess", request, { signal: worker.signal });
    const other = approvals.request("sess", { toolName: "Write" });
    const delegatedId = (owner.sent[0]!.payload as { requestId: string }).requestId;
    const otherId = (owner.sent[1]!.payload as { requestId: string }).requestId;

    // The worker that asked ended: only its card goes away.
    worker.abort();
    expect(await delegated).toMatchObject({ approved: false });
    expect(approvals.pendingForSession("sess", 1).map((entry) => entry.requestId)).toEqual([
      otherId,
    ]);
    expect(owner.sent.at(-1)).toEqual({
      channel: "externalRuntime:approvalResolved",
      payload: { sessionId: "sess", requestId: delegatedId, approved: false },
    });
    expect(events.at(-1)).toMatchObject({
      type: "resolved",
      requestId: delegatedId,
      cause: "cancelled",
      approved: false,
    });
    expect(approvals.settle(delegatedId, { approved: true }, 1)).toBe(false);

    // Answering the other one first leaves nothing for a later abort to do.
    const answered = new AbortController();
    const third = approvals.request("sess", request, { signal: answered.signal });
    const thirdId = (owner.sent.at(-1)!.payload as { requestId: string }).requestId;
    expect(approvals.settle(thirdId, { approved: true }, 1)).toBe(true);
    expect(await third).toMatchObject({ approved: true });
    const sentBefore = owner.sent.length;
    answered.abort();
    expect(owner.sent).toHaveLength(sentBefore);

    // Withdrawn before it was asked: no card at all.
    expect(await approvals.request("sess", request, { signal: worker.signal })).toMatchObject({
      approved: false,
    });
    expect(owner.sent).toHaveLength(sentBefore);
    expect(approvals.settle(otherId, { approved: false }, 1)).toBe(true);
    await other;
  });
});

describe("the approval log", () => {
  const bashRequest = {
    toolName: "Bash",
    args: { command: "npm publish" },
    description: "Publish",
    riskLevel: "high" as const,
  };
  const codex = { kind: "codex" as const, cwd: "/repo" };
  function logged(append?: (entry: unknown) => unknown, timeoutMs?: number) {
    const owner = fakeWindow(1);
    const recorded: unknown[] = [];
    const failures: unknown[] = [];
    const approvals = new ExternalRuntimeApprovals({
      windows: () => [owner.window] as never,
      ownerWebContentsId: () => 1,
      now: () => 42,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      approvalLog: {
        append: append ?? ((entry) => recorded.push(entry)),
        failed: (error) => failures.push(error),
      },
    });
    const ask = (
      sessionId = "sess",
      asked: ExternalApprovalRequest = bashRequest,
      options: Parameters<ExternalRuntimeApprovals["request"]>[2] = { runtime: codex },
    ) => {
      const decision = approvals.request(sessionId, asked, options);
      const { requestId } = owner.sent.at(-1)!.payload as { requestId: string };
      return { decision, requestId };
    };
    return { approvals, ask, recorded, failures };
  }

  test("a person's answer is kept with its runtime, where it was given and what it asked", async () => {
    const t = logged();
    const approved = t.ask();
    expect(
      t.approvals.settle(
        approved.requestId,
        { approved: true, always: true, scope: "session" },
        1,
        { kind: "desktop" },
      ),
    ).toBe(true);
    const asked = t.ask("sess", askUserApprovalRequest("Which branch?"), {
      runtime: { kind: "claude", cwd: "/repo" },
    });
    expect(
      t.approvals.settleForSession("sess", asked.requestId, { approved: true, answer: "main" }, 1, {
        kind: "phone",
        device: "Test iPhone",
      }),
    ).toBe(true);
    const denied = t.ask();
    expect(
      t.approvals.settle(denied.requestId, { approved: false, reason: "Not today" }, undefined, {
        kind: "im",
        channel: "wechat",
      }),
    ).toBe(true);
    await Promise.all([approved.decision, asked.decision, denied.decision]);
    await delivered();
    expect(t.recorded).toEqual([
      {
        at: 42,
        via: { kind: "desktop" },
        runtime: "codex",
        sessionId: "sess",
        requestId: approved.requestId,
        cwd: "/repo",
        result: "approved",
        toolName: "Bash",
        summary: "npm publish",
        scope: "session",
      },
      {
        at: 42,
        via: { kind: "phone", device: "Test iPhone" },
        runtime: "claude",
        sessionId: "sess",
        requestId: asked.requestId,
        cwd: "/repo",
        result: "answered",
        toolName: "__ask_user__",
        summary: "Which branch?",
        answer: "main",
      },
      {
        at: 42,
        via: { kind: "im", channel: "wechat" },
        runtime: "codex",
        sessionId: "sess",
        requestId: denied.requestId,
        cwd: "/repo",
        result: "denied",
        toolName: "Bash",
        summary: "npm publish",
        reason: "Not today",
      },
    ]);
    expect(t.failures).toEqual([]);
  });

  test("full access, deadlines, withdrawals and stopped sessions are nobody's answer", async () => {
    const t = logged(undefined, 20);
    // Full access answering for the person names nobody.
    const automatic = t.ask();
    expect(t.approvals.settle(automatic.requestId, { approved: true }, 1)).toBe(true);
    // Mimi's deadline and the router's own.
    const expired = t.ask();
    expect(t.approvals.expire(expired.requestId)).toBe(true);
    const timedOut = t.ask();
    await expect(timedOut.decision).resolves.toEqual({
      approved: false,
      reason: "approval timed out",
    });
    // The asker went away; the session stopped; the window closed.
    const asker = new AbortController();
    const withdrawn = t.ask("sess", bashRequest, { runtime: codex, signal: asker.signal });
    asker.abort();
    const stopped = t.ask("stopping");
    t.approvals.cancelSession("stopping");
    const closed = t.ask("closing");
    t.approvals.releaseWindow(1);
    await Promise.all(
      [automatic, expired, withdrawn, stopped, closed].map((item) => item.decision),
    );
    // A late answer to any of them settles nothing and records nothing.
    expect(t.approvals.settle(timedOut.requestId, { approved: true }, 1, { kind: "desktop" })).toBe(
      false,
    );
    await delivered();
    expect(t.recorded).toEqual([]);
    expect(t.failures).toEqual([]);
  });

  test("a prompt raised without its runtime is kept without one, inventing nothing", async () => {
    const t = logged();
    const plain = t.ask("sess", { toolName: "Write" }, {});
    t.approvals.settle(plain.requestId, { approved: true }, 1, { kind: "desktop" });
    await plain.decision;
    await delivered();
    expect(t.recorded).toEqual([
      {
        at: 42,
        via: { kind: "desktop" },
        sessionId: "sess",
        requestId: plain.requestId,
        result: "approved",
        toolName: "Write",
        summary: "Write",
      },
    ]);
  });

  test("a log that throws or rejects cannot fail the answer", async () => {
    const broken = new Error("log unavailable");
    for (const append of [
      () => {
        throw broken;
      },
      () => Promise.reject(broken),
    ]) {
      const t = logged(append);
      const asked = t.ask();
      expect(t.approvals.settle(asked.requestId, { approved: true }, 1, { kind: "desktop" })).toBe(
        true,
      );
      await expect(asked.decision).resolves.toEqual({ approved: true });
      await delivered();
      await delivered();
      expect(t.failures).toEqual([broken]);
    }
  });

  test("a window's answer is logged only when a person's click marked it", async () => {
    const t = logged();
    const person = t.ask();
    expect(
      settleWindowDecision(
        t.approvals,
        { requestId: person.requestId, approved: true, manual: true },
        1,
      ),
    ).toBe(true);
    // Full access (no marker) and anything but an explicit true name nobody.
    const automatic = t.ask();
    expect(
      settleWindowDecision(t.approvals, { requestId: automatic.requestId, approved: true }, 1),
    ).toBe(true);
    const loose = t.ask();
    expect(
      settleWindowDecision(
        t.approvals,
        { requestId: loose.requestId, approved: true, manual: "true" },
        1,
      ),
    ).toBe(true);
    // Another window, or a prompt that is gone, settles nothing.
    const other = t.ask();
    expect(
      settleWindowDecision(t.approvals, { requestId: other.requestId, approved: true }, 2),
    ).toBe(false);
    expect(settleWindowDecision(t.approvals, { requestId: "missing", approved: true }, 1)).toBe(
      false,
    );
    expect(settleWindowDecision(null, { requestId: other.requestId, approved: true }, 1)).toBe(
      false,
    );
    expect(settleWindowDecision(t.approvals, { approved: true }, 1)).toBe(false);
    await Promise.all([person.decision, automatic.decision, loose.decision]);
    await delivered();
    expect(t.recorded).toEqual([
      expect.objectContaining({ via: { kind: "desktop" }, result: "approved", toolName: "Bash" }),
    ]);
    t.approvals.cancelSession("sess");
  });

  test("each runtime start names its runtime and workspace on every prompt it raises", async () => {
    // A short deadline, so a lost signal fails here instead of waiting out the default.
    const t = logged(undefined, 1_000);
    for (const [kind, name] of [
      ["claude-code", "claude"],
      ["codex", "codex"],
      // A runtime the log has no name for is kept without one, never as another.
      ["gemini", undefined],
    ] as const) {
      const pending = t.approvals.forRuntime(kind, "/work").request("sess", bashRequest);
      const { requestId } = t.approvals.pendingAll().at(-1)!;
      t.approvals.settle(requestId, { approved: true }, 1, { kind: "desktop" });
      await pending;
      await delivered();
      expect(t.recorded.at(-1)).toMatchObject({ cwd: "/work" });
      if (name) expect(t.recorded.at(-1)).toMatchObject({ runtime: name });
      else expect(t.recorded.at(-1)).not.toHaveProperty("runtime");
    }
    // Its own options still reach the router.
    const asker = new AbortController();
    const withdrawn = t.approvals
      .forRuntime("codex", "/work")
      .request("sess", bashRequest, { signal: asker.signal });
    asker.abort();
    await expect(withdrawn).resolves.toEqual({
      approved: false,
      reason: "the request was withdrawn before the prompt was answered",
    });
    await delivered();
    expect(t.recorded).toHaveLength(3);
  });

  test("the host's own wording reaches the runtime but is never kept as the person's reason", async () => {
    const t = logged();
    const declined = t.ask();
    t.approvals.settle(
      declined.requestId,
      { approved: false, explanation: "User declined via the originating IM conversation" },
      undefined,
      { kind: "im", channel: "wechat" },
    );
    await expect(declined.decision).resolves.toEqual({
      approved: false,
      reason: "User declined via the originating IM conversation",
    });
    await delivered();
    expect(t.recorded).toEqual([
      expect.objectContaining({ result: "denied", via: { kind: "im", channel: "wechat" } }),
    ]);
    expect(t.recorded[0]).not.toHaveProperty("reason");
  });

  test("a phone is named only once its answer is on its way", async () => {
    const t = logged();
    const steps: string[] = [];
    const asked = t.ask();
    void asked.decision.then(() => steps.push("delivered"));
    t.approvals.settleForSession("sess", asked.requestId, { approved: true }, 1, () => {
      steps.push("named");
      return { kind: "phone", device: "Pixel" };
    });
    await asked.decision;
    await Promise.resolve();
    expect(steps).toEqual(["delivered"]);
    await delivered();
    expect(steps).toEqual(["delivered", "named"]);
    expect(t.recorded).toEqual([
      expect.objectContaining({ via: { kind: "phone", device: "Pixel" }, result: "approved" }),
    ]);
  });
});

describe("the external runtime's approval wiring", () => {
  test("a person's answer in the window is written once, naming the runtime start that asked", async () => {
    const { createExternalRuntimeModule } = await import("./external-runtime-module.js");
    const owner = fakeWindow(1);
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    let asked: Promise<unknown> | undefined;
    const external = createExternalRuntimeModule(() => ({
      approvals: {
        windows: () => [owner.window] as never,
        ownerWebContentsId: () => 1,
        // As main/shell/external-runtime.ts wires it: one Host business call per record.
        approvalLog: approvalLogSink(
          async (method, input) => void writes.push([method, input]),
          (error) => failures.push(error),
        ),
      },
      hosted(epoch, _mirror, approvals) {
        // A Codex start in /work asks, as hosted-external-runtime.ts does.
        asked = approvals
          .forRuntime("codex", "/work")
          .request("sess", { toolName: "Bash", args: { command: "npm publish" } });
        return {
          control: { epoch, stopAll: async () => {} } as never,
          close() {},
        };
      },
    }));
    external.start();
    expect(external.control).not.toBeNull();
    const { requestId } = owner.sent.at(-1)!.payload as { requestId: string };
    expect(
      settleWindowDecision(external.approvals, { requestId, approved: true, manual: true }, 1),
    ).toBe(true);
    await expect(asked).resolves.toEqual({ approved: true });
    await delivered();
    expect(writes).toEqual([
      [
        "approvalLog/append",
        {
          records: [
            {
              at: expect.any(Number),
              via: { kind: "desktop" },
              runtime: "codex",
              sessionId: "sess",
              requestId,
              cwd: "/work",
              result: "approved",
              toolName: "Bash",
              summary: "npm publish",
            },
          ],
        },
      ],
    ]);
    expect(failures).toEqual([]);
    await external.dispose();
  });
});

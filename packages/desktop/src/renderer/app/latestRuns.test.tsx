import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { delta, done, user, type Frame } from "../../../scripts/session-items-fixture";
import { desktopSessions } from "../test-utils/desktopSessions.fixture";
import { renderHook } from "../test-utils/renderHook";
import { cleanup, exchange, turnOf } from "../test-utils/v3Host.fixture";
import { bucketKey } from "../transcripts";
import { useHostSubscriptions } from "./useHostSubscriptions";
import { useWorkbenchFeed } from "./useWorkbenchFeed";

// The Host withholds a Session's stream events from a window while that window
// watches the Session. Its view then is the only news of how a run ended.
const hooks: { unmount(): unknown }[] = [];
afterEach(async () => {
  for (const hook of hooks.splice(0)) await act(async () => void (await hook.unmount()));
});

const begin = (runId: string, text: string): Frame[] =>
  turnOf([user(text, runId), delta("working")], runId);
const end = (runId: string): Frame[] => turnOf([done("done")], runId);
const bucket = (sessionId: string) => bucketKey("p", sessionId);

/** `reloaded`: this page had no stream event yet, so only the directory names a Session's bucket. */
async function workbench(sessions: Record<string, Frame[]>, reloaded = false) {
  const listeners = new Map<string, (value: unknown) => void>();
  const on = Object.fromEntries(
    [
      "onStreamEvent",
      "onAutomationSession",
      "onMobileSession",
      "onPetDelegationSession",
      "onApprovalRequest",
      "onApprovalResolved",
      "onMobileSessionSettings",
      "onStatus",
      "onAgentLifecycle",
      "onWorktreeCleanupSkipped",
    ].map((name) => [
      name,
      (listener: (value: unknown) => void) => {
        listeners.set(name, listener);
        return () => listeners.delete(name);
      },
    ]),
  );
  const s = await desktopSessions(sessions, {
    ...on,
    getPendingApprovals: async () => [],
    registerBrowserSessionBucket() {},
  });
  const busy = new Set<string>();
  const ignore = () => {};
  const params = {
    services: { toast: ignore, t: (key: string) => key, dispatchQuestion: ignore },
    routing: {
      engineToBucketRef: {
        current: new Map(reloaded ? [] : Object.keys(sessions).map((id) => [id, bucket(id)])),
      },
      sessionIndicesRef: {
        current: { p: { sessions: Object.keys(sessions).map((id) => ({ id })) } },
      },
      runningBucketRef: { current: null },
      injectedSteerIdsRef: { current: new Set() },
      steeredIdsRef: { current: new Set() },
      activeBucketRef: { current: bucket("lead") },
      quickChatSessionsRef: { current: {} },
      questionHoldersRef: { current: {} },
    },
    permissions: {
      approvalBucketsRef: { current: new Map() },
      setApprovalQueue: ignore,
      setApproval: ignore,
    },
    sessions: {
      setQueuedInputs: ignore,
      setUnreadBuckets: ignore,
      setCollapsedProjects: ignore,
      setRevealedSessionIds: ignore,
    },
    activity: {
      setLifecycle: ignore,
      setBusyForKey(key: string, value: boolean) {
        if (value) busy.add(key);
        else busy.delete(key);
      },
    },
  } as unknown as Parameters<typeof useHostSubscriptions>[0];
  hooks.push(await renderHook(() => useHostSubscriptions(params)));
  const stream = (sessionId: string, type: "session_started" | "turn_complete", runId: string) =>
    act(async () =>
      listeners.get("onStreamEvent")!({
        sessionId,
        event: { type, sessionId, runId, ...(type === "turn_complete" && { reason: "completed" }) },
      }),
    );
  // The main chat, whose feed keeps the busy state of the selected Session.
  let chat = "lead";
  let feed: Awaited<ReturnType<typeof renderHook<unknown, unknown>>> | undefined;
  const controls = {
    ...{ projectId: "p", pending: false, queuedInputs: {} },
    ...{ setQueuedInputs: ignore, dispatchMain: ignore },
    steeredIdsRef: { current: new Set<string>() },
    injectedSteerIdsRef: { current: new Set<string>() },
    setBusyForKey: params.activity.setBusyForKey,
  };
  const select = async (sessionId: string) => {
    chat = sessionId;
    if (feed) await act(async () => void (await feed!.rerender()));
    else {
      feed = await renderHook(() =>
        useWorkbenchFeed({ ...controls, sessionId: chat, bucket: bucket(chat) }),
      );
      // Before the connection that it observes is disposed.
      cleanup.push(() => void feed!.unmount());
    }
    await act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
  };
  return {
    ...s,
    select,
    stream,
    busy: (sessionId: string) => busy.has(bucket(sessionId)),
    setBusy: (sessionId: string, value: boolean) =>
      params.activity.setBusyForKey(bucket(sessionId), value),
    act: (run: () => unknown) => act(async () => void (await run())),
  };
}

test("a run that ends while its Session is watched beside the chat is over", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.act(() => w.client.watch("web"));
  expect(w.busy("web")).toBe(true);
  await w.append("web", end("private"));
  expect(w.busy("web")).toBe(false);
});

test("an assignment that starts as the private run ends is followed until it ends", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  // Both boundaries pass before the first view of the member is there.
  w.h.streams.web!.frames.push(...end("private"), ...begin("assigned", "task"));
  await w.act(() => w.client.watch("web"));
  expect(w.busy("web")).toBe(true);
  await w.append("web", end("assigned"));
  expect(w.busy("web")).toBe(false);
});

test("a run seen starting in a view still ends after that view is closed", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.act(() => w.client.watch("web"));
  await w.append("web", end("private"));
  await w.append("web", begin("assigned", "task"));
  expect(w.busy("web")).toBe(true);
  await w.act(() => w.client.close("web"));
  // A late terminal of the earlier run does not end its successor.
  await w.stream("web", "turn_complete", "private");
  expect(w.busy("web")).toBe(true);
  await w.stream("web", "turn_complete", "assigned");
  expect(w.busy("web")).toBe(false);
});

test("leaving a chat during its second run does not lose that run's end", async () => {
  const w = await workbench({ lead: [], chat: begin("first", "one") });
  await w.stream("chat", "session_started", "first");
  await w.act(() => w.client.open("chat"));
  await w.append("chat", end("first"));
  await w.append("chat", begin("second", "two"));
  await w.act(() => w.client.open("lead"));
  expect(w.busy("chat")).toBe(true);
  await w.stream("chat", "turn_complete", "second");
  expect(w.busy("chat")).toBe(false);
});

test("an earlier turn in the view does not end a run that it does not show yet", async () => {
  const w = await workbench({ lead: [], web: exchange("earlier", "hi", "hello") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.act(() => w.client.watch("web"));
  await w.append("web", turnOf([done("hello")], "earlier"));
  expect(w.busy("web")).toBe(true);
});

test("watching a Session whose stream this window never had does not make it busy", async () => {
  const w = await workbench({ lead: [], qa: begin("assigned", "task") });
  await w.act(() => w.client.open("lead"));
  await w.act(() => w.client.watch("qa"));
  await w.append("qa", turnOf([delta("more")], "assigned"));
  expect(w.busy("qa")).toBe(false);
});

test("a run first seen in the open chat ends in a view beside another chat", async () => {
  // After a reload, and the Host withholds the run's events from the first one.
  const w = await workbench({ lead: [], web: begin("private", "draft") }, true);
  await w.select("web");
  await w.append("web", end("private"));
  await w.append("web", begin("assigned", "task"));
  expect(w.busy("web")).toBe(true);
  await w.select("lead");
  await w.act(() => w.client.watch("web"));
  expect(w.busy("web")).toBe(true);
  await w.append("web", end("assigned"));
  expect(w.busy("web")).toBe(false);
  expect(w.busy("lead")).toBe(false);
});

test("a run first seen in the open chat ends in the stream once that chat is left", async () => {
  const w = await workbench({ lead: [], web: begin("assigned", "task") }, true);
  await w.select("web");
  await w.select("lead");
  await w.stream("web", "turn_complete", "older");
  expect(w.busy("web")).toBe(true);
  await w.stream("web", "turn_complete", "assigned");
  expect(w.busy("web")).toBe(false);
});

test("a run that ends while its chat is still opening is over", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.select("lead");
  await w.stream("web", "session_started", "private");
  expect(w.busy("web")).toBe(true);
  // The Host withholds the end: this window's subscription is already pending.
  w.h.streams.web!.frames.push(...end("private"));
  await w.select("web");
  expect(w.busy("web")).toBe(false);
});

test("opening a chat whose run ended as the next one began keeps it busy", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.select("lead");
  await w.stream("web", "session_started", "private");
  w.h.streams.web!.frames.push(...end("private"), ...begin("assigned", "task"));
  await w.select("web");
  expect(w.busy("web")).toBe(true);
  await w.append("web", end("assigned"));
  expect(w.busy("web")).toBe(false);
});

test("a run already over in the stream does not end a send that starts while the chat opens", async () => {
  const w = await workbench({ lead: [], web: exchange("private", "hi", "hello") });
  await w.select("lead");
  await w.stream("web", "session_started", "private");
  await w.stream("web", "turn_complete", "private");
  // The send sets this before the Host accepts it.
  w.setBusy("web", true);
  await w.select("web");
  expect(w.busy("web")).toBe(true);
});

test("text arriving in a watched Session does not build its whole history here", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.act(() => w.client.watch("web"));
  let reads = 0;
  for (const view of w.client.watched) {
    const { get } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(view), "state")!;
    Object.defineProperty(view, "state", {
      get() {
        reads++;
        return get!.call(view);
      },
    });
  }
  await w.append("web", turnOf([delta("more")], "private"));
  expect(reads).toBe(0);
  await w.append("web", end("private"));
  expect(w.busy("web")).toBe(false);
});

import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { delta, done, user, type Frame } from "../../../scripts/session-items-fixture";
import { desktopSessions } from "../test-utils/desktopSessions.fixture";
import { directoryRow } from "../test-utils/directory.fixture";
import { renderHook } from "../test-utils/renderHook";
import { cleanup, exchange, turnOf } from "../test-utils/v3Host.fixture";
import { bucketKey } from "../transcripts";
import { workbenchDirectory } from "../workbenchDirectory";
import { endAcceptedTurn, untilTurnEnds } from "./acceptedTurns";
import { useHostSubscriptions } from "./useHostSubscriptions";
import { useWorkbenchFeed } from "./useWorkbenchFeed";

// The Host withholds a Session's stream events from a window while that window
// watches the Session. Its view then is the only news of how a run ended.
const hooks: { unmount(): unknown }[] = [];
afterEach(async () => {
  for (const hook of hooks.splice(0)) await act(async () => void (await hook.unmount()));
  endAcceptedTurn(bucket("web"));
});

const begin = (runId: string, text: string): Frame[] =>
  turnOf([user(text, runId), delta("working")], runId);
const end = (runId: string): Frame[] => turnOf([done("done")], runId);
const bucket = (sessionId: string) => bucketKey("p", sessionId);

const announcements = ["onMobileSession", "onPetDelegationSession", "onAutomationSession"] as const;
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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
  // What the Host's directory says of every Session, in all windows alike.
  const states = new Map<string, "idle" | "running">();
  const publish = () =>
    workbenchDirectory.publish(
      Object.keys(sessions).map((id) => ({
        ...directoryRow(id),
        runState: states.get(id) ?? "idle",
      })),
    );
  publish();
  cleanup.push(() => workbenchDirectory.disconnect());
  const busy = new Set<string>();
  let unread = new Set<string>();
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
      setUnreadBuckets: (update: (before: Set<string>) => Set<string>) => {
        unread = update(unread);
      },
      setCollapsedProjects: ignore,
      setRevealedSessionIds: ignore,
    },
    activity: {
      setLifecycle: ignore,
      setBusyForKey(key: string, value: boolean) {
        if (value) busy.add(key);
        else {
          busy.delete(key);
          endAcceptedTurn(key);
        }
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
  let refreshes = 0;
  const refreshed = () => void refreshes++;
  window.addEventListener("codeshell:files-changed", refreshed);
  cleanup.push(() => window.removeEventListener("codeshell:files-changed", refreshed));
  return {
    ...s,
    select,
    /** How often this window was told that files on disk may have changed. */
    fileRefreshes: () => refreshes,
    stream,
    /** A run that another client, Mimi or an automation started, as Main announces it. */
    announce: (sessionId: string, channel: (typeof announcements)[number] = "onMobileSession") =>
      act(async () => {
        listeners.get(channel)!({ sessionId });
        await settled();
      }),
    /** The Host's directory reaches every window, whatever it watches. */
    directory: (sessionId: string, state: "idle" | "running") =>
      act(async () => {
        states.set(sessionId, state);
        publish();
        await settled();
      }),
    /** The window asks to watch a Session, and its end passes before the Host answers. */
    async missEnd(sessionId: string, runId: string) {
      const release = s.hold("session-v2/sessions/subscribe");
      const watch = s.client.watch(sessionId).catch(() => {});
      s.h.streams[sessionId]!.frames.push(...end(runId));
      await act(async () => s.client.close(sessionId));
      release();
      await act(async () => void (await watch));
    },
    unread: (sessionId: string) => unread.has(bucket(sessionId)),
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

test.each(announcements)("a run announced by %s ends in the view beside the chat", async (from) => {
  const w = await workbench({ lead: [], web: begin("phone", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.act(() => w.client.watch("web"));
  await w.directory("web", "running");
  // Its start was withheld, so this is all that marks it here.
  await w.announce("web", from);
  expect(w.busy("web")).toBe(true);
  await w.append("web", turnOf([delta("more")], "phone"));
  await w.append("web", end("phone"));
  expect(w.busy("web")).toBe(false);
});

test("an announced run that ended before its view was there is over once the directory says so", async () => {
  const w = await workbench({ lead: [], web: begin("phone", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.directory("web", "running");
  await w.announce("web");
  w.h.streams.web!.frames.push(...end("phone"));
  await w.act(() => w.client.watch("web"));
  expect(w.busy("web")).toBe(true);
  await w.directory("web", "idle");
  expect(w.busy("web")).toBe(false);
});

test("an announced run that ended while its own chat was opening is over", async () => {
  const w = await workbench({ lead: [], web: begin("phone", "draft") });
  await w.select("lead");
  await w.directory("web", "running");
  await w.announce("web");
  w.h.streams.web!.frames.push(...end("phone"));
  await w.select("web");
  await w.directory("web", "idle");
  expect(w.busy("web")).toBe(false);
});

test("a run whose end passed while a panel was only opening is over, and its reply is new", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.directory("web", "running");
  await w.missEnd("web", "private");
  expect(w.busy("web")).toBe(true);
  await w.directory("web", "idle");
  expect(w.busy("web")).toBe(false);
  expect(w.unread("web")).toBe(true);
});

test("an accepted send whose end passed while a panel was only opening is over", async () => {
  const w = await workbench({ lead: [], web: begin("sent", "draft") });
  await w.act(() => w.client.open("lead"));
  w.setBusy("web", true);
  void untilTurnEnds(bucket("web"), "sent");
  await w.directory("web", "running");
  await w.missEnd("web", "sent");
  await w.directory("web", "idle");
  expect(w.busy("web")).toBe(false);
});

test("an idle row from before a run started does not end it", async () => {
  const w = await workbench({ lead: [], web: exchange("earlier", "hi", "hello") });
  await w.act(() => w.client.open("lead"));
  await w.directory("web", "running");
  // The stream outran the directory, whose row still is the one between the runs.
  w.h.streams.web!.frames.push(...begin("next", "task"));
  await w.stream("web", "session_started", "next");
  await w.directory("web", "idle");
  expect(w.busy("web")).toBe(true);
  await w.directory("web", "running");
  await w.stream("web", "turn_complete", "next");
  expect(w.busy("web")).toBe(false);
});

test("an idle row does not end a send that the Host has just accepted", async () => {
  const w = await workbench({ lead: [], web: exchange("earlier", "hi", "hello") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "earlier");
  w.setBusy("web", true);
  void untilTurnEnds(bucket("web"), "accepted");
  // Nothing of the accepted turn is in the history or the directory yet.
  await w.directory("lead", "running");
  await w.directory("web", "idle");
  expect(w.busy("web")).toBe(true);
});

test.each(["announced", "started"])(
  "an idle row does not end a send still on its way after a run %s here",
  async (known) => {
    const w = await workbench({ lead: [], web: begin("earlier", "draft") });
    await w.act(() => w.client.open("lead"));
    await w.directory("web", "running");
    if (known === "announced") await w.announce("web");
    else await w.stream("web", "session_started", "earlier");
    await w.missEnd("web", "earlier");
    // Something else ended that state, as Stop does, and the next message goes out.
    w.setBusy("web", false);
    const id = { inputId: "next", operationId: "next" };
    const send = w.client.stageInput({
      ...{ hostId: "host", projectId: "p", sessionId: "web", ...id },
      ...{ channel: "work", input: { text: "next" } },
    });
    w.setBusy("web", true);
    await w.directory("web", "idle");
    expect(w.busy("web")).toBe(true);
    void untilTurnEnds(bucket("web"), "next-turn");
    send.accepted();
    await w.directory("web", "running");
    await w.directory("web", "idle");
    expect(w.busy("web")).toBe(true);
  },
);

test("a reply on its way into a run that ends does not keep it busy once it is answered", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.act(() => w.client.watch("web"));
  const reply = w.client.stageInput({
    ...{ hostId: "host", projectId: "p", sessionId: "web", inputId: "reply", operationId: "reply" },
    ...{ channel: "work", input: { text: "yes" } },
  });
  await w.append("web", end("private"));
  await w.act(() => reply.unsent());
  expect(w.busy("web")).toBe(false);
});

test("files are read again when a run ended while its chat was still opening", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.select("lead");
  await w.stream("web", "session_started", "private");
  w.h.streams.web!.frames.push(...end("private"));
  await w.select("web");
  expect(w.fileRefreshes()).toBe(1);
  // The person is looking at that reply now.
  expect(w.unread("web")).toBe(false);
});

test("files are read again when a run ends in a view beside the chat", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.act(() => w.client.open("lead"));
  await w.stream("web", "session_started", "private");
  await w.act(() => w.client.watch("web"));
  await w.append("web", end("private"));
  expect(w.fileRefreshes()).toBe(1);
  expect(w.unread("web")).toBe(false);
});

test("files are read again once for a run that ends in the open chat", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.select("lead");
  await w.stream("web", "session_started", "private");
  await w.select("web");
  await w.append("web", end("private"));
  expect(w.busy("web")).toBe(false);
  expect(w.fileRefreshes()).toBe(1);
});

test("files are read again when a chat is reopened as the run it showed has ended", async () => {
  const w = await workbench({ lead: [], web: begin("private", "draft") });
  await w.select("web");
  await w.select("lead");
  w.h.streams.web!.frames.push(...end("private"));
  await w.select("web");
  expect(w.busy("web")).toBe(false);
  expect(w.fileRefreshes()).toBe(1);
});

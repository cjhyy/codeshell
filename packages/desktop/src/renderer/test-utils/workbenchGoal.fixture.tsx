// The real connection and workbench feed receive validated v3 status notices.
import { expect } from "bun:test";
import React, { act, useReducer } from "react";
import { createRoot } from "react-dom/client";

// Test-only Host stand-in: validate every request, reply and notice with the
// public v3 schemas, as scripts/session-items-fixture already does.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom } from "./renderHook";
import {
  delta,
  done,
  fixture,
  project,
  user,
  type Frame,
} from "../../../scripts/session-items-fixture";
import { installDesktopSessions } from "../session-connection";
import { bucketKey } from "../transcripts";
import { mainChatReducer, type MainChatLocalMap } from "../app/mainChatLocal";
import { type ActiveGoal } from "../types";
import { GoalBar } from "../chat/GoalBar";
import { useWorkbenchFeed } from "../app/useWorkbenchFeed";

const cleanups: (() => void)[] = [];
export function cleanupWorkbench() {
  for (const stop of cleanups.splice(0).reverse()) stop();
}

function props(el: any) {
  return el[Object.keys(el).find((key) => key.startsWith("__reactProps$"))!] ?? {};
}
function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}

const project_ = "p";
const A = "s";
const B = "next";
const cachedA = {
  objective: "Owned deleted cached Goal A 中文",
  goalId: "owned-goal-a-id",
  revision: 7,
  paused: true,
};
const cachedB = { ...cachedA, goalId: "owned-goal-b-id", objective: "Owned cached Goal B" };
function cachedLocal(goal: typeof cachedA) {
  return { messages: [], activeGoal: { ...goal, round: 0 } };
}
type Stream = { frames: Frame[]; incarnation: string };

export async function mount(initial: Frame[], cached = true) {
  ensureMiniDom();
  // The Host's current stream. A Host restart may publish a new incarnation.
  let stream: Stream = { frames: initial, incarnation: "stream" };
  let reset = false;
  const opened = () => {
    const { open } = project(stream.frames);
    return { ...open, incarnation: stream.incarnation };
  };
  let subscriptions = 0;
  const f = await fixture(initial, {
    "session-v2/sessions/open": ({ sessionId }) => {
      const open = opened();
      return { ...open, session: { ...open.session, sessionId } };
    },
    "session-v2/sessions/subscribe": () => ({
      subscriptionId: "sub" + ++subscriptions,
      epoch: "epoch",
      watermark: opened().watermark,
    }),
    "session-v2/sessions/changes": ({ since }) =>
      reset
        ? { reset: true, watermark: opened().watermark }
        : { turns: [], items: [], removed: [], next: since, more: false, reset: false },
  });

  const requests: { method: string; params: any }[] = [];
  const errors: string[] = [];
  const busy: [string, boolean][] = [];
  const interrupted: { sessionId: string; goalId: string; revision: number }[] = [];
  let filesChanged = 0;
  const onFiles = () => filesChanged++;
  window.addEventListener("codeshell:files-changed", onFiles);
  let emit!: (event: any) => void;
  let order = 0;
  let subscription = "";
  const bridge = {
    listen(fn: (event: any) => void) {
      emit = fn;
      return () => {};
    },
  };
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: { sessionV3: bridge },
  });
  const shell = installDesktopSessions(bridge as any, new EventTarget() as any);
  const connect = async () => {
    order = 0;
    emit({
      type: "ready",
      frameGeneration: 1,
      retireSession() {},
      async request(method: keyof typeof sessionV3, raw: unknown) {
        requests.push({ method, params: raw });
        try {
          const params = sessionV3[method].params.parse(raw);
          const handle = (f.handlers as any)[method];
          if (!handle) throw Error("unhandled " + method);
          const result = sessionV3[method].result.parse(await handle(params)) as any;
          if (method === "session-v2/sessions/subscribe") {
            subscription = result.subscriptionId;
            order = 0;
          }
          return { ok: true, result };
        } catch (error) {
          errors.push(String(error));
          return { ok: false, code: -32012 };
        }
      },
    });
    await shell.ready();
  };
  const notify = async (method: keyof typeof sessionV3Notifications, body: object) => {
    const params = sessionV3Notifications[method].parse({
      subscriptionId: subscription,
      n: ++order,
      ...body,
    });
    await act(async () => emit({ type: "notice", notice: { method, params, epoch: "epoch" } }));
  };

  const selection = { sessionId: A };
  const steeredIdsRef = { current: new Set<string>() };
  const injectedSteerIdsRef = { current: new Set<string>() };
  const state: { feed?: ReturnType<typeof useWorkbenchFeed>; mainChat?: MainChatLocalMap } = {};
  const paused: boolean[] = [];
  const seeded: MainChatLocalMap = cached
    ? {
        [bucketKey(project_, A)]: cachedLocal(cachedA),
        [bucketKey(project_, B)]: cachedLocal(cachedB),
      }
    : {};
  function Workbench() {
    const [mainChat, dispatchMain] = useReducer(mainChatReducer, seeded);
    state.mainChat = mainChat;
    const { sessionId } = selection;
    const bucket = bucketKey(project_, sessionId);
    const feed = useWorkbenchFeed({
      bucket,
      sessionId,
      projectId: project_,
      pending: false,
      setBusyForKey: (key, value) => busy.push([key, value]),
      queuedInputs: {},
      setQueuedInputs: () => {},
      steeredIdsRef,
      injectedSteerIdsRef,
      dispatchMain,
      onInterruptedGoal: (sessionId, goal) => interrupted.push({ sessionId, ...goal }),
    });
    state.feed = feed;
    const goal = mainChat[bucket]?.activeGoal ?? null;
    return (
      <div>
        {feed.render?.()(0, null, {}) ?? null}
        {goal && (
          <GoalBar
            goal={goal}
            busy={false}
            sessionId={sessionId}
            onPausedChange={(value) => paused.push(value)}
          />
        )}
      </div>
    );
  }
  const node = document.createElement("div");
  const root = createRoot(node);
  cleanups.push(() => {
    act(() => root.unmount());
    shell.dispose();
    f.client.dispose();
    window.removeEventListener("codeshell:files-changed", onFiles);
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  });
  await act(async () => {
    await connect();
    root.render(<Workbench />);
  });
  const settle = () => act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
  await settle();
  expect(errors).toEqual([]);
  expect(shell.client.current?.state.phase).toBe("ready");

  /** What the user sees in the Goal bar, or null when no Goal is shown. */
  const bar = () => {
    const found = all(node).find((el) => props(el)["data-goal-state"] !== undefined);
    return found ? { state: props(found)["data-goal-state"], text: content(found) } : null;
  };
  /** Click the bar's pause/resume control; returns the requested paused value. */
  const togglePause = async () => {
    // No delete handler is passed: the only labelled control without
    // aria-expanded is pause/resume.
    const goalBar = all(node).find((el) => props(el)["data-goal-state"] !== undefined);
    const button = all(goalBar ?? node).find(
      (el) =>
        el.nodeName === "BUTTON" &&
        props(el)["aria-label"] !== undefined &&
        props(el)["aria-expanded"] === undefined,
    );
    if (!button) throw Error("No pause control in " + content(node));
    await act(async () => props(button).onClick());
    return paused.at(-1);
  };
  const sendStatus = async (activeGoal: unknown, id = selection.sessionId, sub = subscription) => {
    const method = "session-v2/session/status";
    const params = sessionV3Notifications[method].parse({
      subscriptionId: sub,
      n: sub === subscription ? ++order : 1,
      status: {
        sessionId: id,
        runState: "idle",
        pending: { questions: [], approvals: [] },
        activeGoal,
      },
    });
    await act(async () => emit({ type: "notice", notice: { method, params, epoch: "epoch" } }));
    await settle();
  };
  return {
    feed: () => state.feed!,
    client: shell.client,
    node,
    sendStatus,
    subscription: () => subscription,
    requests,
    errors,
    busy,
    interrupted,
    files: () => filesChanged,
    bar,
    togglePause,

    settle,
    notify,
    goal: (id = selection.sessionId): ActiveGoal | null | undefined =>
      state.mainChat?.[bucketKey(project_, id)]?.activeGoal,
    subscribes: () =>
      requests
        .filter((r) => r.method === "session-v2/sessions/subscribe")
        .map((r) => r.params.sessionId),
    cut: () => act(async () => emit({ type: "disconnected" })),
    reconnect: async (next?: Stream) => {
      if (next) {
        stream = next;
        reset = true;
      }
      await act(async () => connect());
      await settle();
      reset = false;
    },
    select: async (sessionId: string) => {
      selection.sessionId = sessionId;
      await act(async () => root.render(<Workbench />));
      await settle();
    },
  };
}

const streaming = () => [user("Owned transcript s"), delta("partial answer")];
const completed = () => [user("Owned transcript s"), delta("answer"), done("answer")];

export { A, B, project_, cachedA, cachedB, streaming, completed, props, content, all };

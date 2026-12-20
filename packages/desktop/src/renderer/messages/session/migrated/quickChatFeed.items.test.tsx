// Quick chats as ordinary hidden Sessions (Codex /side), read through v3.
// Replaces the old quick-chat fold assertions of AppQuickChat.test.tsx
// (text/tool isolation, attachment bubble, close eviction) with production
// code: the desktop Session connection, useQuickChatFeed, stageWorkbenchInput
// and SessionMessages. Only the Host transport is a stand-in (v3Host.fixture).
// Mapping: docs/todo/session-v2-step6-test-migration/quick-chat.test.md
import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import { cleanup, content, exchange, host, tick, turnOf } from "../../../test-utils/v3Host.fixture";
import {
  delta,
  done,
  project,
  tool,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { captureWorkbenchPort, installDesktopSessions } from "../../../session-connection";
import { quickChatView, useQuickChatFeed } from "../../../app/useQuickChatFeed";
import { stageWorkbenchInput } from "../../../app/workbenchInput";

const MAIN = "main";
const ONE = "qchat-one";
const TWO = "qchat-two";

async function mount(sessions: Record<string, Frame[]>) {
  ensureMiniDom();
  const h = await host(sessions);
  h.client.dispose();
  let emit!: (event: any) => void;
  const numbers = new Map<string, number>();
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
    value: { sessionV3: bridge, log() {} },
  });
  const shell = installDesktopSessions(bridge as any, new EventTarget() as any);
  const errors: string[] = [];
  await act(async () => {
    emit({
      type: "ready",
      frameGeneration: 1,
      retireSession() {},
      async request(method: keyof typeof sessionV3, raw: unknown) {
        try {
          const params = sessionV3[method].params.parse(raw);
          h.calls.push({ method, params });
          const handle = (h.handlers as any)[method];
          if (!handle) throw Error("unhandled " + method);
          return { ok: true, result: sessionV3[method].result.parse(await handle(params)) };
        } catch (error) {
          errors.push(String(error));
          return { ok: false, code: -32012 };
        }
      },
    });
    await shell.ready();
  });
  const notify = (sessionId: string, method: keyof typeof sessionV3Notifications, body: object) => {
    const subscriptionId = h.subscription(sessionId)!;
    const n = (numbers.get(subscriptionId) ?? 0) + 1;
    numbers.set(subscriptionId, n);
    const params = sessionV3Notifications[method].parse({ subscriptionId, n, ...body });
    emit({ type: "notice", notice: { method, params, epoch: "epoch" } });
  };
  /** The Host appends frames to one Session and pushes its changed turn and barrier. */
  const append = async (sessionId: string, frames: Frame[]) => {
    const stream = h.streams[sessionId]!;
    stream.frames = [...stream.frames, ...frames];
    const { open } = project(stream.frames, sessionId);
    const { items, ...turn } = open.turns[0]!;
    await act(async () => {
      notify(
        sessionId,
        turn.status === "inProgress" ? "session-v2/turn/started" : "session-v2/turn/completed",
        { turn },
      );
      for (const item of items ?? [])
        notify(
          sessionId,
          item.status === "inProgress" ? "session-v2/item/updated" : "session-v2/item/completed",
          { item },
        );
      notify(sessionId, "session-v2/synchronized", { watermark: stream.frames.length });
      await tick();
    });
  };

  const busy: [string, boolean][] = [];
  const shown = new Set<string>([ONE, TWO]);
  const nodes = new Map<string, HTMLElement>();
  function Side({ sessionId }: { sessionId: string }) {
    const feed = useQuickChatFeed({
      sessionId,
      projectId: "p",
      bucket: "p::" + sessionId,
      ready: true,
      setBusyForKey: (bucket, value) => busy.push([bucket, value]),
    });
    return (
      <div
        data-side={sessionId}
        ref={(node) => {
          if (node) nodes.set(sessionId, node);
          else nodes.delete(sessionId);
        }}
      >
        {feed?.(0, null, {}) ?? "empty"}
      </div>
    );
  }
  const el = document.createElement("div");
  const root = createRoot(el);
  const render = () =>
    root.render(
      <>
        {[...shown].map((id) => (
          <Side key={id} sessionId={id} />
        ))}
      </>,
    );
  cleanup.push(() => {
    act(() => root.unmount());
    shell.dispose();
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  });
  await act(async () => {
    await shell.client.open(MAIN);
    render();
    await tick();
  });
  await act(tick);
  expect(errors).toEqual([]);
  return {
    h,
    client: shell.client,
    busy,
    append,
    text: (id: string) => (nodes.has(id) ? content(nodes.get(id)!) : undefined),
    close: async (id: string) => {
      shown.delete(id);
      await act(async () => {
        render();
        await tick();
      });
    },
  };
}

test("two side chats and the main chat each show only their own text and tools", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "text-normal"),
    [ONE]: turnOf([user("one ask"), delta("text-one"), tool("tool-one"), done("text-one")], "r1"),
    [TWO]: turnOf([user("two ask"), delta("text-two"), tool("tool-two"), done("text-two")], "r2"),
  });
  expect(m.text(ONE)).toContain("text-one");
  expect(m.text(TWO)).toContain("text-two");
  for (const other of ["text-two", "text-normal", "main ask"])
    expect(m.text(ONE)).not.toContain(other);
  for (const other of ["text-one", "text-normal", "main ask"])
    expect(m.text(TWO)).not.toContain(other);
  // Each side chat's tool is an item of its own Session only.
  const tools = (id: string) =>
    quickChatView(id)!
      .state.visibleItems.filter((item) => item.type === "toolCall")
      .map((item) => item.itemId);
  expect(tools(ONE)).toEqual(["tool-one"]);
  expect(tools(TWO)).toEqual(["tool-two"]);
  // Watching side chats never changes the main chat's selection.
  expect(m.client.selectedSessionId).toBe(MAIN);
});

test("a side chat's run is busy only in its own bucket until the Host completes the turn", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ONE]: exchange("r1", "one ask", "one answer"),
    [TWO]: exchange("r2", "two ask", "two answer"),
  });
  expect(m.busy).toEqual([]);
  await m.append(ONE, turnOf([user("again", "again"), delta("working")], "r3"));
  expect(m.busy).toEqual([["p::" + ONE, true]]);
  expect(m.text(ONE)).toContain("working");
  expect(m.text(TWO)).not.toContain("working");
  await m.append(ONE, turnOf([done("working done")], "r3"));
  expect(m.busy).toEqual([
    ["p::" + ONE, true],
    ["p::" + ONE, false],
  ]);
});

test("a staged side-chat input shows its attachment bubble in its own Session only", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ONE]: exchange("r1", "one ask", "one answer"),
    [TWO]: exchange("r2", "two ask", "two answer"),
  });
  const attachment = {
    id: "quick-image",
    sessionId: ONE,
    kind: "image",
    origin: "picker",
    path: ".code-shell/attachments/quick-image.png",
    size: 12,
    sha256: "abc",
    originalName: "quick-image.png",
    createdAt: 1,
    vision: { include: true },
  };
  await act(async () => {
    stageWorkbenchInput(captureWorkbenchPort()!, "p", ONE, "input-one", false, {
      text: "describe this",
      displayText: "describe this",
      attachments: [attachment as any],
      goalEnabled: false,
    });
    await tick();
  });
  expect(quickChatView(ONE)?.state.optimistic).toHaveLength(1);
  expect(quickChatView(TWO)?.state.optimistic).toHaveLength(0);
  expect(m.client.current?.state.optimistic).toHaveLength(0);
  expect(m.text(ONE)).toContain("describe this");
  expect(m.text(ONE)).toContain("quick-image.png");
  expect(m.text(TWO)).not.toContain("describe this");
});

test("closing a side chat releases its Session at once and leaves the others live", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ONE]: exchange("r1", "one ask", "one-kept-until-close"),
    [TWO]: exchange("r2", "two ask", "two-must-survive"),
  });
  expect(quickChatView(ONE)).toBeDefined();
  await m.close(ONE);
  expect(m.text(ONE)).toBeUndefined();
  expect(quickChatView(ONE)).toBeUndefined();
  const released = (id: string) =>
    m.h.calls.filter(
      (c) =>
        c.method === "session-v2/sessions/unsubscribe" &&
        c.params.subscriptionId === m.h.subscription(id),
    ).length;
  expect(released(ONE)).toBe(1);
  expect(released(TWO)).toBe(0);
  expect(released(MAIN)).toBe(0);
  // The other side chat and the main chat still receive their own turns.
  await m.append(TWO, turnOf([user("more", "more"), delta("two-later"), done("two-later")], "r4"));
  expect(m.text(TWO)).toContain("two-must-survive");
  expect(m.text(TWO)).toContain("two-later");
  expect(m.client.selectedSessionId).toBe(MAIN);
});

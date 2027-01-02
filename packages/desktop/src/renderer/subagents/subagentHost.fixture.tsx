import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { DesktopSessionBridge, DesktopSessionEvent } from "../../shared/session-transport";
import { delta, project, user, type Frame } from "../../../scripts/session-items-fixture";
import { installDesktopSessions } from "../session-connection";
import { ensureMiniDom } from "../test-utils/renderHook";
import { all, cleanup, content, host, props, tick } from "../test-utils/v3Host.fixture";
import { SubagentSessionDetail } from "./SubagentSessionDetail";

export const start = (agentId: string, parentAgentId?: string): Frame => ({
  type: "agent_start",
  agentId,
  parentAgentId,
  name: "Title " + agentId,
  description: "Repeated task",
});
export const output = (agentId: string, text = "Process " + agentId): Frame => ({
  ...delta(text),
  agentId,
});
export const end = (agentId: string): Frame => ({ type: "agent_end", agentId });
export const frames = (...ids: string[]) => [
  user("Parent conversation"),
  ...ids.flatMap((id) => [start(id), output(id), end(id)]),
];
export const nested = [
  user("Parent conversation"),
  start("a"),
  output("a"),
  start("nested", "a"),
  output("nested"),
  end("nested"),
  end("a"),
];
export const target = (agentId = "a", parentSessionId = "parent") => ({
  agentId,
  turnId: "run",
  parentSessionId,
  childSessionId: "session-" + agentId,
});
export const list = "session-v2/items/list";
export const read = "session-v2/items/read";
export const open = "session-v2/sessions/open";

// Link authority is independent of the folded delivery. Every public response
// goes through the real v3 schema and Desktop Session connection.
export async function subagentHost(
  sessions: Record<string, Frame[]> = { parent: frames("a", "b") },
) {
  ensureMiniDom();
  const h = await host(sessions);
  h.client.dispose();
  const wire = h.wire();
  const links = new Map<string, string | undefined>();
  const linked = (item: SessionItem): SessionItem => {
    if (item.type !== "subAgent") return item;
    const childSessionId = links.has(item.itemId)
      ? links.get(item.itemId)
      : "session-" + item.itemId;
    return { ...item, childSessionId };
  };
  const projected = (id: string) => project(h.streams[id]!.frames, id);
  h.handlers[open] = ({ sessionId }) => {
    const { open } = projected(sessionId);
    return {
      ...open,
      incarnation: h.streams[sessionId]!.incarnation,
      turns: open.turns.map((t) => ({ ...t, items: t.items?.map(linked) })),
    };
  };
  function rows(id: string, turnId?: string, parent?: string) {
    const p = projected(id);
    return p.open.turns
      .filter((t) => !turnId || t.turnId === turnId)
      .flatMap((t) => (parent ? p.children(t.turnId, parent) : (t.items ?? [])))
      .map(linked);
  }
  const page = { size: 50 };
  h.handlers[list] = ({ sessionId, turnId, parentItemId, type, cursor, limit }) => {
    const items = rows(sessionId, turnId, parentItemId).filter((i) => !type || i.type === type);
    const first = Number(cursor ?? 0),
      next = first + Math.min(limit, page.size);
    return {
      data: items.slice(first, next),
      nextCursor: next < items.length ? String(next) : undefined,
    };
  };
  h.handlers[read] = ({ sessionId, turnId, itemIds }) => {
    const items = rows(sessionId, turnId);
    for (const item of items)
      if (item.type === "subAgent") items.push(...rows(sessionId, turnId, item.itemId));
    const data = items.filter((i) => itemIds.includes(i.itemId));
    return { data, missing: itemIds.filter((id: string) => !data.some((i) => i.itemId === id)) };
  };

  let emit!: (event: DesktopSessionEvent) => void;
  const bridge: DesktopSessionBridge = {
    unassignedProject: "none",
    async listProject() {
      throw Error("Unexpected direct directory read");
    },
    async discardDraft() {
      throw Error("Unexpected draft discard");
    },
    createDraftId() {
      throw Error("Unexpected draft");
    },
    listen(fn) {
      emit = fn;
      return () => {};
    },
  };
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: { ...window.codeshell, sessionV3: bridge },
  });
  const shell = installDesktopSessions(bridge, new EventTarget() as Document);
  const connect = async () => {
    emit({
      type: "ready",
      frameGeneration: 1,
      retireSession() {},
      async request(method, params) {
        try {
          return { ok: true, result: await wire.request(method, params) };
        } catch {
          return { ok: false, code: -32603 };
        }
      },
    });
    await shell.ready();
  };
  await connect();
  wire.listen({
    notice: (notice) => emit({ type: "notice", notice }),
    foreground() {},
    unbound() {},
    disconnected: () => emit({ type: "disconnected" }),
  });
  cleanup.push(() => {
    shell.dispose();
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  });
  return {
    ...h,
    client: shell.client,
    links,
    page,
    emit,
    connect,
    reads: () =>
      h.calls
        .filter((c) => c.method === list && c.params.parentItemId)
        .map((c) => c.params.parentItemId),
    catalog: () => h.calls.filter((c) => c.method === list && !c.params.parentItemId),
  };
}

export async function mountDetail(
  h: Awaited<ReturnType<typeof subagentHost>>,
  initial: React.ComponentProps<typeof SubagentSessionDetail> = target(),
) {
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => act(() => root.unmount()));
  const run = (fn: () => unknown) =>
    act(async () => {
      await fn();
      await tick();
    });
  const render = (next: typeof initial) =>
    run(() => root.render(<SubagentSessionDetail {...next} />));
  const find = (key: string, value?: string) =>
    all(el).filter((n) =>
      value === undefined ? props(n)[key] !== undefined : props(n)[key] === value,
    );
  const click = (key: string, value?: string) =>
    run(() => {
      const node = find(key, value)[0];
      if (!node) throw Error("Missing " + key + " " + value + " in " + content(el));
      props(node).onClick({ currentTarget: node, stopPropagation() {} });
    });
  await render(initial);
  return {
    ...h,
    render,
    run,
    find,
    click,
    el,
    text: () => content(el),
    back: () => click("data-subagent-action", "back-to-list"),
    refresh: () => click("data-subagent-action", "refresh"),
    select: (id: string) => click("data-subagent-list-id", id),
    enter: async () => {
      await click("data-disclosure", "subAgent");
      await click("data-open-child");
    },
  };
}

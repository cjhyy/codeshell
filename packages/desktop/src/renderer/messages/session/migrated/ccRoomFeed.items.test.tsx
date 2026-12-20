// CLI rooms read through v3: the room Session `room-<roomId>` (written by the
// room agent and the transcript follower in the Host) rendered by the real
// CCConversationView, desktop Session connection and SessionMessages. Only the
// Host transport (v3Host.fixture) and the ccRoom bridge are stand-ins.
// Replaces the room-message/snapshot fold cases of CCConversationView.test.tsx.
// Mapping: docs/todo/session-v2-step6-test-migration/cc-room.test.md
import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  all,
  cleanup,
  content,
  exchange,
  props,
  tick,
  turnOf,
} from "../../../test-utils/v3Host.fixture";
import { desktopSessions } from "../../../test-utils/desktopSessions.fixture";
import { delta, done, tool, user, type Frame } from "../../../../../scripts/session-items-fixture";
import { CCConversationView } from "../../../cc-room/CCConversationView";

const MAIN = "main";
const ROOM = "room-r1";

const agent = (agentId: string): Frame => ({
  type: "agent_start",
  agentId,
  name: "Sub",
  description: "doing work",
});

async function mount(
  sessions: Record<string, Frame[]>,
  options: { selected?: string; snapshot?: Record<string, unknown> } = {},
) {
  const lifecycle: string[] = [];
  const off = () => undefined;
  const listeners: Record<string, (event: any) => void> = {};
  const d = await desktopSessions(sessions, {
    ccRoom: {
      onApprovalRequest: (cb: (event: any) => void) => ((listeners.approval = cb), off),
      onApprovalResolved: (cb: (event: any) => void) => ((listeners.resolved = cb), off),
      subscribeTranscript: async (...args: unknown[]) => {
        lifecycle.push("subscribe:" + args.join(","));
        return {
          active: true,
          messages: [{ role: "assistant", text: "snapshot-text-not-rendered" }],
          roomCursor: 0,
          ...options.snapshot,
        };
      },
      unsubscribeTranscript: async (roomId: string) => {
        lifecycle.push("unsubscribe:" + roomId);
      },
      send: async () => true,
      respondApproval: async () => true,
    },
  });
  const el = document.createElement("div");
  const root = createRoot(el);
  let shown = true;
  let active = true;
  const render = () =>
    root.render(
      shown ? (
        <CCConversationView
          roomId="r1"
          cwd="/repo"
          sessionId="thread-1"
          mode="default"
          cliKind="codex"
          active={active}
          onBack={() => undefined}
        />
      ) : null,
    );
  cleanup.push(() => act(() => root.unmount()));
  await act(async () => {
    await d.client.open(options.selected ?? MAIN);
    render();
    await tick();
  });
  await act(tick);
  const find = (key: string, value?: string) =>
    all(el).filter((x) =>
      value === undefined ? props(x)[key] !== undefined : props(x)[key] === value,
    );
  return {
    ...d,
    el,
    lifecycle,
    listeners,
    find,
    text: () => content(el),
    settingsStatus: () =>
      content(all(find("data-cc-room-settings")[0]).find((n) => props(n).role === "status")),
    rerender: async (next: { shown?: boolean; active?: boolean }) => {
      shown = next.shown ?? shown;
      active = next.active ?? active;
      await act(async () => {
        render();
        await tick();
      });
    },
    click: async (node: any) => {
      await act(async () => {
        props(node).onClick({ currentTarget: node, stopPropagation() {} });
        await tick();
      });
    },
  };
}

test("room history renders from the room Session only, never the follower snapshot", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ROOM]: exchange("r1", "room ask", "room answer"),
  });
  expect(m.errors).toEqual([]);
  expect(m.text()).toContain("room ask");
  expect(m.text()).toContain("room answer");
  expect(m.text()).not.toContain("main answer");
  expect(m.text()).not.toContain("snapshot-text-not-rendered");
  // A bound room still starts the transcript follower while it is shown.
  expect(m.lifecycle).toEqual(["subscribe:r1,/repo,thread-1,codex,50"]);
  // Watching the room never changes the main chat's selection.
  expect(m.client.selectedSessionId).toBe(MAIN);
  expect(m.find("data-cc-room-send")[0]).toBeDefined();
});

test("live turns appended to the room Session render and running follows the last turn", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ROOM]: exchange("r1", "room ask", "room answer"),
  });
  expect(m.settingsStatus()).not.toBe("任务完成或停止后可调整模型和权限。");
  await m.append(ROOM, turnOf([user("again", "again"), delta("room-working")], "r2"));
  expect(m.text()).toContain("room-working");
  expect(m.settingsStatus()).toBe("任务完成或停止后可调整模型和权限。");
  await m.append(ROOM, turnOf([done("room-working done")], "r2"));
  expect(m.text()).toContain("room-working done");
  expect(m.settingsStatus()).not.toBe("任务完成或停止后可调整模型和权限。");
  expect(m.text()).not.toContain("main answer");
});

test("a room tool and a child agent render through SessionMessages", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ROOM]: turnOf(
      [
        user("delegate", "r1"),
        tool("room-tool"),
        agent("A"),
        { ...delta("child-agent-text"), agentId: "A" },
        { type: "agent_end", agentId: "A" },
        done("room parent reply"),
      ],
      "r1",
    ),
  });
  // A finished turn folds its process; open it like a reader would.
  for (const node of m.find("data-process")) await m.click(node);
  expect(m.find("data-item-id", "room-tool")).toHaveLength(1);
  expect(m.find("data-item-type", "subAgent")).toHaveLength(1);
  const disclosure = m.find("data-disclosure", "subAgent")[0];
  expect(disclosure).toBeDefined();
  await m.click(disclosure);
  expect(content(m.find("data-item-type", "subAgent")[0])).toContain("child-agent-text");
  expect(m.text()).toContain("room parent reply");
});

test("unmounting or hiding the room releases its watch but never the main chat's Session", async () => {
  const m = await mount({
    [MAIN]: exchange("m1", "main ask", "main answer"),
    [ROOM]: exchange("r1", "room ask", "room answer"),
  });
  await m.rerender({ active: false });
  expect(m.released(ROOM)).toBe(1);
  expect(m.lifecycle).toEqual(["subscribe:r1,/repo,thread-1,codex,50", "unsubscribe:r1"]);
  expect(m.text()).not.toContain("room answer");
  await m.rerender({ active: true });
  // Showing it again reads the same history once, never a duplicate.
  expect(m.text().split("room answer").length - 1).toBe(1);
  await m.rerender({ shown: false });
  expect(m.released(ROOM)).toBe(1);
  expect(m.released(MAIN)).toBe(0);
  expect(m.client.selectedSessionId).toBe(MAIN);
  // The main chat still receives its own turns.
  await m.append(
    MAIN,
    turnOf([user("more", "more"), delta("main-later"), done("main-later")], "m2"),
  );
  expect(m.client.current?.state.turns.at(-1)?.status).toBe("completed");
});

test("a room that is the main chat's selected Session stays open after unmounting", async () => {
  const m = await mount(
    {
      [MAIN]: exchange("m1", "main ask", "main answer"),
      [ROOM]: exchange("r1", "room ask", "room answer"),
    },
    { selected: ROOM },
  );
  expect(m.text()).toContain("room answer");
  await m.rerender({ shown: false });
  expect(m.released(ROOM)).toBe(0);
  expect(m.client.selectedSessionId).toBe(ROOM);
});

test("approval cards trail the room history and missed ones come back from the follower", async () => {
  const m = await mount(
    { [MAIN]: [], [ROOM]: exchange("r1", "room ask", "room answer") },
    {
      snapshot: {
        approvals: [{ requestId: "missed", toolName: "Bash", input: { command: "pwd" } }],
      },
    },
  );
  await act(async () => {
    m.listeners.approval({ roomId: "r1", requestId: "live", toolName: "Bash", input: {} });
    m.listeners.approval({ roomId: "other", requestId: "elsewhere", toolName: "Bash", input: {} });
    await tick();
  });
  const cards = m.find("data-cc-room-approval").map((n) => props(n)["data-cc-room-approval"]);
  expect(cards).toEqual(["missed", "live"]);
  const feed = m.find("data-session-feed")[0];
  expect(all(feed).some((n) => props(n)["data-cc-room-approval"] === "live")).toBe(true);
  expect(m.settingsStatus()).toBe("先处理待确认的操作，再调整设置。");
});

test("a rejected watch blocks sending and its retry reads the room Session again", async () => {
  const m = await mount({ [MAIN]: [], [ROOM]: exchange("r1", "room ask", "room answer") });
  // Fail every read of the room, then show the tab again.
  let fail = true;
  for (const method of [
    "session-v2/sessions/open",
    "session-v2/sessions/changes",
    "session-v2/sessions/subscribe",
  ] as const) {
    const handle = m.h.handlers[method]!;
    m.h.handlers[method] = (p: any) => {
      if (fail && p.sessionId === ROOM) throw Error("room unavailable");
      return handle(p);
    };
  }
  await m.rerender({ active: false });
  await m.rerender({ active: true });
  expect(m.text()).not.toContain("room answer");
  expect(props(m.find("data-cc-room-send")[0]).disabled).toBe(true);
  expect(m.settingsStatus()).toBe("恢复会话记录后可调整。");
  fail = false;
  const retry = all(m.el).find((n) => n.nodeName === "BUTTON" && content(n) === "重新读取");
  expect(retry).toBeDefined();
  await m.click(retry);
  await act(tick);
  expect(m.text()).toContain("room answer");
  expect(m.settingsStatus()).not.toBe("恢复会话记录后可调整。");
});

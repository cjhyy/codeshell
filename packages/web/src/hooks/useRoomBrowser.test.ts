import { expect, test } from "bun:test";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  ROOM_BROWSER_LIST_TIMEOUT_MS,
  RoomBrowserModel,
} from "./useRoomBrowser";

class FakeTimers {
  private next = 1;
  readonly pending = new Map<number, { at: number; run: () => void }>();
  now = 0;
  set = (run: () => void, ms: number) => {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, run });
    return id;
  };
  clear = (handle: unknown) => {
    this.pending.delete(handle as number);
  };
  advance(ms: number) {
    this.now += ms;
    for (const [id, timer] of [...this.pending].sort(([, a], [, b]) => a.at - b.at)) {
      if (timer.at > this.now || !this.pending.has(id)) continue;
      this.pending.delete(id);
      timer.run();
    }
  }
}

const room = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    name: id,
    cwd: "/repo",
    kind: "codex",
    permissionMode: "default",
    createdAt: 1,
    lastActiveAt: 1,
    open: true,
    observing: false,
    pendingApprovalIds: [],
    ...extra,
  }) as never;

function setup(options: { online?: boolean } = {}) {
  const timers = new FakeTimers();
  const sent: MobileClientEvent[] = [];
  const online = options.online ?? true;
  const model = new RoomBrowserModel((event) => {
    if (!online) return false;
    sent.push(event);
    return true;
  }, timers);
  const emit = (event: unknown, generation = 1) =>
    model.observe(event as MobileServerEvent, generation);
  model.setEnabled(true);
  emit({
    type: "auth.ok",
    device: { id: "d", name: "d" },
    host: { environmentId: "h", name: "h" },
  });
  emit({ type: "session-v2/rooms/list/ok", rooms: [room("a"), room("b")] });

  return {model, timers, sent, emit, list: () => model.getSnapshot().list};
}

test("catalog timeout, recovery, v3 unread activity and removal are scoped to this connection", () => {
  const {model, timers, list, emit} = setup();
  model.refreshList();
  timers.advance(ROOM_BROWSER_LIST_TIMEOUT_MS);
  expect(list().status).toBe("error");
  emit({type:"session-v2/rooms/list/ok", rooms:[room("a"),room("b")]});
  model.activity("a",42,true);
  expect(list().rooms[0]).toMatchObject({roomId:"a",unreadCount:1,lastActivityAt:42});
  expect(model.open("a")).toBe(true);
  expect(list().rooms[0]?.unreadCount).toBe(0);
  model.disconnected(1);
  expect(model.open("b")).toBe(false);
  model.connected(2, JSON.stringify(["host","d"]));
  emit({type:"session-v2/rooms/list/ok", rooms:[]},1);
  expect(model.open("a")).toBe(false);
  emit({type:"session-v2/rooms/list/ok", rooms:[room("b")]},2);
  expect(model.open("b")).toBe(true);
  model.connected(3, "other");
  expect(model.getSnapshot().detail).toBeUndefined();
  expect(list().rooms).toEqual([]);
  model.dispose();
});

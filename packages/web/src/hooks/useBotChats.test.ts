import { expect, test } from "bun:test";
import { act } from "react";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "../session/client.js";
import { flushMicrotasks, renderHook } from "../test-utils/renderHook.js";
import { useBotChats } from "./useBotChats.js";

const hostId = "test-bot-disconnect";
const projectId = "demo";
const member = (name: string, role: "lead" | "member"): SessionDirectoryEntry => ({
  hostId,
  projectId,
  sessionId: name,
  createdAt: 1,
  lastActivityAt: 2,
  profileChoice: { kind: "profile", name },
  team: { id: "team.one", role },
  kind: "work",
  title: "评审",
  titleSource: "custom",
  settings: {},
  effective: {},
  runState: "idle",
  pendingApprovals: 0,
  pendingQuestions: 0,
  source: { origin: "desktop", runtime: "native" },
});
const rows = [member("owner", "lead"), member("web", "member")];

test("a dropped connection can still attribute held group messages but cannot authorize sending or reopening any member", async () => {
  const roster = [
    { profileName: "owner", label: "产品" },
    { profileName: "web", label: "前端" },
  ];
  const hello = { hostId };
  let online = true;
  let calls = 0;
  const client = {
    authorityEpoch: Symbol(),
    get hello() {
      return online ? hello : undefined;
    },
    isRevoked: () => false,
    botCatalog: async () => ({ contacts: [], teams: [] }),
    botGroup: async () => {
      calls++;
      return { group: { name: "评审", roster } };
    },
    cachedReplyExcerpt: () => undefined,
  };
  const { result, rerender, unmount } = await renderHook(() =>
    useBotChats({
      client: client as unknown as SessionClient,
      activeId: "owner",
      online,
      projects: [{ projectId, name: "示例" }],
      rows,
    }),
  );
  try {
    await act(async () => {
      result.current.setEnabled(true);
      await flushMicrotasks();
    });
    expect(result.current.input).toEqual({ kind: "reply", teamId: "team.one" });
    expect(result.current.current?.tasks).toHaveLength(1);
    const before = result.current.transcript;
    expect(before?.receipts?.roster[1]?.label).toBe("前端");
    online = false;
    await rerender();
    expect(result.current.awaiting).toBe(true);
    expect(result.current.current).toBeUndefined();
    expect(result.current.transcript).toEqual(before);
    expect(result.current.chats).toHaveLength(0);
    expect(result.current.input).toBeUndefined();
    expect(result.current.blocked).toBe(true);
    online = true;
    await rerender();
    expect(result.current.blocked).toBe(false);
    expect(calls).toBe(2);
    online = false;
    client.authorityEpoch = Symbol();
    await rerender();
    expect(result.current.transcript).toBeUndefined();
    expect(result.current.awaiting).toBe(false);
    expect(result.current.input).toBeUndefined();
  } finally {
    await unmount();
  }
});

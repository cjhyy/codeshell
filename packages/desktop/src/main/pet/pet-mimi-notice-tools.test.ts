import { testAttention } from "./test-utils/test-attention.js";
import { PetRuleStore } from "./pet-rule-store.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PET_DELEGATED_TASKS_QUERY_ACTION,
  PET_NOTICE_ACT_ACTION,
  PET_NOTICES_QUERY_ACTION,
  PET_NOTIFICATION_SETTINGS_QUERY_ACTION,
  PET_TRIGGERS_QUERY_ACTION,
} from "@cjhyy/code-shell-pet/protocol";
import { focusOrganizeFromSettings, type FocusOrganizeChange } from "@cjhyy/code-shell-pet/browser";
import type { HostActionHandler } from "../host-action-dispatch.js";
import type { ImGatewayOwnerChannel } from "../im-gateway-service.js";
import type { PetHostActionContext } from "./pet-dispatch-service.js";
import { ownerTurnRefusal, wireMimiNoticeTools } from "./pet-mimi-notice-tools.js";
import { createPetNoticeControls, type PetNoticeControls } from "./pet-notice-ipc.js";
import { PetNoticeLedger, type NoticeRecordInput } from "./pet-notice-ledger.js";
import { wirePetNotices, type PetNoticeWiring } from "./pet-notice-wiring.js";
import { createPresenceDetector } from "./pet-presence.js";
import type { DesktopPetSession } from "./pet-state-aggregator.js";

const SID = "s-work";
const MIMI = "s-mimi";
const NOW = Date.UTC(2026, 10, 12, 6, 0); // 14:00 at UTC+8
const HOUR = 60 * 60_000;
const OFFSET = 480;

let dir: string;
let wiring: PetNoticeWiring | undefined;
let clock = NOW;

const DESKTOP: PetHostActionContext = {
  originClientMessageId: "cm-1",
  requestedAt: NOW,
  originRef: { id: "origin-desktop", kind: "desktop", channel: "mimi" },
};
const OWNER_DM: PetHostActionContext = {
  originClientMessageId: "cm-2",
  requestedAt: NOW,
  completionTarget: { kind: "im-gateway", channel: "wechat", target: "owner-dm", senderId: "u1" },
  senderId: "u1",
  isDirectMessage: true,
  originRef: { id: "origin-x", kind: "im-gateway", channel: "wechat" },
};
const GROUP: PetHostActionContext = {
  ...OWNER_DM,
  completionTarget: { kind: "im-gateway", channel: "wechat", target: "team-room", senderId: "u1" },
  isDirectMessage: false,
};
const STRANGER_DM: PetHostActionContext = {
  ...OWNER_DM,
  completionTarget: { kind: "im-gateway", channel: "wechat", target: "someone", senderId: "u9" },
};

function session(id: string): DesktopPetSession {
  return {
    agentSessionId: id,
    title: "修登录",
    runState: "idle",
    queueDepth: 0,
    lastActivityAt: NOW,
    pendingDecisionCount: 0,
    freshness: { source: "live", observedAt: NOW, workerState: "active" },
  } as DesktopPetSession;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The settings writer's deep merge (null deletes), as main applies it. */
function merge(base: Record<string, unknown>, patch: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else if (isRecord(value) && isRecord(out[key]))
      out[key] = merge(out[key] as Record<string, unknown>, value);
    else out[key] = value;
  }
  return out;
}

const isOwnerConversation = (channel: string, target: string) =>
  channel === "wechat" && target === "owner-dm";

function fixture() {
  const channels: ImGatewayOwnerChannel[] = [
    { id: "wechat", label: "微信", ready: "ready", targetId: "wechat:owner", isDirect: true },
  ];
  const settings = { value: {} as Record<string, unknown> };
  const writes: Record<string, unknown>[] = [];
  const projection: import("./pet-notice-types.js").PetAttentionOptions["source"] = {
    getSnapshot: () => ({
      version: 1,
      generation: 1,
      workerState: "active",
      sessions: [session(SID)],
      pending: [],
      observedAt: NOW,
      workMemorySegments: [],
    }),
    subscribe: () => () => undefined,
  };
  const created = wirePetNotices({
    userDataDir: dir,
    ledger: new PetNoticeLedger({ path: join(dir, "pet", "notices.json"), now: () => clock }),
    rules: new PetRuleStore({ path: join(dir, "pet", "rules.json"), now: () => clock }),
    bridge: { setHostActionHandler: () => () => undefined },
    projection,
    attention: testAttention(projection, () => clock),
    longTasks: { activeForSession: () => undefined, getSnapshot: () => ({ tasks: [] }) },
    sessionRoutes: () => ({ notifyRoutesForSession: async () => [] }),
    gateway: {
      ownerChannels: () => channels,
      listOwnerMessageTargets: () => [],
      resolveOwnerTarget: () => undefined,
      lastOwnerInboundChannel: () => "wechat",
      isOwnerConversation,
    },
    outbox: {
      publish: async () => undefined,
      revoke: async () => undefined,
      state: () => undefined,
    },
    notifyDesktop: async () => undefined,
    readSettings: () => settings.value,
    presence: {
      getSystemIdleTimeSec: () => 0,
      hasFocusedWindow: () => true,
      createDetector: createPresenceDetector,
    },
    isMimiSession: (id) => id === MIMI,
    now: () => clock,
    log: () => undefined,
    timezoneOffsetMin: () => OFFSET,
  });
  wiring = created;
  const writeNotificationSettings = async (notifications: Record<string, unknown>) => {
    writes.push(notifications);
    const pet = isRecord(settings.value.pet) ? settings.value.pet : {};
    const current = isRecord(pet.notifications) ? pet.notifications : {};
    settings.value = { pet: { ...pet, notifications: merge(current, notifications) } };
    created.settingsChanged();
  };
  const focusWrites: FocusOrganizeChange[] = [];
  const controls: PetNoticeControls = createPetNoticeControls({
    notices: created,
    ownerChannels: () => channels,
    goals: { readActiveGoal: () => undefined },
    writeNotificationSettings,
    focusOrganize: () => focusOrganizeFromSettings(settings.value),
    writeFocusOrganize: async (change) => {
      focusWrites.push(change);
    },
    now: () => clock,
  });
  const handlers = new Map<string, HostActionHandler>();
  const ledger = new PetNoticeLedger({ path: join(dir, "mimi-ledger.json"), now: () => clock });
  const acted: unknown[] = [];
  const tools = wireMimiNoticeTools({
    noticeActions: () => ({
      noticeState: async () => ({ open: [], answered: [] }),
      actOnNotice: async (request) => {
        acted.push(request);
        return "已让会话接着做。";
      },
    }),
    bridge: {
      setHostActionHandler: (action, handler) => {
        handlers.set(action, handler);
        return () => handlers.delete(action);
      },
    },
    isMimiSession: (id) => id === MIMI,
    ledger,
    queryTasks: async () => ({ tasks: [] }),
    focusRead: async () => {
      throw Error("Focus is not read in these tests");
    },
    controls: () => controls,
    settingsView: () => created.settingsView(),
    writeNotificationSettings,
    channels: () => channels,
    sessionTitle: (id) => (id === SID ? "修登录" : undefined),
    isOwnerConversation,
    now: () => clock,
    timezoneOffsetMin: () => OFFSET,
  });
  return {
    acted,
    wiring: created,
    controls,
    settings,
    writes,
    focusWrites,
    handlers,
    ledger,
    tools,
  };
}

function draft(overrides: Partial<NoticeRecordInput> = {}): NoticeRecordInput {
  return {
    kind: "session.done",
    priority: "P1",
    dedupeKey: `k-${Math.random()}`,
    sessionId: SID,
    ruleIds: ["rule-1"],
    facts: { title: "修登录", summary: "测试都过了", target: { kind: "owner" } },
    decision: { outlet: "desktop", reason: "present-desktop" },
    ...overrides,
  };
}

async function read(f: ReturnType<typeof fixture>, action: string, args = {}) {
  f.tools.turnGate.begin(MIMI, true);
  return (await f.handlers.get(action)!(MIMI, args)) as Record<string, unknown>;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pet-mimi-notice-tools-"));
  clock = NOW;
});

afterEach(async () => {
  wiring?.dispose();
  wiring = undefined;
  await rm(dir, { recursive: true, force: true });
});

test("the external notice reader uses the live owner-turn gate and registered read actions", async () => {
  const f = fixture();
  f.tools.turnGate.begin(MIMI, true);
  const args = { limit: 1 };
  const native = await f.handlers.get(PET_NOTICES_QUERY_ACTION)!(MIMI, args);
  expect(await f.tools.readNotice(MIMI, PET_NOTICES_QUERY_ACTION, args)).toEqual(native);
  await expect(f.tools.readNotice(MIMI, "unknown", {})).rejects.toThrow("Unknown Mimi notice read");
  f.tools.turnGate.end(MIMI);
  await expect(f.tools.readNotice(MIMI, PET_NOTICES_QUERY_ACTION, args)).rejects.toThrow(
    "owner's turn",
  );
});

test("task history resolves only during an owner turn and rejects extra arguments", async () => {
  const f = fixture();
  const query = f.handlers.get(PET_DELEGATED_TASKS_QUERY_ACTION)!;
  await expect(query(MIMI, { limit: 1 })).rejects.toThrow("only in the owner's turn");
  f.tools.turnGate.begin(MIMI, true);
  await expect(query(SID, { limit: 1 })).rejects.toThrow("only Mimi");
  await expect(query(MIMI, { limit: 1, target: "another" })).rejects.toThrow(
    "Invalid delegated task query",
  );
  expect(await query(MIMI, { limit: 1 })).toEqual({ tasks: [] });
});

test("Mimi acts on an open notice only in the owner's turn; a link waits for a later message", async () => {
  const f = fixture();
  const act = f.handlers.get(PET_NOTICE_ACT_ACTION)!;
  const ref = "AAAAAAAAAAAA";
  await expect(act(MIMI, { ref, action: "continue" })).rejects.toThrow("only in the owner's turn");
  f.tools.turnGate.begin(MIMI, false);
  await expect(act(MIMI, { ref, action: "continue" })).rejects.toThrow("only in the owner's turn");
  f.tools.turnGate.begin(MIMI, true);
  await expect(act(SID, { ref, action: "continue" })).rejects.toThrow("only Mimi");
  await expect(act(MIMI, { ref, action: "approve" })).rejects.toThrow("invalid notice action");
  expect(f.acted).toEqual([]);
  expect(await act(MIMI, { ref, action: "continue" })).toEqual({ result: "已让会话接着做。" });
  await act(MIMI, { ref, action: "open", index: 2 });
  // The same turn cannot also agree for the owner.
  expect(await act(MIMI, { ref, action: "confirm" })).toEqual({
    result: expect.stringContaining("下一条消息"),
  });
  expect(f.acted).toEqual([
    { code: ref, action: "continue" },
    { code: ref, action: "open", index: 2 },
  ]);
  f.tools.turnGate.end(MIMI);
  f.tools.turnGate.begin(MIMI, true);
  await act(MIMI, { ref, action: "confirm" });
  expect(f.acted.at(-1)).toEqual({ code: ref, action: "confirm" });
});

describe("Notices query", () => {
  test("lists what was sent, newest first, without ids, media or reply codes", async () => {
    const f = fixture();
    await f.ledger.load();
    clock = NOW - 2 * HOUR;
    await f.ledger.record(
      draft({
        kind: "brief.morning",
        sessionId: undefined,
        dedupeKey: "brief:morning:1",
        facts: {
          title: "晨报",
          summary: "早上好",
          refs: [
            { ref: "r1", type: "done", status: "【完成】", title: "修登录", sessionId: SID },
            { ref: "r2", type: "bogus", status: "x", title: "" },
          ],
          target: { kind: "owner" },
        },
        body: "早上好：\n- 【完成】修登录",
        decision: { outlet: "im", im: "wechat", reason: "away-last-inbound" },
      }),
    );
    clock = NOW - HOUR;
    const sent = await f.ledger.record(
      draft({
        facts: {
          title: "导出报表",
          taskId: "task-7",
          target: {
            kind: "route",
            route: {
              kind: "im-gateway",
              channel: "wechat",
              target: "team-room",
              senderId: "u-secret",
              isDirectMessage: false,
            },
          },
          media: { files: [{ path: "/Users/me/secret.pdf" }] },
        },
        body: "x".repeat(900),
        decision: { outlet: "im", im: "wechat", reason: "named-im" },
      }),
    );
    await f.ledger.claim(sent.id, "wechat", "x".repeat(900));
    await f.ledger.settle(sent.id, "accepted");
    clock = NOW;
    const result = await read(f, PET_NOTICES_QUERY_ACTION, { limit: 10 });
    const notices = result.notices as Array<Record<string, unknown>>;
    expect(notices.map((notice) => notice.kind)).toEqual(["session.done", "brief.morning"]);
    const [result0, brief] = notices;
    expect(result0).toMatchObject({
      title: "导出报表",
      to: "group-chat",
      channel: "微信",
      delivery: "sent",
      createdAt: "2026-11-12T13:00:00+08:00",
      session: { id: SID, title: "修登录" },
      taskId: "task-7",
    });
    expect((result0!.text as string).length).toBe(600);
    expect(brief).toMatchObject({
      kind: "brief.morning",
      to: "owner",
      text: "早上好：\n- 【完成】修登录",
      refs: [{ type: "done", status: "【完成】", title: "修登录", sessionId: SID }],
    });
    const serialized = JSON.stringify(result);
    for (const secret of ["team-room", "u-secret", "secret.pdf", "owner-dm"])
      expect(serialized).not.toContain(secret);
  });

  test("never returns reply codes, item labels or reply hints", async () => {
    const f = fixture();
    await f.ledger.load();
    const slot = { channel: "wechat", ordinal: 2 };
    clock = NOW - HOUR;
    await f.ledger.record(
      draft({
        kind: "session.failed",
        dedupeKey: "fail:1",
        facts: { title: "修登录", error: "编译失败", target: { kind: "owner" } },
        body: "② 「修登录」没做完：编译失败\n要重试，或让我看看怎么回事，直接回我就行。",
        actions: {
          family: "failure",
          code: "ABCDEF012345",
          expiresAt: NOW + HOUR,
          sessionId: SID,
          runtime: "native",
          retry: true,
          slot,
        },
        decision: { outlet: "im", im: "wechat", reason: "away-last-inbound" },
      }),
    );
    clock = NOW;
    await f.ledger.record(
      draft({
        kind: "session.blocked",
        dedupeKey: "blocked:1",
        requestId: "req-1",
        facts: {
          title: "部署",
          question: "要推到生产吗？",
          options: [{ label: "推" }, { label: "先别" }],
          nonDirectBody: "「部署」需要你决定，请打开桌面处理。",
          target: { kind: "owner" },
        },
        body: "① 「部署」需要你决定：要推到生产吗？\n1. 推\n2. 先别\n直接回我你的决定；10:30 前有效。",
        prompt: { code: "FEDCBA987654", deadline: NOW + HOUR, replies: ["推", "先别"], slot },
        decision: { outlet: "im", im: "wechat", reason: "away-last-inbound" },
      }),
    );
    const result = await read(f, PET_NOTICES_QUERY_ACTION, { limit: 5 });
    const texts = (result.notices as Array<{ kind: string; text: string }>).map(
      (notice) => notice.text,
    );
    expect(texts).toEqual([
      "「部署」需要你决定：要推到生产吗？\n1. 推\n2. 先别",
      "「修登录」没做完：编译失败",
    ]);
    const serialized = JSON.stringify(result);
    for (const secret of ["ABCDEF012345", "FEDCBA987654", "①", "②", "直接回我", "10:30 前有效"])
      expect(serialized).not.toContain(secret);
  });

  test("filters by kind, session and time, and reports more past the limit", async () => {
    const f = fixture();
    await f.ledger.load();
    for (let index = 0; index < 5; index += 1) {
      clock = NOW - (5 - index) * HOUR;
      await f.ledger.record(
        draft({ kind: index % 2 ? "heartbeat" : "session.done", sessionId: `s${index}` }),
      );
    }
    clock = NOW;
    const kinds = await read(f, PET_NOTICES_QUERY_ACTION, { kinds: ["heartbeat"], limit: 10 });
    expect((kinds.notices as unknown[]).length).toBe(2);
    const bySession = await read(f, PET_NOTICES_QUERY_ACTION, { sessionId: "s2", limit: 10 });
    expect((bySession.notices as Array<{ session: { id: string } }>)[0]!.session.id).toBe("s2");
    const windowed = await read(f, PET_NOTICES_QUERY_ACTION, {
      since: NOW - 4 * HOUR,
      until: NOW - 2 * HOUR,
      limit: 10,
    });
    expect((windowed.notices as unknown[]).length).toBe(3);
    const limited = await read(f, PET_NOTICES_QUERY_ACTION, { limit: 2 });
    expect((limited.notices as unknown[]).length).toBe(2);
    expect(limited.more).toBe(true);
    await expect(read(f, PET_NOTICES_QUERY_ACTION, { limit: 99 })).rejects.toThrow("invalid");
  });

  test("reads only in the owner's running turn", async () => {
    const f = fixture();
    const notices = f.handlers.get(PET_NOTICES_QUERY_ACTION)!;
    await expect(notices(MIMI, { limit: 3 })).rejects.toThrow("only in the owner's turn");
    f.tools.turnGate.begin(MIMI, false); // a group chat's turn
    await expect(notices(MIMI, { limit: 3 })).rejects.toThrow("only in the owner's turn");
    f.tools.turnGate.begin(MIMI, true);
    expect(await notices(MIMI, { limit: 3 })).toMatchObject({ ok: true });
    f.tools.turnGate.end(MIMI);
    await expect(f.handlers.get(PET_TRIGGERS_QUERY_ACTION)!(MIMI, {})).rejects.toThrow(
      "only in the owner's turn",
    );
    expect(f.tools.turnGate.isOwnerConversation("wechat", "owner-dm")).toBe(true);
  });

  test("revocation during a notice read withholds the completed private result", async () => {
    const f = fixture();
    let checks = 0;
    f.tools.turnGate.begin(MIMI, true, async () => ++checks === 1);
    const result = await f.handlers.get(PET_NOTICES_QUERY_ACTION)!(MIMI, { limit: 3 }).then(
      () => "returned private records",
      (error: Error) => error.message,
    );
    expect(result).toContain("only in the owner's turn");
    expect(checks).toBe(2);
  });

  test("answers only Mimi's own Session", async () => {
    const f = fixture();
    f.tools.turnGate.begin(SID, true);
    await expect(f.handlers.get(PET_NOTICES_QUERY_ACTION)!(SID, { limit: 3 })).rejects.toThrow(
      "only Mimi",
    );
    f.tools.dispose();
    expect(f.handlers.size).toBe(0);
  });
});

describe("Triggers and settings queries", () => {
  test("Triggers is the settings rule list, with Mimi's system actions and local times", async () => {
    const f = fixture();
    await f.controls.setSessionBell(SID, true);
    const result = await read(f, PET_TRIGGERS_QUERY_ACTION);
    const triggers = result.triggers as Array<Record<string, unknown>>;
    expect(triggers.map((row) => row.id).slice(0, 4)).toEqual([
      "all-sessions",
      "system-brief-morning",
      "system-brief-evening",
      "system-heartbeat",
    ]);
    expect(triggers[1]).toMatchObject({
      kind: "system-brief",
      state: "paused",
      when: { dailyAt: "09:00" },
      actions: ["resume", "enable", "set_time"],
    });
    expect(triggers[3]!.actions).toEqual(["resume", "enable", "set_active_hours"]);
    const own = triggers.find((row) => row.kind === "session")!;
    expect(own).toMatchObject({
      source: "owner",
      session: { id: SID, title: "修登录" },
      actions: ["pause", "cancel"],
    });
    expect(JSON.stringify(result)).not.toContain("owner-dm");
  });

  test("the daily Focus organize is the settings', not one of Mimi's triggers", async () => {
    const f = fixture();
    const triggers = (await read(f, PET_TRIGGERS_QUERY_ACTION)).triggers as Array<{ id: string }>;
    expect(triggers.map((row) => row.id)).not.toContain("system-focus-organize");
    // The owner's rule list still shows it.
    expect((await f.controls.getState()).rules?.map((row) => row.id)).toContain(
      "system-focus-organize",
    );
    const change = f.tools.hostActions.noticeTriggerMutation!;
    await expect(
      change({ ruleId: "system-focus-organize", action: "enable" }, DESKTOP),
    ).rejects.toThrow("找不到这条提醒");
    expect(f.focusWrites).toEqual([]);
  });

  test("ended rules only on request", async () => {
    const f = fixture();
    await f.controls.setSessionBell(SID, true);
    await f.controls.setSessionBell(SID, false);
    const live = (await read(f, PET_TRIGGERS_QUERY_ACTION)).triggers as Array<{ kind: string }>;
    expect(live.some((row) => row.kind === "session")).toBe(false);
    const all = (await read(f, PET_TRIGGERS_QUERY_ACTION, { includeEnded: true }))
      .triggers as Array<{
      kind: string;
      state: string;
    }>;
    expect(all.find((row) => row.kind === "session")?.state).toBe("cancelled");
  });

  test("settings read shows an active snooze in owner-local time", async () => {
    const f = fixture();
    f.settings.value = { pet: { notifications: { maxPerHour: 4, snoozeUntil: NOW + 2 * HOUR } } };
    const result = await read(f, PET_NOTIFICATION_SETTINGS_QUERY_ACTION);
    expect(result.settings).toMatchObject({ maxPerHour: 4 });
    expect(result.settings).not.toHaveProperty("snoozeUntil");
    expect(result.snooze).toEqual({ until: "2026-11-12T16:00:00+08:00" });
    clock = NOW + 3 * HOUR;
    expect(await read(f, PET_NOTIFICATION_SETTINGS_QUERY_ACTION)).not.toHaveProperty("snooze");
  });
});

describe("owner authority", () => {
  test("only the desktop owner or the owner's private chat may change notices", async () => {
    expect(await ownerTurnRefusal(DESKTOP, isOwnerConversation)).toBeUndefined();
    expect(await ownerTurnRefusal(OWNER_DM, isOwnerConversation)).toBeUndefined();
    expect(await ownerTurnRefusal(GROUP, isOwnerConversation)).toContain("群聊");
    expect(await ownerTurnRefusal(STRANGER_DM, isOwnerConversation)).toContain("只有主人本人");
    expect(await ownerTurnRefusal(undefined, isOwnerConversation)).toContain("无法核实");
    expect(
      await ownerTurnRefusal(
        { ...DESKTOP, originRef: { id: "origin-x", kind: "unknown", channel: "wechat" } },
        isOwnerConversation,
      ),
    ).toContain("无法核实");
  });

  test("a refused turn changes nothing", async () => {
    const f = fixture();
    const { noticeTriggerMutation, notificationSettingsMutation } = f.tools.hostActions;
    await expect(
      noticeTriggerMutation!({ ruleId: "system-brief-morning", action: "enable" }, GROUP),
    ).rejects.toThrow("群聊");
    await expect(
      notificationSettingsMutation!({ snooze: { minutes: 60 } }, STRANGER_DM),
    ).rejects.toThrow("只有主人本人");
    await expect(
      notificationSettingsMutation!({ patch: { maxPerHour: 2 } }, undefined),
    ).rejects.toThrow("无法核实");
    expect(f.writes).toEqual([]);
  });
});

describe("ManageTrigger host action", () => {
  test("system briefs and the heartbeat are switched and timed through the settings", async () => {
    const f = fixture();
    const change = f.tools.hostActions.noticeTriggerMutation!;
    expect(
      (await change({ ruleId: "system-brief-morning", action: "enable" }, DESKTOP)).message,
    ).toBe("晨报已打开。");
    expect(f.writes.at(-1)).toEqual({ briefs: { morning: { enabled: true } } });
    expect(
      (await change({ ruleId: "system-brief-morning", action: "enable" }, OWNER_DM)).message,
    ).toBe("晨报本来就是开着的，没有变化。");
    expect(
      (await change({ ruleId: "system-brief-morning", action: "set_time", time: "08:30" }, DESKTOP))
        .message,
    ).toBe("晨报时间改为每天 08:30。");
    expect(f.writes.at(-1)).toEqual({ briefs: { morning: { time: "08:30" } } });
    expect(
      (
        await change(
          { ruleId: "system-heartbeat", action: "set_active_hours", start: "10:00", end: "20:00" },
          DESKTOP,
        )
      ).message,
    ).toBe("心跳的活跃时段改为 10:00–20:00。（心跳目前是关着的）");
    expect(f.writes.at(-1)).toEqual({
      heartbeat: { activeHours: { start: "10:00", end: "20:00" } },
    });
    await change({ ruleId: "system-brief-morning", action: "disable" }, DESKTOP);
    expect(f.writes.at(-1)).toEqual({ briefs: { morning: { enabled: false } } });
    expect(f.wiring.settingsView().briefs?.morning).toEqual({ enabled: false, time: "08:30" });
  });

  test("several changes apply in order, each checked and reported on its own line", async () => {
    const f = fixture();
    const change = f.tools.hostActions.noticeTriggerMutation!;
    await change({ ruleId: "system-brief-morning", action: "enable" }, DESKTOP);
    const bell = await f.controls.setSessionBell(SID, true);
    const version = f.wiring.ruleStore.get(bell.ruleId!)!.version;
    const result = await change(
      {
        changes: [
          { ruleId: "system-brief-morning", action: "disable" },
          { ruleId: "system-heartbeat", action: "disable" },
          { ruleId: bell.ruleId!, action: "pause", expectedVersion: version + 7 },
          { ruleId: "rule-gone", action: "cancel" },
          { ruleId: bell.ruleId!, action: "pause", expectedVersion: version },
        ],
      },
      OWNER_DM,
    );
    expect(String(result.message).split("\n")).toEqual([
      "晨报已关闭。",
      "心跳本来就是关着的，没有变化。",
      "会话「修登录」的提醒：这条提醒刚被改过，没有修改；请重新查看后再说。",
      "rule-gone：找不到这条提醒（可能已经结束或被删除），没有修改。",
      "会话「修登录」的提醒已暂停。",
    ]);
    expect((result.results as Array<{ ok: boolean }>).map((row) => row.ok)).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
    expect(f.wiring.settingsView().briefs?.morning.enabled).toBe(false);
    expect(f.wiring.ruleStore.get(bell.ruleId!)!.state).toBe("paused");
    // None applied: the action itself fails, with every row's reason.
    await expect(
      change(
        {
          changes: [
            { ruleId: "rule-gone", action: "cancel" },
            { ruleId: "all-sessions", action: "cancel" },
          ],
        },
        DESKTOP,
      ),
    ).rejects.toThrow("不能删除");
    // And a batch from a group chat changes nothing at all.
    await expect(
      change({ changes: [{ ruleId: "system-brief-morning", action: "enable" }] }, GROUP),
    ).rejects.toThrow("群聊");
    expect(f.wiring.settingsView().briefs?.morning.enabled).toBe(false);
  });

  test("the every-Session rule goes through its system-rule path", async () => {
    const f = fixture();
    const change = f.tools.hostActions.noticeTriggerMutation!;
    expect((await change({ ruleId: "all-sessions", action: "enable" }, DESKTOP)).message).toBe(
      "「不在电脑前时所有会话都推我」已打开。",
    );
    expect(f.wiring.ruleStore.systemRule("all-sessions").state).toBe("active");
    await expect(change({ ruleId: "all-sessions", action: "cancel" }, DESKTOP)).rejects.toThrow(
      "不能删除",
    );
  });

  test("owner rules pause, resume and cancel with optimistic versions", async () => {
    const f = fixture();
    const change = f.tools.hostActions.noticeTriggerMutation!;
    const bell = await f.controls.setSessionBell(SID, true);
    const ruleId = bell.ruleId!;
    const version = f.wiring.ruleStore.get(ruleId)!.version;
    await expect(
      change({ ruleId, action: "pause", expectedVersion: version + 1 }, DESKTOP),
    ).rejects.toThrow("刚被改过");
    expect(f.wiring.ruleStore.get(ruleId)!.state).toBe("active");
    expect(
      (await change({ ruleId, action: "pause", expectedVersion: version }, DESKTOP)).message,
    ).toBe("会话「修登录」的提醒已暂停。");
    expect(f.wiring.ruleStore.get(ruleId)!.state).toBe("paused");
    await change({ ruleId, action: "resume" }, OWNER_DM);
    expect(f.wiring.ruleStore.get(ruleId)!.state).toBe("active");
    await expect(change({ ruleId, action: "enable" }, DESKTOP)).rejects.toThrow("系统提醒");
    await expect(change({ ruleId, action: "set_time", time: "08:00" }, DESKTOP)).rejects.toThrow(
      "只有晨报",
    );
    await change({ ruleId, action: "cancel" }, DESKTOP);
    expect(f.wiring.ruleStore.get(ruleId)!.state).toBe("cancelled");
    await expect(change({ ruleId, action: "resume" }, DESKTOP)).rejects.toThrow("不能这样改");
    await expect(change({ ruleId: "rule-nope", action: "pause" }, DESKTOP)).rejects.toThrow(
      "找不到",
    );
  });
});

describe("NotificationSettings host action", () => {
  test("writes only the touched fields, completing the quiet window from the current one", async () => {
    const f = fixture();
    f.settings.value = { pet: { notifications: { quietHours: { start: "22:00", end: "07:00" } } } };
    const update = f.tools.hostActions.notificationSettingsMutation!;
    const result = await update(
      { patch: { quietHours: { enabled: false }, maxPerHour: 3, digestSlots: ["18:00", "12:00"] } },
      DESKTOP,
    );
    expect(f.writes).toEqual([
      {
        quietHours: { enabled: false, start: "22:00", end: "07:00" },
        maxPerHour: 3,
        digestSlots: ["12:00", "18:00"],
      },
    ]);
    expect(result.message).toBe(
      "通知设置已更新：免打扰已关闭；每小时最多推 3 条；摘要固定在 12:00、18:00 发。",
    );
    expect(f.wiring.settingsView()).toMatchObject({
      quietHours: { enabled: false, start: "22:00", end: "07:00" },
      maxPerHour: 3,
      maxP0PerHour: 12,
    });
    await update({ patch: { briefs: { evening: { enabled: true } } } }, OWNER_DM);
    expect(f.writes.at(-1)).toEqual({ briefs: { evening: { enabled: true } } });
    expect(f.wiring.settingsView().briefs?.evening).toEqual({ enabled: true, time: "18:30" });
  });

  test("refuses values the settings schema would drop", async () => {
    const f = fixture();
    const update = f.tools.hostActions.notificationSettingsMutation!;
    await expect(update({ patch: { maxPerHour: 99 } }, DESKTOP)).rejects.toThrow("invalid");
    expect(f.writes).toEqual([]);
  });

  test("a snooze holds non-decisions, survives a restart, expires and can be cancelled", async () => {
    const f = fixture();
    const update = f.tools.hostActions.notificationSettingsMutation!;
    const set = await update({ snooze: { minutes: 90 } }, OWNER_DM);
    expect(set.message).toBe(
      "通知设置已更新：静音到 15:30：这期间只推需要你决定的事，其余到时合成一条摘要。",
    );
    const until = NOW + 90 * 60_000;
    expect(f.writes.at(-1)).toEqual({ snoozeUntil: until });
    await expect(update({ snooze: { minutes: 24 * 60 + 1 } }, DESKTOP)).rejects.toThrow();
    await expect(update({ snooze: { until: NOW + 25 * HOUR } }, DESKTOP)).rejects.toThrow(
      "24 小时",
    );
    await expect(update({ snooze: { until: NOW - 1 } }, DESKTOP)).rejects.toThrow("24 小时");

    // A new process reads the same settings: still snoozed.
    const saved = f.settings.value;
    f.wiring.dispose();
    const g = fixture();
    g.settings.value = saved;
    await g.wiring.ready;
    const p1 = {
      priority: "P1" as const,
      ruleIds: [],
      facts: { title: "修登录" },
      attention: "always" as const,
      channel: "auto" as const,
      target: { kind: "owner" as const },
    };
    expect(
      await g.wiring.submitNotice({ ...p1, kind: "session.done", dedupeKey: "a", sessionId: SID }),
    ).toMatchObject({ outlet: "digest", reason: "snoozed" });
    expect(
      await g.wiring.submitNotice({
        ...p1,
        kind: "session.blocked",
        priority: "P0",
        dedupeKey: "b",
        sessionId: SID,
        requestId: "r1",
      }),
    ).not.toMatchObject({ reason: "snoozed" });
    clock = until;
    expect(
      await g.wiring.submitNotice({ ...p1, kind: "session.done", dedupeKey: "c", sessionId: SID }),
    ).not.toMatchObject({ reason: "snoozed" });

    clock = NOW;
    const cancelled = await g.tools.hostActions.notificationSettingsMutation!(
      { snooze: null },
      DESKTOP,
    );
    expect(cancelled.message).toBe("通知设置已更新：已取消静音。");
    expect(g.writes.at(-1)).toEqual({ snoozeUntil: null });
    expect(g.wiring.settingsView()).not.toHaveProperty("snoozeUntil");
  });
});

describe("recent proactive context", () => {
  async function seed(f: ReturnType<typeof fixture>) {
    await f.ledger.load();
    const brief = async (at: number, overrides: Partial<NoticeRecordInput>) => {
      clock = at;
      const record = await f.ledger.record(
        draft({
          kind: "brief.morning",
          sessionId: undefined,
          body: `brief at ${at}`,
          facts: {
            title: "晨报",
            refs: [{ ref: "r1", type: "done", status: "【完成】", title: "修登录" }],
            target: { kind: "owner" },
          },
          ...overrides,
        }),
      );
      // What the router does for an IM send the outbox delivered.
      if (record.decision?.outlet === "im") {
        await f.ledger.claim(record.id, "wechat", record.body ?? "");
        await f.ledger.settle(record.id, "accepted");
      }
    };
    const im = {
      decision: { outlet: "im" as const, im: "wechat", reason: "away-last-inbound" as const },
    };
    await brief(NOW - 13 * HOUR, im); // too old
    await brief(NOW - 5 * HOUR, { ...im, kind: "heartbeat" });
    await brief(NOW - 4 * HOUR, { kind: "brief.evening" }); // desktop only
    await brief(NOW - 3 * HOUR, im);
    await brief(NOW - 2 * HOUR, { ...im, kind: "session.done" }); // not proactive
    await brief(NOW - HOUR, { ...im, decision: { outlet: "digest", reason: "quiet-hours" } }); // held
    clock = NOW;
  }

  test("the desktop sees every brief and heartbeat sent to the owner in 12 hours, at most three", async () => {
    const f = fixture();
    await seed(f);
    const recent = await f.tools.recentProactive({ kind: "desktop" });
    expect(recent.map((notice) => notice.kind)).toEqual([
      "brief.morning",
      "brief.evening",
      "heartbeat",
    ]);
    expect(recent[0]).toEqual({
      kind: "brief.morning",
      sentAt: "2026-11-12T11:00:00+08:00",
      text: `brief at ${NOW - 3 * HOUR}`,
      refs: [{ type: "done", status: "【完成】", title: "修登录" }],
    });
  });

  test("an IM conversation sees only what reached its channel, and only as the owner's private chat", async () => {
    const f = fixture();
    await seed(f);
    const dm = await f.tools.recentProactive({
      kind: "im",
      channel: "wechat",
      target: "owner-dm",
      isDirectMessage: true,
    });
    expect(dm.map((notice) => notice.kind)).toEqual(["brief.morning", "heartbeat"]);
    expect(
      await f.tools.recentProactive({
        kind: "im",
        channel: "wechat",
        target: "team-room",
        isDirectMessage: false,
      }),
    ).toEqual([]);
    expect(
      await f.tools.recentProactive({
        kind: "im",
        channel: "lark",
        target: "owner-dm",
        isDirectMessage: true,
      }),
    ).toEqual([]);
  });

  test("each text is bounded", async () => {
    const f = fixture();
    await f.ledger.load();
    await f.ledger.record(
      draft({
        kind: "heartbeat",
        body: "长".repeat(2_000),
        facts: { title: "Mimi", target: { kind: "owner" } },
      }),
    );
    const [notice] = await f.tools.recentProactive({ kind: "desktop" });
    expect(notice!.text.length).toBe(600);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import type { FocusOrganizeResult } from "../../shared/focus-log.js";
import { focusOrganizeFromSettings } from "../../shared/focus-settings.js";
import { createFocusOrganizer } from "../focus/focus-organize.js";
import type { ReplyModel } from "./pet-notice-reply-interpreter.js";
import {
  createPetProactive,
  organizeOutcome,
  type PetProactive,
  type PetProactiveDeps,
} from "./pet-proactive.js";
import { PetProactiveStateStore } from "./pet-proactive-state.js";
import { ruleScheduleKey, type RuleScheduleDue } from "./pet-rule-schedule.js";
import type { SystemScheduleNoticeRule, SystemScheduleRuleId } from "./pet-rule-store.js";
import {
  cleanupNoticeEnv,
  env,
  harness,
  longTask,
  resetNoticeEnv,
  type Harness,
} from "./test-utils/notice-wiring-harness.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 2023-11-15 09:00 UTC (the tests run at UTC offset 0). */
const NINE = Date.UTC(2023, 10, 15, 9, 0);

let h: Harness | undefined;
let notifications: Record<string, unknown> = {};
/** `pet.focus.organize` as the settings hold it. */
let organize: Record<string, unknown> = {};
/** The settings cannot be read (main then stands in the defaults, flagged). */
let organizeUnreadable = false;

beforeEach(async () => {
  await resetNoticeEnv();
  notifications = {};
  organize = {};
  organizeUnreadable = false;
});
afterEach(async () => {
  await cleanupNoticeEnv(h);
  h = undefined;
});

interface Setup {
  h: Harness;
  proactive: PetProactive;
  calls: Array<{ systemPrompt: string; user: string }>;
  logs: string[];
  /** The next answers the model gives (then "{}"; a thrown Error = unavailable). */
  answers: Array<string | Error>;
}

async function setup(
  settings: Record<string, unknown>,
  existing?: Harness,
  zone: () => string = () => "UTC",
  focus: Pick<PetProactiveDeps, "organizeFocus"> & { started?: boolean } = {},
  extra: Partial<PetProactiveDeps> = {},
): Promise<Setup> {
  notifications = settings;
  h = existing ?? harness({ readSettings: () => ({ pet: { notifications } }) });
  await h.wiring.ready;
  h.wiring.settingsChanged();
  // No Session is running unless a test says so.
  if (!existing) h.sessions.splice(0);
  const calls: Setup["calls"] = [];
  const answers: Setup["answers"] = [];
  const logs: string[] = [];
  const model: ReplyModel = async ({ systemPrompt, user }) => {
    calls.push({ systemPrompt, user });
    const answer = answers.shift() ?? "{}";
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const wiring = h.wiring;
  const harnessRef = h;
  const proactive = createPetProactive({
    rules: wiring.ruleStore,
    state: new PetProactiveStateStore(join(env.dir, "pet", "proactive.json")),
    ledger: wiring.ledger,
    tasks: () => harnessRef.tasks,
    sessions: () => harnessRef.sessions,
    pending: () => harnessRef.pending,
    wasSessionViewedSince: () => false,
    settings: wiring.settings,
    onSettingsChange: wiring.onSettingsChange,
    submit: wiring.submitNotice,
    models: [model],
    now: () => env.clock,
    timezoneOffsetMin: () => 0,
    timezone: zone,
    log: (event) => logs.push(event),
    focusOrganize: () =>
      organizeUnreadable
        ? { ...focusOrganizeFromSettings(undefined), unreadable: true }
        : focusOrganizeFromSettings({ pet: { focus: { organize } } }),
    ...(focus.organizeFocus ? { organizeFocus: focus.organizeFocus } : {}),
    ...extra,
  });
  if (focus.started !== false) await proactive.start();
  return { h, proactive, calls, logs, answers };
}

function rule(f: Setup, id: SystemScheduleRuleId): SystemScheduleNoticeRule {
  const found = f.h.wiring.ruleStore.get(id);
  if (!found) throw new Error(`no ${id}`);
  return found as SystemScheduleNoticeRule;
}

/** The rule once Mimi herself has changed it to what `check` wants (never resolves otherwise). */
function changed(
  f: Setup,
  id: SystemScheduleRuleId,
  check: (rule: SystemScheduleNoticeRule) => boolean,
): Promise<SystemScheduleNoticeRule> {
  const rules = f.h.wiring.ruleStore;
  return new Promise((resolve) => {
    const off = rules.onChange(() => {
      const found = rules.get(id) as SystemScheduleNoticeRule | undefined;
      if (!found || !check(found)) return;
      off();
      resolve(found);
    });
  });
}

function due(f: Setup, id: SystemScheduleRuleId, occurrence: number): RuleScheduleDue {
  return {
    occurrence,
    deadline: occurrence + HOUR,
    key: ruleScheduleKey(id, rule(f, id).version, occurrence),
  };
}

describe("system rules follow the settings", () => {
  test("switching briefs and the heartbeat on, retiming and off", async () => {
    const f = await setup({});
    const rules = f.h.wiring.ruleStore;
    expect(rules.list().filter((row) => row.origin === "system")).toEqual([]);
    notifications = {
      briefs: { evening: { enabled: true, time: "19:00" } },
      heartbeat: { enabled: true },
    };
    f.h.wiring.settingsChanged();
    await f.proactive.sync();
    expect(rules.get("system-brief-evening")).toMatchObject({
      state: "active",
      when: { cron: "0 19 * * *", timezone: "UTC" },
    });
    expect(rules.get("system-heartbeat")?.state).toBe("active");
    notifications = {};
    f.h.wiring.settingsChanged();
    await f.proactive.sync();
    expect(rules.get("system-brief-evening")?.state).toBe("paused");
    expect(rules.get("system-heartbeat")?.state).toBe("paused");
  });
});

describe("briefs", () => {
  test("nothing to report: nothing is sent and no model is asked", async () => {
    env.clock = NINE;
    const f = await setup({ briefs: { morning: { enabled: true } } });
    const result = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE),
    );
    expect(result.detail).toContain("没有需要汇报");
    expect(f.calls).toEqual([]);
    expect(f.h.submitted).toEqual([]);
  });

  test("the model's lines (each tied to a record) reach the owner once that day", async () => {
    env.clock = NINE;
    const f = await setup({ briefs: { morning: { enabled: true } } });
    f.h.tasks.push(longTask({ completedAt: NINE - HOUR, objective: "修复登录问题" }));
    f.answers.push(
      JSON.stringify({
        opening: "早！",
        items: [{ refs: ["r1"], text: "登录修好了" }],
        closing: "今天先做哪个？",
      }),
    );
    const first = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE),
    );
    await f.h.idle();
    expect(first.detail).toContain("已发送早报");
    expect(f.h.submitted).toMatchObject([
      { kind: "brief.morning", priority: "P1", target: { kind: "owner" }, channel: "auto" },
    ]);
    expect(f.h.ownerSends.map((send) => send.text)).toEqual(["早！\n- 【完成】登录修好了"]);
    // A plain notice: nothing in the chat waits on an answer to it.
    expect(f.h.submitted[0]!.actions).toBeUndefined();
    expect(await f.h.wiring.router.openActionItems("wechat")).toEqual([]);
    // The records went to the model as data, with refs.
    expect(JSON.parse(f.calls[0]!.user).records[0]).toMatchObject({ ref: "r1", type: "done" });
    // The notice keeps what each line pointed at, for Mimi's Notices tool.
    expect(f.h.submitted[0]!.facts).toMatchObject({
      refs: [{ ref: "r1", type: "done", status: "【完成】", title: "修复登录问题" }],
    });

    // Fired again the same day (the owner moved the time): skipped.
    env.clock = NINE + 2 * HOUR;
    const again = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE + 2 * HOUR),
    );
    expect(again.detail).toContain("已经发过");
    expect(f.h.ownerSends).toHaveLength(1);
    expect((await f.proactive.status()).briefs.morning).toEqual({ lastSentDay: "2023-11-15" });
  });

  test("morning: what was worked on, and the brief also lands in Mimi's chat", async () => {
    env.clock = NINE;
    const shown: Array<{ key: string; text: string }> = [];
    const ranges: number[] = [];
    const f = await setup(
      { briefs: { morning: { enabled: true } } },
      undefined,
      () => "UTC",
      {},
      {
        closureSummaries: async () => (id) => (id === "desk-1" ? "要不要再补测试" : undefined),
        externalSessions: async (sinceDays) => {
          ranges.push(sinceDays);
          return [
            {
              source: "claude",
              sessionId: "cc-1",
              cwd: "/w",
              title: "整理发布说明",
              lastActiveAt: NINE - 3 * HOUR,
              latest: { role: "assistant", text: "发布说明已经整理好。" },
            },
          ];
        },
        showInChat: async (input) => {
          shown.push(input);
        },
      },
    );
    f.h.sessions.push({
      agentSessionId: "desk-1",
      title: "修复登录页",
      runState: "terminal",
      queueDepth: 0,
      lastActivityAt: NINE - 2 * HOUR,
      pendingDecisionCount: 0,
      terminal: { status: "completed", at: NINE - 2 * HOUR },
      freshness: { source: "disk", observedAt: NINE, workerState: "reclaimed" },
    } as never);
    const result = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE),
    );
    await f.h.idle();
    expect(result.detail).toContain("已发送早报（2 项");
    // No earlier brief: since yesterday's start, 33 hours back → the 3-day list.
    expect(ranges).toEqual([3]);
    const [text] = f.h.ownerSends.map((send) => send.text);
    expect(text).toBe(
      [
        "早上好，今天的情况：",
        "- 【昨天做了】「修复登录页」：待跟进：要不要再补测试",
        "- 【昨天做了】「整理发布说明」（Claude Code）：发布说明已经整理好。",
      ].join("\n"),
    );
    expect(shown).toEqual([{ key: "brief:morning:19676", text: `【早报】\n${text}` }]);
  });

  test("a source that cannot be read is left out; the brief still goes", async () => {
    env.clock = NINE;
    const f = await setup(
      { briefs: { morning: { enabled: true } } },
      undefined,
      () => "UTC",
      {},
      {
        closureSummaries: async () => {
          throw new Error("disk");
        },
        externalSessions: async () => {
          throw new Error("worker gone");
        },
        showInChat: async () => {
          throw new Error("no Mimi session");
        },
      },
    );
    f.h.tasks.push(longTask({ completedAt: NINE - HOUR, objective: "修复登录问题" }));
    const result = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE),
    );
    expect(result.detail).toContain("已发送早报（1 项");
    expect(f.logs).toEqual(
      expect.arrayContaining([
        "pet.proactive.brief_summaries_failed",
        "pet.proactive.brief_external_failed",
        "pet.proactive.brief_chat_failed",
      ]),
    );
  });

  test("slept through: caught up later that day, never on the next", async () => {
    env.clock = NINE + DAY + 3 * HOUR;
    const f = await setup({ briefs: { morning: { enabled: true } } });
    f.h.tasks.push(longTask({ completedAt: NINE - HOUR }));
    const missed = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE),
    );
    expect(missed).toMatchObject({ status: "failed" });
    expect(missed.detail).toContain("错过了当天的早报");
    expect(f.h.submitted).toEqual([]);

    env.clock = NINE + DAY + 4 * HOUR;
    const caughtUp = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE + DAY),
    );
    await f.h.idle();
    expect(caughtUp.detail).toContain("已发送早报");
    // No model answered: the template, one line per record, fitting the hour (13:00).
    expect(f.h.ownerSends.map((send) => send.text)).toEqual([
      "今天到现在的情况：\n- 【完成】「修复登录问题」：登录修好了",
    ]);
  });

  test("inside quiet hours the brief is held, not sent", async () => {
    const seven = Date.UTC(2023, 10, 15, 7, 0);
    env.clock = seven;
    const f = await setup({ briefs: { morning: { enabled: true, time: "07:00" } } });
    f.h.tasks.push(longTask({ completedAt: seven - HOUR }));
    await f.proactive.fire(rule(f, "system-brief-morning"), due(f, "system-brief-morning", seven));
    await f.h.idle();
    expect(f.h.ownerSends).toEqual([]);
    expect(f.h.wiring.ledger.held().map((record) => record.kind)).toEqual(["brief.morning"]);
    // Quiet hours over: the whole brief goes out (not a one-line digest entry).
    env.clock = Date.UTC(2023, 10, 15, 8, 30);
    await f.h.wiring.router.flushDigest();
    await f.h.idle();
    expect(f.h.ownerSends.map((send) => send.text)).toEqual([
      "早上好，今天的情况：\n- 【完成】「修复登录问题」：登录修好了",
    ]);
  });

  test("a brief the router did not take (shutting down) is not marked sent", async () => {
    env.clock = NINE;
    const f = await setup({ briefs: { morning: { enabled: true } } });
    f.h.tasks.push(longTask({ completedAt: NINE - HOUR }));
    f.h.wiring.router.dispose();
    const result = await f.proactive.fire(
      rule(f, "system-brief-morning"),
      due(f, "system-brief-morning", NINE),
    );
    expect(result).toMatchObject({ status: "failed" });
    expect((await f.proactive.status()).briefs.morning).toEqual({});
  });

  test("a fire in another timezone than the rule's retimes the rules", async () => {
    env.clock = NINE;
    let zone = "UTC";
    const f = await setup({ briefs: { morning: { enabled: true } } }, undefined, () => zone);
    zone = "Asia/Shanghai";
    await f.proactive.fire(rule(f, "system-brief-morning"), due(f, "system-brief-morning", NINE));
    await f.proactive.sync();
    expect(rule(f, "system-brief-morning").when.timezone).toBe("Asia/Shanghai");
  });
});

describe("heartbeat", () => {
  const TEN = Date.UTC(2023, 10, 15, 10, 0);

  async function beat(f: Setup, at = env.clock, id: SystemScheduleRuleId = "system-heartbeat") {
    return f.proactive.fire(rule(f, id), due(f, id, at));
  }

  /** A result that came in and the owner has not looked at. */
  async function newResult(f: Setup, id: string, at: number) {
    await f.h.wiring.ledger.record({
      kind: "session.done",
      priority: "P1",
      dedupeKey: `done:${id}`,
      sessionId: id,
      ruleIds: [],
      facts: { title: `会话 ${id}`, target: { kind: "owner" } },
      decision: { outlet: "desktop", reason: "present-desktop" },
    });
    void at;
  }

  test("no new facts: no model call; outside active hours: not even a look", async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    expect((await beat(f)).detail).toContain("未调用模型");
    env.clock = Date.UTC(2023, 10, 15, 23, 30);
    expect((await beat(f)).detail).toContain("不在活跃时段");
    expect(f.calls).toEqual([]);
  });

  test("a new fact is judged once; say goes to the owner through the router", async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    await newResult(f, "s-a", TEN);
    env.clock = TEN + MIN;
    f.answers.push('{"say":true,"text":"会话 s-a 做完了，你还没看。"}');
    expect((await beat(f)).detail).toContain("已提醒");
    await f.h.idle();
    expect(f.h.submitted).toMatchObject([{ kind: "heartbeat", target: { kind: "owner" } }]);
    expect(f.h.ownerSends.map((send) => send.text)).toEqual(["会话 s-a 做完了，你还没看。"]);
    env.clock = TEN + 31 * MIN;
    await beat(f);
    expect(f.calls).toHaveLength(1);
  });

  test("a failed judgement is judged again later, not taken as silence", async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    await newResult(f, "s-a", TEN);
    env.clock = TEN + MIN;
    f.answers.push(new Error("down"));
    expect(await beat(f)).toMatchObject({ status: "failed" });
    env.clock = TEN + 31 * MIN;
    f.answers.push('{"say":false}');
    await beat(f);
    expect(f.calls).toHaveLength(2);
  });

  test("4 messages a day: past that, no model is asked and the facts wait", async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    for (let index = 0; index < 5; index += 1) {
      await newResult(f, `s-${index}`, env.clock);
      env.clock += MIN;
      f.answers.push('{"say":true,"text":"有事"}');
      const result = await beat(f);
      if (index === 4) expect(result.detail).toContain("已达上限");
      env.clock += 30 * MIN;
    }
    expect(f.calls).toHaveLength(4);
    expect(f.h.submitted.filter((notice) => notice.kind === "heartbeat")).toHaveLength(4);
    // Not consumed: the fifth result is still unjudged (seen only once judged).
    const stored = JSON.parse(await readFile(join(env.dir, "pet", "proactive.json"), "utf8"));
    expect(stored.heartbeat.seen).toHaveLength(4);
    expect((await f.proactive.status()).heartbeat).toMatchObject({
      saidToday: 4,
      atSayCap: true,
      atJudgeCap: false,
    });
  });

  test("8 judgements a day, counted durably across a restart", async () => {
    env.clock = TEN;
    let f = await setup({ heartbeat: { enabled: true } });
    let calls = 0;
    for (let index = 0; index < 9; index += 1) {
      await newResult(f, `s-${index}`, env.clock);
      env.clock += MIN;
      f.answers.push('{"say":false}');
      const before = f.calls.length;
      await beat(f);
      calls += f.calls.length - before;
      env.clock += 30 * MIN;
      if (index === 3) {
        // A restart in between: a fresh store over the same file.
        f.proactive.dispose();
        f = await setup({ heartbeat: { enabled: true } }, f.h);
      }
    }
    expect(calls).toBe(8);
    expect((await f.proactive.status()).heartbeat).toMatchObject({
      judgedToday: 8,
      atJudgeCap: true,
    });
  });

  test("after a long gap the heartbeat looks back two hours at most", async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    expect((await beat(f)).detail).toContain("未调用模型");
    // Off (or asleep) for five hours; one result came in early, one late.
    env.clock = TEN + 60 * MIN;
    await newResult(f, "s-old", env.clock);
    env.clock = TEN + 4 * 60 * MIN;
    await newResult(f, "s-new", env.clock);
    env.clock = TEN + 5 * 60 * MIN;
    f.answers.push('{"say":false}');
    await beat(f);
    const facts = JSON.parse(f.calls[0]!.user).facts as Array<{ title: string }>;
    expect(facts.map((fact) => fact.title)).toEqual(["会话 s-new"]);
  });

  test("beats run one at a time: a recheck and a regular beat never both pass the cap", async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    // Three messages already today.
    for (let index = 0; index < 3; index += 1) {
      env.clock += MIN;
      await newResult(f, `s-${index}`, env.clock);
      env.clock += MIN;
      f.answers.push('{"say":true,"text":"有事"}');
      await beat(f);
    }
    env.clock += MIN;
    await newResult(f, "s-x", env.clock);
    env.clock += MIN;
    await f.h.wiring.ruleStore.setSystemSchedule("system-heartbeat-recheck", {
      when: { kind: "schedule", at: env.clock + MIN, timezone: "UTC", missedPolicy: "skip" },
      state: "active",
    });
    f.answers.push('{"say":true,"text":"第四条"}', '{"say":true,"text":"第五条"}');
    await Promise.all([beat(f), beat(f, env.clock, "system-heartbeat-recheck")]);
    expect(f.h.submitted.filter((notice) => notice.kind === "heartbeat")).toHaveLength(4);
  });

  test('"look again in N minutes" arms one recheck; the recheck never arms another', async () => {
    env.clock = TEN;
    const f = await setup({ heartbeat: { enabled: true } });
    await newResult(f, "s-a", TEN);
    env.clock = TEN + MIN;
    f.answers.push('{"say":false,"recheckInMin":15}');
    expect((await beat(f)).detail).toContain("15 分钟后再看");
    const recheck = f.h.wiring.ruleStore.get("system-heartbeat-recheck");
    expect(recheck).toMatchObject({ state: "active", when: { at: TEN + 16 * MIN } });
    // The facts stay new for the recheck.
    env.clock = TEN + 16 * MIN;
    f.answers.push('{"say":false,"recheckInMin":15}');
    expect((await beat(f, TEN + 16 * MIN, "system-heartbeat-recheck")).detail).toBe("暂不打扰。");
    expect(f.calls).toHaveLength(2);
    expect(f.h.wiring.ruleStore.get("system-heartbeat-recheck")?.version).toBe(recheck!.version);
    // Now judged: the next heartbeat has nothing new.
    env.clock = TEN + 31 * MIN;
    await beat(f);
    expect(f.calls).toHaveLength(2);
  });

  test("a heartbeat inside quiet hours is never even a look", async () => {
    const late = Date.UTC(2023, 10, 15, 21, 30);
    env.clock = late;
    const f = await setup({
      heartbeat: { enabled: true },
      quietHours: { start: "21:00", end: "08:00" },
    });
    await newResult(f, "s-a", late);
    expect((await beat(f)).detail).toContain("不在活跃时段");
    expect(f.calls).toEqual([]);
  });
});

describe("the daily Focus organize", () => {
  /** 2023-11-15 22:30 UTC, the default time. */
  const NIGHT = Date.UTC(2023, 10, 15, 22, 30);

  /** Focus's organize as Mimi's rule sees it: every run it was asked for, and what it returns. */
  function organizer(result?: Partial<FocusOrganizeResult>) {
    const runs: string[] = [];
    const organizeFocus = async (trigger: "schedule"): Promise<FocusOrganizeResult> => {
      runs.push(trigger);
      return {
        status: "done",
        at: env.clock,
        trigger,
        sessions: 2,
        records: 3,
        newItems: 1,
        items: 2,
        left: 0,
        ...result,
      } as FocusOrganizeResult;
    };
    return { runs, organizeFocus };
  }

  test("switched on in the settings, its occurrence runs Focus's organize and sends nothing", async () => {
    env.clock = NIGHT - HOUR;
    organize = { enabled: true };
    const focus = organizer();
    const f = await setup({}, undefined, () => "UTC", { organizeFocus: focus.organizeFocus });
    expect(rule(f, "system-focus-organize")).toMatchObject({
      state: "active",
      then: { mode: "organize" },
      when: { cron: "30 22 * * *", timezone: "UTC", missedPolicy: "fire-once" },
      wake: { status: "scheduled", occurrence: NIGHT },
    });
    env.clock = NIGHT;
    const result = await f.proactive.fire(
      rule(f, "system-focus-organize"),
      due(f, "system-focus-organize", NIGHT),
    );
    expect(result).toEqual({ status: "notified", detail: "已整理 2 个会话，记下 3 条记录。" });
    expect(focus.runs).toEqual(["schedule"]);
    // Focus asks its own model; Mimi's proactive model and the notice router are not used.
    expect(f.calls).toEqual([]);
    expect(f.h.submitted).toEqual([]);
    expect(f.logs).toContain("pet.proactive.focus_organized");
  });

  test("a night slept through is caught up the next morning: no same-day check", async () => {
    env.clock = NIGHT - HOUR;
    organize = { enabled: true };
    const focus = organizer();
    const f = await setup({}, undefined, () => "UTC", { organizeFocus: focus.organizeFocus });
    env.clock = NIGHT + 10 * HOUR;
    const result = await f.proactive.fire(
      rule(f, "system-focus-organize"),
      due(f, "system-focus-organize", NIGHT),
    );
    expect(result.status).toBe("notified");
    expect(focus.runs).toEqual(["schedule"]);
  });

  test("never before Mimi has started, and not after she stopped", async () => {
    env.clock = NIGHT - HOUR;
    organize = { enabled: true };
    const focus = organizer();
    const f = await setup({}, undefined, () => "UTC", {
      organizeFocus: focus.organizeFocus,
      started: false,
    });
    await f.proactive.sync();
    env.clock = NIGHT;
    const fire = () =>
      f.proactive.fire(rule(f, "system-focus-organize"), due(f, "system-focus-organize", NIGHT));
    expect(await fire()).toEqual({
      status: "failed",
      detail: "Mimi 没有在运行，这次没有整理。",
    });
    expect(focus.runs).toEqual([]);
    await f.proactive.start();
    expect((await fire()).status).toBe("notified");
    expect(focus.runs).toEqual(["schedule"]);
    f.proactive.dispose();
    expect((await fire()).status).toBe("failed");
    expect(focus.runs).toEqual(["schedule"]);
  });

  test("a time or switch changed after Mimi started moves the rule", async () => {
    env.clock = NIGHT - 2 * HOUR;
    organize = { enabled: true };
    const f = await setup({}, undefined, () => "UTC", { organizeFocus: organizer().organizeFocus });
    const first = rule(f, "system-focus-organize");
    organize = { enabled: true, time: "21:00" };
    // The settings change alone moves it: the test does not ask Mimi to sync.
    const retimed = changed(f, "system-focus-organize", (row) => row.when.cron === "0 21 * * *");
    f.h.wiring.settingsChanged();
    const moved = await retimed;
    expect(moved).toMatchObject({
      state: "active",
      when: { cron: "0 21 * * *" },
      wake: { status: "scheduled", occurrence: Date.UTC(2023, 10, 15, 21, 0) },
    });
    expect(moved.version).toBeGreaterThan(first.version);
    organize = { enabled: false, time: "21:00" };
    const switchedOff = changed(f, "system-focus-organize", (row) => row.state === "paused");
    f.h.wiring.settingsChanged();
    await switchedOff;
    expect(rule(f, "system-focus-organize").state).toBe("paused");
  });

  test("switched off before its occurrence, or Focus not composed: nothing runs", async () => {
    env.clock = NIGHT - HOUR;
    organize = { enabled: true };
    const focus = organizer();
    const f = await setup({}, undefined, () => "UTC", { organizeFocus: focus.organizeFocus });
    const stale = rule(f, "system-focus-organize");
    organize = { enabled: false };
    env.clock = NIGHT;
    expect(await f.proactive.fire(stale, due(f, "system-focus-organize", NIGHT))).toEqual({
      status: "failed",
      detail: "每天整理 Focus 已关闭，这次没有整理。",
    });
    expect(focus.runs).toEqual([]);

    organize = { enabled: true };
    const bare = await setup({}, f.h);
    await bare.proactive.sync();
    expect(
      await bare.proactive.fire(
        rule(bare, "system-focus-organize"),
        due(bare, "system-focus-organize", NIGHT),
      ),
    ).toEqual({ status: "failed", detail: "Focus 还没准备好，这次没有整理。" });
    bare.proactive.dispose();
  });

  test("settings that cannot be read: not organized, said so, and the rule left as it was", async () => {
    env.clock = NIGHT - HOUR;
    organize = { enabled: true };
    const focus = organizer();
    const f = await setup({}, undefined, () => "UTC", { organizeFocus: focus.organizeFocus });
    const before = rule(f, "system-focus-organize");
    organizeUnreadable = true;
    // Unreadable is not "off": a sync meanwhile does not pause the rule.
    f.h.wiring.settingsChanged();
    await f.proactive.sync();
    expect(rule(f, "system-focus-organize")).toEqual(before);
    env.clock = NIGHT;
    expect(await f.proactive.fire(before, due(f, "system-focus-organize", NIGHT))).toEqual({
      status: "failed",
      detail: "设置读不出来，这次没有整理。",
    });
    expect(focus.runs).toEqual([]);
  });

  test("the rule records why a run stored nothing, never sending the owner a message", () => {
    const at = NIGHT;
    const failed = (code: string, extra: Record<string, unknown> = {}) =>
      organizeOutcome({
        status: "failed",
        at,
        trigger: "schedule",
        code,
        records: 0,
        left: 0,
        ...extra,
      } as FocusOrganizeResult);
    expect(organizeOutcome({ status: "empty", at, trigger: "schedule" })).toEqual({
      status: "notified",
      detail: "没有新内容，未调用模型。",
    });
    expect(
      organizeOutcome({
        status: "done",
        at,
        trigger: "schedule",
        sessions: 4,
        records: 9,
        newItems: 0,
        items: 3,
        left: 12,
      }),
    ).toEqual({ status: "notified", detail: "已整理 4 个会话，记下 9 条记录，还有 12 段待整理。" });
    expect(failed("settings-unreadable")).toEqual({
      status: "failed",
      detail: "整理失败：无法读取设置，请稍后重试。",
    });
    expect(failed("model-unavailable")).toEqual({
      status: "failed",
      detail: "整理失败：设置里选的整理模型已不可用，没有换用其他模型。",
    });
    expect(
      failed("provider", { by: "external", detail: "Codex 未登录", records: 5, left: 3 }),
    ).toEqual({
      status: "failed",
      detail:
        "整理失败：模型调用出错（Codex 未登录），没有改用 API 模型。前面的批次已保存 5 条记录。",
    });
    expect(failed("busy").detail).toBe("整理失败：另一个窗口正在整理，这次没有重复整理。");
  });

  test("an occurrence while 整理 is running joins that run instead of starting another", async () => {
    env.clock = NIGHT - HOUR;
    organize = { enabled: true };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = new FocusLogStore(join(env.dir, "focus"), { now: () => env.clock });
    const permit = () => new Int32Array(new SharedArrayBuffer(4));
    const asked: string[] = [];
    const focus = createFocusOrganizer({
      log: async (call) => store.run(call, permit()) as never,
      digests: async () => {
        await gate;
        return {
          segments: [
            {
              session: "claude:s1",
              source: "claude",
              day: "2023-11-15",
              title: "修登录",
              prompts: ["帮我修登录"],
              reply: "修好了",
              state: "done",
              partial: false,
              from: NIGHT - 2 * HOUR,
              to: NIGHT - HOUR,
            },
          ],
          left: 0,
          sources: { claude: { enabled: true }, codex: { enabled: true } },
        };
      },
      models: () => ({
        channel: "api",
        models: [
          async ({ user }) => {
            asked.push(user);
            const question = JSON.parse(user) as {
              segments: Array<{ ref: string; day: string }>;
            };
            return JSON.stringify({
              records: question.segments.map((row) => ({
                ref: row.ref,
                item: null,
                text: "修好了登录",
              })),
              days: [{ day: "2023-11-15", text: "修好了登录" }],
            });
          },
        ],
      }),
      changed: () => undefined,
      now: () => env.clock,
      timeoutMs: 1_000,
    });
    const f = await setup({}, undefined, () => "UTC", {
      organizeFocus: (trigger) => focus.start(trigger),
    });
    env.clock = NIGHT;
    // The owner pressed 「整理」 just before the occurrence.
    const manual = focus.start("manual");
    const scheduled = f.proactive.fire(
      rule(f, "system-focus-organize"),
      due(f, "system-focus-organize", NIGHT),
    );
    release();
    const [run, outcome] = await Promise.all([manual, scheduled]);
    expect(run).toMatchObject({ status: "done", trigger: "manual", sessions: 1, records: 1 });
    expect(outcome).toEqual({ status: "notified", detail: "已整理 1 个会话，记下 1 条记录。" });
    expect(asked).toHaveLength(1);
    expect(focus.status()).toEqual({ state: "idle", last: run });
  });
});

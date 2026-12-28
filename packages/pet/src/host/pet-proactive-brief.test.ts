import { describe, expect, test } from "bun:test";
import type { PetLongTask } from "../index.js";
import type { FollowUpRule } from "./pet-follow-up-rules.js";
import type { NoticeRecord } from "./pet-notice-ledger.js";
import {
  briefText,
  collectBrief,
  parseBriefWriteUp,
  renderBrief,
  templateBrief,
  writeBrief,
  type BriefSources,
  type BriefWindow,
} from "./pet-proactive-brief.js";
import type { DesktopPetSession } from "./pet-state-aggregator.js";

const HOUR = 3_600_000;
const TODAY = Date.UTC(2023, 10, 15);
const NOW = TODAY + 9 * HOUR;
const WINDOW: BriefWindow = {
  since: TODAY - 24 * HOUR,
  now: NOW,
  todayStart: TODAY,
  tomorrowStart: TODAY + 24 * HOUR,
  dayAfterStart: TODAY + 48 * HOUR,
};

function task(overrides: Partial<PetLongTask>): PetLongTask {
  return {
    id: "t",
    sessionId: "s",
    objective: "任务",
    status: "completed",
    artifacts: [],
    events: [],
    createdAt: TODAY - 30 * HOUR,
    updatedAt: NOW,
    ...overrides,
  } as PetLongTask;
}

function followUp(id: string, occurrence: number, title: string): FollowUpRule {
  return {
    id,
    version: 1,
    origin: "user",
    createdBy: "follow-up",
    when: { kind: "schedule", at: occurrence, timezone: "UTC", missedPolicy: "fire-once" },
    then: { mode: "remind", title, text: `${title}的提醒` },
    wake: { occurrence, status: "scheduled" },
    attention: "always",
    channel: "auto",
    target: { kind: "owner" },
    state: "active",
    createdAt: 0,
    updatedAt: 0,
  } as FollowUpRule;
}

function empty(): BriefSources {
  return { tasks: [], sessions: [], pending: [], followUps: [], items: [] };
}

function ended(id: string, title: string, at: number): DesktopPetSession {
  return {
    agentSessionId: id,
    title,
    runState: "terminal",
    terminal: { status: "completed", at },
  } as DesktopPetSession;
}

describe("briefText", () => {
  test("a title is the first line's first sentence", () => {
    expect(
      briefText(
        "排查并修复 CodeShell 手机端 / Mimi Pet 发图片失败。卡密sama 连续反馈…本次微信入站已被\n第二行",
        40,
        "title",
      ),
    ).toBe("排查并修复 CodeShell 手机端 / Mimi Pet 发图片失败");
    expect(briefText("Fix the login page. Then add tests", 40, "title")).toBe("Fix the login page");
    // A version number is not a sentence end.
    expect(briefText("升级到 v1.2 并发版", 40, "title")).toBe("升级到 v1.2 并发版");
  });

  test("a long line is cut at a phrase break with one ellipsis, never two", () => {
    const cut = briefText(
      "把手机端的图片上传链路，从选择图片到发送，全部重新检查一遍并且补上测试",
      24,
    );
    expect(cut).toBe("把手机端的图片上传链路，从选择图片到发送…");
    expect(cut!.length).toBeLessThanOrEqual(24);
    // Text that was already cut upstream ("…") gets no second ellipsis.
    expect(briefText(`${"甲".repeat(17)}……${"乙".repeat(10)}`, 20)).toBe(`${"甲".repeat(17)}…`);
    expect(briefText("a".repeat(50), 10)).toBe(`${"a".repeat(9)}…`);
  });

  test("a run of progress dots is not searched over and over for the ellipsis to drop", () => {
    // Bun gives a regex up after some 245,000 rounds and leaves the text as it was.
    const progress = `${".".repeat(60)}F${"甲".repeat(5)}`;
    expect(briefText(`${progress}…… ${"乙".repeat(30)}`, 80)).toBe(`${progress}…`);
  });

  test("a cut at a sentence end needs no ellipsis", () => {
    expect(
      briefText("登录页已经修好了。另外顺手把注册页的样式也统一了一下，还补了三个测试用例", 20),
    ).toBe("登录页已经修好了。");
    expect(briefText("短的", 20)).toBe("短的");
    expect(briefText("  \n ", 20)).toBeUndefined();
  });
});

describe("collectBrief", () => {
  test("morning: what was worked on, after what finished; not Mimi's own or a task's Session", () => {
    const facts = collectBrief("morning", WINDOW, {
      ...empty(),
      tasks: [task({ id: "a", sessionId: "task-s", objective: "写周报", completedAt: NOW - HOUR })],
      sessions: [
        ended("desk-1", "修复登录页", NOW - 2 * HOUR),
        ended("desk-old", "上周的", WINDOW.since - HOUR),
        ended("pet-mimi", "Mimi", NOW - HOUR),
        ended("task-s", "周报会话", NOW - HOUR),
        { ...ended("ext-1", "外部", NOW - HOUR), external: { cli: "codex" } },
      ],
      summaryOf: (id) => (id === "desk-1" ? "要不要再补测试" : undefined),
      external: [
        {
          source: "codex",
          sessionId: "cx-1",
          cwd: "/w",
          title: "重构存储层\n细节很多",
          lastActiveAt: NOW - 3 * HOUR,
          latest: { role: "assistant", text: "拆好了，测试都过了。" },
        },
        {
          source: "claude",
          sessionId: "cc-1",
          cwd: "/w",
          title: "问了个问题",
          lastActiveAt: NOW - 4 * HOUR,
          latest: { role: "user", text: "还没回" },
        },
        {
          source: "claude",
          sessionId: "cc-old",
          cwd: "/w",
          title: "很早的",
          lastActiveAt: WINDOW.since - HOUR,
        },
      ],
    });
    expect(
      facts?.records.map(({ type, status, title, detail, source }) => ({
        type,
        status,
        title,
        detail,
        source,
      })),
    ).toEqual([
      { type: "done", status: "【完成】", title: "周报会话", detail: undefined, source: undefined },
      {
        type: "worked",
        status: "【昨天做了】",
        title: "修复登录页",
        detail: "待跟进：要不要再补测试",
        source: undefined,
      },
      {
        type: "worked",
        status: "【昨天做了】",
        title: "重构存储层",
        detail: "拆好了，测试都过了。",
        source: "Codex",
      },
      {
        type: "worked",
        status: "【昨天做了】",
        title: "问了个问题",
        detail: undefined,
        source: "Claude Code",
      },
    ]);
    expect(templateBrief(facts!, { now: NOW, offsetMin: () => 0 })).toContain(
      "- 【昨天做了】「重构存储层」（Codex）：拆好了，测试都过了。",
    );
  });

  test("worked-on Sessions are capped per type and left out of the evening", () => {
    const sessions = Array.from({ length: 12 }, (_, index) =>
      ended(`desk-${index}`, `会话${index}`, NOW - (index + 1) * 60_000),
    );
    const facts = collectBrief("morning", WINDOW, { ...empty(), sessions });
    expect(facts?.records).toHaveLength(8);
    // The latest first.
    expect(facts?.records[0]?.title).toBe("会话0");
    expect(collectBrief("evening", WINDOW, { ...empty(), sessions })).toBeUndefined();
  });

  test("an interrupted task is reported once, in plain words, under its own label", () => {
    const fresh = task({
      id: "i",
      sessionId: "si",
      objective: "修发图",
      status: "interrupted",
      updatedAt: WINDOW.since + HOUR,
      waitingFor: "The work session finished a later run",
    } as Partial<PetLongTask>);
    const facts = collectBrief("morning", WINDOW, { ...empty(), tasks: [fresh] });
    expect(facts?.records).toEqual([
      expect.objectContaining({
        status: "【中断了】",
        title: "修发图",
        detail: "上次没跑完，要继续可以跟我说",
      }),
    ]);
    // Already said in an earlier brief.
    expect(
      collectBrief("morning", WINDOW, {
        ...empty(),
        tasks: [{ ...fresh, updatedAt: WINDOW.since - HOUR }],
      }),
    ).toBeUndefined();
  });

  test("nothing to say: no brief", () => {
    expect(collectBrief("morning", WINDOW, empty())).toBeUndefined();
    // Finished before the last brief: not news.
    expect(
      collectBrief("morning", WINDOW, {
        ...empty(),
        tasks: [task({ completedAt: WINDOW.since - 1 })],
      }),
    ).toBeUndefined();
  });

  test("morning: finished since the last brief, still running, decisions, today's follow-ups, open items", () => {
    const sources: BriefSources = {
      tasks: [
        task({
          id: "a",
          sessionId: "sa",
          objective: "写周报",
          completedAt: NOW - HOUR,
          resultSummary: "发出去了",
        }),
        task({
          id: "b",
          sessionId: "sb",
          objective: "跑测试",
          status: "failed",
          completedAt: NOW - 2 * HOUR,
          lastError: "超时",
        }),
        task({ id: "c", sessionId: "sc", objective: "迁移数据", status: "running" }),
        task({
          id: "d",
          sessionId: "sd",
          objective: "取消的",
          status: "cancelled",
          completedAt: NOW - HOUR,
        }),
      ],
      sessions: [
        { agentSessionId: "sc", title: "迁移数据会话", runState: "running" } as DesktopPetSession,
        {
          agentSessionId: "se",
          title: "调研",
          runState: "running",
          summary: "看文档",
        } as DesktopPetSession,
        { agentSessionId: "sf", title: "空闲", runState: "idle" } as DesktopPetSession,
      ],
      pending: [
        {
          agentSessionId: "sg",
          requestId: "r",
          title: "删库审批",
          kind: "approval",
          status: "pending",
          createdAt: NOW - HOUR,
        } as never,
      ],
      followUps: [
        followUp("rule-1", NOW + HOUR, "交材料"),
        followUp("rule-2", TODAY + 30 * HOUR, "明天的"),
        followUp("rule-3", NOW - HOUR, "已过点"),
      ],
      items: [
        {
          id: "n1",
          kind: "session.failed",
          createdAt: NOW - HOUR,
          sessionId: "sh",
          facts: { title: "构建", target: { kind: "owner" } },
          actions: {
            code: "AAAAAAAAAAAA",
            family: "failure",
            sessionId: "sh",
            runtime: "native",
            expiresAt: NOW + HOUR,
          },
        } as unknown as NoticeRecord,
      ],
    };
    const facts = collectBrief("morning", WINDOW, sources);
    expect(facts?.records.map((record) => [record.ref, record.type, record.title])).toEqual([
      ["r1", "decision", "删库审批"],
      ["r2", "item", "构建"],
      ["r3", "failed", "跑测试"],
      ["r4", "done", "写周报"],
      // The task's Session title is preferred over its raw objective.
      ["r5", "running", "迁移数据会话"],
      ["r6", "running", "调研"],
      ["r7", "follow-up", "交材料"],
    ]);
    expect(facts?.records[2]?.detail).toBe("超时");
    // The host's status labels: an open failure item is "not done", not "failed".
    expect(facts?.records.map((record) => record.status)).toEqual([
      "【等你决定】",
      "【没做完】",
      "【失败】",
      "【完成】",
      "【进行中】",
      "【进行中】",
      "【今天到期】",
    ]);
  });

  test("evening: what was dispatched today however it stands, what hangs, tomorrow's follow-ups", () => {
    const sources: BriefSources = {
      ...empty(),
      tasks: [
        task({
          id: "a",
          objective: "今天派的",
          createdAt: TODAY + HOUR,
          status: "running",
          sessionId: "sa",
        }),
        task({
          id: "b",
          objective: "今天做完",
          createdAt: TODAY + HOUR,
          completedAt: NOW - HOUR,
          sessionId: "sb",
        }),
        task({
          id: "c",
          objective: "昨天派的还在等",
          status: "waiting",
          waitingFor: "等审批",
          sessionId: "sc",
        }),
        task({ id: "d", objective: "昨天做完", completedAt: TODAY - HOUR, sessionId: "sd" }),
      ],
      followUps: [
        followUp("rule-1", NOW + HOUR, "今天的"),
        followUp("rule-2", TODAY + 33 * HOUR, "明天的"),
      ],
    };
    const facts = collectBrief("evening", { ...WINDOW, now: TODAY + 18 * HOUR }, sources);
    expect(facts?.records.map((record) => [record.type, record.title])).toEqual([
      ["done", "今天做完"],
      ["waiting", "昨天派的还在等"],
      ["running", "今天派的"],
      ["follow-up", "明天的"],
    ]);
    expect(facts?.records.at(-1)?.status).toBe("【明天到期】");
  });
});

describe("the write-up", () => {
  const facts = {
    kind: "morning" as const,
    records: [
      {
        ref: "r1",
        type: "decision" as const,
        status: "【等你决定】",
        title: "删库审批",
        at: NOW - HOUR,
      },
      { ref: "r2", type: "failed" as const, status: "【失败】", title: "跑测试", detail: "超时" },
      { ref: "r3", type: "done" as const, status: "【完成】", title: "写周报" },
    ],
  };
  const morning = { now: NOW, offsetMin: () => 0 };

  test("every line names provided records, each at most once", () => {
    const valid = JSON.stringify({
      opening: "早！",
      items: [
        { refs: ["r1"], text: "删库那个等你审批" },
        { refs: ["r3"], text: "周报" },
      ],
      closing: "今天先做哪个？",
    });
    // A brief is a notice: a closing question the model still writes is dropped, not shown.
    expect(parseBriefWriteUp(valid, facts)).toEqual({
      opening: "早！",
      items: [
        { refs: ["r1"], text: "删库那个等你审批" },
        { refs: ["r3"], text: "周报" },
      ],
    });
    const bad = (value: unknown) => parseBriefWriteUp(JSON.stringify(value), facts);
    expect(bad({ items: [{ refs: ["r9"], text: "编出来的" }] })).toBeUndefined();
    expect(bad({ items: [{ refs: [], text: "没有记录" }] })).toBeUndefined();
    expect(
      bad({
        items: [
          { refs: ["r1"], text: "a" },
          { refs: ["r1"], text: "b" },
        ],
      }),
    ).toBeUndefined();
    expect(bad({ items: [{ refs: ["r1"], text: "两行\n文字" }] })).toBeUndefined();
    expect(bad({ items: [{ refs: ["r1"], text: "x" }], extra: 1 })).toBeUndefined();
    expect(bad({ items: [] })).toBeUndefined();
    expect(parseBriefWriteUp("就是一段话", facts)).toBeUndefined();
  });

  test("an empty optional opening is the same as leaving it out", () => {
    const parsed = parseBriefWriteUp(
      JSON.stringify({
        opening: "",
        items: [{ refs: ["r3"], text: "周报" }],
      }),
      facts,
    );
    expect(parsed).toEqual({ items: [{ refs: ["r3"], text: "周报" }] });
  });

  test("the host leads each line with the record's status and adds what must not be left out", () => {
    const text = renderBrief(
      facts,
      // A write-up that calls the failure a success and skips the decision.
      { items: [{ refs: ["r2"], text: "测试搞定了" }] },
      morning,
    );
    expect(text).toBe(
      ["早上好，今天的情况：", "- 【失败】测试搞定了", "- 【等你决定】「删库审批」"].join("\n"),
    );
  });

  test("one line may only group records with the same status", () => {
    const mixed = {
      kind: "morning" as const,
      records: [
        { ref: "r1", type: "done" as const, status: "【完成】", title: "登录" },
        { ref: "r2", type: "cancelled" as const, status: "【取消】", title: "支付" },
        { ref: "r3", type: "decision" as const, status: "【等你决定】", title: "部署" },
        { ref: "r4", type: "failed" as const, status: "【失败】", title: "迁移" },
        { ref: "r5", type: "done" as const, status: "【完成】", title: "周报" },
      ],
    };
    const read = (items: unknown) => parseBriefWriteUp(JSON.stringify({ items }), mixed);
    // A cancelled record would read as done; a failure would vanish under the decision.
    expect(read([{ refs: ["r1", "r2"], text: "登录和支付都处理好了" }])).toBeUndefined();
    expect(read([{ refs: ["r3", "r4"], text: "部署要你拍板" }])).toBeUndefined();
    expect(read([{ refs: ["r1", "r5"], text: "登录和周报" }])).toEqual({
      items: [{ refs: ["r1", "r5"], text: "登录和周报" }],
    });
  });

  test("a mixed-status answer is invalid: the next model, then the template", async () => {
    const merged = async () =>
      JSON.stringify({ items: [{ refs: ["r1", "r2"], text: "删库和测试都处理了" }] });
    expect(await writeBrief(facts, [merged], morning)).toEqual({
      text: templateBrief(facts, morning),
      by: "template",
    });
  });

  test("the model's write-up when valid; otherwise the next model; none: the template", async () => {
    const calls: string[] = [];
    const invalid = async () => {
      calls.push("aux");
      return JSON.stringify({ items: [{ refs: ["r9"], text: "不存在" }] });
    };
    const main = async ({ user }: { user: string }) => {
      calls.push("main");
      const payload = JSON.parse(user);
      // The owner's own clock, with its offset.
      expect(payload.now).toBe(new Date(NOW).toISOString().slice(0, 19) + "+00:00");
      expect(payload.records[0]).toMatchObject({
        status: "【等你决定】",
        at: "2023-11-15T08:00:00+00:00",
      });
      return '```json\n{"items":[{"refs":["r1"],"text":"删库要你批"},{"refs":["r2"],"text":"测试超时"},{"refs":["r3"],"text":"周报好了"}]}\n```';
    };
    expect(await writeBrief(facts, [invalid, main], morning)).toEqual({
      text: "早上好，今天的情况：\n- 【等你决定】删库要你批\n- 【失败】测试超时\n- 【完成】周报好了",
      by: "model",
    });
    expect(calls).toEqual(["aux", "main"]);
    const down = async () => {
      throw new Error("no model");
    };
    expect(await writeBrief(facts, [down], morning)).toEqual({
      text: templateBrief(facts, morning),
      by: "template",
    });
    expect(templateBrief(facts, morning)).toBe(
      "早上好，今天的情况：\n- 【等你决定】「删库审批」\n- 【失败】「跑测试」：超时\n- 【完成】「写周报」",
    );
  });

  test("a morning brief caught up in the afternoon does not say good morning", () => {
    expect(templateBrief(facts, { now: TODAY + 15 * HOUR, offsetMin: () => 0 })).toStartWith(
      "今天到现在的情况：",
    );
  });
});

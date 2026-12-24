import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BOUND_TIMEOUT_MS } from "./pet-notice-action-controls.js";
import { createNoticeActionExecutor, type NoticeActionControls } from "./pet-notice-actions.js";
import {
  interpretReply,
  parseInterpretation,
  type RecentLine,
  type ReplyItem,
  type ReplyModel,
} from "./pet-notice-reply-interpreter.js";
import {
  OWNER_DM,
  SID,
  cleanupNoticeEnv,
  decisionRelay,
  env,
  harness,
  resetNoticeEnv,
  session,
  settle,
  upsertArgs,
  type Harness,
} from "./__fixtures__/notice-wiring-harness.js";
import { sessionRouteHandler } from "./session-bridge-wiring.js";

const ITEMS: ReplyItem[] = [
  {
    ordinal: 1,
    ref: "AAAAAAAAAAAA",
    kind: "question",
    text: "用哪个包管理器？",
    options: ["npm", "pnpm"],
    actions: ["answer", "skip"],
  },
  {
    ordinal: 2,
    ref: "BBBBBBBBBBBB",
    kind: "approval",
    text: "Bash `git push`",
    actions: ["approve", "deny"],
  },
];

describe("parseInterpretation", () => {
  test("a resolve names an offered item, one of its actions, and valid details", () => {
    expect(
      parseInterpretation(
        '{"kind":"resolve","item":1,"action":"answer","choices":["pnpm"],"explicit":true}',
        ITEMS,
      ),
    ).toEqual({ kind: "resolve", item: 1, action: "answer", choices: ["pnpm"], explicit: true });
    expect(
      parseInterpretation(
        '```json\n{"kind":"resolve","item":2,"action":"approve","explicit":false}\n```',
        ITEMS,
      ),
    ).toEqual({ kind: "resolve", item: 2, action: "approve", explicit: false });
    expect(parseInterpretation('{"kind":"unrelated"}', ITEMS)).toEqual({ kind: "unrelated" });
  });

  test("free text is the owner's own: the whole message, or a verbatim part of it", () => {
    const free = (extra: string) =>
      parseInterpretation(
        `{"kind":"resolve","item":1,"action":"answer",${extra},"explicit":true}`,
        ITEMS,
        "  就用 pnpm 吧，谢谢 ",
      );
    expect(free('"useWholeMessage":true')).toMatchObject({ answer: "就用 pnpm 吧，谢谢" });
    expect(free('"answer":"用 pnpm"')).toMatchObject({ answer: "用 pnpm" });
    expect(free('"answer":"请使用 pnpm"')).toBeUndefined();
    expect(free('"useWholeMessage":false')).toBeUndefined();
  });

  test("anything not offered, or not the schema, is rejected", () => {
    for (const raw of [
      '{"kind":"resolve","item":3,"action":"approve","explicit":true}',
      '{"kind":"resolve","item":1,"action":"approve","explicit":true}',
      '{"kind":"resolve","item":1,"action":"answer","choices":["yarn"],"explicit":true}',
      '{"kind":"resolve","item":1,"action":"answer","choices":["npm","pnpm"],"explicit":true}',
      '{"kind":"resolve","item":2,"action":"approve","index":3,"explicit":true}',
      '{"kind":"resolve","item":1,"action":"skip"}',
      '{"kind":"resolve","item":1,"action":"skip","explicit":true,"scope":"session"}',
      '{"kind":"unrelated","note":"x"}',
      // It never speaks to the owner.
      '{"kind":"ambiguous","question":"哪一个？"}',
      "好的，我来处理",
      "[]",
    ])
      expect(parseInterpretation(raw, ITEMS)).toBeUndefined();
  });
});

describe("interpretReply", () => {
  test("the auxiliary model first, then the main model; none valid means undefined", async () => {
    const recent = [{ who: "mimi" as const, text: "有两件事等你" }];
    const calls: string[] = [];
    const down: ReplyModel = async () => {
      calls.push("aux");
      throw new Error("no aux model");
    };
    const invalid: ReplyModel = async () => {
      calls.push("invalid");
      return '{"kind":"resolve","item":9,"action":"approve","explicit":true}';
    };
    const main: ReplyModel = async ({ user }) => {
      calls.push("main");
      expect(JSON.parse(user)).toEqual({ message: "第二个可以", items: ITEMS, recent });
      return '{"kind":"resolve","item":2,"action":"approve","explicit":true}';
    };
    expect(
      await interpretReply({
        message: "第二个可以",
        items: ITEMS,
        recent,
        models: [down, invalid, main],
      }),
    ).toMatchObject({ item: 2, action: "approve" });
    expect(calls).toEqual(["aux", "invalid", "main"]);
    expect(await interpretReply({ message: "x", items: ITEMS, models: [down, invalid] })).toBe(
      undefined,
    );
  });

  test("a model that does not answer in time is skipped", async () => {
    const slow: ReplyModel = ({ signal }) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    const quick: ReplyModel = async () => '{"kind":"unrelated"}';
    expect(
      await interpretReply({ message: "x", items: ITEMS, models: [slow, quick], timeoutMs: 20 }),
    ).toEqual({ kind: "unrelated" });
  });
});

let current: Harness | undefined;
beforeEach(resetNoticeEnv);
afterEach(async () => {
  await cleanupNoticeEnv(current);
  current = undefined;
});

/** A reply model scripted per test; records what it was shown. */
function model(answer: (items: ReplyItem[], message: string) => string) {
  type Shown = { message: string; items: ReplyItem[]; recent?: RecentLine[] };
  const seen: Shown[] = [];
  const call: ReplyModel = async ({ user }) => {
    const input = JSON.parse(user) as Shown;
    seen.push(input);
    return answer(input.items, input.message);
  };
  return { seen, call };
}

function controls(sent: unknown[]): NoticeActionControls {
  return {
    goal: async () => null,
    sessionState: () => "idle",
    send: async (sessionId, runtime, input) => void sent.push({ sessionId, runtime, ...input }),
    deleteGoal: async () => true,
    resumeGoal: async () => true,
    revealPath: () => {},
    task: () => undefined,
    controlTask: async () => ({ ok: true }),
    lastUserMessage: async () => undefined,
    workspace: async () => undefined,
    openPath: async () => {},
    openExternal: async () => {},
    locateSession: () => {},
  };
}

/** PetImDecisions as main wires it, with the reply model chain and the item executor. */
function relay(h: Harness, models: ReplyModel[], sent: unknown[] = [], recent: RecentLine[] = []) {
  const executor = createNoticeActionExecutor({
    router: h.wiring.router,
    controls: controls(sent),
    now: () => env.clock,
  });
  const budgets: boolean[] = [];
  const d = decisionRelay(h, {
    recent: async () => recent,
    interpret: (message, items, { bound, recent }) => {
      budgets.push(bound);
      return interpretReply({
        message,
        items,
        ...(recent ? { recent } : {}),
        models: bound ? models.slice(0, 1) : models,
      });
    },
    actions: {
      items: (channel) => h.wiring.router.openActionItems(channel),
      execute: (request) => executor.execute(request),
    },
  });
  return { ...d, budgets };
}

async function limitStop(h: Harness, sessionId = SID, runId = "run-1"): Promise<void> {
  env.clock += 1_000;
  const before = (await h.wiring.router.openActionItems("wechat")).length;
  for (const event of [
    { type: "session_started", runId, clientMessageId: `cm-${runId}` },
    { type: "tool_use_start", toolCall: { id: "t1", toolName: "Edit", args: {} } },
    { type: "turn_complete", reason: "completed", runId, completionKind: "limit_stop" },
  ])
    h.observeSessionEvent(sessionId, event);
  await settle(async () => (await h.wiring.router.openActionItems("wechat")).length > before);
  await h.idle();
}

const resolve = (item: number, action: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ kind: "resolve", item, action, explicit: true, ...extra });

/** Raise a permission prompt and wait until it reached the owner's chat. */
async function waitingApproval(
  h: Harness,
  d: ReturnType<typeof relay>,
  request?: Record<string, unknown>,
): Promise<void> {
  const before = h.ownerSends.length;
  d.raise("req-1", env.clock, "worker", request);
  await settle();
  await d.poll(() => h.ownerSends.length > before);
  await settle(
    async () => (await h.wiring.router.decisionRecord(d.code()!))?.prompt.phase === "im",
  );
}

/** Owner messages the reply model used to answer or swallow (reworded). */
const TAKEN_BEFORE = [
  "推送发版",
  "为期末",
  "推送发版啊，为什么不在",
  "回话不在了嘛",
  "这个会话不在了，没有执行。",
  "你看给我回这个",
  "什么意思",
  "发布新版本",
  "第一个会话修复后发布",
  "你看看怎么处理",
  "第四步继续做",
  "交接文档那个，然后继续那个会话啊？不是前三步做完了吗",
  "继续啊",
  "会话管理继续啊，那个继续那个会话",
  "恢复继续",
  "你是想恢复之前的会话，还是新开一个会话继续跟进？ 恢复会话",
  "你没有上下文嘛",
  "明早再说",
];

describe("owner messages in IM", () => {
  test("nothing waits on an answer: every message is Mimi's, and no model is asked", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ channel: "wechat", events: ["blocked"] }));
    const m = model(() => resolve(1, "approve"));
    const sent: unknown[] = [];
    const d = relay(current, [m.call], sent);
    await limitStop(current);
    // The morning brief is a plain notice too.
    await current.wiring.router.submit({
      kind: "brief.morning",
      priority: "P1",
      dedupeKey: "brief:morning",
      ruleIds: [],
      facts: { title: "早报" },
      body: "早！\n- 【完成】登录修好了",
      attention: "always",
      channel: "auto",
      target: { kind: "owner" },
    });
    expect(await current.wiring.router.openActionItems("wechat")).toHaveLength(1);
    for (const message of TAKEN_BEFORE)
      expect(await d.relay.reply({ message, origin: OWNER_DM })).toBeUndefined();
    expect(m.seen).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("Mimi sees the stopped Session with the message and acts on it herself", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ channel: "wechat", events: ["blocked"] }));
    const sent: unknown[] = [];
    const d = relay(current, [], sent);
    await limitStop(current);
    const { open } = await d.relay.noticeState(OWNER_DM);
    expect(open).toEqual([
      expect.objectContaining({ sessionId: SID, actions: ["continue", "stop"] }),
    ]);
    // Only in the chat it reached.
    expect(await d.relay.noticeState({ ...OWNER_DM, target: "other" })).toEqual({
      open: [],
      answered: [],
    });
    expect(await d.relay.noticeState({ ...OWNER_DM, isDirectMessage: false })).toEqual({
      open: [],
      answered: [],
    });
    expect(await d.relay.actOnNotice({ code: open[0]!.ref, action: "continue" })).toBe(
      "已让会话接着做。",
    );
    expect(sent).toEqual([
      expect.objectContaining({
        sessionId: SID,
        text: "请从上次停下的地方继续。",
        displayText: "继续",
      }),
    ]);
    expect((await d.relay.noticeState(OWNER_DM)).open).toEqual([]);
  });

  test("while an approval waits, what does not plainly answer it is still Mimi's", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ channel: "wechat", events: ["blocked"] }));
    const m = model(() => '{"kind":"unrelated"}');
    const recent = [{ who: "mimi" as const, text: "要继续做会话管理吗？" }];
    const d = relay(current, [m.call], [], recent);
    current.sessions.push(session("s-two"));
    await current.handler(
      "s-two",
      upsertArgs({ sessionId: "s-two", channel: "wechat", events: ["blocked"] }),
    );
    await limitStop(current, "s-two");
    await waitingApproval(current, d);
    for (const message of TAKEN_BEFORE)
      expect(await d.relay.reply({ message, origin: OWNER_DM })).toBeUndefined();
    expect(d.approvals).toEqual([]);
    // It is shown what was said before, and the notice only to tell the two apart.
    expect(m.seen[0]!.recent).toEqual(recent);
    expect(m.seen[0]!.items.map((item) => [item.kind, item.actions.length > 0])).toEqual([
      ["approval", true],
      ["notice", false],
    ]);
  });

  test("an answer the host took is told to Mimi with her next turn", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ events: ["blocked"] }));
    const d = relay(current, [async () => resolve(1, "approve")]);
    await waitingApproval(current, d);
    expect(await d.relay.reply({ message: "可以，执行吧", origin: OWNER_DM })).toContain(
      "已允许这一次",
    );
    expect((await d.relay.noticeState(OWNER_DM)).answered).toEqual([
      expect.objectContaining({ answer: "允许这一次" }),
    ]);
  });

  test("an approval needs a plain yes; a high-risk one a second yes to its exact command", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ events: ["blocked"] }));
    let answer = '{"kind":"nonsense"}';
    const m = model(() => answer);
    const d = relay(current, [m.call]);
    await waitingApproval(current, d, {
      toolName: "Bash",
      description: "Delete the build",
      args: { command: "rm -rf build" },
      riskLevel: "high",
    });
    // No model could read it: no guess, Mimi takes it.
    expect(await d.relay.reply({ message: "嗯", origin: OWNER_DM })).toEqual({
      handoff: expect.stringContaining('"ownerSaid":"嗯"'),
    });
    // A vague yes does not even get the command repeated back.
    answer = resolve(1, "approve", { explicit: false });
    expect(await d.relay.reply({ message: "嗯", origin: OWNER_DM })).toEqual({
      handoff: expect.stringContaining("没有明确同意"),
    });
    answer = resolve(1, "approve");
    // Even a plain yes first gets the exact command repeated back.
    const asked = await d.relay.reply({ message: "可以", origin: OWNER_DM });
    expect(asked).toContain("Bash `rm -rf build`");
    expect(d.approvals).toEqual([]);
    expect(await d.relay.reply({ message: "确定，执行吧", origin: OWNER_DM })).toContain(
      "已允许这一次",
    );
    expect(m.seen.at(-1)!.items[0]).toMatchObject({ kind: "approval", awaitingConfirmation: true });
    // Once only: an approval never carries a session or project scope.
    expect(d.approvals).toEqual([{ approved: true }]);
  });

  test("a vague yes approves nothing and goes to Mimi with the reason", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ events: ["blocked"] }));
    let explicit = false;
    const d = relay(current, [async () => resolve(1, "approve", { explicit })]);
    await waitingApproval(current, d);
    const reply = (await d.relay.reply({ message: "嗯…", origin: OWNER_DM })) as {
      handoff: string;
    };
    expect(reply.handoff).toContain('"ownerSaid":"嗯…"');
    expect(reply.handoff).toContain("没有明确同意");
    expect(d.approvals).toEqual([]);
    explicit = true;
    expect(await d.relay.reply({ message: "允许", origin: OWNER_DM })).toContain("已允许这一次");
    expect(d.approvals).toEqual([{ approved: true }]);
  });
});

describe("the gateway's bound-Session probe", () => {
  test("only a bound chat reads replies there; others go on to the pet chat", async () => {
    const replied: string[] = [];
    const routed: string[] = [];
    let bound = false;
    const handle = sessionRouteHandler({
      bridge: () => ({
        isBound: async () => bound,
        routeInbound: async (inbound) => {
          routed.push(inbound.text);
          return { kind: "not-bound" };
        },
      }),
      replyToSession: async (inbound) => {
        replied.push(inbound.text);
        return { kind: "status", text: "done" };
      },
    });
    const inbound = {
      channel: "wechat",
      target: "dm",
      senderId: "me",
      text: "交给 Mimi 吧",
      isDirectMessage: true,
    };
    // Not bound: never interpreted here (the pet chat reads it once, with handoff).
    expect(await handle(inbound)).toEqual({ kind: "not-bound" });
    expect(replied).toEqual([]);
    bound = true;
    expect(await handle(inbound)).toEqual({ kind: "status", text: "done" });
    expect(replied).toEqual(["交给 Mimi 吧"]);
    expect(routed).toEqual(["交给 Mimi 吧"]);
    // The bridge's own commands never reach a model, even with items open.
    for (const text of ["/mimi", " /Session ", "退出 session"]) await handle({ ...inbound, text });
    expect(replied).toEqual(["交给 Mimi 吧"]);
    expect(routed).toEqual(["交给 Mimi 吧", "/mimi", " /Session ", "退出 session"]);
  });

  test("a bound chat reads a reply with one model within the route budget", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ events: ["blocked"] }));
    const calls: string[] = [];
    const d = relay(current, [
      async () => {
        calls.push("aux");
        throw new Error("down");
      },
      async () => {
        calls.push("main");
        return resolve(1, "approve");
      },
    ]);
    await waitingApproval(current, d);
    const answered = await d.relay.replyToSession({
      ...OWNER_DM,
      text: "可以",
    } as never);
    expect(d.budgets).toEqual([true]);
    expect(calls).toEqual(["aux"]);
    // Nobody else can explain there: the host says it did not take it.
    expect(answered).toMatchObject({ kind: "status" });
    expect(d.approvals).toEqual([]);
    expect(BOUND_TIMEOUT_MS).toBeLessThan(20_000 / 2);
  });
});

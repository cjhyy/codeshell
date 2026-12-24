import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import type {
  FocusEditReply,
  FocusLogCall,
  FocusRunBody,
  FocusWeekView,
} from "@cjhyy/code-shell-pet/browser";
import { ExternalReplyError } from "../pet/pet-external-reply-model.js";
import { SameModelSkipped } from "../pet/pet-proactive-models.js";
import { createFocusWeekly, type FocusWeekDeps, type FocusWeekEvent } from "./focus-week.js";
import { WEEK_SYSTEM_PROMPT } from "./focus-week-prompt.js";

/** Tuesday 2026-12-08, 12:00 in Shanghai: this week starts 2026-12-07, last week 2026-11-30. */
const T0 = Date.UTC(2026, 11, 8, 4);
const permit = () => new Int32Array(new SharedArrayBuffer(4));
const roots: string[] = [];
const zone = process.env.TZ;
beforeEach(() => {
  process.env.TZ = "Asia/Shanghai";
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

type Answer = string | Error | (() => Promise<string>);

const REPORT = JSON.stringify({
  summary: "这周主要在收尾 0.12 发版。",
  focuses: [{ ref: "F1", text: "合了内核，清单核对完。" }],
});

function harness(
  options: {
    answers?: Answer[];
    channel?: "external" | "api" | "none" | "unavailable";
    /** The storage call that fails. */
    failOn?: FocusLogCall["type"];
    patch?: Partial<FocusWeekDeps>;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "focus-week-"));
  roots.push(root);
  let clock = T0;
  let counter = 0;
  let sessions = 0;
  const open = () =>
    new FocusLogStore(root, {
      now: () => ++clock,
      newId: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
    });
  const store = open();
  const calls: FocusLogCall[] = [];
  const asked: Array<{ systemPrompt: string; user: string }> = [];
  const answers = [...(options.answers ?? [])];
  const traces: FocusWeekEvent[] = [];
  let changes = 0;
  const weekly = createFocusWeekly({
    log: async (call) => {
      calls.push(call);
      if (call.type === options.failOn) throw new Error("Document write was revoked");
      return store.run(call, permit()) as never;
    },
    models: () => ({
      channel: options.channel ?? "external",
      models:
        options.channel === "none"
          ? []
          : [
              async ({ systemPrompt, user }) => {
                asked.push({ systemPrompt, user });
                const next = answers.length ? answers.shift()! : REPORT;
                if (next instanceof Error) throw next;
                return typeof next === "string" ? next : next();
              },
            ],
    }),
    changed: () => {
      changes += 1;
    },
    trace: (event) => traces.push(event),
    now: () => T0,
    timeoutMs: 1_000,
    ...options.patch,
  });
  const create = (title: string) =>
    (
      store.run({ type: "edit", edit: { op: "create", title } }, permit()) as Extract<
        FocusEditReply,
        { status: "saved" }
      >
    ).item!.id;
  /** One organize run's records: `[item, day, text]` each in its own session. */
  const records = (...rows: Array<[string | null, string, string]>) => {
    const run: FocusRunBody = {
      trigger: "manual",
      by: "external",
      newItems: [],
      records: rows.map(([item, day, text], n) => ({
        session: `claude:r${++sessions}`,
        day,
        item,
        text,
        title: `会话 ${n}`,
        source: "claude",
        at: T0 - n,
      })),
      days: [...new Set(rows.map((row) => row[1]))].map((day) => ({ day, text: `${day} 的小结` })),
      seen: [],
      left: 0,
    };
    store.run({ type: "run", run }, permit());
  };
  const report = () =>
    (open().run({ type: "read", query: { view: "week" } }, permit()) as FocusWeekView).report;
  const weekLines = () =>
    readFileSync(join(root, ".focus-log-v2.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter((line) => JSON.parse(line).kind === "week").length;
  return {
    weekly,
    store,
    calls,
    asked,
    traces,
    create,
    records,
    report,
    weekLines,
    changes: () => changes,
    question: (n = 0) => JSON.parse(asked[n]!.user),
  };
}

describe("a week report", () => {
  test("a week without records asks no model and stores nothing", async () => {
    const f = harness();
    const item = f.create("0.12 发版");
    // Last week and next week have records; this week has none.
    f.records([item, "2026-12-06", "上周日的事"], [item, "2026-12-14", "下周一的事"]);
    expect(await f.weekly.start("this")).toEqual({ status: "empty", at: T0, week: "2026-12-07" });
    expect(f.asked).toEqual([]);
    expect(f.report()).toBeUndefined();
    expect(f.calls.map((call) => call.type)).toEqual(["read", "read"]);
    expect(f.weekly.status()).toEqual({
      state: "idle",
      last: { status: "empty", at: T0, week: "2026-12-07" },
    });
    expect(f.traces).toEqual([
      { status: "empty", at: T0, week: "2026-12-07", focuses: 0, answers: 0, rejected: [] },
    ]);
  });

  test("this week's records and day reports, grouped by Focus, become one stored report", async () => {
    const f = harness({ channel: "api" });
    const item = f.create("0.12 发版");
    f.store.run(
      { type: "edit", edit: { op: "note", item, expectedRevision: 1, note: "tag 等我点头" } },
      permit(),
    );
    f.records(
      [item, "2026-12-07", "合了内核"],
      [item, "2026-12-08", "核对发版清单"],
      [null, "2026-12-08", "看了 a025"],
      [item, "2026-11-30", "上周的事"],
    );
    expect(await f.weekly.start("this")).toEqual({ status: "done", at: T0, week: "2026-12-07" });
    expect(f.asked).toHaveLength(1);
    expect(f.asked[0]!.systemPrompt).toBe(WEEK_SYSTEM_PROMPT);
    expect(f.question()).toEqual({
      // Written on a Tuesday: the week runs to its last day with a record, not to Sunday.
      week: { from: "2026-12-07", fromWeekday: "Monday", to: "2026-12-08", toWeekday: "Tuesday" },
      days: [
        { day: "2026-12-07", weekday: "Monday", text: "2026-12-07 的小结" },
        { day: "2026-12-08", weekday: "Tuesday", text: "2026-12-08 的小结" },
      ],
      focuses: [
        {
          ref: "F1",
          title: "0.12 发版",
          records: [
            { day: "2026-12-07", weekday: "Monday", text: "合了内核" },
            { day: "2026-12-08", weekday: "Tuesday", text: "核对发版清单" },
          ],
        },
      ],
      other: { records: [{ day: "2026-12-08", weekday: "Tuesday", text: "看了 a025" }] },
    });
    // The owner's note is not part of the question.
    expect(f.asked[0]!.user).not.toContain("tag 等我点头");
    expect(f.report()).toMatchObject({
      week: "2026-12-07",
      by: "api",
      text: "这周主要在收尾 0.12 发版。\n\n### 0.12 发版\n\n合了内核，清单核对完。",
    });
    expect(f.calls.map((call) => call.type)).toEqual(["read", "read", "week"]);
    expect(f.traces).toEqual([
      { status: "done", at: T0, week: "2026-12-07", focuses: 1, answers: 1, rejected: [] },
    ]);
  });

  test("last week is the seven days before this Monday", async () => {
    const f = harness();
    const item = f.create("手机 App");
    f.records([item, "2026-11-30", "修导航"], [item, "2026-12-06", "修登录"]);
    f.records([item, "2026-12-07", "本周的事"]);
    expect(await f.weekly.start("last")).toEqual({ status: "done", at: T0, week: "2026-11-30" });
    expect(f.question().week).toEqual({
      from: "2026-11-30",
      fromWeekday: "Monday",
      to: "2026-12-06",
      toWeekday: "Sunday",
    });
    expect(f.question().focuses[0].records).toEqual([
      { day: "2026-11-30", weekday: "Monday", text: "修导航" },
      { day: "2026-12-06", weekday: "Sunday", text: "修登录" },
    ]);
    expect(f.report()).toMatchObject({ week: "2026-11-30", by: "external" });
  });

  test("written again, the week gets another line and the newest one is shown", async () => {
    const again = JSON.stringify({
      summary: "重新写的总述。",
      focuses: [{ ref: "F1", text: "第二版。" }],
    });
    const f = harness({ answers: [REPORT, again] });
    const item = f.create("0.12 发版");
    f.records([item, "2026-12-08", "核对发版清单"]);
    await f.weekly.start("this");
    const first = f.report()!;
    expect(await f.weekly.start("this")).toMatchObject({ status: "done" });
    expect(f.weekLines()).toBe(2);
    expect(f.report()).toMatchObject({
      week: "2026-12-07",
      text: "重新写的总述。\n\n### 0.12 发版\n\n第二版。",
    });
    expect(f.report()!.at).toBeGreaterThan(first.at);
  });

  test("a second start while one runs joins it, whichever week it asks for: one question, one line", async () => {
    let answer: ((text: string) => void) | undefined;
    const f = harness({
      answers: [
        () =>
          new Promise<string>((resolve) => {
            answer = resolve;
          }),
      ],
    });
    const item = f.create("0.12 发版");
    f.records([item, "2026-12-08", "核对发版清单"]);
    const first = f.weekly.start("this");
    const second = f.weekly.start("last");
    expect(second).toBe(first);
    expect(f.weekly.status()).toEqual({ state: "running", week: "2026-12-07", startedAt: T0 });
    expect(f.changes()).toBe(1);
    for (let tries = 0; !answer && tries < 200; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    answer!(REPORT);
    expect(await second).toMatchObject({ status: "done", week: "2026-12-07" });
    expect(f.asked).toHaveLength(1);
    expect(f.weekLines()).toBe(1);
    expect(f.changes()).toBe(2);
    // Once it ended, a new start runs again and keeps the last result while it runs.
    const third = f.weekly.start("last");
    expect(f.weekly.status()).toMatchObject({
      state: "running",
      week: "2026-11-30",
      last: { status: "done", week: "2026-12-07" },
    });
    expect(await third).toMatchObject({ status: "empty", week: "2026-11-30" });
  });
});

describe("a week report that fails stores nothing", () => {
  const seeded = (options: Parameters<typeof harness>[0]) => {
    const f = harness(options);
    const item = f.create("0.12 发版");
    f.records([item, "2026-12-08", "核对发版清单"]);
    return f;
  };

  test("no usable model", async () => {
    const f = seeded({ channel: "none" });
    expect(await f.weekly.start("this")).toEqual({
      status: "failed",
      at: T0,
      week: "2026-12-07",
      code: "no-model",
    });
    expect(f.report()).toBeUndefined();
  });

  test("the model chosen for Focus is gone: nothing is asked in its place", async () => {
    // Its source still hands over a model; the report must not ask it.
    const f = seeded({ channel: "unavailable" });
    expect(await f.weekly.start("this")).toEqual({
      status: "failed",
      at: T0,
      week: "2026-12-07",
      code: "model-unavailable",
    });
    expect(f.asked).toEqual([]);
    expect(f.report()).toBeUndefined();
  });

  test("an answer that is not a report", async () => {
    const f = seeded({ answers: ["这周很忙", JSON.stringify({ focuses: [] })] });
    expect(await f.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "invalid-answer",
      by: "external",
    });
    expect(f.report()).toBeUndefined();
    expect(f.traces[0]).toMatchObject({ answers: 1, rejected: [4] });
  });

  test("a model that does not answer in time", async () => {
    let aborted = false;
    const f = seeded({
      patch: {
        timeoutMs: 20,
        models: () => ({
          channel: "external",
          models: [
            ({ signal }) =>
              new Promise<string>((_, reject) =>
                signal.addEventListener("abort", () => {
                  aborted = true;
                  reject(new Error("timed out"));
                }),
              ),
          ],
        }),
      },
    });
    expect(await f.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "timeout",
      by: "external",
    });
    expect(aborted).toBe(true);
    expect(f.report()).toBeUndefined();
  });

  test("a model that fails says why", async () => {
    const f = seeded({ answers: [new Error("spawn codex ENOENT")] });
    const failed = await f.weekly.start("this");
    // Any error has its words kept for the log; only an external question's own reason is named.
    expect(failed).toMatchObject({
      status: "failed",
      code: "provider",
      by: "external",
      detail: "spawn codex ENOENT",
    });
    expect(failed).not.toHaveProperty("external");
    const unreadable = seeded({
      patch: {
        models: () => {
          throw new Error("settings.json is not valid JSON");
        },
      },
    });
    expect(await unreadable.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "provider",
      detail: "settings.json is not valid JSON",
    });
  });

  test("an external question's own reason comes with its failure, for the window to say", async () => {
    const run = (error: Error) => seeded({ answers: [error] }).weekly.start("this");
    expect(
      await run(new ExternalReplyError("not-ready", "the external runtime is not ready")),
    ).toMatchObject({ status: "failed", code: "provider", by: "external", external: "not-ready" });
    expect(await run(new ExternalReplyError("reported", "Codex 未登录"))).toMatchObject({
      code: "provider",
      by: "external",
      external: "reported",
      detail: "Codex 未登录",
    });
  });

  test("a fallback skipped as the same model keeps the error of the one asked", async () => {
    const f = seeded({
      patch: {
        models: () => ({
          channel: "api",
          models: [
            async () => {
              throw new Error("401 invalid api key");
            },
            async () => {
              throw new SameModelSkipped();
            },
          ],
        }),
      },
    });
    expect(await f.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "provider",
      by: "api",
      detail: "401 invalid api key",
    });
  });

  test("the log cannot be read or written", async () => {
    const read = seeded({ failOn: "read" });
    expect(await read.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "storage",
      detail: "Document write was revoked",
    });
    expect(read.asked).toEqual([]);
    const write = seeded({ failOn: "week" });
    expect(await write.weekly.start("this")).toMatchObject({ status: "failed", code: "storage" });
    expect(write.asked).toHaveLength(1);
    expect(write.report()).toBeUndefined();
    // The next try starts over.
    expect(write.weekly.status()).toMatchObject({ state: "idle", last: { code: "storage" } });
  });

  test("a window that cannot be told does not stop the report", async () => {
    const f = seeded({
      patch: {
        changed: () => {
          throw new Error("Window is closing");
        },
      },
    });
    expect(await f.weekly.start("this")).toMatchObject({ status: "done" });
    expect(f.report()).toMatchObject({ week: "2026-12-07" });
  });
});

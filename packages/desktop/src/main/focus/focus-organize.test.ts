import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import {
  FOCUS_ID,
  FOCUS_LIMITS,
  type FocusDaysView,
  type FocusDigestRequest,
  type FocusDigests,
  type FocusEditInput,
  type FocusEditReply,
  type FocusLogCall,
  type FocusOverview,
  type FocusPlan,
  type FocusSegment,
} from "@cjhyy/code-shell-pet/browser";
import { ExternalReplyError } from "../pet/pet-external-reply-model.js";
import { createReplyModels, replyModelChannel } from "../pet/pet-notice-reply-models.js";
import {
  createFocusOrganizer,
  cutBatches,
  focusLeaseOwner,
  ORGANIZE_LEASE_MS,
  ORGANIZE_QUESTION_CHARS,
  ORGANIZE_SEGMENT_CHARS,
  type FocusOrganizeDeps,
  type FocusOrganizeEvent,
} from "./focus-organize.js";

const T0 = Date.UTC(2026, 11, 8, 4);
const OTHER = "eeeeeeee-0000-4000-8000-000000000009";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const permit = () => new Int32Array(new SharedArrayBuffer(4));

function segment(
  session: string,
  day = "2026-12-08",
  patch: Partial<FocusSegment> = {},
): FocusSegment {
  return {
    session,
    source: session.split(":")[0] as FocusSegment["source"],
    day,
    title: `${session} 的标题`,
    prompts: ["帮我看一下"],
    reply: "看完了",
    state: "done",
    partial: false,
    from: T0,
    to: T0 + 60_000,
    ...patch,
  };
}

/** `count` segments on each of `days` consecutive days, oldest first. */
function spread(days: number, count: number): FocusSegment[] {
  return Array.from({ length: days }, (_, d) =>
    Array.from({ length: count }, (_, n) =>
      segment(`claude:d${d}n${n}`, `2026-11-${String(d + 1).padStart(2, "0")}`),
    ),
  ).flat();
}

type Question = {
  items: Array<{ id: string; title: string }>;
  segments: Array<{ ref: string; day: string; title: string; already?: string }>;
};
type Answer = string | Error | ((question: Question) => unknown);

/** An answer for every segment asked about, attached to nothing. */
const answerAll = (question: Question) => ({
  records: question.segments.map((row) => ({
    ref: row.ref,
    item: null,
    text: `做了：${row.title}`,
  })),
  days: [...new Set(question.segments.map((row) => row.day))].map((day) => ({
    day,
    text: `${day} 的小结`,
  })),
});

function harness(
  options: {
    segments?: FocusSegment[];
    left?: number;
    answers?: Answer[];
    channel?: "external" | "api";
    /** Held open until the test lets the session read finish. */
    gate?: Promise<void>;
    /** The storage call that fails. */
    failOn?: FocusLogCall["type"];
    /** The storage call the store runs but whose reply never reaches Main. */
    loseReply?: FocusLogCall["type"];
    patch?: Partial<FocusOrganizeDeps>;
    plan?: (plan: FocusPlan) => FocusPlan;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "focus-organize-"));
  roots.push(root);
  let counter = 0;
  const newId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
  const open = () => new FocusLogStore(root, { now: () => T0, newId });
  const store = open();
  const calls: FocusLogCall[] = [];
  const requests: FocusDigestRequest[] = [];
  const asked: Question[] = [];
  const answers = [...(options.answers ?? [])];
  const traces: FocusOrganizeEvent[] = [];
  let changes = 0;
  const organizer = createFocusOrganizer({
    log: async (call) => {
      calls.push(call);
      if (call.type === options.failOn) throw new Error("Document write was revoked");
      const reply = store.run(call, permit());
      if (call.type === options.loseReply)
        throw new Error("Desktop Host request expired or document changed");
      return (
        call.type === "plan" && options.plan ? options.plan(reply as FocusPlan) : reply
      ) as never;
    },
    digests: async (request) => {
      requests.push(request);
      await options.gate;
      return {
        segments: options.segments ?? [],
        left: options.left ?? 0,
        sources: { claude: { enabled: true }, codex: { enabled: true } },
      };
    },
    models: () => ({
      channel: options.channel ?? "external",
      models: [
        async ({ user }) => {
          const question = JSON.parse(user) as Question;
          asked.push(question);
          const next = answers.length ? answers.shift()! : answerAll;
          if (next instanceof Error) throw next;
          return typeof next === "string" ? next : JSON.stringify(next(question));
        },
      ],
    }),
    changed: () => {
      changes += 1;
    },
    trace: (event) => traces.push(event),
    now: () => T0,
    newId,
    timeoutMs: 1_000,
    ...options.patch,
  });
  const read = <T>(query: Extract<FocusLogCall, { type: "read" }>["query"]) =>
    open().run({ type: "read", query }, permit()) as T;
  return {
    organizer,
    store,
    open,
    calls,
    requests,
    asked,
    traces,
    changes: () => changes,
    kinds: () => calls.map((call) => call.type),
    overview: () => read<FocusOverview>({ view: "overview" }),
    days: () => read<FocusDaysView>({ view: "days" }),
    plan: () => open().run({ type: "plan", now: T0 }, permit()) as FocusPlan,
    /** Whether another app instance would find the lease taken. */
    leased: () =>
      (
        open().run(
          {
            type: "plan",
            now: T0,
            claim: { owner: "ffffffff-0000-4000-8000-00000000000f", ttlMs: 1_000 },
          },
          permit(),
        ) as FocusPlan
      ).busy === true,
  };
}

describe("cutting batches", () => {
  const sizes = (segments: FocusSegment[]) => cutBatches(segments).map((batch) => batch.length);

  test("at most 20 segments; a day that fits a batch is not split", () => {
    expect(sizes([])).toEqual([]);
    expect(sizes(spread(1, 20))).toEqual([20]);
    expect(sizes([...spread(1, 15), ...spread(2, 10).slice(10)])).toEqual([15, 10]);
    expect(sizes(spread(1, 25))).toEqual([20, 5]);
    expect(
      cutBatches(spread(3, 9)).map((batch) => new Set(batch.map((row) => row.day)).size),
    ).toEqual([2, 1]);
  });

  test("at most 7 days, so the largest stored line stays under the line limit", () => {
    expect(sizes(spread(8, 1))).toEqual([7, 1]);
    expect(sizes(spread(15, 1))).toEqual([7, 7, 1]);
  });
});

describe("one organize run", () => {
  test("no new activity asks no model; the run is still stored", async () => {
    const f = harness();
    expect(await f.organizer.start("manual")).toEqual({
      status: "empty",
      at: T0,
      trigger: "manual",
    });
    expect(f.asked).toEqual([]);
    expect(f.kinds()).toEqual(["plan", "run", "release"]);
    expect(f.requests).toEqual([
      { now: T0, since: T0 - 7 * 24 * 60 * 60_000, seen: {}, ignored: [], limit: 60 },
    ]);
    // "Last organized" and what is left move on even when nothing was new.
    expect(f.overview().status).toMatchObject({ lastRunAt: T0, by: "external", left: 0 });
    expect(f.traces).toEqual([{ event: "finished", status: "empty", at: T0, trigger: "manual" }]);
  });

  test("CodeShell sessions pinned to an open Focus go with the read, whatever started them", async () => {
    const f = harness();
    const edit = (input: FocusEditInput) =>
      f.store.run({ type: "edit", edit: input }, permit()) as FocusEditReply;
    const created = (title: string) => {
      const reply = edit({ op: "create", title });
      return reply.status === "saved" ? reply.item!.id : "";
    };
    const release = created("发版");
    const old = created("旧版迁移");
    edit({ op: "move", session: "codeshell:cron-1", item: release });
    edit({ op: "move", session: "claude:cc-1", item: release });
    edit({ op: "move", session: "codeshell:cron-2", item: old });
    expect(edit({ op: "close", item: old, expectedRevision: 1 })).toMatchObject({
      status: "saved",
    });
    await f.organizer.start("manual");
    // An ended Focus takes nothing new, so the run it was pinned for is not read for it.
    expect(f.requests).toEqual([
      expect.objectContaining({ ignored: [], pinned: ["codeshell:cron-1"] }),
    ]);
  });

  test("records, day summaries and marks of a batch are stored as one line", async () => {
    const f = harness({
      segments: [
        segment("claude:s1", "2026-12-07", { to: T0 - 5_000 }),
        segment("claude:s1", "2026-12-08", { to: T0 + 9_000 }),
        segment("codex:s2", "2026-12-08", { to: T0 + 3_000 }),
      ],
    });
    expect(await f.organizer.start("manual")).toEqual({
      status: "done",
      at: T0,
      trigger: "manual",
      sessions: 2,
      records: 3,
      newItems: 0,
      items: 0,
      left: 0,
    });
    expect(f.kinds()).toEqual(["plan", "plan", "run", "release"]);
    expect(f.asked).toHaveLength(1);
    expect(f.plan().seen).toEqual({ "claude:s1": T0 + 9_000, "codex:s2": T0 + 3_000 });
    expect(f.days().days.map((day) => [day.day, day.text, day.records.length])).toEqual([
      ["2026-12-08", "2026-12-08 的小结", 2],
      ["2026-12-07", "2026-12-07 的小结", 1],
    ]);
    expect(f.overview().status).toMatchObject({ trigger: "manual", by: "external", left: 0 });
  });

  test("three batches per run, each stored on its own; the rest waits", async () => {
    const f = harness({ segments: spread(3, 20), left: 10 });
    expect(await f.organizer.start("schedule")).toMatchObject({
      status: "done",
      sessions: 60,
      records: 60,
      left: 10,
    });
    // The claim is renewed, and the plan read again, before every batch: the first one too.
    expect(f.kinds()).toEqual(["plan", "plan", "run", "plan", "run", "plan", "run", "release"]);
    expect(f.asked.map((question) => question.segments.length)).toEqual([20, 20, 20]);
    const runs = f.calls.flatMap((call) => (call.type === "run" ? [call.run] : []));
    expect(runs.map((run) => [run.trigger, run.records.length, run.left])).toEqual([
      ["schedule", 20, 50],
      ["schedule", 20, 30],
      ["schedule", 20, 10],
    ]);

    const many = harness({ segments: spread(22, 1) });
    expect(await many.organizer.start("manual")).toMatchObject({
      status: "done",
      records: 21,
      left: 1,
    });
    expect(many.asked).toHaveLength(3);
  });

  test("a failed batch stores nothing, ends the run and leaves its marks where they were", async () => {
    const f = harness({
      segments: spread(3, 20),
      left: 4,
      answers: [answerAll, new Error("额度用完了\n请稍后再试")],
    });
    expect(await f.organizer.start("manual")).toEqual({
      status: "failed",
      at: T0,
      trigger: "manual",
      code: "provider",
      by: "external",
      detail: "额度用完了 请稍后再试",
      records: 20,
      left: 44,
    });
    // The third batch is never asked: its sessions could otherwise pass the failed one.
    expect(f.asked).toHaveLength(2);
    expect(f.kinds()).toEqual(["plan", "plan", "run", "plan", "release"]);
    expect(Object.keys(f.plan().seen)).toHaveLength(20);
    expect(f.overview().status.left).toBe(44);
  });

  test("an answer in the wrong shape is its own kind of failure", async () => {
    const f = harness({ segments: [segment("claude:s1")], answers: ["好的，我来整理一下"] });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "invalid-answer",
      records: 0,
      left: 1,
    });
    expect(f.kinds()).toEqual(["plan", "plan", "release"]);
    expect(f.plan().seen).toEqual({});
    expect(f.traces).toEqual([
      {
        event: "batch",
        trigger: "manual",
        batch: 1,
        batches: 1,
        segments: 1,
        channel: "external",
        questions: 1,
        answers: 1,
        // Nine characters came back: not empty, just not the required object.
        rejected: [9],
        missing: 0,
        records: 0,
        newItems: 0,
        failure: "invalid-answer",
      },
      {
        event: "finished",
        status: "failed",
        at: T0,
        trigger: "manual",
        code: "invalid-answer",
        by: "external",
        records: 0,
        left: 1,
      },
    ]);
  });

  test("skipped segments are asked about once more; after that a title stands in", async () => {
    const f = harness({
      segments: [
        segment("claude:a"),
        segment("claude:b"),
        segment("claude:c"),
        segment("claude:d", "2026-12-08", { to: T0 + 90_000 }),
      ],
      answers: [
        (question) => ({
          newItems: [{ key: "n1", title: "审批记录" }],
          records: [{ ref: question.segments[0]!.ref, item: "n1", text: "排查了审批记录" }],
          days: [{ day: "2026-12-08", text: "第一次回答的小结" }],
        }),
        (question) => ({
          newItems: [{ key: "n1", title: "审批记录" }],
          records: [{ ref: question.segments[0]!.ref, item: "L1", text: "接着修了" }],
          days: [{ day: "2026-12-08", text: "只看到剩下几段的小结" }],
        }),
      ],
    });
    // An earlier run already wrote a line for claude:d on that day.
    f.store.run(
      {
        type: "run",
        run: {
          trigger: "manual",
          by: "api",
          newItems: [],
          records: [
            {
              session: "claude:d",
              day: "2026-12-08",
              item: null,
              text: "旧的一句",
              title: "claude:d 的标题",
              source: "claude",
              at: T0,
            },
          ],
          days: [],
          seen: [{ session: "claude:d", at: T0 }],
          left: 0,
        },
      },
      permit(),
    );
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "done",
      sessions: 4,
      records: 3,
      newItems: 1,
    });
    expect(f.asked).toHaveLength(2);
    // The second question is only about what was skipped, and offers the Focus just made.
    expect(f.asked[1]!.segments.map((row) => row.title)).toEqual([
      "claude:b 的标题",
      "claude:c 的标题",
      "claude:d 的标题",
    ]);
    expect(f.asked[1]!.items[0]).toEqual({ id: "L1", title: "审批记录" });
    const item = f.overview().items[0]!;
    expect(item).toMatchObject({ title: "审批记录", sessions: 2 });
    const day = f.days().days[0]!;
    expect(day.text).toBe("第一次回答的小结");
    expect(
      Object.fromEntries(day.records.map((record) => [record.session, [record.item, record.text]])),
    ).toEqual({
      "claude:a": [item.id, "排查了审批记录"],
      "claude:b": [item.id, "接着修了"],
      "claude:c": [null, "claude:c 的标题"],
      "claude:d": [null, "旧的一句"],
    });
    expect(f.plan().seen["claude:d"]).toBe(T0);
    expect(f.plan().seen["claude:c"]).toBeUndefined();
    expect(f.overview().status.left).toBe(2);
    expect(f.traces[0]).toMatchObject({
      questions: 2,
      answers: 2,
      rejected: [],
      missing: 2,
      records: 3,
    });
  });

  test("a later answer in the same batch cannot replace a report while its record is deferred", async () => {
    const day = "2026-12-08";
    const f = harness({
      segments: [
        segment("claude:a", "2026-12-07", { from: T0 - 86_400_000, to: T0 - 86_300_000 }),
        segment("claude:a"),
      ],
      answers: [
        (question) => ({
          newItems: [{ key: "later", title: "Later" }],
          records: [{ ref: question.segments[1]!.ref, item: "later", text: "Later" }],
          days: [{ day, text: "Deferred" }],
        }),
        new Error("unanswered"),
      ],
    });
    f.store.run(
      {
        type: "run",
        run: {
          trigger: "manual",
          by: "api",
          newItems: [],
          records: [
            {
              session: "claude:b",
              day,
              item: null,
              text: "Done",
              title: "B",
              source: "claude",
              at: T0,
            },
          ],
          days: [{ day, text: "Original" }],
          seen: [{ session: "claude:b", at: T0 }],
          left: 0,
        },
      },
      permit(),
    );
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", left: 2 });
    expect(f.plan().seen).toEqual({ "claude:b": T0 });
    expect(f.overview().items).toHaveLength(0);
    expect(f.days().days.find((row) => row.day === day)).toMatchObject({
      text: "Original",
      records: [{ session: "claude:b" }],
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", left: 0 });
    expect(f.plan().seen["claude:a"]).toBe(T0 + 60_000);
  });

  test("a missed day blocks later marks for that session across batches, then retries once", async () => {
    const pending = [
      segment("claude:a", "2026-12-07", { from: T0 - 86_400_000, to: T0 - 86_300_000 }),
      segment("claude:a"),
      segment("claude:a", "2026-12-09", { from: T0 + 86_400_000, to: T0 + 86_500_000 }),
      ...spread(1, 19).map((row) => ({ ...row, day: "2026-12-09" })),
    ];
    const f = harness({
      answers: [
        (question) => answerAll({ ...question, segments: question.segments.slice(0, 1) }),
        new Error("no second answer"),
      ],
      patch: {
        digests: async ({ seen }) => ({
          segments: pending.filter((row) => row.to > (seen[row.session] ?? 0)),
          sources: { claude: { enabled: true }, codex: { enabled: false } },
          left: 0,
        }),
      },
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", left: 2 });
    expect(f.plan().seen["claude:a"]).toBe(T0 - 86_300_000);
    expect(f.plan().seen["claude:d0n18"]).toBe(T0 + 60_000);
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", left: 0 });
    expect(f.plan().seen["claude:a"]).toBe(T0 + 86_500_000);
    const count = f.asked.length;
    expect(await f.organizer.start("schedule")).toMatchObject({ status: "empty" });
    expect(f.asked).toHaveLength(count);
    expect(
      f
        .days()
        .days.flatMap((d) => d.records)
        .filter((r) => r.session === "claude:a"),
    ).toHaveLength(3);
  });

  test("the next batch extends the saved daily report without the deferred session", async () => {
    const day = "2026-12-08";
    const f = harness({
      segments: [
        segment("claude:a", "2026-12-07", { from: T0 - 86_400_000, to: T0 - 86_300_000 }),
        ...spread(1, 19).map((row) => ({ ...row, day })),
        segment("claude:a", day),
        segment("claude:b", day),
      ],
      answers: [
        (question) => ({
          ...answerAll({ ...question, segments: question.segments.slice(1) }),
          days: [{ day, text: "First batch" }],
        }),
        new Error("no answer"),
        (question) => ({ ...answerAll(question), days: [{ day, text: "Combined" }] }),
      ],
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", left: 2 });
    expect(f.asked[2]).toMatchObject({
      days: [{ day, text: "First batch" }],
      segments: [{ title: "claude:b 的标题" }],
    });
    expect(f.plan().seen["claude:a"]).toBeUndefined();
    expect(f.days().days.find((row) => row.day === day)).toMatchObject({ text: "Combined" });
  });

  test("the log is told counts for each batch and the result, never a line of text", async () => {
    const f = harness({
      segments: [segment("claude:a"), segment("claude:b")],
      patch: {
        models: () => ({
          channel: "api",
          models: [
            async () => "好的，我来整理一下",
            async ({ user }) => {
              const question = JSON.parse(user) as Question;
              return JSON.stringify({
                records: [{ ref: question.segments[0]!.ref, item: null, text: "做了一点" }],
              });
            },
          ],
        }),
      },
    });
    const result = await f.organizer.start("manual");
    expect(result).toMatchObject({ status: "done", records: 2 });
    expect(f.traces).toEqual([
      {
        event: "batch",
        trigger: "manual",
        batch: 1,
        batches: 1,
        segments: 2,
        channel: "api",
        // Each question: the first model's answer was unusable, the second covered one segment.
        questions: 2,
        answers: 4,
        rejected: [9, 9],
        missing: 0,
        records: 2,
        newItems: 0,
      },
      { event: "finished", ...result },
    ]);
    expect(JSON.stringify(f.traces)).not.toContain("标题");
  });

  test("a log that throws cannot fail a run", async () => {
    const f = harness({
      segments: [segment("claude:s1")],
      patch: {
        trace: () => {
          throw new Error("disk full");
        },
      },
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
    expect(f.organizer.status().state).toBe("idle");
  });

  test("a second trigger joins the run in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = harness({ segments: [segment("claude:s1")], channel: "api", gate });
    expect(f.organizer.status()).toEqual({ state: "idle" });
    const first = f.organizer.start("schedule");
    expect(f.organizer.start("manual")).toBe(first);
    expect(f.organizer.status()).toEqual({
      state: "running",
      trigger: "schedule",
      startedAt: T0,
      batch: 0,
      batches: 0,
    });
    release();
    const result = await first;
    expect(result).toMatchObject({ status: "done", trigger: "schedule", records: 1 });
    expect(f.asked).toHaveLength(1);
    expect(f.organizer.status()).toEqual({ state: "idle", last: result });
    expect(f.overview().status.by).toBe("api");
    // Finished: the next trigger is a new run, and it remembers the last result while it runs.
    const next = f.organizer.start("manual");
    expect(next).not.toBe(first);
    expect(f.organizer.status()).toMatchObject({
      state: "running",
      trigger: "manual",
      last: result,
    });
    await next;
  });

  test("windows are told when a run starts, moves to a batch and ends", async () => {
    const f = harness({ segments: [segment("claude:s1")] });
    await f.organizer.start("manual");
    expect(f.changes()).toBe(3);
  });

  test("an external model that fails is never replaced by an API model", async () => {
    let native = 0;
    const settings = {
      credentials: [{ id: "fixture-key", catalogId: "openai", apiKey: "unused-fixture-key" }],
      modelConnections: [
        {
          id: "main",
          catalogId: "openai",
          tag: "text",
          model: "gpt-4o",
          credentialId: "fixture-key",
        },
      ],
      defaults: { text: "main" },
      sessionDefaults: { model: "codex/gpt-6.1-sol" },
    } as never;
    const options = {
      readSettings: () => settings,
      external: async () => {
        throw new Error("Codex 未登录");
      },
      callNative: async () => {
        native += 1;
        return "{}";
      },
    };
    const f = harness({
      segments: [segment("claude:s1")],
      patch: {
        models: () => ({
          channel: replyModelChannel("/unused", options),
          models: createReplyModels("/unused", options),
        }),
      },
    });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "provider",
      detail: "Codex 未登录",
    });
    expect(native).toBe(0);
    expect(f.plan().seen).toEqual({});
  });

  test("an external question's own reason comes with its failure, for the window to say", async () => {
    const run = (error: Error) =>
      harness({ segments: [segment("claude:s1")], answers: [error] }).organizer.start("manual");
    expect(
      await run(new ExternalReplyError("not-ready", "the external runtime is not ready")),
    ).toMatchObject({ status: "failed", code: "provider", by: "external", external: "not-ready" });
    expect(await run(new ExternalReplyError("reported", "Codex 未登录"))).toMatchObject({
      code: "provider",
      by: "external",
      external: "reported",
      detail: "Codex 未登录",
    });
    // Any other error has no reason a window could name; what it said stays for the log.
    const other = await run(new Error("spawn codex ENOENT"));
    expect(other).toMatchObject({ code: "provider", detail: "spawn codex ENOENT" });
    expect(other).not.toHaveProperty("external");
  });
});

describe("runs that end before any session is read", () => {
  test("another app instance is organizing", async () => {
    const f = harness({ segments: [segment("claude:s1")] });
    f.store.run({ type: "plan", now: T0, claim: { owner: OTHER, ttlMs: 60_000 } }, permit());
    expect(await f.organizer.start("manual")).toMatchObject({ status: "failed", code: "busy" });
    expect(f.requests).toEqual([]);
    expect(f.asked).toEqual([]);
    // The other instance's claim is not ours to release.
    expect(f.kinds()).toEqual(["plan"]);
    expect(f.plan().busy).toBeUndefined();
    expect(
      (
        f.open().run(
          {
            type: "plan",
            now: T0,
            claim: { owner: "ffffffff-0000-4000-8000-00000000000f", ttlMs: 1_000 },
          },
          permit(),
        ) as FocusPlan
      ).busy,
    ).toBe(true);
  });

  test("a scheduled run stops at a full log; a manual one goes on", async () => {
    const full = (plan: FocusPlan) => ({ ...plan, full: true });
    const scheduled = harness({ segments: [segment("claude:s1")], plan: full });
    expect(await scheduled.organizer.start("schedule")).toMatchObject({
      status: "failed",
      code: "full",
    });
    expect(scheduled.requests).toEqual([]);
    expect(scheduled.kinds()).toEqual(["plan", "release"]);
    const manual = harness({ segments: [segment("claude:s1")], plan: full });
    expect(await manual.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
  });

  test("no usable model", async () => {
    const f = harness({
      segments: [segment("claude:s1")],
      patch: { models: () => ({ channel: "none", models: [] }) },
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "failed", code: "no-model" });
    expect(f.requests).toEqual([]);
    expect(f.kinds()).toEqual(["plan", "release"]);
  });

  test("a chosen model that is gone: its own failure, and no other model is asked", async () => {
    const f = harness({
      segments: [segment("claude:s1")],
      patch: { models: () => ({ channel: "unavailable", models: [] }) },
    });
    expect(await f.organizer.start("schedule")).toMatchObject({
      status: "failed",
      code: "model-unavailable",
    });
    expect(f.requests).toEqual([]);
    expect(f.asked).toEqual([]);
    expect(f.kinds()).toEqual(["plan", "release"]);
  });

  test("a storage failure is reported and the claim is still released", async () => {
    const f = harness({ segments: [segment("claude:s1")], left: 2, failOn: "run" });
    expect(await f.organizer.start("manual")).toEqual({
      status: "failed",
      at: T0,
      trigger: "manual",
      code: "storage",
      detail: "Document write was revoked",
      records: 0,
      left: 3,
    });
    expect(f.kinds()).toEqual(["plan", "plan", "run", "release"]);
    expect(f.leased()).toBe(false);
  });

  test("a claim whose reply was lost is still released, by the same owner", async () => {
    // Main stopped waiting after the store had written the lease.
    const f = harness({ segments: [segment("claude:s1")], loseReply: "plan" });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "storage",
      detail: "Desktop Host request expired or document changed",
    });
    expect(f.requests).toEqual([]);
    const [plan, release] = f.calls;
    expect(release).toEqual({
      type: "release",
      owner: (plan as Extract<FocusLogCall, { type: "plan" }>).claim!.owner,
    });
    expect(f.leased()).toBe(false);
  });

  test("a lease its failed release left behind does not keep this app busy", async () => {
    // The Host went away while the run was releasing its claim.
    const f = harness({ segments: [segment("claude:s1")], failOn: "release" });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done" });
    // Another app instance still waits for it to expire ...
    expect(f.leased()).toBe(true);
    // ... but this organizer's next run renews its own lease instead of reporting busy.
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done" });
  });

  test("another instance that took over between batches ends the run; stored batches stay", async () => {
    let plans = 0;
    const f = harness({
      segments: spread(2, 20),
      plan: (plan) => (++plans === 3 ? { ...plan, busy: true } : plan),
    });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "busy",
      records: 20,
      left: 20,
    });
    expect(f.asked).toHaveLength(1);
    expect(f.kinds()).toEqual(["plan", "plan", "run", "plan", "release"]);
  });
});

describe("what one batch can hold", () => {
  const long = (length: number) => "字".repeat(length);
  /** A segment at every excerpt limit. */
  const full = (session: string, day = "2026-12-08") =>
    segment(session, day, {
      title: long(FOCUS_LIMITS.sessionTitle),
      project: long(FOCUS_LIMITS.project),
      prompts: [long(240), long(240), long(240), long(240)],
      reply: long(600),
    });

  test("a segment the log would refuse, or one (session, day) twice, is left out and counted", async () => {
    const f = harness({
      segments: [
        segment("claude:bad..ref"),
        segment("claude:s1", "2026-12-08", { to: T0 + 1_000 }),
        segment("claude:s1", "2026-12-08", { to: T0 + 2_000 }),
        segment("claude:s2", "2026-12-08", { to: T0 + 0.5 }),
        segment("claude:s3"),
      ],
    });
    expect(await f.organizer.start("manual")).toEqual({
      status: "done",
      at: T0,
      trigger: "manual",
      sessions: 2,
      records: 2,
      newItems: 0,
      items: 0,
      left: 0,
      dropped: 3,
    });
    // Only what the log can store reaches the model.
    expect(f.asked[0]!.segments.map((row) => row.title)).toEqual([
      "claude:s1 的标题",
      "claude:s3 的标题",
    ]);
    expect(f.plan().seen).toEqual({ "claude:s1": T0 + 1_000, "claude:s3": T0 + 60_000 });
  });

  test("segments are cut by size too", () => {
    const batches = cutBatches(Array.from({ length: 20 }, (_, n) => full(`claude:h${n}`)));
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toHaveLength(20);
    for (const batch of batches)
      expect(JSON.stringify(batch).length).toBeLessThanOrEqual(ORGANIZE_SEGMENT_CHARS);
  });

  test("one question stays bounded; every Focus is still listed", async () => {
    const items = Array.from({ length: 40 }, (_, n) => ({
      id: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`,
      title: `${n} ${long(FOCUS_LIMITS.title - 3)}`,
      note: long(200),
      recent: [long(FOCUS_LIMITS.record), long(FOCUS_LIMITS.record), long(FOCUS_LIMITS.record)],
    }));
    const f = harness({
      segments: Array.from({ length: 20 }, (_, n) => full(`claude:h${n}`)),
      plan: (plan) => ({ ...plan, items }),
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", records: 20 });
    expect(f.asked.length).toBeGreaterThan(1);
    for (const question of f.asked) {
      expect(JSON.stringify(question).length).toBeLessThanOrEqual(ORGANIZE_QUESTION_CHARS);
      expect(question.items).toHaveLength(40);
    }
  });

  test("the second question may only make what is left of the three new Focuses", async () => {
    const f = harness({
      segments: [
        segment("claude:a"),
        segment("claude:b"),
        segment("claude:c"),
        segment("claude:d"),
      ],
      answers: [
        (question) => ({
          newItems: [
            { key: "n1", title: "一" },
            { key: "n2", title: "二" },
          ],
          records: [
            { ref: question.segments[0]!.ref, item: "n1", text: "做了一" },
            { ref: question.segments[1]!.ref, item: "n2", text: "做了二" },
          ],
        }),
        (question) => ({
          newItems: [
            { key: "n1", title: "三" },
            { key: "n2", title: "四" },
          ],
          records: [
            { ref: question.segments[0]!.ref, item: "n1", text: "做了三" },
            { ref: question.segments[1]!.ref, item: "n2", text: "做了四" },
          ],
        }),
      ],
    });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "done",
      records: 4,
      newItems: 3,
    });
    expect(
      f
        .overview()
        .items.map((item) => item.title)
        .sort(),
    ).toEqual(["一", "三", "二"]);
    expect(f.overview().other.sessions).toBe(1);
  });

  test("a second question that fails still stores the batch, with titles standing in", async () => {
    const f = harness({
      segments: [segment("claude:a"), segment("claude:b")],
      answers: [
        (question) => ({ records: [{ ref: question.segments[0]!.ref, item: null, text: "做了" }] }),
        new Error("额度用完了"),
      ],
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", records: 2 });
    expect(
      f
        .days()
        .days[0]!.records.map((record) => record.text)
        .sort(),
    ).toEqual(["claude:b 的标题", "做了"]);
  });
});

describe("what changes while a run is going", () => {
  test("a line the owner drops while the sessions are read is not handed back", async () => {
    let drop = () => {};
    const f = harness({
      // The model does what the prompt asks: it writes `already` and the new activity together.
      answers: [
        (question) => ({
          records: question.segments.map((row) => ({
            ref: row.ref,
            item: null,
            text: [row.already, "接着做完了"].filter(Boolean).join("；"),
          })),
        }),
      ],
      patch: {
        digests: async () => {
          // The run has read its plan; the owner drops the line now, and the session goes on.
          drop();
          return {
            segments: [segment("claude:s1")],
            left: 0,
            sources: { claude: { enabled: true }, codex: { enabled: true } },
          };
        },
      },
    });
    const earlier = {
      session: "claude:s1",
      day: "2026-12-08",
      item: null,
      text: "主人删掉的那句",
      title: "claude:s1 的标题",
      source: "claude" as const,
      at: T0 - 60_000,
    };
    const run = { trigger: "manual" as const, by: "external" as const, newItems: [] };
    f.store.run(
      { type: "run", run: { ...run, records: [earlier], days: [], seen: [], left: 0 } },
      permit(),
    );
    drop = () => {
      const edit = { op: "drop" as const, session: "claude:s1", day: "2026-12-08" };
      expect(f.store.run({ type: "edit", edit }, permit())).toEqual({ status: "saved" });
    };
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
    expect(f.asked[0]!.segments[0]!.already).toBeUndefined();
    expect(f.days().days.flatMap((day) => day.records.map((row) => row.text))).toEqual([
      "接着做完了",
    ]);
  });

  test("a session ignored after the first batch is left out of the later questions", async () => {
    let plans = 0;
    const f = harness({
      segments: spread(2, 20),
      plan: (plan) => (++plans === 3 ? { ...plan, ignored: ["claude:d1n0"] } : plan),
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done" });
    expect(f.asked).toHaveLength(2);
    expect(JSON.stringify(f.asked[0])).toContain("claude:d0n0");
    expect(JSON.stringify(f.asked[1])).not.toContain("claude:d1n0");
    expect(f.asked[1]!.segments).toHaveLength(19);
    const runs = f.calls.flatMap((call) => (call.type === "run" ? [call.run] : []));
    expect(runs[1]!.seen.some((mark) => mark.session === "claude:d1n0")).toBe(false);
  });

  test("windows that throw when told cannot fail a run", async () => {
    const f = harness({
      segments: [segment("claude:s1")],
      patch: {
        changed: () => {
          throw new Error("window destroyed");
        },
      },
    });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
    expect(f.organizer.status().state).toBe("idle");
  });

  test("a batch that fails to be stored is still counted in the log", async () => {
    const f = harness({ segments: [segment("claude:s1")], failOn: "run" });
    expect(await f.organizer.start("manual")).toMatchObject({ status: "failed", code: "storage" });
    expect(f.traces).toContainEqual(
      expect.objectContaining({
        event: "batch",
        batch: 1,
        batches: 1,
        segments: 1,
        records: 0,
        failure: "storage",
      }),
    );
  });

  test("the claim lasts 15 minutes and the question is given the run's timeout", async () => {
    expect(ORGANIZE_LEASE_MS).toBe(15 * 60_000);
    let aborted = false;
    const f = harness({
      segments: [segment("claude:s1")],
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
    // Only the run's timeout aborts this model; without it the run would never end.
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "timeout",
      by: "external",
    });
    expect(aborted).toBe(true);
    const claim = f.calls.find((call) => call.type === "plan");
    expect(claim).toMatchObject({ claim: { ttlMs: ORGANIZE_LEASE_MS } });
  });
});

describe("API models that fail", () => {
  // One API connection and no separate background model: the auxiliary question and
  // the main one resolve to the same model, so the second is skipped.
  const settings = {
    credentials: [{ id: "fixture-key", catalogId: "openai", apiKey: "unused-fixture-key" }],
    modelConnections: [
      {
        id: "main",
        catalogId: "openai",
        tag: "text",
        model: "gpt-4o",
        credentialId: "fixture-key",
      },
    ],
    defaults: { text: "main" },
  } as never;
  const api = (callNative: (signal: AbortSignal) => Promise<string>) => {
    const options = {
      readSettings: () => settings,
      callNative: (_config: unknown, request: { signal: AbortSignal }) =>
        callNative(request.signal),
    };
    return () => ({
      channel: replyModelChannel("/unused", options),
      models: createReplyModels("/unused", options),
    });
  };

  test("a model that never answers is a timeout, not the skipped fallback", async () => {
    let asked = 0;
    const f = harness({
      segments: [segment("claude:s1")],
      patch: {
        timeoutMs: 20,
        models: api((signal) => {
          asked += 1;
          return new Promise<string>((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("aborted"))),
          );
        }),
      },
    });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "timeout",
      by: "api",
    });
    expect(asked).toBe(1);
  });

  test("a provider error is told in its own words", async () => {
    const f = harness({
      segments: [segment("claude:s1")],
      patch: {
        models: api(async () => {
          throw new Error("401 invalid api key");
        }),
      },
    });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "failed",
      code: "provider",
      by: "api",
      detail: "401 invalid api key",
    });
  });
});

describe("what a run reports", () => {
  const read = (digests: Partial<FocusDigests>) => async (): Promise<FocusDigests> => ({
    segments: [],
    left: 0,
    sources: { claude: { enabled: true }, codex: { enabled: true } },
    ...digests,
  });

  test("sessions that cannot be read are a read failure, and the claim is released", async () => {
    const f = harness({
      patch: {
        digests: async () => {
          throw new Error("history reader stopped");
        },
      },
    });
    expect(await f.organizer.start("manual")).toEqual({
      status: "failed",
      at: T0,
      trigger: "manual",
      code: "read",
      detail: "history reader stopped",
      records: 0,
      left: 0,
    });
    expect(f.kinds()).toEqual(["plan", "release"]);
  });

  test("sources this run could not read, or read only in part, come with the result", async () => {
    const partly = harness({
      patch: {
        digests: read({
          segments: [segment("claude:s1")],
          sources: {
            claude: { enabled: true, truncated: true },
            codex: { enabled: true, error: "EACCES" },
          },
          native: { truncated: true },
        }),
      },
    });
    expect(await partly.organizer.start("manual")).toMatchObject({
      status: "done",
      unread: { failed: ["codex"], truncated: ["codeshell", "claude"] },
    });
    // Before the projects are known the Host reads no CLI session; the owner hears of it.
    const early = harness({
      patch: {
        digests: read({
          sources: {
            claude: { enabled: true, error: "project list not loaded" },
            codex: { enabled: false },
          },
        }),
      },
    });
    expect(await early.organizer.start("manual")).toEqual({
      status: "empty",
      at: T0,
      trigger: "manual",
      unread: { failed: ["claude"] },
    });
    // A source that is off was not left unread; a clean read reports nothing.
    const clean = harness({ segments: [segment("claude:s1")] });
    expect(await clean.organizer.start("manual")).not.toHaveProperty("unread");
  });

  test("a done run says how many Focuses its records went to", async () => {
    const f = harness({
      segments: [segment("claude:a"), segment("claude:b"), segment("claude:c")],
      answers: [
        (question) => ({
          newItems: [
            { key: "n1", title: "一" },
            { key: "n2", title: "二" },
          ],
          records: [
            { ref: question.segments[0]!.ref, item: "n1", text: "做了一" },
            { ref: question.segments[1]!.ref, item: "n1", text: "又做了一" },
            { ref: question.segments[2]!.ref, item: "n2", text: "做了二" },
          ],
        }),
      ],
    });
    expect(await f.organizer.start("manual")).toMatchObject({
      status: "done",
      records: 3,
      newItems: 2,
      items: 2,
    });
  });

  test("a lease owner kept across restarts renews the lease a stopped run left behind", async () => {
    const owner = focusLeaseOwner("/fixture/user-data");
    expect(owner).toMatch(FOCUS_ID);
    expect(focusLeaseOwner("/fixture/user-data")).toBe(owner);
    expect(focusLeaseOwner("/fixture/other")).not.toBe(owner);
    // The app quit while releasing: its lease is still in place.
    const before = harness({
      segments: [segment("claude:s1")],
      failOn: "release",
      patch: { owner },
    });
    expect(await before.organizer.start("manual")).toMatchObject({ status: "done" });
    expect(before.leased()).toBe(true);
    const restart = (patch: Partial<FocusOrganizeDeps>) =>
      createFocusOrganizer({
        log: async (call) => before.open().run(call, permit()) as never,
        digests: read({}),
        models: () => ({ channel: "api", models: [] }),
        changed: () => undefined,
        now: () => T0,
        ...patch,
      });
    // Another app data folder waits it out ...
    expect(await restart({}).start("manual")).toMatchObject({ status: "failed", code: "busy" });
    // ... the same one takes it over at once.
    expect(await restart({ owner }).start("manual")).toMatchObject({ status: "empty" });
    expect(before.leased()).toBe(false);
  });
});

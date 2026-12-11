import { judgeNoticeImportance } from "./pet-notice-importance.js";
import type { PetAttentionEvent, PetPeek } from "./pet-notice-types.js";
import { MimiAttentionTracker } from "../../host/composition/mimi-attention-tracker.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTICE_RESEND_WINDOW_MS, PetNoticeLedger, type NoticeRecord } from "./pet-notice-ledger";
import { PetNoticeMediaStore } from "./pet-notice-media";
import type {
  DesktopPetProjectionEvent,
  DesktopPetProjectionSnapshot,
} from "./pet-state-aggregator";
import {
  PetNoticeRouter,
  ROUTE_MEDIA_RETENTION_MS,
  type NoticeImPayload,
  type NoticeImSendResult,
  type NoticeConversation,
  type NoticeRouterSettings,
  type NoticeSubmission,
  type NoticeTarget,
} from "./pet-notice-router";

class FakeClock {
  now = 0;
  private next = 0;
  private timers = new Map<number, { at: number; run: () => void }>();
  setTimeout = (run: () => void, delay: number) => {
    const id = ++this.next;
    this.timers.set(id, { at: this.now + delay, run });
    return id;
  };
  clearTimeout = (id: number) => this.timers.delete(id);
  pendingAt(): number[] {
    return [...this.timers.values()].map((timer) => timer.at).sort((a, b) => a - b);
  }
  advance(ms: number) {
    this.now += ms;
    let ready = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.now);
    while (ready.length > 0) {
      for (const [id, timer] of ready) {
        this.timers.delete(id);
        timer.run();
      }
      ready = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.now);
    }
  }
}

function snapshot(count = 1): DesktopPetProjectionSnapshot {
  return {
    version: 4,
    generation: 2,
    workerState: "active",
    observedAt: 1,
    sessions: [],
    pending: Array.from({ length: count }, (_, index) => ({
      agentSessionId: `work-${index}`,
      requestId: `req-${index}`,
      workerGeneration: 2,
      kind: "ask_user" as const,
      title: `Question ${index}`,
      createdAt: 0,
      status: "pending" as const,
    })),
  };
}

describe("PetNoticeRouter attention", () => {
  test("waits the full 15s grace and cancels resolved work", () => {
    const clock = new FakeClock();
    let current = snapshot();
    let snapshotReads = 0;
    let sourceListener: ((event: DesktopPetProjectionEvent) => void) | undefined;
    const events: unknown[] = [];
    const policy = new MimiAttentionTracker({
      source: {
        getSnapshot: () => {
          snapshotReads++;
          return current;
        },
        subscribe: (listener) => {
          sourceListener = listener;
          return () => {};
        },
      },
      claim: async (rows) => rows.map((row) => row.key),
      report: (error) => {
        throw error;
      },
      now: () => clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    policy.subscribe((event) => events.push(event));
    policy.start();

    const readsAfterStart = snapshotReads;
    for (let i = 0; i < 1_000; i++)
      sourceListener?.({
        kind: "session-remove",
        sessionId: "work",
        version: i + 5,
        generation: 2,
        observedAt: i,
      });
    expect(snapshotReads).toBe(readsAfterStart);
    clock.advance(14_999);
    expect(policy.getSnapshot().surfaceablePendingCount).toBe(0);
    clock.advance(1);
    expect(policy.getSnapshot().surfaceablePendingCount).toBe(1);

    current = { ...current, pending: [] };
    sourceListener?.({ kind: "reset", version: 5, generation: 2, observedAt: 2 });
    expect(policy.getSnapshot().surfaceablePendingCount).toBe(0);
  });

  test("retires a Bash approval already on screen when the request ends", async () => {
    const clock = new FakeClock();
    let current = snapshot();
    current.pending[0] = {
      ...current.pending[0]!,
      kind: "tool_approval",
      title: "等待批准 Bash",
    };
    const events: PetAttentionEvent[] = [];
    const policy = new MimiAttentionTracker({
      source: { getSnapshot: () => current, subscribe: () => () => {} },
      claim: async (rows) => rows.map((row) => row.key),
      report: (error) => {
        throw error;
      },
      now: () => clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    policy.subscribe((event) => events.push(event));
    policy.start();
    clock.advance(15_000);
    await Promise.resolve();
    clock.advance(2_000);

    const shown = events.find((event) => event.kind === "peek");
    expect(shown?.peek.title).toBe("等待批准 Bash");

    // Another request is already old enough to keep the aggregate count at one.
    current = { ...current, pending: [snapshot(2).pending[1]!] };
    policy.reconcile();

    expect(events.at(-1)).toEqual({ kind: "retire", receiptKeys: shown?.peek.receiptKeys });
    expect(policy.getSnapshot().surfaceablePendingCount).toBe(1);
    policy.stop();
  });

  test("dedupes receipts, suppresses the active target and aggregates a burst", async () => {
    const clock = new FakeClock();
    let current = snapshot(1);
    const marked: string[] = [];
    const peeks: unknown[] = [];
    const policy = new MimiAttentionTracker({
      source: { getSnapshot: () => current, subscribe: () => () => {} },
      claim: async (rows) => {
        const keys = rows.map((row) => row.key).filter((key) => !marked.includes(key));
        marked.push(...keys);
        return keys;
      },
      report: (error) => {
        throw error;
      },
      now: () => clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    policy.subscribe((event) => {
      if (event.kind === "peek") peeks.push(event.peek);
    });
    policy.setActiveSession("work-0");
    policy.start();
    clock.advance(15_000);
    await Promise.resolve();
    clock.advance(2_000);

    expect(policy.getSnapshot().surfaceablePendingCount).toBe(1);
    expect(peeks).toHaveLength(0);
    expect(marked).toHaveLength(1);

    current = snapshot(3);
    policy.setActiveSession(null);
    policy.reconcile();
    await Promise.resolve();
    clock.advance(2_000);
    expect(policy.getSnapshot().surfaceablePendingCount).toBe(3);
    expect(peeks).toHaveLength(1);
    expect(peeks[0]).toMatchObject({ action: { type: "open_pet_pending", count: 2 } });
    expect(marked).toHaveLength(3);
  });
  test("never peeks resolved, acknowledged, or newly focused work while the receipt is committing", async () => {
    const clock = new FakeClock();
    let current = snapshot(4);
    const pendingKeys: string[] = [];
    let finish!: (keys: string[]) => void;
    const peeks: PetPeek[] = [];
    const policy = new MimiAttentionTracker({
      source: { getSnapshot: () => current, subscribe: () => () => {} },
      report: (error) => {
        throw error;
      },
      claim: (rows) => {
        pendingKeys.push(...rows.map((row) => row.key));
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      now: () => clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    policy.subscribe((event) => {
      if (event.kind === "peek") peeks.push(event.peek);
    });
    policy.start();
    clock.advance(15_000);
    expect(pendingKeys).toHaveLength(4);
    current = { ...current, pending: current.pending.slice(1) };
    policy.reconcile();
    policy.markAcknowledged([pendingKeys[1]!]);
    finish(pendingKeys);
    await Promise.resolve();
    policy.setActiveSession("work-2");
    clock.advance(2_000);
    expect(peeks.map((row) => row.receiptKeys)).toEqual([[pendingKeys[3]]]);
    policy.stop();
  });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 12:00 local at UTC+8. */
const NOON = Date.UTC(2026, 10, 9, 4, 0, 0);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pet-notice-router-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function plus8HourKey(ms: number): string {
  return String(Math.floor((ms + 8 * HOUR) / HOUR));
}

interface ImCall {
  channel: string;
  target: NoticeTarget;
  body: string;
  key: string | undefined;
  payload?: NoticeImPayload;
}

interface Harness {
  clock: FakeClock;
  ledger: PetNoticeLedger;
  router: PetNoticeRouter;
  desktop: Array<{ kind: string; body: string }>;
  im: ImCall[];
  logs: Array<{ event: string; data: Record<string, unknown> }>;
  state: {
    present: boolean;
    channels: Record<string, "ready" | "unknown" | "unavailable">;
    lastInbound?: string;
    settings: NoticeRouterSettings;
    imResult: (call: ImCall) => NoticeImSendResult | Promise<NoticeImSendResult>;
    idempotent: Set<string>;
    pending: Set<string>;
  };
}

function harness(
  options: {
    now?: number;
    ledger?: PetNoticeLedger;
    clock?: FakeClock;
    failLedger?: "record" | "claim";
    judgeImportance?: (notice: NoticeSubmission) => Promise<boolean | undefined>;
    media?: PetNoticeMediaStore;
  } = {},
): Harness {
  const clock = options.clock ?? new FakeClock();
  if (!options.clock) clock.now = options.now ?? NOON;
  const ledger =
    options.ledger ??
    new PetNoticeLedger({
      path: join(dir, "notices.json"),
      now: () => clock.now,
      localHourKey: plus8HourKey,
    });
  const desktop: Harness["desktop"] = [];
  const im: ImCall[] = [];
  const logs: Harness["logs"] = [];
  const state: Harness["state"] = {
    present: false,
    channels: { lark: "ready", telegram: "ready" },
    lastInbound: "lark",
    settings: { quietHours: null },
    imResult: () => ({ accepted: true }),
    idempotent: new Set(["lark", "telegram"]),
    pending: new Set(),
  };
  const ledgerPort = options.failLedger
    ? Object.assign(Object.create(ledger) as PetNoticeLedger, {
        [options.failLedger]: () => Promise.reject(new Error("disk full")),
      })
    : ledger;
  const router = new PetNoticeRouter({
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    ledger: ledgerPort,
    judgeImportance: options.judgeImportance,
    presence: { isPresent: () => state.present },
    settings: () => state.settings,
    imChannels: () => state.channels,
    lastInboundChannel: () => state.lastInbound,
    supportsIdempotentSend: (channel) => state.idempotent.has(channel),
    isDecisionStillPending: (sessionId, requestId) =>
      state.pending.has(`${sessionId}/${requestId}`),
    timezoneOffsetMin: () => 480,
    outlets: {
      desktop: (notice, body) => desktop.push({ kind: notice.kind, body }),
      im: async (channel, target, body, key, payload) => {
        const call = { channel, target, body, key, payload };
        im.push(call);
        return state.imResult(call);
      },
    },
    ...(options.media ? { media: options.media } : {}),
    log: (event, data) => logs.push({ event, data }),
  });
  return { clock, ledger, router, desktop, im, logs, state };
}

let seq = 0;
function notice(overrides: Partial<NoticeSubmission> = {}): NoticeSubmission {
  seq += 1;
  return {
    kind: "session.done",
    priority: "P1",
    dedupeKey: `session.done:s${seq}:run-${seq}`,
    sessionId: `s${seq}`,
    ruleIds: ["rule-1"],
    facts: { title: `Task ${seq}`, summary: "all green" },
    attention: "always",
    channel: "auto",
    target: { kind: "owner" },
    ...overrides,
  };
}

function key(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

/** Let real ledger I/O progress until `ready()` holds. */
async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const DM: NoticeConversation = { target: "dm-owner", isDirectMessage: true };

function only<T>(values: T[]): T {
  expect(values).toHaveLength(1);
  return values[0]!;
}

describe("PetNoticeRouter.submit", () => {
  test("two copies share one judgement, leave urgent decisions free and preserve the recorded decision on replay", async () => {
    let release!: (value: boolean) => void;
    let started!: () => void;
    const judging = new Promise<void>((done) => {
      started = done;
    });
    let calls = 0;
    const h = harness({
      judgeImportance: async () => {
        calls++;
        started();
        return new Promise<boolean>((done) => {
          release = done;
        });
      },
    });
    const update = notice({ attention: "important" });
    const first = h.router.submit(update);
    const duplicate = h.router.submit(update);
    await judging;
    const urgent = await h.router.submit(notice({ priority: "P0", attention: "important" }));
    expect(urgent.outlet).toBe("im");
    release(false);
    expect((await Promise.all([first, duplicate])).map((d) => d.reason).sort()).toEqual([
      "duplicate",
      "unimportant",
    ]);
    expect((await h.router.submit(update)).reason).toBe("duplicate");
    expect(calls).toBe(1);
    expect(h.im).toHaveLength(1);
    h.router.dispose();
  });

  test("importance accepts only a boolean and sends bounded facts to the selected model", async () => {
    const input = notice({
      facts: { title: "测试", summary: "x".repeat(2000) },
      target: {
        kind: "route",
        route: {
          kind: "im-gateway",
          channel: "wechat",
          target: "private_target",
          senderId: "private_sender",
        },
      },
    });
    let captured = "";
    expect(
      await judgeNoticeImportance(input, [
        async ({ user }) => {
          captured = user;
          return '{"important":false}';
        },
      ]),
    ).toBe(false);
    expect(JSON.parse(captured).summary.length).toBeLessThanOrEqual(600);
    expect(captured).not.toContain("private_target");
    expect(await judgeNoticeImportance(input, [async () => '{"important":"yes"}'])).toBeUndefined();
    expect(
      await judgeNoticeImportance(input, [async () => '{"important":true,"channel":"other"}']),
    ).toBeUndefined();
  });

  test("present + auto shows only the desktop", async () => {
    const h = harness();
    h.state.present = true;
    const decision = await h.router.submit(notice({ facts: { title: "Build", summary: "ok" } }));
    expect(decision).toMatchObject({ outlet: "desktop", reason: "present-desktop" });
    expect(h.im).toHaveLength(0);
    expect(only(h.desktop).body).toBe("「Build」做完了：ok");
  });

  test("a named IM channel gets IM plus desktop regardless of presence", async () => {
    const h = harness();
    h.state.present = true;
    const decision = await h.router.submit(notice({ channel: "telegram" }));
    expect(decision).toMatchObject({ outlet: "both", im: "telegram" });
    expect(only(h.im).channel).toBe("telegram");
    expect(h.desktop).toHaveLength(1);
  });

  test("away + auto goes to the last inbound channel with the idempotency key", async () => {
    const h = harness();
    h.state.lastInbound = "telegram";
    const decision = await h.router.submit(notice());
    expect(decision).toMatchObject({ outlet: "im", im: "telegram", reason: "away-last-inbound" });
    const call = only(h.im);
    expect(call.channel).toBe("telegram");
    expect(call.target).toEqual({ kind: "owner" });
    expect(h.desktop).toHaveLength(0);
    const file = JSON.parse(await readFile(join(dir, "notices.json"), "utf8")) as {
      records: NoticeRecord[];
    };
    const record = only(file.records);
    expect(record.delivery).toMatchObject({ status: "accepted", channel: "telegram" });
    expect(call.key).toBe(key(record.id));
  });

  test("a non-idempotent channel is sent without a key", async () => {
    const h = harness();
    h.state.idempotent.clear();
    await h.router.submit(notice());
    expect(only(h.im).key).toBeUndefined();
  });

  test("a duplicate dedupe key is dropped", async () => {
    const h = harness();
    await h.router.submit(notice({ dedupeKey: "same" }));
    const second = await h.router.submit(notice({ dedupeKey: "same" }));
    expect(second).toMatchObject({ outlet: "drop", reason: "duplicate" });
    expect(h.im).toHaveLength(1);
  });

  test("an IM failure shows the desktop and queues; the next message resends it, revoking resolved decisions", async () => {
    const h = harness();
    h.state.imResult = () => ({ accepted: false, error: "gateway down" });
    h.state.pending.add("s-open/req-open");
    await h.router.submit(
      notice({
        kind: "session.blocked",
        priority: "P0",
        sessionId: "s-done",
        requestId: "req-done",
        facts: { title: "Old", question: "Ship it?" },
      }),
    );
    await h.router.submit(
      notice({
        kind: "session.blocked",
        priority: "P0",
        sessionId: "s-open",
        requestId: "req-open",
        facts: {
          title: "Deploy",
          question: "Which region?",
          options: [{ label: "us" }, { label: "eu", recommended: true }],
          code: "K7",
        },
      }),
    );
    expect(h.im).toHaveLength(2);
    expect(h.desktop).toHaveLength(2);
    expect(h.ledger.queued().map((record) => record.delivery?.status)).toEqual([
      "queued",
      "queued",
    ]);

    h.state.imResult = () => ({ accepted: true });
    // Another channel's message does not resend it.
    await h.router.resendMissed("telegram", DM);
    expect(h.im).toHaveLength(2);
    await h.router.resendMissed("lark", DM);
    // The resolved one is revoked; the open one goes out again word for word,
    // under the time it was first meant to go out (12:00 at UTC+8).
    expect(h.im).toHaveLength(3);
    expect(h.im[2]!.body).toBe(`补发 · 12:00\n${h.im[1]!.body}`);
    expect(h.im[1]!.body).toContain("「Deploy」需要你决定：Which region?\n1. us\n2. eu（推荐）");
    expect(h.im[2]!.key).toBe(h.im[1]!.key);
    expect(h.ledger.queued()).toEqual([]);
    expect(
      h.ledger
        .changedSince(0)
        .map((record) => record.delivery?.status)
        .sort(),
    ).toEqual(["accepted", "revoked"]);
  });

  test("replay revokes done notices already viewed on the desktop", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    h.state.lastInbound = "lark";
    // Named lark is unavailable → desktop + queued for the owner.
    const decision = await h.router.submit(notice({ channel: "lark" }));
    expect(decision).toMatchObject({ outlet: "desktop", im: "lark", queued: true });
    expect(h.desktop).toHaveLength(1);
    const viewed = new PetNoticeRouter({
      ledger: h.ledger,
      now: () => h.clock.now,
      wasSessionViewedSince: () => true,
      log: () => {},
    });
    await viewed.resendMissed("lark", DM);
    expect(h.ledger.queued()).toEqual([]);
    expect(only(h.ledger.changedSince(0)).delivery).toMatchObject({
      status: "revoked",
      error: "viewed",
    });
  });

  test("an answer the owner asked for waits for them past a day, even once they looked", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    await h.router.submit(notice({ channel: "lark", reply: true, facts: { title: "Asked" } }));
    await h.router.submit(notice({ channel: "lark", facts: { title: "Told" } }));
    expect(h.ledger.queued()).toHaveLength(2);
    h.clock.advance(3 * 24 * HOUR);
    h.state.channels.lark = "ready";
    const viewed = new PetNoticeRouter({
      ledger: h.ledger,
      now: () => h.clock.now,
      wasSessionViewedSince: () => true,
      timezoneOffsetMin: () => 480,
      outlets: {
        desktop: () => {},
        im: async (channel, target, body, key, payload) => {
          h.im.push({ channel, target, body, key, payload });
          return { accepted: true };
        },
      },
      log: () => {},
    });
    await viewed.resendMissed("lark", DM);
    // The plain notice expired after a day; the answer went out, dated.
    expect(only(h.im).body).toMatch(/^补发 · 11月9日 12:00\n/u);
    expect(only(h.im).body).toContain("Asked");
    expect(h.ledger.queued()).toEqual([]);
  });

  test("a goal pause whose goal rule was cancelled is stale for replay and the digest", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    const pause = (overrides: Partial<NoticeSubmission>) =>
      notice({
        kind: "session.blocked",
        priority: "P0",
        ruleIds: ["rule-goal"],
        facts: { title: "Goal", question: "Which?" },
        ...overrides,
      });
    // Queued for the named, unavailable lark; held by digest attention.
    await h.router.submit(pause({ channel: "lark" }));
    await h.router.submit(pause({ attention: "digest" }));
    const ids = [only(h.ledger.queued()).id, only(h.ledger.held()).id];
    const cancelled = new PetNoticeRouter({
      ledger: h.ledger,
      now: () => h.clock.now,
      setTimeout: h.clock.setTimeout,
      clearTimeout: h.clock.clearTimeout,
      isGoalRuleCancelled: (id) => id === "rule-goal",
      outlets: { desktop: () => {}, im: async () => ({ accepted: true }) },
      log: () => {},
    });
    await cancelled.resendMissed("lark", DM);
    h.clock.advance(HOUR);
    await cancelled.flushDigest();
    expect(h.ledger.queued()).toEqual([]);
    expect(h.ledger.held()).toEqual([]);
    expect(ids.map((id) => h.ledger.get(id)?.delivery)).toEqual([
      expect.objectContaining({ status: "revoked", error: "goal-cleared" }),
      expect.objectContaining({ status: "revoked", error: "goal-cleared" }),
    ]);
  });

  test("quiet hours hold P1s, send P0s, and flush one digest at the end", async () => {
    // 23:00 local (UTC+8); quiet 22:00–07:00 ends at 07:00 local the next day.
    const h = harness({ now: Date.UTC(2026, 10, 9, 15, 0, 0) });
    h.state.settings = { quietHours: { start: "22:00", end: "07:00" } };
    const end = Date.UTC(2026, 10, 9, 23, 0, 0);
    const a = await h.router.submit(notice({ facts: { title: "Alpha" } }));
    const b = await h.router.submit(notice({ kind: "session.failed", facts: { title: "Beta" } }));
    expect(a).toMatchObject({ outlet: "digest", reason: "quiet-hours" });
    expect(b).toMatchObject({ outlet: "digest", reason: "quiet-hours" });
    expect(h.ledger.held()).toHaveLength(2);
    expect(h.clock.pendingAt()).toEqual([end]);

    const p0 = await h.router.submit(
      notice({ kind: "session.blocked", priority: "P0", requestId: "r", facts: { title: "Gate" } }),
    );
    expect(p0).toMatchObject({ outlet: "im", im: "lark" });
    expect(h.im).toHaveLength(1);

    // An early manual flush is still inside quiet hours: nothing is sent.
    await h.router.flushDigest();
    expect(h.im).toHaveLength(1);

    h.clock.advance(end - h.clock.now);
    await h.router.flushDigest();
    expect(h.im).toHaveLength(2);
    const digest = h.im[1]!;
    expect(digest.body).toBe("你不在时：\n- 「Alpha」做完了\n- 「Beta」没做完");
    expect(h.ledger.held()).toEqual([]);
    expect(h.clock.pendingAt()).toEqual([]);
    // Flushing again sends nothing more.
    await h.router.flushDigest();
    expect(h.im).toHaveLength(2);
  });

  test("the 13th P0 in one hour goes to the digest", async () => {
    const h = harness();
    for (let index = 0; index < 12; index += 1) {
      const decision = await h.router.submit(notice({ kind: "session.blocked", priority: "P0" }));
      expect(decision.outlet).toBe("im");
    }
    const thirteenth = await h.router.submit(notice({ kind: "session.blocked", priority: "P0" }));
    expect(thirteenth).toMatchObject({ outlet: "digest", reason: "p0-cap" });
    expect(h.im).toHaveLength(12);
    expect(h.ledger.held()).toHaveLength(1);
    // A held decision request is still put in front of the owner right away.
    expect(h.desktop).toHaveLength(1);
  });

  test("a second P1 for the same Session within the merge window is held", async () => {
    const h = harness();
    const first = await h.router.submit(notice({ sessionId: "s-merge" }));
    expect(first.outlet).toBe("im");
    h.clock.advance(5 * MINUTE);
    const second = await h.router.submit(notice({ sessionId: "s-merge" }));
    expect(second).toMatchObject({ outlet: "digest", reason: "merge-window" });
    expect(h.im).toHaveLength(1);
    // Flushed once the merge window has passed since it was held.
    expect(h.clock.pendingAt()).toEqual([h.clock.now + 10 * MINUTE]);
    h.clock.advance(10 * MINUTE);
    await h.router.flushDigest();
    expect(h.im).toHaveLength(2);
    expect(h.im[1]!.body.startsWith("你不在时：")).toBe(true);
    // Outside the window a P1 for that Session goes out again.
    h.clock.advance(11 * MINUTE);
    expect((await h.router.submit(notice({ sessionId: "s-merge" }))).outlet).toBe("im");
  });

  test("a decision prompt does not open the merge window for that Session's result", async () => {
    const h = harness();
    const prompt = await h.router.submit(
      notice({
        kind: "session.blocked",
        priority: "P0",
        sessionId: "s-ask",
        requestId: "req-ask",
        facts: { title: "Deploy", question: "Ship it?" },
      }),
    );
    expect(prompt.outlet).toBe("im");
    h.clock.advance(3 * MINUTE);
    const result = await h.router.submit(
      notice({ sessionId: "s-ask", facts: { title: "Deploy", summary: "shipped" } }),
    );
    expect(result).toMatchObject({ outlet: "im", im: "lark" });
    expect(h.im).toHaveLength(2);
    expect(h.im[1]!.body).toBe("「Deploy」做完了：shipped");
    expect(h.ledger.held()).toEqual([]);
  });

  test("a ledger write failure still puts a P0 on the desktop", async () => {
    const h = harness({ failLedger: "record" });
    const decision = await h.router.submit(
      notice({
        kind: "session.blocked",
        priority: "P0",
        facts: { title: "Gate", question: "Go?" },
      }),
    );
    expect(decision.outlet).toBe("im");
    expect(h.im).toHaveLength(0);
    expect(only(h.desktop).body).toBe("「Gate」需要你决定：Go?");
  });

  test("a route target sends on the route's channel and address", async () => {
    const h = harness();
    h.state.lastInbound = "lark";
    const route = { kind: "im-gateway" as const, channel: "telegram", target: "chat-9" };
    const decision = await h.router.submit(notice({ target: { kind: "route", route } }));
    expect(decision).toMatchObject({ outlet: "im", im: "telegram" });
    expect(only(h.im)).toMatchObject({ channel: "telegram", target: { kind: "route", route } });

    // A named channel on a route target still goes back to the route's channel.
    const named = await h.router.submit(
      notice({ channel: "lark", target: { kind: "route", route } }),
    );
    expect(named).toMatchObject({ outlet: "both", im: "telegram" });
  });
  test("a claim failure after a successful record falls back to the desktop", async () => {
    const h = harness({ failLedger: "claim" });
    const p0 = await h.router.submit(
      notice({ kind: "session.blocked", priority: "P0", facts: { title: "Gate" } }),
    );
    expect(p0.outlet).toBe("im");
    const p1 = await h.router.submit(notice({ facts: { title: "Done" } }));
    expect(p1.outlet).toBe("im");
    expect(h.im).toHaveLength(0);
    expect(h.desktop.map((entry) => entry.body)).toEqual(["「Gate」需要你决定", "「Done」做完了"]);
    expect(h.logs.filter((log) => log.event === "pet.notice.claim_failed")).toHaveLength(2);
  });

  test("a P1 lost to a ledger failure is logged", async () => {
    const h = harness({ failLedger: "record" });
    h.state.settings = { quietHours: { start: "00:00", end: "23:59" } };
    const decision = await h.router.submit(notice());
    expect(decision.outlet).toBe("digest");
    expect(h.desktop).toHaveLength(0);
    expect(h.logs.some((log) => log.event === "pet.notice.lost")).toBe(true);
  });

  test("a hanging send on an idempotent channel times out, shows the desktop and queues", async () => {
    const h = harness();
    h.state.imResult = () => new Promise<NoticeImSendResult>(() => {});
    const pending = h.router.submit(notice({ facts: { title: "Slow" } }));
    await until(() => h.im.length === 1);
    expect(h.desktop).toHaveLength(0);
    h.clock.advance(30_000);
    expect(await pending).toMatchObject({ outlet: "im", im: "lark" });
    expect(only(h.desktop).body).toBe("「Slow」做完了");
    expect(only(h.ledger.queued()).delivery).toMatchObject({ status: "queued", error: "timeout" });
  });

  test("a hanging send on a non-idempotent channel becomes unknown with a note", async () => {
    const h = harness();
    h.state.idempotent.clear();
    h.state.imResult = () => new Promise<NoticeImSendResult>(() => {});
    const pending = h.router.submit(notice({ facts: { title: "Slow" } }));
    await until(() => h.im.length === 1);
    h.clock.advance(30_000);
    expect((await pending).outlet).toBe("im");
    expect(only(h.desktop).body).toBe("可能已发送：「Slow」做完了");
    expect(h.ledger.queued()).toEqual([]);
    const file = JSON.parse(await readFile(join(dir, "notices.json"), "utf8")) as {
      records: NoticeRecord[];
    };
    expect(only(file.records).delivery).toMatchObject({ status: "unknown", error: "timeout" });
  });

  test("queued notices go out again oldest first, dated when they are from another day", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    await h.router.submit(notice({ facts: { title: "First" }, channel: "lark" }));
    h.clock.advance(2 * HOUR);
    await h.router.submit(notice({ facts: { title: "Second" }, channel: "lark" }));
    // 09:00 the next morning (UTC+8), within a day of both.
    h.clock.advance(19 * HOUR);
    h.state.channels.lark = "ready";
    await h.router.resendMissed("lark", DM);
    expect(h.im.map((call) => call.body.split("\n")[0])).toEqual([
      "补发 · 11月9日 12:00",
      "补发 · 11月9日 14:00",
    ]);
    expect(h.im[0]!.body).toContain("First");
    expect(h.im[1]!.body).toContain("Second");
    expect(h.ledger.queued()).toEqual([]);
    // Nothing is left for the next message.
    await h.router.resendMissed("lark", DM);
    expect(h.im).toHaveLength(2);
  });

  test("merging a named-channel notice spares only the IM", async () => {
    const h = harness();
    h.state.present = true;
    await h.router.submit(notice({ sessionId: "s-named", channel: "telegram" }));
    h.clock.advance(MINUTE);
    const merged = await h.router.submit(notice({ sessionId: "s-named", channel: "telegram" }));
    expect(merged).toMatchObject({ outlet: "digest", reason: "merge-window" });
    expect(h.im).toHaveLength(1);
    expect(h.desktop).toHaveLength(2);
  });

  test("route notices go to the gateway outbox, even while the channel is down", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    h.state.idempotent.clear();
    const routeA = {
      kind: "im-gateway" as const,
      channel: "lark",
      target: "chat-A",
      senderId: "u1",
    };
    const decision = await h.router.submit(
      notice({ facts: { title: "A" }, target: { kind: "route", route: routeA } }),
    );
    expect(decision).toMatchObject({ outlet: "im", im: "lark" });
    // The claim key always rides a route publish (the outbox keys its progress by it).
    expect(h.im).toEqual([
      expect.objectContaining({
        channel: "lark",
        target: { kind: "route", route: routeA },
        key: expect.stringMatching(/^[0-9a-f]{24}$/u),
        // A route reply is retried by the outbox for a day at most.
        payload: { kind: "session.done", expiresAt: expect.any(Number) },
      }),
    ]);
    await h.router.submit(notice({ facts: { title: "Owner" }, channel: "lark" }));
    expect(h.ledger.queued()).toHaveLength(1);
    h.state.channels.lark = "ready";
    // A message in the group is not the owner's private chat: the owner notice keeps waiting.
    await h.router.resendMissed("lark", { target: "chat-A", senderId: "u1" });
    expect(h.im).toHaveLength(1);
    await h.router.resendMissed("lark", DM);
    expect(h.im).toHaveLength(2);
    expect(h.im[1]!.body).toContain("Owner");
    expect(h.ledger.queued()).toEqual([]);
  });

  test("a failed route publish is shown on the desktop and not queued for replay", async () => {
    const h = harness();
    h.state.imResult = () => ({ accepted: false, error: "outbox unavailable" });
    const route = { kind: "im-gateway" as const, channel: "lark", target: "chat-A" };
    await h.router.submit(notice({ target: { kind: "route", route } }));
    expect(h.ledger.queued()).toEqual([]);
    expect(h.desktop).toHaveLength(1);
  });

  test("reply notices skip quiet hours, the hourly cap and the merge window", async () => {
    // 23:30 local (UTC+8).
    const h = harness({ now: Date.UTC(2026, 10, 9, 15, 30, 0) });
    h.state.settings = { quietHours: { start: "23:00", end: "08:30" }, maxPerHour: 1 };
    const route = { kind: "im-gateway" as const, channel: "lark", target: "chat-A" };
    const reply = (title: string) =>
      notice({
        sessionId: "s-same",
        reply: true,
        channel: "lark",
        facts: { title },
        target: { kind: "route", route },
      });
    expect(await h.router.submit(reply("one"))).toMatchObject({ outlet: "both", im: "lark" });
    h.clock.advance(5 * MINUTE);
    expect(await h.router.submit(reply("two"))).toMatchObject({ outlet: "both", im: "lark" });
    expect(h.im).toHaveLength(2);
    // An ordinary P1 at the same moment is still held.
    expect(await h.router.submit(notice({ channel: "lark" }))).toMatchObject({
      outlet: "digest",
      reason: "quiet-hours",
    });
  });

  test("media notices are never digested and carry their media to the outlet", async () => {
    const h = harness({ now: Date.UTC(2026, 10, 9, 15, 30, 0) });
    h.state.settings = { quietHours: { start: "23:00", end: "08:30" } };
    const media = {
      attachments: [
        {
          kind: "image" as const,
          name: "a.png",
          mimeType: "image/png",
          size: 10,
          path: "/x/a.png",
        },
      ],
    };
    expect(await h.router.submit(notice({ channel: "lark", media }))).toMatchObject({
      outlet: "both",
    });
    expect(h.im[0]!.payload).toEqual({
      kind: "session.done",
      media,
      expiresAt: expect.any(Number),
    });
    expect(await h.router.submit(notice({ channel: "lark", attention: "digest", media }))).toEqual({
      outlet: "desktop",
      reason: "media-not-digested",
    });
  });

  test("a queued owner notice with media goes out again with its media", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    const media = { button: { text: "打开", url: "https://example.com/r" } };
    await h.router.submit(notice({ channel: "lark", media, facts: { title: "M" } }));
    expect(h.im).toEqual([]);
    h.state.channels.lark = "ready";
    await h.router.resendMissed("lark", DM);
    expect(h.im).toHaveLength(1);
    expect(h.im[0]!.payload).toEqual({
      kind: "session.done",
      media,
      expiresAt: expect.any(Number),
    });
    expect(h.ledger.queued()).toEqual([]);
  });

  test("a resend in flight is not sent again by a second message", async () => {
    const h = harness();
    h.state.channels.lark = "unavailable";
    const media = { button: { text: "打开", url: "https://example.com/r" } };
    await h.router.submit(notice({ channel: "lark", media, facts: { title: "M" } }));
    h.state.channels.lark = "ready";
    let release!: (result: NoticeImSendResult) => void;
    h.state.imResult = () =>
      new Promise<NoticeImSendResult>((resolve) => {
        release = resolve;
      });
    const first = h.router.resendMissed("lark", DM);
    await until(() => h.im.length === 1);
    await h.router.resendMissed("lark", DM);
    expect(h.im).toHaveLength(1);
    release({ accepted: true });
    await first;
    expect(h.ledger.queued()).toEqual([]);
  });

  test("route-target held notices get their own digest on that route, in arrival order", async () => {
    const h = harness({ now: Date.UTC(2026, 10, 9, 15, 0, 0) });
    h.state.settings = { quietHours: { start: "22:00", end: "07:00" } };
    const route = { kind: "im-gateway" as const, channel: "telegram", target: "chat-9" };
    const routed = { kind: "route" as const, route };
    await h.router.submit(notice({ facts: { title: "R1" }, target: routed }));
    await h.router.submit(notice({ facts: { title: "Owner" } }));
    await h.router.submit(notice({ facts: { title: "R2" }, target: routed }));
    await h.router.submit(
      notice({ kind: "session.failed", facts: { title: "R3" }, target: routed }),
    );
    h.clock.advance(Date.UTC(2026, 10, 9, 23, 0, 0) - h.clock.now);
    await h.router.flushDigest();
    expect(h.im).toHaveLength(2);
    const [toRoute, toOwner] = [
      h.im.find((call) => call.channel === "telegram")!,
      h.im.find((call) => call.channel === "lark")!,
    ];
    expect(toRoute.target).toEqual(routed);
    expect(toRoute.body).toBe("你不在时：\n- 「R1」做完了\n- 「R2」做完了\n- 「R3」没做完");
    expect(toOwner).toMatchObject({
      target: { kind: "owner" },
      body: "你不在时：\n- 「Owner」做完了",
    });
    expect(h.ledger.held()).toEqual([]);
  });

  test("a held notice's digest keeps the channel it asked for", async () => {
    // 23:30 local (UTC+8), inside the default-style 23:00–08:30 quiet hours.
    const h = harness({ now: Date.UTC(2026, 10, 9, 15, 30, 0) });
    h.state.settings = { quietHours: { start: "23:00", end: "08:30" } };
    await h.router.submit(notice({ channel: "telegram", facts: { title: "Named" } }));
    await h.router.submit(notice({ channel: "desktop", facts: { title: "Local" } }));
    await h.router.submit(notice({ facts: { title: "Auto" } }));
    expect(h.ledger.held()).toHaveLength(3);
    // 08:30 local: the owner is back at the computer.
    h.state.present = true;
    h.clock.advance(Date.UTC(2026, 10, 10, 0, 30, 0) - h.clock.now);
    await h.router.flushDigest();
    // The named IM still gets its digest (plus the desktop record); the rest stay local.
    expect(only(h.im)).toMatchObject({
      channel: "telegram",
      body: "你不在时：\n- 「Named」做完了",
    });
    expect(h.desktop.map((entry) => entry.body).sort()).toEqual([
      "你不在时：\n- 「Auto」做完了",
      "你不在时：\n- 「Local」做完了",
      "你不在时：\n- 「Named」做完了",
    ]);
    expect(h.ledger.held()).toEqual([]);
  });

  test("after dispose submissions drop and in-flight sends settle without the desktop", async () => {
    const h = harness();
    const send = deferred<NoticeImSendResult>();
    h.state.imResult = () => send.promise;
    const pending = h.router.submit(notice());
    await until(() => h.im.length === 1);
    h.router.dispose();
    send.resolve({ accepted: false, error: "gateway down" });
    expect((await pending).outlet).toBe("im");
    expect(h.desktop).toHaveLength(0);
    expect(only(h.ledger.queued()).delivery?.status).toBe("queued");
    expect(await h.router.submit(notice())).toEqual({ outlet: "drop", reason: "disposed" });
    expect(h.im).toHaveLength(1);
  });
});

describe("PetNoticeRouter.recover", () => {
  async function crashedClaim(
    channel: string,
  ): Promise<{ clock: FakeClock; record: NoticeRecord }> {
    const clock = new FakeClock();
    clock.now = NOON;
    const first = new PetNoticeLedger({
      path: join(dir, "notices.json"),
      now: () => clock.now,
      localHourKey: plus8HourKey,
    });
    const record = await first.record({
      kind: "session.done",
      priority: "P1",
      dedupeKey: "done:crash",
      sessionId: "s-crash",
      ruleIds: [],
      facts: { title: "Crash", target: { kind: "owner" } },
      body: "「Crash」做完了",
      decision: { outlet: "im", im: channel, reason: "away-last-inbound" },
    });
    await first.claim(record.id, channel, "「Crash」做完了");
    return { clock, record };
  }

  function reopened(clock: FakeClock): PetNoticeLedger {
    return new PetNoticeLedger({
      path: join(dir, "notices.json"),
      now: () => clock.now,
      localHourKey: plus8HourKey,
    });
  }

  test("a young claim on an idempotent channel is resent once with the same key", async () => {
    const { clock, record } = await crashedClaim("lark");
    clock.advance(5 * MINUTE);
    const ledger = reopened(clock);
    const claim = ledger.claim.bind(ledger);
    const claims: Array<{ manualRetry?: boolean } | undefined> = [];
    ledger.claim = (id, channel, body, options) => {
      claims.push(options);
      return claim(id, channel, body, options);
    };
    const h = harness({ clock, ledger });
    await h.router.recover();
    const call = only(h.im);
    expect(call).toMatchObject({ channel: "lark", body: "「Crash」做完了", key: key(record.id) });
    expect(claims).toEqual([undefined]);
    expect(h.desktop).toHaveLength(0);
    expect(ledger.get(record.id)?.delivery).toMatchObject({ status: "accepted", attempts: 2 });
  });

  test("a young claim on a non-idempotent channel becomes unknown with a desktop note", async () => {
    const { clock, record } = await crashedClaim("wechat");
    clock.advance(5 * MINUTE);
    const ledger = reopened(clock);
    const h = harness({ clock, ledger });
    await h.router.recover();
    expect(h.im).toHaveLength(0);
    expect(only(h.desktop).body).toBe("可能已发送：「Crash」做完了");
    expect(ledger.get(record.id)?.delivery?.status).toBe("unknown");
  });

  test("recovery re-arms the digest for notices held before the restart", async () => {
    const h = harness({ now: Date.UTC(2026, 10, 9, 15, 0, 0) });
    h.state.settings = { quietHours: { start: "22:00", end: "07:00" } };
    await h.router.submit(notice());
    h.router.dispose();
    expect(h.clock.pendingAt()).toEqual([]);
    const next = harness({ clock: h.clock, ledger: reopened(h.clock) });
    next.state.settings = h.state.settings;
    await next.router.recover();
    expect(next.clock.pendingAt()).toEqual([Date.UTC(2026, 10, 9, 23, 0, 0)]);
    next.router.dispose();
  });

  test("recovery concurrent with an in-flight submit never sends twice", async () => {
    const { clock, record } = await crashedClaim("lark");
    clock.advance(5 * MINUTE);
    const ledger = reopened(clock);
    const h = harness({ clock, ledger });
    const send = deferred<NoticeImSendResult>();
    h.state.imResult = (call) =>
      call.body === "「Crash」做完了" ? { accepted: true } : send.promise;
    const pending = h.router.submit(notice({ facts: { title: "Live" } }));
    await until(() => h.im.length === 1);
    const recovering = h.router.recover();
    expect(h.router.recover()).toBe(recovering);
    await until(() => h.im.length === 2);
    send.resolve({ accepted: true });
    await Promise.all([pending, recovering]);
    await h.router.recover();
    expect(h.im.map((call) => call.body)).toEqual(["「Live」做完了", "「Crash」做完了"]);
    expect(ledger.get(record.id)?.delivery?.status).toBe("accepted");
    expect(h.logs.filter((log) => log.event === "pet.notice.settle_failed")).toEqual([]);
    expect(ledger.queued()).toEqual([]);
  });

  test("recovery skips a claim that settled while earlier records were recovered", async () => {
    const { clock, record } = await crashedClaim("lark");
    clock.advance(5 * MINUTE);
    const ledger = reopened(clock);
    const h = harness({ clock, ledger });
    const live = deferred<NoticeImSendResult>();
    const crash = deferred<NoticeImSendResult>();
    h.state.imResult = (call) => (call.body === "「Crash」做完了" ? crash.promise : live.promise);
    const pending = h.router.submit(notice({ facts: { title: "Live" } }));
    await until(() => h.im.length === 1);
    // Recovery snapshots both claims; the crashed one (older) is resent first and hangs.
    const recovering = h.router.recover();
    await until(() => h.im.length === 2);
    // Meanwhile the live send settles and leaves the in-flight set.
    live.resolve({ accepted: true });
    await pending;
    crash.resolve({ accepted: true });
    await recovering;
    expect(h.im.map((call) => call.body)).toEqual(["「Live」做完了", "「Crash」做完了"]);
    expect(h.desktop).toEqual([]);
    expect(ledger.get(record.id)?.delivery?.status).toBe("accepted");
    expect(
      h.logs.filter((log) =>
        ["pet.notice.resend_failed", "pet.notice.settle_failed"].includes(log.event),
      ),
    ).toEqual([]);
  });
});

describe("PetNoticeRouter frozen media", () => {
  const root = () => join(dir, "notice-media");
  const folders = async () => (await readdir(root()).catch(() => [] as string[])).sort();
  const button = { text: "打开", url: "https://example.com/r" };

  async function report(content = "v1"): Promise<NoticeSubmission["media"]> {
    const path = join(dir, "report.txt");
    await writeFile(path, content);
    return {
      attachments: [{ kind: "file", name: "report.txt", mimeType: "text/plain", size: 2, path }],
      button,
    };
  }

  function mediaHarness(options: Parameters<typeof harness>[0] = {}) {
    const logs: string[] = [];
    const media = new PetNoticeMediaStore({ root: root(), log: (event) => logs.push(event) });
    return { ...harness({ ...options, media }), mediaLogs: logs };
  }

  test("a resend sends the bytes frozen at submit, then the copy is deleted", async () => {
    const h = mediaHarness();
    h.state.channels.lark = "unavailable";
    await h.router.submit(notice({ channel: "lark", media: await report("v1") }));
    const [record] = h.ledger.queued();
    expect(await folders()).toEqual([record!.id]);
    await writeFile(join(dir, "report.txt"), "v2 changed after the notice");
    h.state.channels.lark = "ready";
    let sent: string | undefined;
    h.state.imResult = async (call) => {
      sent = await readFile(call.payload!.media!.attachments![0]!.path, "utf8");
      return { accepted: true };
    };
    await h.router.resendMissed("lark", DM);
    const file = h.im[0]!.payload!.media!.attachments![0]!;
    expect(file).toMatchObject({
      path: join(root(), record!.id, "0.txt"),
      size: 2,
      sha256: createHash("sha256").update("v1").digest("hex"),
    });
    expect(sent).toBe("v1");
    expect(h.ledger.get(record!.id)?.delivery?.status).toBe("accepted");
    expect(await folders()).toEqual([]);
  });

  test("a revoked or expired notice loses its copy", async () => {
    const h = mediaHarness();
    h.state.channels.lark = "unavailable";
    h.state.pending.add("s-q/req-1");
    await h.router.submit(
      notice({ channel: "lark", sessionId: "s-q", requestId: "req-1", media: await report() }),
    );
    await h.router.submit(notice({ channel: "lark", media: await report() }));
    expect(await folders()).toHaveLength(2);
    await h.router.revokeDecision("s-q", "req-1");
    expect(await folders()).toHaveLength(1);
    h.clock.advance(25 * HOUR);
    await h.router.resendMissed("lark", DM);
    expect(await folders()).toEqual([]);
  });

  test("a notice the desktop shows (no IM) keeps no copy", async () => {
    const h = mediaHarness();
    h.state.present = true;
    expect(await h.router.submit(notice({ media: await report() }))).toMatchObject({
      outlet: "desktop",
    });
    expect(await folders()).toEqual([]);
  });

  test("a route notice keeps its copy for the gateway outbox until retention ends", async () => {
    const h = mediaHarness();
    const route = { kind: "im-gateway" as const, channel: "telegram", target: "chat-9" };
    await h.router.submit(
      notice({ target: { kind: "route", route }, reply: true, media: await report() }),
    );
    expect(h.im).toHaveLength(1);
    const kept = await folders();
    expect(kept).toHaveLength(1);
    expect(h.ledger.get(kept[0]!)?.delivery?.status).toBe("accepted");
    // A restart inside the window keeps it; one after the window sweeps it.
    await mediaHarness({ clock: h.clock, ledger: h.ledger }).router.recover();
    expect(await folders()).toEqual(kept);
    h.clock.advance(ROUTE_MEDIA_RETENTION_MS);
    await mediaHarness({ clock: h.clock, ledger: h.ledger }).router.recover();
    expect(await folders()).toEqual([]);
  });

  test("a file that cannot be copied sends the text (and button) only", async () => {
    const h = mediaHarness();
    const media = await report();
    await rm(media!.attachments![0]!.path);
    expect(await h.router.submit(notice({ channel: "lark", media }))).toMatchObject({
      outlet: "both",
      im: "lark",
    });
    expect(h.im[0]!.payload).toEqual({
      kind: "session.done",
      media: { button },
      expiresAt: expect.any(Number),
    });
    expect(h.mediaLogs).toEqual(["pet.notice.media_freeze_failed"]);
    expect(await folders()).toEqual([]);
  });

  test("startup drops folders of unknown claims and of records that are gone", async () => {
    const h = mediaHarness();
    h.state.imResult = () => new Promise<NoticeImSendResult>(() => undefined);
    void h.router.submit(notice({ channel: "lark", media: await report() }));
    await waitUntil(async () => h.im.length === 1);
    const [claimed] = await folders();
    // An orphan from a record the ledger evicted long ago.
    const orphan = "notice-00000000-0000-4000-8000-000000000000";
    await mkdir(join(root(), orphan), { recursive: true });
    h.router.dispose();
    h.clock.advance(NOTICE_RESEND_WINDOW_MS);
    const next = mediaHarness({ clock: h.clock, ledger: reopen(h.clock) });
    next.state.idempotent.delete("lark");
    await next.router.recover();
    expect(next.ledger.get(claimed!)?.delivery?.status).toBe("unknown");
    expect(await folders()).toEqual([]);
  });

  function reopen(clock: FakeClock): PetNoticeLedger {
    return new PetNoticeLedger({
      path: join(dir, "notices.json"),
      now: () => clock.now,
      localHourKey: plus8HourKey,
    });
  }
});

async function waitUntil(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

describe("decision prompt records", () => {
  const prompt = (overrides: Partial<NoticeSubmission> = {}) =>
    notice({
      kind: "session.blocked",
      priority: "P0",
      dedupeKey: "s-q:req-1",
      sessionId: "s-q",
      requestId: "req-1",
      prompt: { code: "0123456789AB", deadline: NOON + 10 * MINUTE },
      ...overrides,
    });

  test("the first prompt's record carries the lifecycle; its escalation is a copy", async () => {
    const h = harness();
    h.state.present = true;
    expect(await h.router.submit(prompt())).toMatchObject({ reason: "present-desktop" });
    expect(await h.router.decisionRecord("0123456789AB")).toMatchObject({
      sessionId: "s-q",
      requestId: "req-1",
      target: { kind: "owner" },
      decision: { reason: "present-desktop" },
      prompt: { phase: "desktop", deadline: NOON + 10 * MINUTE },
      copies: [{}],
    });
    h.state.present = false;
    // The escalation copy carries no prompt of its own.
    await h.router.submit(prompt({ dedupeKey: "s-q:req-1:away", prompt: undefined }));
    expect(await h.router.decisionRecords()).toHaveLength(1);
    expect((await h.router.decisionRecord("0123456789AB"))?.copies).toEqual([
      {},
      { status: "accepted", channel: "lark" },
    ]);
    const updated = await h.router.updateDecision("0123456789AB", {
      phase: "im",
      channel: "lark",
      imAt: h.clock.now,
    });
    expect(updated?.prompt).toMatchObject({ phase: "im", channel: "lark" });
    // A step backwards is refused (logged), never thrown at the caller.
    expect(await h.router.updateDecision("0123456789AB", { phase: "desktop" })).toBeUndefined();
    expect(await h.router.updateDecision("FFFFFFFFFFFF", { phase: "answered" })).toBeUndefined();
    expect(h.logs.map((entry) => entry.event)).toContain("pet.notice.prompt_update_failed");
  });

  test("adoption gives an older record its prompt, but never relabels another code", async () => {
    const h = harness();
    // An older build's first prompt: no lifecycle.
    await h.router.submit(prompt({ prompt: undefined }));
    const adopted = await h.router.adoptDecision("s-q", "req-1", "s-q:req-1", {
      code: "0123456789AB",
    });
    expect(adopted?.prompt).toMatchObject({ code: "0123456789AB", phase: "desktop" });
    // The same request under a new code (a new connection) is not adopted.
    expect(
      await h.router.adoptDecision("s-q", "req-1", "s-q:req-1", { code: "BA9876543210" }),
    ).toBeUndefined();
    expect(await h.router.decisionRecord("0123456789AB")).toBeDefined();
  });

  test("a notice without a request id never carries a prompt", async () => {
    const h = harness();
    await h.router.submit(prompt({ requestId: undefined }));
    expect(await h.router.decisionRecords()).toEqual([]);
  });
});

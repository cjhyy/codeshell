import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { GatewayControlEventInput } from "../im-gateway-control-server.js";
import { NOTICE_RESEND_WINDOW_MS } from "./pet-notice-ledger.js";
import type { NoticeSubmission } from "./pet-notice-router.js";
import type { NoticeOutboxState } from "./pet-notice-types.js";
import {
  NOW,
  OWNER_DM,
  SID,
  cleanupNoticeEnv,
  decisionRelay,
  env,
  harness,
  resetNoticeEnv,
  settle,
  upsertArgs,
  type Harness,
} from "./test-utils/notice-wiring-harness.js";

let current: Harness | undefined;

beforeEach(resetNoticeEnv);

afterEach(async () => {
  await cleanupNoticeEnv(current);
  current = undefined;
});

function done(extra: Partial<NoticeSubmission> = {}): NoticeSubmission {
  return {
    kind: "session.done",
    priority: "P1",
    dedupeKey: `done:${env.clock}`,
    sessionId: SID,
    ruleIds: [],
    facts: { title: "修登录" },
    attention: "always",
    channel: "wechat",
    target: { kind: "owner" },
    ...extra,
  };
}

const status = (h: Harness, dedupeKey: string) =>
  h.wiring.ledger.byDedupeKey(dedupeKey)?.delivery?.status;

describe("owner notices through the gateway outbox", () => {
  test("an owner notice is enqueued, not queued, while the outbox retries it", async () => {
    current = harness();
    current.outbox.hold = true;
    await current.wiring.router.submit(done({ dedupeKey: "done:a", channel: "auto" }));
    const [event] = current.outbox.events;
    // Addressed like a route event: the owner's raw destination, with a budget.
    expect(event).toMatchObject({
      type: "pet.task.completed",
      target: { channel: "wechat", target: "owner-dm" },
      maxAttempts: 5,
      // A refusal only the owner can lift settles at once instead of retrying.
      waitsForOwner: true,
    });
    expect(status(current, "done:a")).toBe("enqueued");
    // The router's queue is only for an unavailable channel; the outbox owns the retry.
    expect(current.wiring.ledger.queued()).toEqual([]);
    await current.wiring.resendMissed(OWNER_DM);
    expect(current.outbox.events).toHaveLength(1);
    // The send is a row of Mimi's chat from the moment it is written.
    const id = (await current.wiring.ledger.byDedupeKey("done:a"))!.id;
    expect(current.chat.get(`notice:${id}`)).toEqual({
      text: "「修登录」做完了",
      delivery: { channel: "wechat", state: "sending", key: event!.deliveryKey },
    });
    current.outbox.settle(event!.deliveryKey!, "delivered");
    await current.idle();
    expect(status(current, "done:a")).toBe("accepted");
    expect(current.chat.get(`notice:${id}`)?.delivery).toEqual({
      channel: "wechat",
      state: "sent",
      key: event!.deliveryKey,
    });
    expect(current.desktop).toEqual([]);
  });

  test("a delivery the outbox gave up on is shown and waits for the owner's next message", async () => {
    current = harness();
    current.outbox.outcome = () => "failed";
    await current.wiring.router.submit(done({ dedupeKey: "done:b" }));
    await current.idle();
    expect(status(current, "done:b")).toBe("queued");
    expect(current.desktop.map((input) => input.body)).toEqual(["「修登录」做完了"]);
    const id = (await current.wiring.ledger.byDedupeKey("done:b"))!.id;
    expect(current.chat.get(`notice:${id}`)?.delivery).toMatchObject({
      state: "waiting",
      reason: "unknown",
    });
    current.outbox.outcome = undefined;
    env.clock += 60 * 60_000;
    await current.wiring.resendMissed(OWNER_DM);
    await current.idle();
    expect(current.ownerSends.map((send) => send.text)).toEqual([
      "「修登录」做完了",
      "补发 · 22:13\n「修登录」做完了",
    ]);
    expect(status(current, "done:b")).toBe("accepted");
    expect(current.chat.get(`notice:${id}`)?.delivery).toMatchObject({
      state: "sent",
      sentAt: env.clock,
    });
  });

  test("a stale WeChat context waits for the owner, then goes out word for word", async () => {
    current = harness();
    current.outbox.outcome = () => "failed";
    current.outbox.reason = () => "stale_context";
    await current.wiring.router.submit(done({ dedupeKey: "done:stale" }));
    await current.idle();
    expect(status(current, "done:stale")).toBe("queued");
    const id = (await current.wiring.ledger.byDedupeKey("done:stale"))!.id;
    expect(current.chat.get(`notice:${id}`)?.delivery).toMatchObject({
      channel: "wechat",
      state: "waiting",
      reason: "stale_context",
    });
    // The owner writes: the conversation is fresh again.
    current.outbox.outcome = undefined;
    current.outbox.reason = undefined;
    await current.wiring.resendMissed(OWNER_DM);
    await current.idle();
    expect(current.ownerSends.map((send) => send.text)).toEqual([
      "「修登录」做完了",
      "补发 · 22:13\n「修登录」做完了",
    ]);
    // The same delivery, so the channel can drop a duplicate.
    expect(current.outbox.events.map((event) => event.deliveryKey)).toEqual([
      current.outbox.events[0]!.deliveryKey,
      current.outbox.events[0]!.deliveryKey,
    ]);
    expect(current.chat.get(`notice:${id}`)?.delivery?.state).toBe("sent");
  });

  test("an outright refusal fails without waiting for the owner", async () => {
    current = harness();
    current.outbox.outcome = () => "failed";
    current.outbox.reason = () => "rejected";
    await current.wiring.router.submit(done({ dedupeKey: "done:no" }));
    await current.idle();
    expect(status(current, "done:no")).toBe("failed");
    const id = (await current.wiring.ledger.byDedupeKey("done:no"))!.id;
    expect(current.chat.get(`notice:${id}`)?.delivery).toMatchObject({
      state: "failed",
      reason: "rejected",
    });
    await current.wiring.resendMissed(OWNER_DM);
    await current.idle();
    expect(current.outbox.events).toHaveLength(1);
  });

  test("a reply in an IM conversation waits too when that conversation must be refreshed", async () => {
    current = harness();
    current.outbox.outcome = () => "failed";
    current.outbox.reason = () => "stale_context";
    const route = {
      kind: "im-gateway" as const,
      channel: "wechat",
      target: "owner-dm",
      senderId: "me",
    };
    await current.wiring.router.submit(
      done({ dedupeKey: "done:route", reply: true, target: { kind: "route", route } }),
    );
    await current.idle();
    expect(status(current, "done:route")).toBe("queued");
    current.outbox.outcome = undefined;
    current.outbox.reason = undefined;
    await current.wiring.resendMissed(OWNER_DM);
    await current.idle();
    // The conversation it came from is the owner's own chat here.
    expect(current.ownerSends.map((send) => send.text)).toEqual([
      "「修登录」做完了",
      "补发 · 22:13\n「修登录」做完了",
    ]);
    expect(status(current, "done:route")).toBe("accepted");
  });

  test("a writer's own row carries the delivery instead of a notice row", async () => {
    current = harness();
    current.chat.set("closure:t1:1", { text: "修好了" });
    await current.wiring.router.submit(
      done({ dedupeKey: "done:row", body: "修好了", chatRow: "closure:t1:1" }),
    );
    await current.idle();
    const id = (await current.wiring.ledger.byDedupeKey("done:row"))!.id;
    expect(current.chat.has(`notice:${id}`)).toBe(false);
    expect(current.chat.get("closure:t1:1")).toEqual({
      text: "修好了",
      delivery: { channel: "wechat", state: "sent", key: current.outbox.events[0]!.deliveryKey },
    });
  });

  test("Mimi's own message goes to the target she picked, as a row of her chat", async () => {
    current = harness();
    current.outbox.outcome = () => "failed";
    current.outbox.reason = () => "stale_context";
    expect(
      await current.wiring.sendMessage({
        channel: "wechat",
        targetId: "wechat:owner",
        text: "到家记得收快递",
      }),
    ).toBe("accepted");
    await current.idle();
    // Not a notice: no desktop copy before the outbox answered, one row in her chat.
    expect(current.outbox.events).toEqual([
      expect.objectContaining({
        text: "到家记得收快递",
        target: { channel: "wechat", target: "owner-dm" },
        waitsForOwner: true,
      }),
    ]);
    const [row] = [...current.chat.entries()];
    expect(row![0]).toMatch(/^notice:/u);
    expect(row![1]).toMatchObject({
      text: "到家记得收快递",
      delivery: { state: "waiting", reason: "stale_context" },
    });
    current.outbox.outcome = undefined;
    current.outbox.reason = undefined;
    await current.wiring.resendMissed(OWNER_DM);
    await current.idle();
    expect(current.ownerSends.map((send) => send.text)).toEqual([
      "到家记得收快递",
      "补发 · 22:13\n到家记得收快递",
    ]);
    expect(current.chat.get(row![0])?.delivery?.state).toBe("sent");
  });

  test("possibly delivered on a channel without client ids: unknown, never resent", async () => {
    current = harness({ readSettings: () => ({ pet: { notifications: { quietHours: null } } }) });
    current.outbox.outcome = () => "unknown";
    await current.wiring.router.submit(done({ dedupeKey: "done:u", channel: "lark" }));
    await current.idle();
    expect(status(current, "done:u")).toBe("unknown");
    // Named channel: the desktop already showed it.
    expect(current.desktop).toHaveLength(1);
    expect(current.outbox.events).toHaveLength(1);
  });

  test("an owner P1 never lands in quiet hours on a retry: it expires into the digest", async () => {
    current = harness();
    // 22:30 at UTC+0; quiet hours (23:00–08:30) start in half an hour.
    env.clock = Date.UTC(2026, 10, 9, 22, 30, 0);
    current.outbox.hold = true;
    await current.wiring.router.submit(done({ dedupeKey: "done:q" }));
    const [event] = current.outbox.events;
    expect(event!.expiresAt).toBe(Date.UTC(2026, 10, 9, 23, 0, 0));
    env.clock = Date.UTC(2026, 10, 9, 23, 0, 0);
    current.outbox.settle(event!.deliveryKey!, "expired");
    await current.idle();
    expect(status(current, "done:q")).toBe("held");
    current.outbox.hold = false;
    env.clock = Date.UTC(2026, 10, 10, 8, 30, 0);
    await current.wiring.router.flushDigest();
    await current.idle();
    expect(current.ownerSends.map((send) => send.text)).toEqual([
      "「修登录」做完了",
      "你不在时：\n- 「修登录」做完了",
    ]);
  });

  test("sent just before quiet hours and delivered after its expiry: accepted, not digested", async () => {
    current = harness();
    env.clock = Date.UTC(2026, 10, 9, 22, 59, 0);
    current.outbox.hold = true;
    await current.wiring.router.submit(done({ dedupeKey: "done:late" }));
    const key = current.outbox.events[0]!.deliveryKey!;
    // The deadline passed while the relay was sending; then its report arrived.
    env.clock = Date.UTC(2026, 10, 9, 23, 3, 0);
    current.outbox.settle(key, "expired");
    await current.idle();
    expect(status(current, "done:late")).toBe("held");
    current.outbox.settle(key, "delivered");
    await current.idle();
    expect(status(current, "done:late")).toBe("accepted");
    current.outbox.hold = false;
    env.clock = Date.UTC(2026, 10, 10, 8, 30, 0);
    await current.wiring.router.flushDigest();
    await current.idle();
    expect(current.ownerSends.map((send) => send.text)).toEqual(["「修登录」做完了"]);
  });

  test("a target without a stored WeChat context gets one tokenless try", async () => {
    current = harness();
    current.tokenlessTargets.add("wechat:owner");
    current.outbox.outcome = () => "failed";
    await current.wiring.router.submit(done({ dedupeKey: "done:t" }));
    await current.idle();
    expect(current.outbox.events).toMatchObject([{ maxAttempts: 1 }]);
    // As before: it waits for the owner's next WeChat message (which brings a context).
    expect(status(current, "done:t")).toBe("queued");
  });

  test("a revoked decision prompt is withdrawn from the outbox and never delivered", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ events: ["blocked"] }));
    current.outbox.hold = true;
    const d = decisionRelay(current);
    d.raise();
    await settle();
    await d.poll(() => current!.outbox.events.length > 0);
    const [prompt] = current.outbox.events;
    expect(prompt!.text).toContain("只允许这一次吗？直接回我就行。");
    // Answered on the desktop before the relay sent it.
    current.pending.length = 0;
    current.emitProjection({
      kind: "pending-remove",
      sessionId: SID,
      requestId: "req-1",
      version: 3,
      generation: 1,
      observedAt: env.clock,
    });
    // The router withdraws the outbox copy first and records "revoked" after that
    // resolves, so wait for both before checking either.
    await settle(
      () =>
        current!.outbox.revoked.length > 0 &&
        current!.wiring.ledger.prompts()[0]?.delivery?.status === "revoked",
    );
    expect(current.outbox.revoked).toEqual([prompt!.deliveryKey]);
    expect(current.outbox.state(prompt!.deliveryKey!)).toEqual({ outcome: "revoked" });
    const record = current.wiring.ledger.prompts()[0]!;
    expect(record.delivery?.status).toBe("revoked");
  });

  test("a prompt whose decision ended is withdrawn even without a projection event", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ events: ["blocked"] }));
    current.outbox.hold = true;
    const d = decisionRelay(current);
    d.raise();
    await settle();
    await d.poll(() => current!.outbox.events.length > 0);
    // The deadline passed: the prompt's lifecycle ends, and so must its outbox copy.
    env.clock += 10 * 60_000;
    await d.relay.scan();
    await settle(() => current!.outbox.revoked.length > 0);
    expect(new Set(current.outbox.revoked)).toEqual(
      new Set([current.outbox.events[0]!.deliveryKey]),
    );
  });
});

describe("restart with the outbox as the only resender", () => {
  /** A second run on the same files, reading the first run's outbox. */
  function restartOn(
    states: (key: string) => NoticeOutboxState | undefined,
    written = new Set<string>(),
  ) {
    const publishes: GatewayControlEventInput[] = [];
    const h = harness({
      outbox: {
        publish: async (event) => {
          publishes.push(event);
          written.add(event.deliveryKey!);
        },
        revoke: async () => undefined,
        state: states,
      },
    });
    return { h, publishes };
  }

  test("an enqueued notice still in the outbox is not sent again; a settled one is applied", async () => {
    const first = harness();
    first.outbox.hold = true;
    await first.wiring.router.submit(done({ dedupeKey: "done:r1" }));
    await first.wiring.router.submit(done({ dedupeKey: "done:r2", sessionId: "s-2" }));
    const [one, two] = first.outbox.events;
    await first.wiring.flush();
    first.wiring.dispose();

    const { h, publishes } = restartOn((key) =>
      key === one!.deliveryKey ? "pending" : { outcome: "delivered" },
    );
    current = h;
    await h.wiring.ready;
    await h.wiring.router.recover();
    expect(publishes).toEqual([]);
    expect(status(h, "done:r1")).toBe("enqueued");
    expect(status(h, "done:r2")).toBe("accepted");
    expect(two).toBeDefined();
  });

  test("an outbox still starting is asked again once it is ready; nothing is marked lost", async () => {
    const first = harness();
    first.outbox.hold = true;
    await first.wiring.router.submit(done({ dedupeKey: "done:nr" }));
    const key = first.outbox.events[0]!.deliveryKey!;
    await first.wiring.flush();
    first.wiring.dispose();

    let state: NoticeOutboxState | undefined = "not-ready";
    const { h, publishes } = restartOn(() => state);
    current = h;
    await h.wiring.ready;
    await h.wiring.router.recover();
    expect(status(h, "done:nr")).toBe("enqueued");
    // The control server came up; the delivery had been made meanwhile.
    state = { outcome: "delivered" };
    await h.wiring.outboxReady();
    expect(status(h, "done:nr")).toBe("accepted");
    expect(publishes).toEqual([]);
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("a claim that crashed before reaching the outbox is written once; one that did is not", async () => {
    const first = harness();
    // Two young claims, as a crash mid-publish leaves them.
    const ledger = first.wiring.ledger;
    await ledger.load();
    for (const key of ["done:c1", "done:c2"]) {
      const record = await ledger.record({
        kind: "session.done",
        priority: "P1",
        dedupeKey: key,
        ruleIds: [],
        facts: { title: key, target: { kind: "owner" } },
        body: key,
        decision: { outlet: "im", im: "wechat", reason: "named-channel" },
      });
      await ledger.claim(record.id, "wechat", key);
    }
    await ledger.flush();
    first.wiring.dispose();
    env.clock = NOW + NOTICE_RESEND_WINDOW_MS / 2;
    // The outbox has the first claim it is asked about; the other never got there.
    let had: string | undefined;
    const written = new Set<string>();
    const { h, publishes } = restartOn((key) => {
      had ??= key;
      return key === had || written.has(key) ? "pending" : undefined;
    }, written);
    current = h;
    await h.wiring.ready;
    await h.wiring.router.recover();
    // The one the outbox already had is just tracked; the other is written now.
    expect(publishes).toHaveLength(1);
    expect(
      [status(h, "done:c1"), status(h, "done:c2")].sort((a, b) => String(a).localeCompare(b!)),
    ).toEqual(["enqueued", "enqueued"]);
  });
});

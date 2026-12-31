import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOUND_ROUTE_IDLE_EXPIRY_MS, BOUND_ROUTE_STALE_PROMPT_MS } from "../index.js";
import { ConversationSessionRouteStore } from "./conversation-session-route-store.js";
import {
  SessionConversationBridge,
  boundClientMessageId,
  type BoundSessionHealth,
  type BoundSessionRunner,
  type SessionConversationBridgeDeps,
} from "./session-conversation-bridge.js";

const NOW = 1_700_000_000_000;
// Must match imConversationRouteKey exactly, NUL separators included.
const ROUTE_KEY = "im:wechat\u0000owner-1\u0000owner-1";
const INBOUND = {
  channel: "wechat",
  target: "owner-1",
  senderId: "owner-1",
  messageId: "m-1",
  text: "继续修那个 bug",
  isDirectMessage: true,
};

let dir: string;
let clock = NOW;

interface Harness {
  bridge: SessionConversationBridge;
  routes: ConversationSessionRouteStore;
  calls: string[];
  runner: BoundSessionRunner;
}

function harness(
  runnerOverrides: Partial<BoundSessionRunner> = {},
  health: BoundSessionHealth = { check: async () => ({ ok: true }) },
): Harness {
  const calls: string[] = [];
  const runner: BoundSessionRunner = {
    isRunning: async () => false,
    run: async () => {
      calls.push("run");
      return { started: true };
    },
    steer: async () => {
      calls.push("steer");
      return { accepted: true };
    },
    unsteer: async () => ({ removed: true }),
    wasInjected: () => false,
    runDone: async () => undefined,
    queueNextTurn: async () => {
      calls.push("queue");
    },
    supportsSteer: () => true,
    ...runnerOverrides,
  };
  const routes = new ConversationSessionRouteStore(
    join(dir, "pet", "conversation-session-routes.json"),
    () => clock,
  );
  const bridge = new SessionConversationBridge({
    routes,
    runner,
    health,
    describeStatus: async (route) => `状态：${route.sessionTitle}`,
  });
  return { bridge, routes, calls, runner };
}

async function bind(routes: ConversationSessionRouteStore) {
  return routes.upsert({
    routeKey: ROUTE_KEY,
    channel: "wechat",
    target: "owner-1",
    senderId: "owner-1",
    sessionId: "s-login",
    sessionTitle: "修复登录问题",
    mode: "bound",
    origin: "enter",
  });
}

beforeEach(async () => {
  clock = NOW;
  dir = await mkdtemp(join(tmpdir(), "bridge-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("unbound conversations", () => {
  test("fall through to Mimi", async () => {
    const { bridge } = harness();
    expect(await bridge.accept(INBOUND)).toEqual({ kind: "not-bound" });
  });

  test.each(["", "  "])(
    "an attachment-only route probe with text %j falls through",
    async (text) => {
      const { bridge, calls } = harness();
      expect(await bridge.accept({ ...INBOUND, text })).toEqual({ kind: "not-bound" });
      expect(calls).toEqual([]);
    },
  );

  test("an unaddressable conversation is never bound", async () => {
    const { bridge } = harness();
    const result = await bridge.accept({ ...INBOUND, senderId: "   " });
    expect(result).toEqual({ kind: "not-bound" });
  });

  test("/mimi still answers definitively when nothing is bound", async () => {
    const { bridge } = harness();
    const result = await bridge.accept({ ...INBOUND, text: "/mimi" });
    expect(result.kind).toBe("left");
  });

  test("an unknown routing state never falls through to Mimi", async () => {
    const { bridge, routes } = harness();
    await bind(routes);
    // Force a failure inside routing.
    (routes as unknown as { boundRoute: () => Promise<never> }).boundRoute = async () => {
      throw new Error("disk gone");
    };
    expect(await bridge.accept(INBOUND)).toMatchObject({ kind: "suspended" });
  });
});

describe("delivering into a Session", () => {
  test.each(["", "请分析这张图片"])(
    "attachments with caption %j are rejected before running or queueing a turn",
    async (text) => {
      for (const running of [false, true]) {
        const { bridge, routes, calls } = harness({ isRunning: async () => running });
        await bind(routes);
        const result = await bridge.accept({ ...INBOUND, text, hasAttachments: true });
        expect(result).toMatchObject({ kind: "suspended" });
        expect("text" in result && result.text).toContain("这条消息未发送");
        expect(calls).toEqual([]);
      }
    },
  );

  test("an idle snapshot cannot acknowledge a turn before the Host records it", async () => {
    const entered = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const { bridge, routes, calls } = harness({
      isRunning: async () => false,
      queueNextTurn: async () => {
        entered.resolve();
        await saved.promise;
      },
    });
    await bind(routes);
    const result = bridge.accept(INBOUND);
    expect(
      await Promise.race([entered.promise.then(() => "recording"), result.then(() => "ack")]),
    ).toBe("recording");
    saved.resolve();
    expect((await result).kind).toBe("accepted");
    expect(calls).toEqual([]);
  });

  test("the originating chat sees the Host's queue notice", async () => {
    const { bridge, routes } = harness({ queueNextTurn: async () => "已排队，队列暂停" });
    await bind(routes);
    expect(await bridge.accept(INBOUND)).toMatchObject({
      kind: "accepted",
      notice: expect.stringContaining("暂停"),
    });
  });

  test("an idle Session submits through the same queue", async () => {
    const { bridge, routes, calls } = harness();
    await bind(routes);
    expect((await bridge.accept(INBOUND)).kind).toBe("accepted");
    expect(calls).toEqual(["queue"]);
  });

  test("a running Session queues the next input without waiting for completion", async () => {
    let waitedForTurn = false;
    const { bridge, routes, calls } = harness({
      isRunning: async () => true,
      runDone: () => {
        waitedForTurn = true;
        return new Promise(() => {});
      },
    });
    await bind(routes);
    expect((await bridge.accept(INBOUND)).kind).toBe("accepted");
    expect(calls).toEqual(["queue"]);
    expect(waitedForTurn).toBe(false);
  });

  test("a binding removed during admission cannot receive another private message", async () => {
    const deciding = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const h = harness({}, {
      check: async () => {
        deciding.resolve();
        await resume.promise;
        return {ok:true};
      },
    });
    await bind(h.routes);
    const response = h.bridge.accept(INBOUND);
    await deciding.promise;
    await h.routes.leave(ROUTE_KEY, "user");
    resume.resolve();
    expect(await response).toMatchObject({ kind: "suspended" });
    expect(h.calls).toEqual([]);
  });

  test("a refused queued message is reported without retrying in another conversation", async () => {
    const { bridge, routes, calls } = harness({
      isRunning: async () => true,
      queueNextTurn: async () => {
        throw new Error("worker disconnected");
      },
    });
    await bind(routes);
    expect(await bridge.accept(INBOUND)).toMatchObject({ kind: "suspended" });
    expect(calls).toEqual([]);
  });

  test("an external runtime queues instead of steering", async () => {
    // codex and claude-code have no steer, only a post-turn continuation.
    const { bridge, routes, calls } = harness({
      isRunning: async () => true,
      supportsSteer: () => false,
    });
    await bind(routes);
    await bridge.accept(INBOUND);
    expect(calls).toEqual(["queue"]);
  });

  test("a refused start is reported without submitting it a second time", async () => {
    const { bridge, routes, calls } = harness({
      queueNextTurn: async () => {
        throw Object.assign(Error("session missing"), { uncertain: false });
      },
    });
    await bind(routes);
    expect(await bridge.accept(INBOUND)).toMatchObject({ kind: "suspended" });
    expect(calls).toEqual([]);
  });

  test("a refused message says why; one without an answer stays unconfirmed", async () => {
    const reason = "会话已归档。";
    const told = async (runner: Partial<BoundSessionRunner>) => {
      const { bridge, routes } = harness(runner);
      await bind(routes);
      const result = await bridge.accept(INBOUND);
      return result.kind === "suspended" ? result.text : undefined;
    };
    const queue = (error: Error) => ({
      isRunning: async () => true,
      queueNextTurn: () => Promise.reject(error),
    });
    const refused = `这条消息没有发给「修复登录问题」：${reason}`;
    const uncertain = true as const;

    expect(await told(queue(Object.assign(new Error(reason), { uncertain: false })))).toBe(refused);
    expect(await told(queue(Object.assign(new Error(reason), { uncertain })))).toContain(
      "未能确认",
    );
    expect(await told(queue(new Error(reason)))).toContain("未能确认");
  });

  test("a group message cannot use an existing private route", async () => {
    const { bridge, routes, calls } = harness();
    await bind(routes);
    expect(await bridge.accept({ ...INBOUND, isDirectMessage: false })).toMatchObject({
      kind: "suspended",
    });
    expect(calls).toEqual([]);
  });

  test("an empty bound input is rejected without starting a turn", async () => {
    const { bridge, routes, calls } = harness();
    await bind(routes);
    expect(await bridge.accept({ ...INBOUND, text: "  " })).toMatchObject({ kind: "suspended" });
    expect(calls).toEqual([]);
  });
});

describe("health checks before every delivery", () => {
  test("a deleted worktree suspends the route and does not deliver", async () => {
    const { bridge, routes, calls } = harness(
      {},
      { check: async () => ({ ok: false, reason: "worktree-missing" }) },
    );
    await bind(routes);
    const result = await bridge.accept(INBOUND);
    expect(result.kind).toBe("suspended");
    expect(calls).toEqual([]);
    // The message was not silently sent somewhere else.
    if (result.kind === "suspended") expect(result.text).toContain("没有发送出去");
    expect(await routes.boundRoute(ROUTE_KEY)).toBeUndefined();
  });

  test("an archived or missing Session suspends with its own reason", async () => {
    for (const reason of ["session-missing", "session-archived"] as const) {
      const { bridge, routes } = harness({}, { check: async () => ({ ok: false, reason }) });
      await bind(routes);
      const result = await bridge.accept(INBOUND);
      expect(result.kind).toBe("suspended");
    }
  });
});

describe("commands", () => {
  test("/mimi leaves and the route survives as notify", async () => {
    const { bridge, routes } = harness();
    await bind(routes);
    const result = await bridge.accept({ ...INBOUND, text: "/mimi" });
    expect(result.kind).toBe("left");
    // The completion the user is waiting for still has somewhere to go.
    expect(await routes.notifyRoutesForSession("s-login")).toHaveLength(1);
  });

  test("/session reports status without touching the runner", async () => {
    const { bridge, routes, calls } = harness();
    await bind(routes);
    const result = await bridge.accept({ ...INBOUND, text: "/session" });
    expect(result).toMatchObject({ kind: "status" });
    expect(calls).toEqual([]);
  });
});

describe("expiry and stale prompts", () => {
  test("a route that aged out stops capturing messages", async () => {
    const { bridge, routes, calls } = harness();
    await bind(routes);
    clock = NOW + BOUND_ROUTE_IDLE_EXPIRY_MS;
    expect((await bridge.accept(INBOUND)).kind).toBe("not-bound");
    expect(calls).toEqual([]);
  });

  test("a long-quiet binding warns once and still delivers", async () => {
    const { bridge, routes, calls } = harness();
    await bind(routes);
    clock = NOW + BOUND_ROUTE_STALE_PROMPT_MS;
    const first = await bridge.accept(INBOUND);
    expect(first).toMatchObject({ kind: "accepted" });
    if (first.kind === "accepted") expect(first.notice).toContain("/mimi");
    const second = await bridge.accept({ ...INBOUND, messageId: "m-2" });
    expect(second).toEqual({ kind: "accepted" });
    expect(calls).toEqual(["queue", "queue"]);
  });
});

describe("message identity", () => {
  test("is stable for the same platform message and distinct across routes", () => {
    const a = boundClientMessageId("route-1", INBOUND);
    expect(boundClientMessageId("route-1", INBOUND)).toBe(a);
    expect(boundClientMessageId("route-2", INBOUND)).not.toBe(a);
    expect(a).toContain("im-session:route-1:m-1");
  });

  test("falls back to the text when an adapter supplies no message id", () => {
    const id = boundClientMessageId("route-1", { ...INBOUND, messageId: undefined });
    expect(id).toContain("text:");
  });
});

describe("whose message it is", () => {
  const sent = async (
    isOwnerConversation: SessionConversationBridgeDeps["isOwnerConversation"],
    running = false,
  ) => {
    const inputs: unknown[] = [];
    const { bridge, routes, runner } = harness({
      isRunning: async () => running,
      run: async (input) => {
        inputs.push(input);
        return { started: true };
      },
      queueNextTurn: async (input) => void inputs.push(input),
    });
    await bind(routes);
    const owned = new SessionConversationBridge({
      routes,
      runner,
      health: { check: async () => ({ ok: true }) },
      describeStatus: async () => "",
      isOwnerConversation,
    });
    expect((await bridge.accept({ ...INBOUND, isDirectMessage: false })).kind).toBe("suspended");
    expect((await owned.accept({ ...INBOUND, isDirectMessage: false })).kind).toBe("suspended");
    expect(inputs).toEqual([]);
    expect((await owned.accept(INBOUND)).kind).toBe("accepted");
    return inputs[0];
  };

  test("a started or queued turn is marked only in the owner's own private chat", async () => {
    const asked: unknown[] = [];
    const owner = (channel: string, target: string) => {
      asked.push([channel, target]);
      return true;
    };
    expect(await sent(owner)).toMatchObject({ fromOwner: true });
    expect(await sent(owner, true)).toMatchObject({ fromOwner: true });
    expect(asked).toEqual([
      ["wechat", "owner-1"],
      ["wechat", "owner-1"],
    ]);
  });

  test("anyone else, and an owner who cannot be verified, is not marked", async () => {
    expect(await sent(() => false)).not.toHaveProperty("fromOwner");
    expect(await sent(undefined)).not.toHaveProperty("fromOwner");
    expect(
      await sent(async () => {
        throw new Error("gateway unavailable");
      }),
    ).not.toHaveProperty("fromOwner");
  });
});

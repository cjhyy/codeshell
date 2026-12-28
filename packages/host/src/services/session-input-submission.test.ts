import { describe, expect, test } from "bun:test";
import type { SessionInputKey, SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
import {
  awaitInputAcceptance,
  SessionCommandQueue,
  SessionCommandStopped,
  submitSessionInput,
} from "./session-input-submission.js";

const key: SessionInputKey = {
  hostId: "h",
  projectId: "p",
  sessionId: "s",
  operationId: "i",
  inputId: "i",
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The durable record the Host keeps for one input. */
function ledger(evidenceAfter = 0) {
  let reads = 0;
  const state: { written?: string; rejection?: string; reserved: number } = { reserved: 0 };
  return {
    state,
    reserve: async () => {
      if (state.reserved++) return { receipt: await receipt() };
      return { token: "token" };
    },
    reject: async (_token: string, message: string) => {
      if (!state.written) state.rejection ??= message;
    },
    receipt,
  };
  async function receipt(): Promise<SessionInputReceipt> {
    if (state.rejection) return { ...key, status: "rejected", message: state.rejection };
    if (state.written && reads++ >= evidenceAfter)
      return { ...key, status: "accepted", turnId: state.written };
    return { ...key, status: "unknown" };
  }
}

describe("submitSessionInput", () => {
  test("a rejected dispatch leaves a rejection receipt that a repeat reads back", async () => {
    const host = ledger();
    let dispatches = 0;
    const submit = () =>
      submitSessionInput({
        ...host,
        dispatch: async () => {
          dispatches++;
          return { status: "rejected", message: "no vision" };
        },
      });
    const rejected = { ...key, status: "rejected", message: "no vision" };
    expect(await submit()).toEqual({ receipt: rejected as SessionInputReceipt, fresh: true });
    expect(await submit()).toEqual({ receipt: rejected as SessionInputReceipt, fresh: false });
    expect(dispatches).toBe(1);
  });

  test("an accepted dispatch waits briefly for its evidence", async () => {
    const host = ledger(2);
    const { receipt } = await submitSessionInput({
      ...host,
      dispatch: async () => {
        host.state.written = "turn";
        return { status: "accepted" };
      },
    });
    expect(receipt).toEqual({ ...key, status: "accepted", turnId: "turn" });
  });

  test("written evidence outranks a reported rejection", async () => {
    const host = ledger();
    const { receipt } = await submitSessionInput({
      ...host,
      dispatch: async () => {
        host.state.written = "turn";
        return { status: "rejected", message: "late failure" };
      },
    });
    expect(receipt.status).toBe("accepted");
    expect(host.state.rejection).toBeUndefined();
  });

  test("an unclear dispatch stays unknown and keeps its error", async () => {
    const host = ledger();
    const error = new Error("worker gone");
    const result = await submitSessionInput({
      ...host,
      dispatch: async () => {
        throw error;
      },
    });
    expect(result).toMatchObject({ receipt: { status: "unknown" }, error });
    expect(host.state.rejection).toBeUndefined();
  });
});

describe("awaitInputAcceptance", () => {
  test("answers at acceptance while the run goes on, and its later failure is contained", async () => {
    const run = Promise.withResolvers<unknown>();
    const outcome = awaitInputAcceptance((progress) => {
      progress.handedOff();
      progress.accepted();
      return run.promise;
    });
    expect(await outcome).toEqual({ status: "accepted" });
    run.reject(new Error("model failed"));
    await settle();
  });

  test("a producer that ends without accepting proves a rejection", async () => {
    expect(
      await awaitInputAcceptance(async (p) => {
        p.handedOff();
        return { ok: false, reason: "image_error", text: "ERROR: no vision" };
      }),
    ).toEqual({ status: "rejected", message: "no vision" });
  });

  test("a replayed answer or a lost producer proves nothing", async () => {
    for (const result of [{ reason: "replay_incomplete" }, { replayed: true, reason: "completed" }])
      expect(await awaitInputAcceptance(async () => result)).toMatchObject({ status: "unknown" });
    expect(
      await awaitInputAcceptance(async (p) => {
        p.handedOff();
        throw new Error("worker exited");
      }),
    ).toMatchObject({ status: "unknown" });
  });

  test("a failure before the hand-off, or one the producer answered, is a rejection", async () => {
    expect(
      await awaitInputAcceptance(async () => {
        throw new Error("archived");
      }),
    ).toEqual({ status: "rejected", message: "archived" });
    expect(
      await awaitInputAcceptance(
        async (p) => {
          p.handedOff();
          throw new Error("bad model");
        },
        () => true,
      ),
    ).toEqual({ status: "rejected", message: "bad model" });
  });
});

describe("SessionCommandQueue", () => {
  test("commands of one session start in order, each once the previous was handed off", async () => {
    const queue = new SessionCommandQueue();
    const order: string[] = [];
    const first = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const a = queue.run("s", async (slot) => {
      order.push("a admitted");
      await first.promise;
      order.push("a sent");
      slot.release();
      await running.promise;
      order.push("a ended");
    });
    const b = queue.run("s", async () => void order.push("b"));
    const other = queue.run("t", async () => void order.push("other"));
    await other;
    expect(order).toEqual(["a admitted", "other"]);
    first.resolve();
    await b;
    expect(order).toEqual(["a admitted", "other", "a sent", "b"]);
    running.resolve();
    await a;
    expect(queue.size).toBe(0);
  });

  test("a failed command does not block the next one", async () => {
    const queue = new SessionCommandQueue();
    const failed = queue.run("s", async () => {
      throw new Error("no");
    });
    const next = queue.run("s", async () => "ok");
    await expect(failed).rejects.toThrow("no");
    expect(await next).toBe("ok");
  });

  test("Stop drops what was not handed off yet, without waiting for it", async () => {
    const queue = new SessionCommandQueue();
    const admission = Promise.withResolvers<void>();
    const sent: string[] = [];
    const command = (name: string, ready = admission.promise) =>
      queue
        .run("s", async (slot) => {
          await ready;
          slot.assertCurrent();
          sent.push(name);
        })
        .catch((error) => error);
    const early = command("early");
    const waiting = command("waiting", Promise.resolve());
    await settle();
    queue.stop("s");
    expect(await waiting).toBeInstanceOf(SessionCommandStopped);
    // The stopped command is still stuck in admission; the next one is not held up.
    await command("later", Promise.resolve());
    admission.resolve();
    expect(await early).toBeInstanceOf(SessionCommandStopped);
    expect(sent).toEqual(["later"]);
  });

  test("Stop leaves a command that was already handed off to its producer", async () => {
    const queue = new SessionCommandQueue();
    const running = Promise.withResolvers<void>();
    const run = queue.run("s", async (slot) => {
      slot.release();
      await running.promise;
      slot.assertCurrent();
      return "ran";
    });
    await settle();
    queue.stop("s");
    running.resolve();
    expect(await run).toBe("ran");
  });

  test("a Stop of the Session holds its queue before Core answers", () => {
    const held: string[] = [];
    const queue = new SessionCommandQueue((id) => held.push(id));
    queue.beginStop({ sessionId: "all" });
    queue.beginStop({ sessionId: "turn", expectedRunId: "run" });
    expect(held).toEqual(["all", "turn"]);
    // Interrupt-and-send goes on with what waits; a Stop of one input is about that input.
    queue.beginStop({ sessionId: "s", expectedRunId: "run", keepGoal: true });
    queue.beginStop({ sessionId: "s", expectedClientMessageId: "input" });
    expect(held).toHaveLength(2);
  });

  test("the stop decision holds only earlier admissions and a failed check releases them", async () => {
    const queue = new SessionCommandQueue();
    const slot = await queue.lease("s", 10_000);
    const settleFirst = queue.beginStop({ sessionId: "s", expectedRunId: "old" })!;
    const settleNext = queue.beginStop({ sessionId: "s", expectedRunId: "active" })!;
    const first = slot.pendingStop();
    expect(first).toBeDefined();
    settleFirst({ stopped: false });
    await first;
    expect(slot.pendingStop()).toBeDefined();
    settleNext(undefined);
    expect(slot.pendingStop()).toBeUndefined();
    slot.assertCurrent();
    slot.release();
    expect(queue.size).toBe(0);
  });

  test("a lease held for another process ends when released or after its limit", async () => {
    const queue = new SessionCommandQueue();
    const lease = await queue.lease("s", 10_000);
    const second = queue.lease("s", 10);
    let entered = false;
    void second.then(() => (entered = true));
    await settle();
    expect(entered).toBe(false);
    expect(lease.renew()).toBe(true);
    lease.release();
    expect(lease.renew()).toBe(false);
    const expired = await second;
    await queue.run("s", async () => {});
    expect(queue.size).toBe(0);
    expect(() => expired.assertCurrent()).toThrow(SessionCommandStopped);
    expect(expired.renew()).toBe(false);
    const stopped = await queue.lease("s", 10_000);
    queue.stop("s");
    expect(stopped.renew()).toBe(false);
    stopped.release();
  });
});

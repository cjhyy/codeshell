import { describe, expect, test } from "bun:test";
import { createPetExternalReplyModel, ExternalReplyError } from "./pet-external-reply-model.js";
import { FOCUS_QUESTION_PREFIX } from "../../shared/focus-log.js";
import type { DesktopExternalRuntimeTurnInput } from "../external-runtime-service.js";
import type {
  ExternalRuntimeControl,
  ExternalRuntimeControlStartRequest,
} from "../external-runtime-control.js";
import type { ExternalRuntimeTurnOutcome } from "../external-runtime-state.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function harness(
  options: {
    ensureGate?: Promise<void>;
    ensureFailure?: string;
    stopFailure?: string;
    sendFailure?: string;
    kind?: Parameters<typeof createPetExternalReplyModel>[0]["kind"];
    /** Records stops here too, so their order against a discard can be checked. */
    order?: string[];
  } = {},
) {
  const starts: ExternalRuntimeControlStartRequest[] = [];
  const sends: Array<{ sessionId: string; input: DesktopExternalRuntimeTurnInput }> = [];
  const stops: string[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<ExternalRuntimeTurnOutcome>>>();
  const started = deferred<void>();
  const sent = deferred<void>();
  const service = {
    epoch: 1,
    ensure: async (request: ExternalRuntimeControlStartRequest) => {
      starts.push(request);
      started.resolve();
      await options.ensureGate;
      await request.authorize?.();
      if (options.ensureFailure) throw new Error(options.ensureFailure);
      return {};
    },
    send: (sessionId: string, input: DesktopExternalRuntimeTurnInput) => {
      sends.push({ sessionId, input });
      if (options.sendFailure) return Promise.reject(new Error(options.sendFailure));
      const outcome = deferred<ExternalRuntimeTurnOutcome>();
      pending.set(sessionId, outcome);
      sent.resolve();
      return outcome.promise;
    },
    stop: async (sessionId: string) => {
      stops.push(sessionId);
      options.order?.push(`stop:${sessionId}`);
      if (options.stopFailure) throw new Error(options.stopFailure);
    },
  } as unknown as Pick<ExternalRuntimeControl, "epoch" | "ensure" | "send" | "stop">;
  const model = createPetExternalReplyModel({
    service: () => service,
    cwd: "/host/no-repo",
    kind: options.kind,
  });
  return { model, starts, sends, stops, pending, started: started.promise, sent: sent.promise };
}

/**
 * A signal that aborts without a reason, as a caller's own cancel can. It keeps its
 * own listeners: a renderer suite in the same process replaces the global Event.
 */
class BareSignal {
  aborted = false;
  reason = undefined;
  private readonly listeners = new Set<() => void>();
  throwIfAborted() {}
  addEventListener(_type: string, listener: () => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: () => void) {
    this.listeners.delete(listener);
  }
  abort() {
    this.aborted = true;
    for (const listener of [...this.listeners]) listener();
  }
}

const REQUEST = {
  systemPrompt: "Return only a strict interpretation JSON object.",
  user: '{"message":"允许","items":[]}',
};

describe("isolated external notice reply interpreter", () => {
  test.each(["codex/gpt-6.1-sol", "claude-code/sonnet"])(
    "%s uses an independent hidden, tool-free runtime and always closes it",
    async (key) => {
      const f = harness();
      const result = f.model(key, { ...REQUEST, signal: new AbortController().signal });
      await f.sent;
      const start = f.starts[0]!;
      expect(start.sessionId).toMatch(/^pet-reply-[a-f0-9-]{36}$/);
      expect(start.modelKey).toBe(key);
      expect(start.cwd).toBe("/host/no-repo");
      expect(start.ownerWebContentsId).toBeUndefined();
      expect(start.toolProfile).toEqual({
        preset: "pet-notice-reply",
        instructions: REQUEST.systemPrompt,
      });
      expect(f.sends[0]).toEqual({
        sessionId: start.sessionId,
        input: {
          text: REQUEST.user,
          injected: true,
          disableGoal: true,
          modelTraceSource: "pet-notice-reply-external",
        },
      });
      f.pending
        .get(start.sessionId)!
        .resolve({ ok: true, reason: "completed", text: '{"kind":"unrelated"}' });
      expect(await result).toBe('{"kind":"unrelated"}');
      expect(f.stops).toEqual([start.sessionId]);
    },
  );

  test("an already aborted request never starts or stops a runtime", async () => {
    const f = harness();
    const controller = new AbortController();
    controller.abort(new Error("Already expired"));
    await expect(
      f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: controller.signal }),
    ).rejects.toThrow("Already expired");
    expect(f.starts).toEqual([]);
    expect(f.sends).toEqual([]);
    expect(f.stops).toEqual([]);
  });

  test("abort during startup closes only its own Session and never sends a model request", async () => {
    const gate = deferred<void>();
    const f = harness({ ensureGate: gate.promise });
    const controller = new AbortController();
    const result = f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: controller.signal });
    await f.started;
    controller.abort(new Error("Startup expired"));
    await expect(result).rejects.toThrow("Startup expired");
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(f.sends).toEqual([]);
    expect(f.stops).toEqual([f.starts[0]!.sessionId]);
  });

  test("concurrent interpretations use different Sessions and cancellation cannot affect a successor", async () => {
    const f = harness();
    const firstSignal = new AbortController();
    const first = f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: firstSignal.signal });
    const second = f.model("claude-code/sonnet", {
      ...REQUEST,
      signal: new AbortController().signal,
    });
    await f.sent;
    await Promise.resolve();
    expect(f.sends).toHaveLength(2);
    const [a, b] = f.sends;
    expect(a!.sessionId).not.toBe(b!.sessionId);
    firstSignal.abort(new Error("First interpretation expired"));
    await expect(first).rejects.toThrow("First interpretation expired");
    expect(f.stops).toEqual([a!.sessionId]);
    f.pending
      .get(b!.sessionId)!
      .resolve({ ok: true, reason: "completed", text: '{"kind":"unrelated"}' });
    expect(await second).toBe('{"kind":"unrelated"}');
    expect(f.stops).toEqual([a!.sessionId, b!.sessionId]);
  });

  test("startup and provider failures stay external and are cleaned up", async () => {
    const failedStart = harness({ ensureFailure: "External runtime is disabled" });
    await expect(
      failedStart.model("codex/gpt-6.1-sol", { ...REQUEST, signal: new AbortController().signal }),
    ).rejects.toThrow("External runtime is disabled");
    expect(failedStart.sends).toEqual([]);
    expect(failedStart.stops).toHaveLength(1);
    const f = harness();
    const result = f.model("codex/gpt-6.1-sol", {
      ...REQUEST,
      signal: new AbortController().signal,
    });
    await f.sent;
    f.pending
      .get(f.sends[0]!.sessionId)!
      .resolve({ ok: false, reason: "model_error", text: "External quota unavailable" });
    await expect(result).rejects.toThrow("External quota unavailable");
    expect(f.starts).toHaveLength(1);
    expect(f.sends).toHaveLength(1);
    expect(f.stops).toHaveLength(1);
  });

  test("invalid model and unavailable service do not create a runtime", async () => {
    const f = harness();
    await expect(
      f.model("codex/", { ...REQUEST, signal: new AbortController().signal }),
    ).rejects.toThrow("配置无效");
    expect(f.starts).toEqual([]);
    const unavailable = createPetExternalReplyModel({ service: () => null, cwd: "/unused" });
    await expect(
      unavailable("claude-code/sonnet", { ...REQUEST, signal: new AbortController().signal }),
    ).rejects.toThrow("未切换到 API");
  });
});

describe("a Focus organize question", () => {
  const kind = (order: string[], discard?: (id: string) => Promise<void>) => ({
    preset: "focus-organize" as const,
    traceSource: "focus-organize-external",
    sessionPrefix: FOCUS_QUESTION_PREFIX,
    discard:
      discard ??
      (async (id: string) => {
        order.push(`discard:${id}`);
      }),
  });

  test("runs under its own preset and trace, and its hidden Session is removed after it stops", async () => {
    const order: string[] = [];
    const f = harness({ kind: kind(order), order });
    const result = f.model("codex/gpt-6.1-sol", {
      ...REQUEST,
      signal: new AbortController().signal,
    });
    await f.sent;
    const start = f.starts[0]!;
    expect(start.sessionId).toMatch(/^pet-focus-[a-f0-9-]{36}$/);
    expect(start.toolProfile).toEqual({
      preset: "focus-organize",
      instructions: REQUEST.systemPrompt,
    });
    expect(f.sends[0]!.input.modelTraceSource).toBe("focus-organize-external");
    expect(order).toEqual([]);
    f.pending.get(start.sessionId)!.resolve({ ok: true, reason: "completed", text: "{}" });
    expect(await result).toBe("{}");
    expect(order).toEqual([`stop:${start.sessionId}`, `discard:${start.sessionId}`]);
  });

  test("a question cancelled while the model answers is stopped first, then removed", async () => {
    const order: string[] = [];
    const f = harness({ kind: kind(order), order });
    const controller = new AbortController();
    const result = f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: controller.signal });
    await f.sent;
    const id = f.sends[0]!.sessionId;
    controller.abort(new Error("Organize timed out"));
    await expect(result).rejects.toThrow("Organize timed out");
    expect(order).toEqual([`stop:${id}`, `discard:${id}`]);
  });

  test("a failed or cancelled question is removed too, and a failed removal never hides the outcome", async () => {
    const order: string[] = [];
    const failed = harness({ ensureFailure: "External runtime is disabled", kind: kind(order) });
    await expect(
      failed.model("codex/gpt-6.1-sol", { ...REQUEST, signal: new AbortController().signal }),
    ).rejects.toThrow("External runtime is disabled");
    expect(order).toEqual([`discard:${failed.starts[0]!.sessionId}`]);

    const f = harness({
      kind: kind(order, async () => {
        throw new Error("Session storage is unavailable");
      }),
    });
    const result = f.model("codex/gpt-6.1-sol", {
      ...REQUEST,
      signal: new AbortController().signal,
    });
    await f.sent;
    f.pending.get(f.sends[0]!.sessionId)!.resolve({ ok: true, reason: "completed", text: "{}" });
    expect(await result).toBe("{}");
  });

  test("a failing stop keeps the answer, or the send's own error, and skips the removal", async () => {
    const order: string[] = [];
    const ok = harness({ kind: kind(order), order, stopFailure: "stop failed" });
    const result = ok.model("codex/gpt-6.1-sol", {
      ...REQUEST,
      signal: new AbortController().signal,
    });
    await ok.sent;
    ok.pending.get(ok.sends[0]!.sessionId)!.resolve({ ok: true, reason: "completed", text: "{}" });
    expect(await result).toBe("{}");
    expect(order).toEqual([`stop:${ok.sends[0]!.sessionId}`]);

    const bad = harness({
      kind: kind(order),
      stopFailure: "stop failed",
      sendFailure: "send failed",
    });
    await expect(
      bad.model("codex/gpt-6.1-sol", { ...REQUEST, signal: new AbortController().signal }),
    ).rejects.toThrow("send failed");
  });

  test("the removal has finished by the time the question returns", async () => {
    const order: string[] = [];
    const f = harness({
      kind: kind(order, async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`discard:${id}`);
      }),
    });
    const result = f.model("codex/gpt-6.1-sol", {
      ...REQUEST,
      signal: new AbortController().signal,
    });
    await f.sent;
    f.pending.get(f.sends[0]!.sessionId)!.resolve({ ok: true, reason: "completed", text: "{}" });
    await result;
    expect(order).toEqual([`discard:${f.sends[0]!.sessionId}`]);
  });

  test("a kind with its own messages says them, never the notice reply's", async () => {
    const order: string[] = [];
    const messages = {
      invalidModel: "设置无效",
      notReady: "没准备好",
      changed: "环境变了",
      cancelled: "取消了",
      failed: "没有回答",
    };
    const own = { ...kind(order), messages };
    const message = async (run: () => Promise<string>) =>
      run().then(
        () => "",
        (error: Error) => error.message,
      );
    const signal = () => new AbortController().signal;
    const bad = harness({ kind: own });
    expect(await message(() => bad.model("codex/", { ...REQUEST, signal: signal() }))).toBe(
      "设置无效",
    );
    const unavailable = createPetExternalReplyModel({
      service: () => null,
      cwd: "/unused",
      kind: own,
    });
    expect(
      await message(() => unavailable("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() })),
    ).toBe("没准备好");
    let epoch = 1;
    const moving = createPetExternalReplyModel({
      service: () =>
        ({
          epoch,
          ensure: async () => {
            epoch = 2;
            return {};
          },
          send: async () => ({ ok: true, reason: "completed", text: "{}" }),
          stop: async () => undefined,
        }) as never,
      cwd: "/unused",
      kind: own,
    });
    expect(await message(() => moving("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "环境变了",
    );
    const f = harness({ kind: own });
    const result = f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() });
    await f.sent;
    f.pending.get(f.sends[0]!.sessionId)!.resolve({ ok: false, reason: "model_error", text: "" });
    expect(await message(() => result)).toBe("没有回答");
    // The notice reply keeps its own words, exactly.
    const notice = createPetExternalReplyModel({ service: () => null, cwd: "/unused" });
    expect(await message(() => notice("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "外部通知回复模型尚未就绪，未切换到 API 模型。",
    );
  });

  test("each failure carries its reason; only the runtime's own words are marked as its own", async () => {
    const own = {
      ...kind([]),
      messages: {
        invalidModel: "设置无效",
        notReady: "没准备好",
        changed: "环境变了",
        cancelled: "取消了",
        failed: "没有回答",
      },
    };
    const signal = () => new AbortController().signal;
    const why = (run: Promise<unknown>) =>
      run.then(
        () => "answered",
        (error: unknown) =>
          error instanceof ExternalReplyError
            ? `${error.code}: ${error.message}`
            : `other: ${(error as Error).message}`,
      );
    const bad = harness({ kind: own });
    expect(await why(bad.model("codex/", { ...REQUEST, signal: signal() }))).toBe(
      "invalid-model: 设置无效",
    );
    const missing = createPetExternalReplyModel({ service: () => null, cwd: "/unused", kind: own });
    expect(await why(missing("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "not-ready: 没准备好",
    );
    let epoch = 1;
    const moving = createPetExternalReplyModel({
      service: () =>
        ({
          epoch,
          ensure: async () => {
            epoch = 2;
            return {};
          },
          send: async () => ({ ok: true, reason: "completed", text: "{}" }),
          stop: async () => undefined,
        }) as never,
      cwd: "/unused",
      kind: own,
    });
    expect(await why(moving("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "changed: 环境变了",
    );
    const bare = new BareSignal();
    const never = createPetExternalReplyModel({
      service: () =>
        ({
          epoch: 1,
          ensure: async () => ({}),
          send: () => {
            queueMicrotask(() => bare.abort());
            return new Promise(() => {});
          },
          stop: async () => undefined,
        }) as never,
      cwd: "/unused",
      kind: own,
    });
    expect(
      await why(never("codex/gpt-6.1-sol", { ...REQUEST, signal: bare as unknown as AbortSignal })),
    ).toBe("cancelled: 取消了");
    const ended = async (text: string) => {
      const f = harness({ kind: own });
      const result = f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() });
      await f.sent;
      f.pending.get(f.sends[0]!.sessionId)!.resolve({ ok: false, reason: "model_error", text });
      return why(result);
    };
    expect(await ended("")).toBe("no-answer: 没有回答");
    expect(await ended("Codex 未登录")).toBe("reported: Codex 未登录");
    // A runtime that could not start or take the question has no reason of the question's own.
    const broken = harness({ kind: own, ensureFailure: "spawn codex ENOENT" });
    expect(await why(broken.model("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "other: spawn codex ENOENT",
    );
  });

  test("a question that never reached the runtime leaves nothing to remove", async () => {
    const order: string[] = [];
    const f = harness({ kind: kind(order) });
    const controller = new AbortController();
    controller.abort(new Error("Already expired"));
    await expect(
      f.model("codex/gpt-6.1-sol", { ...REQUEST, signal: controller.signal }),
    ).rejects.toThrow("Already expired");
    expect(order).toEqual([]);
  });
});

describe("what a notice reply says when it fails", () => {
  type Service = Pick<ExternalRuntimeControl, "epoch" | "ensure" | "send" | "stop">;
  const service = (overrides: Partial<Record<keyof Service, unknown>> = {}) =>
    ({
      epoch: 1,
      ensure: async () => ({}),
      send: async () => ({ ok: true, reason: "completed", text: "{}" }),
      stop: async () => undefined,
      ...overrides,
    }) as unknown as Service;
  const reason = (run: Promise<unknown>) =>
    run.then(
      () => "answered",
      (error: Error) => error.message,
    );
  const signal = () => new AbortController().signal;

  test("each failure says its whole sentence", async () => {
    const ready = createPetExternalReplyModel({ service: () => service(), cwd: "/unused" });
    expect(await reason(ready("codex/", { ...REQUEST, signal: signal() }))).toBe(
      "外部通知回复模型配置无效，未切换到 API 模型。",
    );

    const missing = createPetExternalReplyModel({ service: () => null, cwd: "/unused" });
    expect(await reason(missing("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "外部通知回复模型尚未就绪，未切换到 API 模型。",
    );

    // The runtime is replaced while the hidden Session starts.
    let current: Service = service({
      ensure: async () => {
        current = service({ epoch: 2 });
        return {};
      },
    });
    const replaced = createPetExternalReplyModel({ service: () => current, cwd: "/unused" });
    expect(await reason(replaced("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "通知回复运行环境已改变，请重试。",
    );

    const bare = new BareSignal();
    const never = createPetExternalReplyModel({
      service: () =>
        service({
          send: () => {
            queueMicrotask(() => bare.abort());
            return new Promise(() => {});
          },
        }),
      cwd: "/unused",
    });
    expect(
      await reason(
        never("codex/gpt-6.1-sol", { ...REQUEST, signal: bare as unknown as AbortSignal }),
      ),
    ).toBe("通知回复解读已取消。");

    const silent = createPetExternalReplyModel({
      service: () =>
        service({ send: async () => ({ ok: false, reason: "model_error", text: "" }) }),
      cwd: "/unused",
    });
    expect(await reason(silent("codex/gpt-6.1-sol", { ...REQUEST, signal: signal() }))).toBe(
      "外部通知回复解读失败，未切换到 API 模型。",
    );
  });
});

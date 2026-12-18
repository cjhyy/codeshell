/**
 * Q-06: an external session hands its browser to the user, the user hands it
 * back, and the session must continue exactly once. The handoff is followed in
 * Main (an interactive tool), while the provider, Goal and mailbox live in the
 * Host. Main runs here as a separate process with its own core singletons.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { notificationQueue } from "@cjhyy/code-shell-core/internal";
import type { ExternalRuntimeTurnInput } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { nodePrivatePort } from "../../host/native-peer.js";
import { ExternalProjectTrust } from "../../host/composition/external-project-trust.js";
import { HostedExternalRuntimePorts } from "../../host/composition/external-runtime-port.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import type { ForwardedBrowserResult } from "../../shared/external-runtime-port.js";
import { createExternalRuntimeBackgroundWork } from "../external-runtime-background-work.js";
import { ExternalRuntimeLifecycle } from "../external-runtime-lifecycle.js";
import { ExternalRuntimeMainCallbacks } from "../external-runtime-main-callbacks.js";
import {
  NativeExternalRuntimePorts,
  type ExternalRuntimePortBinding,
} from "./external-runtime-authority-port.js";
import type { ExternalRuntimeResultSource } from "./external-runtime-browser-results.js";

const sessionId = "sess-1";
const RETURN_MARKER = "Q06-return-only";
const RETURNED = {
  state: "returned",
  extra: { resumedSnapshot: { elements: [], title: RETURN_MARKER } },
};

let home: string;
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  home = mkdtempSync(join(tmpdir(), "q06-browser-return-"));
  process.env.CODE_SHELL_HOME = home;
});
afterEach(() => {
  notificationQueue.reset(sessionId);
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setTimeout(r, 0));
}

type MainState = {
  pending: boolean;
  handoffs: string[];
  otherPending: boolean;
  running: boolean;
};

/** The Main process (real authority port + real browser_act) and the Host lifecycle here. */
async function harness(kind: "codex" | "claude-code") {
  const ready = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<string>();
  const forwarded: unknown[] = [];
  const replies = new Map<string, PromiseWithResolvers<any>>();
  let receive: ((message: unknown) => void) | undefined;
  let closed: (() => void) | undefined;
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../__fixtures__/external-runtime-browser-return-main.ts"),
    ],
    {
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, Q06_SESSION_ID: sessionId },
      ipc(message: any) {
        if (message.wire) {
          if (message.wire.type === "call" && message.wire.method === "background/result")
            forwarded.push(message.wire.input);
          return receive?.(message.wire);
        }
        if (message.test === "ready") ready.resolve();
        if (message.test === "settled") settled.resolve(message.status);
        replies.get(message.test)?.resolve(message);
      },
      onExit(_proc, code) {
        if (code) ready.reject(Error(`Main fixture exited ${code}`));
        closed?.();
      },
    },
  );
  function ask<T>(test: string, reply = test): Promise<T> {
    const answer = Promise.withResolvers<T>();
    replies.set(reply, answer);
    child.send({ test });
    return answer.promise;
  }
  const ports = new HostedExternalRuntimePorts(
    async () => {},
    new OutputHistoryFence(),
    new ExternalProjectTrust(async () => "trusted"),
  );
  ports.bind("authority", sessionId, "/tmp/q06-project", {
    send: (wire) => child.send({ wire }),
    listen: (rx, close) => {
      receive = rx;
      closed = close;
    },
    close: () => {},
  });
  const port = ports.get("authority");
  const work = createExternalRuntimeBackgroundWork();
  const inputs: ExternalRuntimeTurnInput[] = [];
  const events: StreamEvent[] = [];
  const control = {
    accepts: true,
    /** The provider's first turn asks Main for a takeover, then may keep running. */
    firstTurn: undefined as undefined | (() => Promise<void>),
    released: Promise.withResolvers<void>(),
  };
  const lifecycle = new ExternalRuntimeLifecycle(
    {
      featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }) as never,
      mainCallbacks: new ExternalRuntimeMainCallbacks(),
      registerSession: () => {},
      releaseSession: () => {},
      emit: (_id, event) => events.push(event),
      readMainAuthority: () => ({ projectTrusted: true }),
      prepareRuntimeLaunch: async () => ({
        command: "/test/bin/codex",
        env: { PATH: "/test/bin" },
      }),
      backgroundWork: work,
      captureHistoryWrite: () => () => {},
      beforeInterrupt: () => {},
      openProviderTurn: (_id, signal) => port.openTurn(signal),
      // As the Host composition: every interactive tool crosses the private port.
      createMainToolDispatch: () => (request, call) =>
        port.currentTurn().executeTool(request, call),
      startSession: (async (args: any) => {
        let generation = 0;
        return {
          kind: args.kind,
          businessSessionId: args.businessSessionId,
          runtimeSessionId: "runtime-1",
          listTools: () => [],
          send: async (input: ExternalRuntimeTurnInput, onEvent?: (event: StreamEvent) => void) => {
            inputs.push(input);
            const turn = generation;
            if (inputs.length === 1) await control.firstTurn?.();
            const emit = onEvent ?? args.hooks?.onEvent;
            // Not accepted: the input pipe failed before the provider took the turn.
            if (!control.accepts) emit?.({ type: "error", error: "input pipe closed" });
            emit?.({
              type: "turn_complete",
              reason: !control.accepts
                ? "model_error"
                : generation === turn
                  ? "completed"
                  : "aborted_streaming",
            });
            return { done: Promise.resolve(), ...(control.accepts ? { accepted: true } : {}) };
          },
          interrupt: async () => {
            generation++;
            control.released.resolve();
          },
          releaseIdle: async () => false,
          close: async () => {
            generation++;
          },
        };
      }) as never,
    },
    {
      offer: () => undefined,
      presentCodex: (async () => undefined) as never,
      presentClaude: (async () => undefined) as never,
    },
  );
  await ready.promise;
  await port.readAuthority();
  await port.register();
  await lifecycle.start({ kind, sessionId, cwd: "/tmp/q06-project", ownerWebContentsId: 77 });
  return {
    child,
    port,
    work,
    lifecycle,
    inputs,
    events,
    control,
    forwarded,
    settled: settled.promise,
    returnBrowser: (end: Record<string, unknown> = RETURNED) =>
      child.send({ test: "settle", ...end }),
    revoke: () => child.send({ test: "revoke" }),
    strangers: () => ask<void>("strangers"),
    mainState: () => ask<MainState>("query", "state"),
    /** Starts the first turn and resolves once Main has opened the handoff. */
    async launch(early: boolean) {
      const receipt = Promise.withResolvers<unknown>();
      control.firstTurn = async () => {
        try {
          receipt.resolve(
            await port.currentTurn().executeTool(
              {
                name: "browser_act",
                args: { action: "request_takeover", reason: "user-request" },
                modelSupportsVision: false,
              },
              {},
            ),
          );
        } catch (error) {
          receipt.reject(error);
          throw error;
        }
        if (early) await control.released.promise;
      };
      const first = lifecycle.send(sessionId, { text: "launch" }, 77);
      expect(JSON.stringify(await receipt.promise)).toContain("waiting");
      if (!early) await first;
      // Wrapped: returning the bare promise would make the caller await the whole turn.
      return { first };
    },
    async close() {
      control.released.resolve();
      await lifecycle.stopAll();
      ports.close();
      if (child.exitCode === null) child.send({ test: "end" });
      await child.exited;
    },
  };
}

for (const kind of ["codex", "claude-code"] as const) {
  for (const when of ["early", "idle"] as const) {
    test(`${kind} continues exactly once after a ${when} browser return`, async () => {
      const h = await harness(kind);
      try {
        const { first } = await h.launch(when === "early");
        h.returnBrowser();
        expect(await h.settled).toBe("completed");
        await settle();
        if (when === "early") {
          // The first turn is still running: the result waits for its terminal.
          expect(h.inputs).toHaveLength(1);
          h.control.released.resolve();
        }
        await first;
        await settle();
        await h.port.readAuthority();
        expect(h.inputs).toHaveLength(2);
        expect(h.inputs[1]!.injected).toBe(true);
        expect(h.inputs[1]!.text).toContain("The user returned the browser");
        expect(h.inputs[1]!.text).toContain(RETURN_MARKER);
        expect(h.forwarded).toHaveLength(1);
        expect(h.work.hasPending(sessionId)).toBe(false);
        const main = await h.mainState();
        expect(main).toMatchObject({ pending: false, running: false, handoffs: [] });
        await settle();
        expect(h.inputs).toHaveLength(2);
      } finally {
        await h.close();
      }
    }, 20_000);
  }
}

test("Stop keeps a returned browser for the next user turn", async () => {
  const h = await harness("codex");
  try {
    const { first } = await h.launch(true);
    await h.lifecycle.interrupt(sessionId, 77);
    await first;
    h.returnBrowser();
    await h.settled;
    await settle();
    await h.port.readAuthority();
    expect(h.inputs).toHaveLength(1);
    expect(h.work.hasPending(sessionId)).toBe(true);
    await h.lifecycle.send(sessionId, { text: "go on" }, 77);
    await settle();
    expect(h.inputs).toHaveLength(2);
    expect(h.inputs[1]!.text).toContain(RETURN_MARKER);
    expect(h.work.hasPending(sessionId)).toBe(false);
    expect(h.forwarded).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 20_000);

test("a continuation the provider does not accept stays queued once", async () => {
  const h = await harness("claude-code");
  try {
    await h.launch(false);
    h.control.accepts = false;
    h.returnBrowser();
    await h.settled;
    await settle();
    await h.port.readAuthority();
    expect(h.inputs).toHaveLength(2);
    expect(h.work.hasPending(sessionId)).toBe(true);
    h.control.accepts = true;
    // The failed transport faults the runtime; its replacement receives the result once.
    await h.lifecycle.start({
      kind: "claude-code",
      sessionId,
      cwd: "/tmp/q06-project",
      ownerWebContentsId: 77,
    });
    await settle();
    await h.port.readAuthority();
    expect(h.inputs).toHaveLength(3);
    expect(h.inputs[2]!.injected).toBe(true);
    expect(h.inputs[2]!.text).toContain(RETURN_MARKER);
    expect(h.work.hasPending(sessionId)).toBe(false);
    expect(h.forwarded).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 20_000);

for (const [state, status] of [
  ["cancelled", "cancelled"],
  ["vanished", "failed"],
] as const) {
  test(`a ${state} handoff still reaches the session as ${status}`, async () => {
    const h = await harness("codex");
    try {
      await h.launch(false);
      h.returnBrowser({ state });
      expect(await h.settled).toBe(status);
      await settle();
      await h.port.readAuthority();
      expect(h.inputs).toHaveLength(2);
      expect(h.inputs[1]!.text).not.toContain(RETURN_MARKER);
      expect(h.inputs[1]!.text).toContain(
        status === "cancelled" ? "handoff was cancelled" : "without a usable observation",
      );
      expect((await h.mainState()).pending).toBe(false);
    } finally {
      await h.close();
    }
  }, 20_000);
}

test("revoked Main authority keeps the result in Main and never wakes the Host", async () => {
  const h = await harness("codex");
  try {
    await h.launch(false);
    h.revoke();
    h.returnBrowser();
    await h.settled;
    await settle();
    expect(h.forwarded).toHaveLength(0);
    expect(h.inputs).toHaveLength(1);
    expect(h.work.hasPending(sessionId)).toBe(false);
    expect((await h.mainState()).pending).toBe(true);
  } finally {
    await h.close();
  }
}, 20_000);

test("only this session's own Main handoff jobs cross its port", async () => {
  const h = await harness("codex");
  try {
    await h.strangers();
    await settle();
    expect(h.forwarded).toHaveLength(0);
    const main = await h.mainState();
    expect(main.otherPending).toBe(true);
    expect(main.handoffs.sort()).toEqual(["browser-handoff-forged", "job-not-a-handoff"]);
    expect(h.inputs).toHaveLength(0);
    expect(h.work.hasPending(sessionId)).toBe(false);
  } finally {
    await h.close();
  }
}, 20_000);

/** In-process port contract with a scripted source: claim, refusal, replay and release. */
test("the authority port forwards serially, restores on refusal and deduplicates replays", async () => {
  const restored: number[] = [];
  const acknowledged: number[] = [];
  let listener: (() => void) | undefined;
  let unsubscribed = 0;
  const queue: ForwardedBrowserResult[][] = [];
  const source: ExternalRuntimeResultSource = {
    watch: (_id, changed) => {
      listener = changed;
      return () => {
        unsubscribed++;
        listener = undefined;
      };
    },
    take: () => {
      const results = queue.shift();
      if (!results) return undefined;
      return {
        results,
        acknowledge: () => acknowledged.push(results.length),
        restore: () => {
          queue.unshift(results);
          restored.push(results.length);
          return results.length;
        },
      };
    },
  };
  const enqueued: string[] = [];
  const main = new NativeExternalRuntimePorts(source);
  let refuse = false;
  const host = new HostedExternalRuntimePorts(
    async () => {},
    new OutputHistoryFence(),
    new ExternalProjectTrust(async () => "trusted"),
    {
      enqueue: ((item: { agentId: string }, id: string) => {
        if (refuse) return undefined;
        enqueued.push(`${id}:${item.agentId}`);
        return {};
      }) as never,
    },
  );
  const binding: ExternalRuntimePortBinding = {
    sessionId,
    cwd: "/fixture",
    mainRoot: "/fixture",
    assertCurrent() {},
    executeTool: async () => ({}),
    services: {
      readMainAuthority: () => ({ projectTrusted: true }),
      registerSession() {},
      releaseSession() {},
    },
  };
  const result = (id: string): ForwardedBrowserResult => ({
    id,
    agentId: `browser-handoff-${id}`,
    status: "completed",
    finalText: "returned",
    enqueuedAt: 1,
  });
  const { port1, port2 } = new MessageChannel();
  main.open(binding, nodePrivatePort(port1));
  host.bind("p", sessionId, "/fixture", nodePrivatePort(port2));
  const client = host.get("p");
  try {
    // Before registration nothing is watched, so nothing crosses.
    // Two batches waiting before registration drain in one serial pass.
    queue.push([result("a")], [result("z")]);
    await settle();
    expect(enqueued).toEqual([]);
    await client.readAuthority();
    await client.register();
    await settle();
    expect(enqueued).toEqual([`${sessionId}:browser-handoff-a`, `${sessionId}:browser-handoff-z`]);
    expect(acknowledged).toEqual([1, 1]);
    // A replay of the same Main envelope (lost reply) is accepted but not re-enqueued.
    queue.push([result("a"), result("b")]);
    listener?.();
    await settle();
    expect(enqueued.slice(2)).toEqual([`${sessionId}:browser-handoff-b`]);
    // A Host mailbox that refuses leaves the result with Main for the next attempt.
    refuse = true;
    queue.push([result("c")]);
    listener?.();
    await settle();
    expect(restored).toEqual([1]);
    expect(queue).toHaveLength(1);
    expect(enqueued).toHaveLength(3);
    await client.release();
    await settle();
    expect(unsubscribed).toBe(1);
    expect(listener).toBeUndefined();
  } finally {
    host.close();
    main.disconnect();
  }
});

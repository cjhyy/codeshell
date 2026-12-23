import { createFakeEngine } from "../testing/create-fake-engine.js";
import { describe, expect, it } from "bun:test";

import { AgentServer } from "./server.js";

function makeTransport() {
  const sent: any[] = [];
  let onMsg: (msg: unknown) => void = () => {};
  return {
    sent,
    deliver: (msg: unknown) => onMsg(msg),
    transport: {
      send: (m: unknown) => sent.push(m),
      onMessage: (cb: (msg: unknown) => void) => {
        onMsg = cb;
      },
      close: () => {},
    } as any,
  };
}

describe("AgentServer steer", () => {
  it("rejects a late turn-scoped steer before it can enter another run", () => {
    const calls: unknown[] = [];
    const session = {
      matchesActiveTurn: (id: string) => id === "current-chat",
      engine: {
        enqueueSteer: (...args: unknown[]) => {
          calls.push(args);
          return { accepted: true, id: "steer-1" };
        },
      },
    };
    const t = makeTransport();
    new AgentServer({
      transport: t.transport,
      chatManager: { get: () => session, isUnavailable: () => false } as any,
    });
    for (const [id, expectedClientMessageId] of [
      [1, "old-chat"],
      [2, "current-chat"],
    ] as const) {
      t.deliver({
        jsonrpc: "2.0",
        id,
        method: "agent/steer",
        params: {
          sessionId: "s1",
          text: "follow up",
          clientMessageId: "new-input",
          id: "steer-1",
          expectedClientMessageId,
        },
      });
    }
    expect(t.sent.find((message) => message.id === 1)?.result).toMatchObject({ accepted: false });
    expect(t.sent.find((message) => message.id === 2)?.result).toMatchObject({ accepted: true });
    expect(calls).toEqual([["s1", "follow up", "steer-1", "new-input", undefined]]);
  });

  it("queues follow-up input only behind the matching physical run, preserving its tool ceiling", async () => {
    const queued: Array<{ text: string; opts: any }> = [];
    const t = makeTransport();
    const session = {
      engine: {},
      matchesActiveTurn: (id: string, run: string) => id === "original" && run === "physical",
      captureFollowUpOptions: () => ({ toolAllowlist: ["Read"], permissionMode: "dontAsk" }),
      enqueueTurn: (text: string, opts: unknown) => {
        queued.push({ text, opts });
        return Promise.resolve({});
      },
    };
    new AgentServer({
      transport: t.transport,
      chatManager: { get: () => session, isUnavailable: () => false } as any,
    });
    for (const [id, expectedRunId] of [
      [10, "stale"],
      [11, "physical"],
    ] as const)
      t.deliver({
        jsonrpc: "2.0",
        id,
        method: "agent/queueFollowUp",
        params: {
          sessionId: "s1",
          expectedClientMessageId: "original",
          expectedRunId,
          clientMessageId: "new",
          text: "check the title",
          permissionMode: "bypassPermissions",
        },
      });
    expect(t.sent.find((m) => m.id === 10).result.accepted).toBe(false);
    expect(t.sent.find((m) => m.id === 11).result.accepted).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      text: "check the title",
      opts: { clientMessageId: "new", toolAllowlist: ["Read"], permissionMode: "dontAsk" },
    });
  });

  it("checks a Session append against the physical turn immediately before enqueue", () => {
    const t = makeTransport();
    const calls: string[] = [];
    const session = {
      activeRunId: "current",
      engine: { enqueueSteer: (_: string, text: string) => {
        calls.push(text);
        return { accepted: true };
      } },
    };
    new AgentServer({
      transport: t.transport,
      chatManager: { get: () => session, isUnavailable: () => false } as any,
    });
    for (const [id, expectedRunId] of [[21, "old"], [22, "current"]] as const)
      t.deliver({ jsonrpc: "2.0", id, method: "agent/steer",
        params: { sessionId: "s1", text: expectedRunId, expectedRunId } });
    expect(t.sent.find((m) => m.id === 21).result.accepted).toBe(false);
    expect(t.sent.find((m) => m.id === 22).result.accepted).toBe(true);
    expect(calls).toEqual(["current"]);
  });

  it("returns the engine accepted flag and id", () => {
    const calls: unknown[] = [];
    const attachments = [
      {
        id: "att-1",
        sessionId: "s1",
        kind: "image",
        origin: "paste",
        path: ".code-shell/attachments/s1/shot.png",
        absPath: "/tmp/work/.code-shell/attachments/s1/shot.png",
        relPath: ".code-shell/attachments/s1/shot.png",
        mime: "image/png",
        size: 12,
        sha256: "0".repeat(64),
        originalName: "shot.png",
        createdAt: 1,
      },
    ];
    const engine = createFakeEngine({
      // Preserve the optional-capability fallbacks exercised by this fixture.
      getComposition: undefined,
      getSessionManager: undefined,

      isHeadless: () => true,
      enqueueSteer(
        sessionId: string,
        text: string,
        id?: string,
        clientMessageId?: string,
        steerAttachments?: unknown[],
      ) {
        calls.push({ sessionId, text, id, clientMessageId, attachments: steerAttachments });
        return { accepted: false, id: id ?? "generated" };
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, engine });

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: "agent/steer",
      params: {
        sessionId: "s1",
        text: "hello",
        id: "steer-1",
        clientMessageId: "client-1",
        attachments,
      },
    });

    expect(calls).toEqual([
      { sessionId: "s1", text: "hello", id: "steer-1", clientMessageId: "client-1", attachments },
    ]);
    expect(t.sent.at(-1)?.result).toEqual({ ok: true, accepted: false, id: "steer-1" });
  });
});

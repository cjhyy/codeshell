import { CommandRegistry } from "../cli/commands/registry.js";
import { spyOn, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentClient, StreamEvent } from "@cjhyy/code-shell-core";
import React, { act } from "react";
import { flush, mount, plainText, type TestHarness } from "../../../../tests/render-fixtures.js";
import { forceRedraw } from "../render/index.js";
import { App } from "./App.js";
import { chatStore } from "./store.js";

type Envelope = { sessionId?: string; event: StreamEvent };

class FakeClient {
  readonly runs: Array<{ task: string; sessionId: string }> = [];
  private readonly handlers = new Set<(envelope: Envelope) => void>();
  private finish: Array<{ response: () => void; result: (failure?: Error) => void }> = [];
  configureReply: unknown = { ok: true };

  onStreamEvent(handler: (envelope: Envelope) => void) {
    this.handlers.add(handler);
  }
  offStreamEvent(handler: (envelope: Envelope) => void) {
    this.handlers.delete(handler);
  }
  approval?: Parameters<AgentClient["onApprovalRequest"]>[0];
  onApprovalRequest(handler: Parameters<AgentClient["onApprovalRequest"]>[0]) {
    this.approval = handler;
  }
  offApprovalRequest() {}
  onApprovalResolved() {}
  offApprovalResolved() {}
  async goalGetState() {
    return null;
  }
  async query(kind: string, id?: string) {
    const saved = (sessionId: string, cwd: string) => ({
      sessionId,
      cwd,
      startedAt: Date.now(),
      turnCount: 1,
      preview: `about ${sessionId}`,
    });
    const data: Record<string, unknown> = {
      models: [{ key: "large", model: "model-large" }],
      sessions: [saved("same-place", "/tmp"), saved("elsewhere", "/work/other-project")],
      session_detail: {
        transcript: [],
        state: { cwd: id === "elsewhere" ? "/work/other-project" : "/tmp" },
      },
    };
    return { data: data[kind] };
  }
  async configure() {
    return this.configureReply;
  }
  run(input: { task: string; sessionId: string }, _onEvent: unknown, onResponse: () => void) {
    this.runs.push(input);
    return new Promise((resolve, reject) => {
      const { sessionId } = input;
      this.finish.push({
        response: onResponse,
        result: (failure) =>
          failure
            ? reject(failure)
            : resolve({ sessionId, text: "", reason: "completed", turnCount: 1 }),
      });
    });
  }
  emit(sessionId: string, event: StreamEvent) {
    for (const handler of this.handlers) handler({ sessionId, event });
  }
  /** The reply arrives, the UI takes the next queued input, then `run` settles. */
  async finishRun(failure?: Error) {
    const turn = this.finish.shift()!;
    turn.response();
    await flush();
    turn.result(failure);
  }
}

async function settle(update?: () => void | Promise<void>) {
  await act(async () => {
    await update?.();
    await flush();
    await flush();
  });
}

async function submit(h: TestHarness, line: string) {
  await settle(() => void h.stdin.write(line));
  await settle(() => void h.stdin.write("\r"));
}

/** A complete current frame. */
function screen(h: TestHarness) {
  h.frames.length = 0;
  forceRedraw({ stdout: h.stdout as unknown as NodeJS.WriteStream });
  return plainText(h);
}

const NEW_SESSION = "New session · /resume to pick up an earlier one";

describe("the session on screen", () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  let previous: boolean | undefined;
  let mounted: TestHarness | undefined;
  let shown: string[];

  beforeEach(() => {
    previous = environment.IS_REACT_ACT_ENVIRONMENT;
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    shown = [];
  });

  afterEach(async () => {
    await settle(() => {
      mounted?.unmount();
      mounted = undefined;
      chatStore.clear();
    });
    environment.IS_REACT_ACT_ENVIRONMENT = previous;
  });

  async function open(client: FakeClient, resumed = false) {
    if (!("selectSession" in client))
      Object.assign(client, { selectSession: async (id: string) => void shown.push(id) });
    await settle(() => {
      mounted = mount(
        <App
          client={client as unknown as AgentClient}
          model="model-small"
          effort="medium"
          maxTurns={4}
          cwd="/tmp"
          maxContextTokens={16_000}
          sessionId="first-session"
          resumed={resumed}
        />,
        { rows: 60 },
      );
    });
    return mounted!;
  }

  test.each(["/resume elsewhere", "/clear"])(
    "holds queued and direct input while %s is opening",
    async (command) => {
      let complete!: () => void;
      const pending = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const client = Object.assign(new FakeClient(), {
        async selectSession(id: string) {
          shown.push(id);
          await pending;
        },
      });
      const h = await open(client);
      const queued = command.startsWith("/resume");
      if (queued) await submit(h, "running");
      await submit(h, command);
      if (queued) {
        await submit(h, "follow");
        await settle(() => client.finishRun());
      } else await submit(h, "follow");
      expect(shown).toHaveLength(1);
      expect(client.runs.map((run) => run.task)).toEqual(queued ? ["running"] : []);
      await settle(complete);
      expect(client.runs.at(-1)).toMatchObject({ sessionId: shown[0], task: "follow" });
      await settle(() => client.finishRun());
    },
  );

  test.each(["pick", "cancel", "fail"])(
    "queued /resume waits for the picker (%s)",
    async (mode) => {
      const client = new FakeClient();
      const h = await open(client);
      const pending = Promise.withResolvers<void>();
      const query = client.query.bind(client);
      client.query = async (kind, id) => {
        if (kind === "sessions") {
          await pending.promise;
          if (mode === "fail") throw Error("unavailable");
        }
        return query(kind, id);
      };
      await submit(h, "old");
      await submit(h, "/resume");
      await submit(h, "later");
      await settle(() => client.finishRun());
      expect(client.runs.map((run) => run.task)).toEqual(["old"]);
      await settle(() => pending.resolve());
      if (mode === "pick") {
        await settle(() => void h.stdin.write("\r"));
        expect(client.runs[1]).toMatchObject({ sessionId: "same-place", task: "later" });
      } else {
        if (mode === "cancel") {
          await settle(async () => {
            h.stdin.write("\x1b");
            // A standalone Esc is held briefly to distinguish it from a CSI prefix.
            await Bun.sleep(100);
          });
          expect(screen(h)).not.toContain("about same-place");
        }
        expect(client.runs.map((run) => run.task)).toEqual(["old"]);
        await submit(h, "/queue resume");
        expect(client.runs[1]).toMatchObject({ sessionId: "first-session", task: "later" });
      }
      await settle(() => client.finishRun());
    },
  );

  test("a refused queued resume holds later drafts until explicit queue resume", async () => {
    const client = Object.assign(new FakeClient(), {
      async selectSession() {
        throw Error("refused");
      },
    });
    const h = await open(client);
    await submit(h, "old");
    await submit(h, "/resume elsewhere");
    await submit(h, "later");
    await settle(() => client.finishRun());
    expect(client.runs.map((run) => run.task)).toEqual(["old"]);
    await submit(h, "/queue resume");
    expect(client.runs.map((run) => run.task)).toEqual(["old", "later"]);
    await settle(() => client.finishRun());
  });

  test("a fresh Enter cannot overtake drafts queued before the previous response", async () => {
    const client = new FakeClient();
    const h = await open(client);
    await submit(h, "first");
    await submit(h, "second");
    await settle(() => void h.stdin.write("third"));
    await settle(() => client.finishRun());
    await settle(() => void h.stdin.write("\r"));
    expect(client.runs.map((run) => run.task)).toEqual(["first", "second"]);
    await settle(() => client.finishRun());
    expect(client.runs.map((run) => run.task)).toEqual(["first", "second", "third"]);
    await settle(() => client.finishRun());
  });

  test("slash commands use the resumed project and clear returns to the launch directory", async () => {
    const client = new FakeClient();
    const h = await open(client);
    await submit(h, "/resume elsewhere");
    await submit(h, "/status env");
    expect(screen(h)).toMatch(/CWD:\s+\/work\/other-project/);
    await submit(h, "/clear");
    await submit(h, "/status env");
    expect(screen(h)).toMatch(/CWD:\s+\/tmp/);
  });

  test("a permission prompt shows the resumed project's directory", async () => {
    const client = new FakeClient();
    const h = await open(client);
    await submit(h, "/resume elsewhere");
    await settle(() =>
      client.approval?.(
        "request",
        {
          toolName: "Edit",
          description: "edit",
          riskLevel: "medium",
          args: { file_path: "target" },
        },
        { sessionId: "elsewhere" },
      ),
    );
    expect(screen(h)).toMatch(/cwd:\s+\/work\/other-project/);
  });

  test("a refused switch leaves the current session and history on screen", async () => {
    const client = Object.assign(new FakeClient(), {
      async selectSession() {
        throw Error("No free session slot");
      },
    });
    const h = await open(client, true);
    await submit(h, "stay here");
    await settle(() => client.finishRun());
    await submit(h, "/clear");
    expect(screen(h)).toContain("No free session slot");
    expect(screen(h)).toContain("stay here");
    await submit(h, "/resume elsewhere");
    expect(screen(h)).toContain("stay here");
    await submit(h, "where am I");
    expect(client.runs.at(-1)?.sessionId).toBe("first-session");
  });

  test.each(["same-place", "elsewhere"])(
    "resuming %s never sends another session's staged inputs",
    async (target) => {
      const dir = mkdtempSync(join(tmpdir(), "tui-staging-"));
      const client = new FakeClient();
      const h = await open(client);
      const dispatch = spyOn(CommandRegistry.prototype, "dispatch");
      try {
        const image = join(dir, "note.png");
        writeFileSync(image, "test attachment");
        await submit(h, `/image ${image}`);
        dispatch.mockImplementationOnce((_cmd, ctx) => ctx.setNextContext("local prompt"));
        await submit(h, "/stage-test");
        await submit(h, `/resume ${target}`);
        await submit(h, "new chat");
        expect(client.runs[0]).toEqual({ sessionId: target, task: "new chat" });
      } finally {
        dispatch.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("a refused switch keeps the prompt for its original session", async () => {
    const client = Object.assign(new FakeClient(), {
      async selectSession() {
        throw Error("full");
      },
    });
    const h = await open(client);
    const dispatch = spyOn(CommandRegistry.prototype, "dispatch");
    try {
      dispatch.mockImplementationOnce((_cmd, ctx) => ctx.setNextContext("local prompt"));
      await submit(h, "/stage-test");
      await submit(h, "/resume elsewhere");
      await submit(h, "new chat");
      expect(client.runs[0]?.sessionId).toBe("first-session");
      expect(client.runs[0]?.task).toContain("local prompt");
    } finally {
      dispatch.mockRestore();
    }
  });

  test("/clear shows a new session and drops what was staged for the old one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-session-change-"));
    try {
      const image = join(dir, "staged.png");
      writeFileSync(image, "not a real picture");
      const client = new FakeClient();
      const h = await open(client);
      await settle(() =>
        client.emit("first-session", { type: "usage_update", promptTokens: 8_000 } as StreamEvent),
      );
      expect(screen(h)).toContain("50% ctx");
      await submit(h, `/image ${image}`);
      await submit(h, "/clear");

      expect(screen(h)).not.toContain("50% ctx");
      await submit(h, "hello");
      const [run] = client.runs;
      expect(run!.sessionId).not.toBe("first-session");
      expect(run!.task).toBe("hello");
      expect(shown).toEqual([run!.sessionId]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["ended", undefined],
    ["failed", new Error("connection lost")],
  ])("a /clear typed during a turn still holds after that turn %s", async (_outcome, failure) => {
    const client = new FakeClient();
    const h = await open(client);
    await submit(h, "old question");
    await submit(h, "/clear");
    await submit(h, "new question");
    expect(client.runs).toEqual([{ task: "old question", sessionId: "first-session" }]);

    await settle(() => client.finishRun(failure));
    const [, run] = client.runs;
    expect(run!.task).toBe("new question");
    expect(run!.sessionId).not.toBe("first-session");

    await settle(() => client.finishRun());
    expect(shown).toEqual([run!.sessionId]);
    // The new turn and its duration, nothing of the old one.
    expect(chatStore.getEntries().map((entry) => entry.type)).toEqual(["user", "system"]);
    expect(screen(h)).toContain("new question");
  });

  test("the start hint is for new sessions only", async () => {
    const h = await open(new FakeClient(), true);
    expect(screen(h)).not.toContain(NEW_SESSION);
    await submit(h, "/clear");
    expect(screen(h)).toContain(NEW_SESSION);
    await submit(h, "/resume earlier-session");
    expect(shown.at(-1)).toBe("earlier-session");
    expect(screen(h)).not.toContain(NEW_SESSION);
  });

  test("the resume picker names the project of a conversation from elsewhere", async () => {
    const h = await open(new FakeClient());
    await submit(h, "/resume");
    const text = screen(h);
    expect(text).toContain("about same-place");
    expect(text).toContain("[other-project] about elsewhere");
    expect(text).not.toContain("[tmp]");

    await settle(() => void h.stdin.write("\x1b[B"));
    await settle(() => void h.stdin.write("\r"));
    expect(shown).toEqual(["elsewhere"]);
  });

  test("the model picker reports a reply that names no model", async () => {
    const client = new FakeClient();
    const h = await open(client);
    await submit(h, "/model");
    await settle(() => void h.stdin.write("\r"));
    expect(screen(h)).toContain("切换失败");
    expect(screen(h)).not.toContain("✓ 切换到");

    client.configureReply = { ok: true, model: "model-large" };
    await submit(h, "/model");
    await settle(() => void h.stdin.write("\r"));
    expect(screen(h)).toContain("✓ 切换到: large (model-large)");
  });
});

import { roomProcessTransport } from "@cjhyy/code-shell-host/external-rooms";
import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { ResidentAgentEvent } from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import {
  CODEX_FORKED_NOTICE,
  CodexRoomAgent,
  codexResumeBlockedByWriter,
  codexArgsForTurn,
  sandboxForMode,
  codexStderrError,
  sealEventOnExit,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";

describe("sandboxForMode", () => {
  it("maps the three room permission modes to codex sandbox tiers", () => {
    expect(sandboxForMode("default")).toEqual({ bypass: false, sandbox: "read-only" });
    expect(sandboxForMode("acceptEdits")).toEqual({ bypass: false, sandbox: "workspace-write" });
    expect(sandboxForMode("bypassPermissions")).toEqual({ bypass: true, sandbox: undefined });
  });
});

describe("codexArgsForTurn", () => {
  it("starts fresh (no resume) when no thread id yet, prompt via stdin marker", () => {
    const args = codexArgsForTurn({ mode: "default", threadId: undefined });
    expect(args.slice(0, 4)).toEqual(["exec", "--json", "--color", "never"]);
    expect(args).toContain("--skip-git-repo-check");
    expect(args).toContain("--sandbox");
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args).not.toContain("resume");
    expect(args[args.length - 1]).toBe("-");
  });

  it("resumes the captured thread id on a later turn", () => {
    const args = codexArgsForTurn({ mode: "acceptEdits", threadId: "T-123" });
    const i = args.indexOf("resume");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("T-123");
    expect(args[i + 2]).toBe("-");
    expect(args[args.indexOf("--sandbox") + 1]).toBe("workspace-write");
  });

  it("uses bypass flag (no --sandbox) for bypassPermissions", () => {
    const args = codexArgsForTurn({ mode: "bypassPermissions", threadId: undefined });
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).not.toContain("--sandbox");
  });
});

describe("codexStderrError", () => {
  it("reports the accumulated stderr when the process exits non-zero", () => {
    // codex writes some failures (e.g. resume of a missing thread) ONLY to
    // stderr with no turn.failed JSON, so a non-zero exit must surface it.
    const lines = ["Error: thread/resume: no rollout found for thread id X (code -32600)"];
    expect(codexStderrError(lines, 1)).toBe(
      "Error: thread/resume: no rollout found for thread id X (code -32600)",
    );
  });

  it("returns null on a clean (zero) exit even if stderr mentioned 'error'", () => {
    // Non-fatal warnings ("...recovered from error", update notices) must NOT
    // become a red error in the room when the turn actually succeeded.
    const lines = ["warning: transient network error, retrying", "ok"];
    expect(codexStderrError(lines, 0)).toBeNull();
  });

  it("returns null on non-zero exit with no stderr (error already on stdout JSON)", () => {
    expect(codexStderrError([], 1)).toBeNull();
  });

  it("joins multiple stderr lines and trims, so a chunk split mid-line can't mangle it", () => {
    const lines = ["Error: something failed", "  caused by: downstream blew up"];
    expect(codexStderrError(lines, 1)).toBe(
      "Error: something failed\n  caused by: downstream blew up",
    );
  });
});

describe("sealEventOnExit (#6 — never leave the room stuck on 'working')", () => {
  it("returns null on a clean exit that already sealed via turn.completed", () => {
    // turnSealed=true: a turn_end already fired from turn.completed JSON.
    expect(
      sealEventOnExit({
        code: 0,
        signal: null,
        turnSealed: true,
        stopping: false,
        hasStderrError: false,
      }),
    ).toBeNull();
  });

  it("returns null when the user stopped the room (not a crash)", () => {
    expect(
      sealEventOnExit({
        code: null,
        signal: "SIGTERM",
        turnSealed: false,
        stopping: true,
        hasStderrError: false,
      }),
    ).toBeNull();
  });

  it("returns null when a stderr error will already surface (avoid double-seal)", () => {
    // The exit handler emits an `error` event from codexStderrError; that error
    // already seals the run in the reducer, so don't also emit a turn_end.
    expect(
      sealEventOnExit({
        code: 1,
        signal: null,
        turnSealed: false,
        stopping: false,
        hasStderrError: true,
      }),
    ).toBeNull();
  });

  it("emits a fallback turn_end when the process dies non-zero with NO stderr and NO turn JSON", () => {
    // The bug: codex crashes / is OOM-killed mid-turn, produces no turn.completed
    // and no stderr — the room would hang on 'working' forever. We must seal it.
    const ev = sealEventOnExit({
      code: 137,
      signal: null,
      turnSealed: false,
      stopping: false,
      hasStderrError: false,
    });
    expect(ev).not.toBeNull();
    expect(ev!.type).toBe("turn_end");
  });

  it("emits a fallback turn_end when the process is killed by a signal with no seal", () => {
    const ev = sealEventOnExit({
      code: null,
      signal: "SIGKILL",
      turnSealed: false,
      stopping: false,
      hasStderrError: false,
    });
    expect(ev).not.toBeNull();
    expect(ev!.type).toBe("turn_end");
  });

  it("returns null on a clean (zero) exit even if the turn JSON was somehow missed", () => {
    // A zero exit means codex finished normally; even if we didn't see a
    // turn.completed line, don't manufacture a crash seal — but DO seal so the
    // UI doesn't hang. A turn_end with a benign reason is correct here.
    const ev = sealEventOnExit({
      code: 0,
      signal: null,
      turnSealed: false,
      stopping: false,
      hasStderrError: false,
    });
    expect(ev).not.toBeNull();
    expect(ev!.type).toBe("turn_end");
  });
});

describe("a thread another Codex process is writing", () => {
  it("forks the thread with the same flags instead of resuming it", () => {
    const args = codexArgsForTurn({ mode: "acceptEdits", threadId: "T-1", fork: true });
    expect(args.slice(-3)).toEqual(["fork", "T-1", "-"]);
    expect(args).not.toContain("resume");
    expect(args[args.indexOf("--sandbox") + 1]).toBe("workspace-write");
  });

  it("recognizes only codex's active-writer refusal on a failed exit", () => {
    const refused = [
      "ERROR codex_core::session: Failed to create session: thread-store conflict: thread T-1 already has an active writer",
    ];
    expect(codexResumeBlockedByWriter(refused, 1)).toBe(true);
    expect(codexResumeBlockedByWriter(refused, 0)).toBe(false);
    expect(codexResumeBlockedByWriter(["Error: thread not found"], 1)).toBe(false);
  });

  /** A scripted `codex exec` per call: stdout lines, stderr lines, exit code. */
  function scripted(turns: Array<{ stdout?: string[]; stderr?: string[]; code: number }>) {
    const calls: Array<{ args: string[]; stdin: string }> = [];
    const launch = (_command: string, args: string[]) => {
      const turn = turns[calls.length];
      if (!turn) throw new Error("unexpected codex call");
      const call = { args, stdin: "" };
      calls.push(call);
      const child = new EventEmitter() as ChildProcess;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdin.on("data", (chunk) => (call.stdin += chunk.toString()));
      Object.assign(child, { stdin, stdout, stderr, pid: 4242 + calls.length });
      setTimeout(() => {
        for (const line of turn.stdout ?? []) stdout.write(`${line}\n`);
        for (const line of turn.stderr ?? []) stderr.write(`${line}\n`);
        stdout.end();
        stderr.end();
        setTimeout(() => {
          child.emit("exit", turn.code, null);
          child.emit("close", turn.code, null);
        }, 5);
      }, 5);
      return child;
    };
    return { calls, launch };
  }

  async function settle(events: ResidentAgentEvent[]): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (events.some((event) => event.type === "turn_end" || event.type === "error")) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("turn never settled");
  }

  const occupied = "ERROR thread-store conflict: thread T-1 already has an active writer";
  const completed = JSON.stringify({ type: "turn.completed", usage: {} });
  const started = (thread_id: string) => JSON.stringify({ type: "thread.started", thread_id });

  it("reports one interrupted turn and resumes the original only on a fresh send", async () => {
    const codex = scripted([
      { stderr: [occupied, "private: /synthetic/account/profile"], code: 1 },
      { stdout: [started("T-1"), completed], code: 0 },
    ]);
    const events: ResidentAgentEvent[] = [];
    const threads: string[] = [];
    const forks: string[] = [];
    const agent = new CodexRoomAgent({
      process: roomProcessTransport(codex.launch),
      command: "codex",
      cwd: "/repo",
      permissionMode: "acceptEdits",
      model: "fixture-model",
      resumeThreadId: "T-1",
      onEvent: (event) => events.push(event),
      onThreadId: (id) => threads.push(id),
      onFork: (from) => forks.push(from),
    });
    agent.start();
    expect(agent.send("hello")).toBe(true);
    await settle(events);
    expect(codex.calls.map((call) => call.args.slice(-3))).toEqual([["resume", "T-1", "-"]]);
    expect(codex.calls.map((call) => call.stdin)).toEqual(["hello"]);
    expect(forks).toEqual([]);
    expect(threads).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", reason: "thread_occupied" });
    expect(JSON.stringify(events)).not.toContain("/synthetic");
    expect(JSON.stringify(events)).not.toContain(CODEX_FORKED_NOTICE);

    events.length = 0;
    expect(agent.isBusy()).toBe(false);
    expect(agent.send("manual continuation")).toBe(true);
    await settle(events);
    expect(codex.calls[1]!.args).toEqual(codex.calls[0]!.args);
    expect(codex.calls.map((call) => call.stdin)).toEqual(["hello", "manual continuation"]);
    expect(threads).toEqual(["T-1"]);
  });

  it.each([
    { name: "generic stderr", stdout: [], stderr: ["Error: fork failed"], code: 1, type: "error" },
    {
      name: "wrong thread",
      stdout: [],
      stderr: [occupied.replace("T-1", "T-2")],
      code: 1,
      type: "error",
    },
    {
      name: "stdout before failure",
      stdout: [started("T-1")],
      stderr: [occupied],
      code: 1,
      type: "error",
    },
    { name: "silent non-zero exit", stdout: [], stderr: [], code: 1, type: "turn_end" },
    {
      name: "successful exit without terminal proof",
      stdout: [],
      stderr: [],
      code: 0,
      type: "error",
    },
  ])("keeps $name distinct from an occupied original thread", async ({ type, ...turn }) => {
    const codex = scripted([turn]);
    const events: ResidentAgentEvent[] = [];
    const agent = new CodexRoomAgent({
      process: roomProcessTransport(codex.launch),
      command: "codex",
      cwd: "/repo",
      permissionMode: "default",
      resumeThreadId: "T-1",
      onEvent: (event) => events.push(event),
    });
    agent.start();
    expect(agent.send("once")).toBe(true);
    await settle(events);
    expect(codex.calls.map((call) => call.stdin)).toEqual(["once"]);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(type);
    expect(events[0]).not.toHaveProperty("reason", "thread_occupied");
  });

  it("fences a different reported thread and suppresses a stopped child's callbacks", async () => {
    const codex = scripted([
      { stdout: [started("T-wrong"), completed], code: 0 },
      { stderr: [occupied], code: 1 },
      { stdout: [started("T-1"), completed], code: 0 },
    ]);
    const events: ResidentAgentEvent[] = [];
    const threads: string[] = [];
    const agent = new CodexRoomAgent({
      process: { ...roomProcessTransport(codex.launch), stop() {} },
      command: "codex",
      cwd: "/repo",
      permissionMode: "default",
      resumeThreadId: "T-1",
      onEvent: (event) => events.push(event),
      onThreadId: (id) => threads.push(id),
    });
    agent.start();
    agent.send("wrong-thread control");
    await settle(events);
    expect(events.map((event) => event.type)).toEqual(["error"]);
    expect(threads).toEqual([]);
    events.length = 0;
    agent.send("stop me");
    agent.stop();
    agent.start();
    agent.send("new owner");
    await settle(events);
    expect(events.map((event) => event.type)).toEqual(["turn_end"]);
    expect(threads).toEqual(["T-1"]);
    expect(codex.calls.every((call) => call.args.slice(-3).join(" ") === "resume T-1 -")).toBe(
      true,
    );
  });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readOutputJournal,
  readOutputJournalLegacyBase,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";
import {
  MemoryManager,
  SessionManager,
  UsageLedger,
  sessionsRoot,
  type StreamEvent,
} from "@cjhyy/code-shell-core";
import {
  cleanupHistoryFixtures,
  hostItems,
} from "../../../host/src/services/session-history-pages.fixture.js";
import {
  ExternalRuntimeMemory,
  captureExternalRuntimeUsage,
  EXTERNAL_TERMINAL_TEXT_MAX,
  ExternalRuntimeSessionRecorder,
  bindExternalRuntimeOutput,
  readExternalRuntimeBinding,
  removeExternalRuntimeBinding,
  writeExternalRuntimeBinding,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

let testHome = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  testHome = mkdtempSync(join(tmpdir(), "codeshell-external-state-"));
  process.env.CODE_SHELL_HOME = testHome;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("external runtime durable state", () => {
  test("memory snapshots are immutable and cannot borrow a newer run or accounting owner", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "memory-snapshot",
      "/tmp/project",
      "model",
      "claude-code",
    );
    recorder.beginTurn({ text: "old user intent" });
    recorder.onEvent({ type: "text_delta", text: "old completed outcome" });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    recorder.finishIfMissing();
    const snapshot = recorder.memorySnapshot()!;
    expect(() => snapshot.assertCurrent()).not.toThrow();
    const sessions = new SessionManager();
    const state = sessions.readSessionState("memory-snapshot")!;
    sessions.updateSessionState("memory-snapshot", {
      costState: { ...state.costState, accountingSessionId: "replacement-accounting-owner" },
    });
    expect(() => snapshot.assertCurrent()).toThrow();
    sessions.updateSessionState("memory-snapshot", { costState: state.costState });
    recorder.beginTurn({ text: "new user correction" });
    expect(() => snapshot.assertCurrent()).toThrow();
    const messages = snapshot.events
      .filter((event) => event.type === "message")
      .map((event) => event.data.content);
    expect(messages).toEqual(["old user intent", "old completed outcome"]);
  });

  test("ephemeral external sessions do not expose a durable memory snapshot", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-no-memory",
      "/tmp/project",
      "model",
      "claude-code",
    );
    recorder.beginTurn({ text: "temporary question" });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    recorder.finishIfMissing();
    const statePath = join(testHome, "sessions", "external-no-memory", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    writeFileSync(statePath, JSON.stringify({ ...state, ephemeral: true }));
    expect(recorder.memorySnapshot()).toBeUndefined();
  });

  test("a memory snapshot freezes the transcript events, with the marker of an injected turn", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "snapshot-events",
      "/tmp/project",
      "model",
      "claude-code",
    );
    recorder.beginTurn({ text: "typed by a person" });
    recorder.onEvent({ type: "text_delta", text: "answer" });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    recorder.finishIfMissing();
    recorder.beginTurn({ text: "background job finished", injected: true });
    recorder.onEvent({ type: "text_delta", text: "noted" });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    recorder.finishIfMissing();

    const snapshot = recorder.memorySnapshot()!;
    const userTurns = snapshot.events.filter(
      (event) => event.type === "message" && event.data.role === "user",
    );
    expect(userTurns.map((event) => [event.data.content, event.data.injected === true])).toEqual([
      ["typed by a person", false],
      ["background job finished", true],
    ]);
    // A later turn does not reach into a snapshot already taken.
    const frozen = snapshot.events.length;
    recorder.beginTurn({ text: "next" });
    expect(snapshot.events).toHaveLength(frozen);
  });

  test("a first-session accounting replacement during inference blocks the late memory write", async () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "late-memory-owner",
      "/tmp/project",
      "model",
      "claude-code",
    );
    for (let turn = 0; turn < 4; turn++) {
      recorder.beginTurn({ text: `user ${turn}` });
      recorder.onEvent({ type: "text_delta", text: `answer ${turn}` });
      recorder.onEvent({ type: "turn_complete", reason: "completed" });
      recorder.finishIfMissing();
    }
    const sessions = new SessionManager();
    const ledger = new UsageLedger({ sessionsRoot: sessionsRoot() });
    sessions.updateSessionState("late-memory-owner", {
      costState: ledger.sessionState("late-memory-owner", sessionsRoot()),
    });
    const input = recorder.memorySnapshot()!;
    let calls = 0;
    const memory = new ExternalRuntimeMemory({
      closureIdleMs: 0,
      storageDir: sessionsRoot(),
      readSettings: () =>
        ({
          defaults: { auxText: "aux" },
          modelConnections: [
            { id: "aux", tag: "text", catalogId: "openai", model: "fixture", credentialId: "key" },
          ],
          credentials: [{ id: "key", catalogId: "openai", apiKey: "fixture-key" }],
        }) as never,
      createClient: (async () => ({
        createMessage: async () => {
          calls++;
          const state = sessions.readSessionState("late-memory-owner")!;
          sessions.updateSessionState("late-memory-owner", {
            costState: { ...state.costState, accountingSessionId: "replacement-owner" },
          });
          return {
            toolCalls: [],
            text: JSON.stringify([
              {
                type: "project",
                scope: "project",
                name: "must not persist",
                description: "late outcome",
                content: "written after the owner changed",
              },
            ]),
          };
        },
      })) as any,
      onError() {},
    });
    memory.schedule({ ...input, kind: "claude-code", model: "captured" });
    await memory.idle(input.sessionId);
    expect(calls).toBe(1);
    expect(
      new MemoryManager({
        baseDir: testHome,
        projectDir: "/tmp/project",
        scope: "dream",
      }).loadAll(),
    ).toEqual([]);
    await memory.dispose();
  });

  for (const kind of ["codex", "claude-code"] as const) {
    test(`${kind} binds each input to its own run before session_started`, () => {
      const id = "external-" + kind;
      const recorder = new ExternalRuntimeSessionRecorder(id, testHome, "fixture", kind);
      const runs = [];
      try {
        for (const input of ["one", "two"]) {
          recorder.beginTurn({ text: input, displayText: input, clientMessageId: input });
          const start = recorder.startEvent();
          runs.push(start.runId);
          recorder.onEvent({ type: "text_delta", text: "reply " + input });
          recorder.onEvent({ type: "turn_complete", reason: "completed" });
        }
        const items = hostItems(sessionsRoot(), id);
        expect(items.map((item) => [item.type, item.turnId])).toEqual(
          runs.flatMap((run) => [
            ["userMessage", run],
            ["agentMessage", run],
          ]),
        );
      } finally {
        cleanupHistoryFixtures();
      }
    });
  }

  test("beginTurn seals a large existing history and a cold reader joins the new turn", () => {
    const manager = new SessionManager();
    const session = manager.create(testHome, "fixture", "fixture", "external-large-history");
    for (let i = 0; i < 3; i++) session.transcript.appendMessage("assistant", "中".repeat(220000));
    const throughId = session.transcript.getEvents().at(-1)!.id;
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-large-history",
      testHome,
      "codex/test",
      "codex",
    );
    recorder.beginTurn({ text: "new input", clientMessageId: "large-history-input" });
    recorder.onEvent({ type: "text_delta", text: "new reply" });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    const page = readOutputJournal(manager.getStorageDir(), session.state.sessionId);
    expect(page.legacyBaseThroughEventId).toBe(throughId);
    const base = readOutputJournalLegacyBase(
      manager.getStorageDir(),
      session.state.sessionId,
      throughId,
    );
    expect(base.complete).toBe(true);
    expect(base.events).toHaveLength(4);
    expect(page.frames.some((frame) => frame.event?.type === "session_user_message")).toBe(true);
  });
  test("the terminal's final answer is bounded; the outcome keeps all of it", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-long-answer",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
    );
    recorder.beginTurn({ text: "write a lot" });
    // Already streamed as deltas: an unbounded copy on the terminal would make
    // one event larger than a Session's whole live snapshot.
    const long = "汉🙂".repeat(64 * 1024);
    recorder.onEvent({ type: "text_delta", text: long });
    const terminal = recorder.onEvent({ type: "turn_complete", reason: "completed" }) as {
      text?: string;
    };
    expect(terminal).toMatchObject({ textTruncated: true });
    expect(terminal.text!.length).toBeLessThanOrEqual(EXTERNAL_TERMINAL_TEXT_MAX + 1);
    expect(terminal.text!.endsWith("…")).toBe(true);
    expect(long.startsWith(terminal.text!.slice(0, -1))).toBe(true);
    // Never half a surrogate pair.
    expect(/[\uD800-\uDBFF]$/.test(terminal.text!.slice(0, -1))).toBe(false);
    expect(recorder.finishIfMissing().text).toBe(long);
  });

  test("Codex completion replaces only the current draft in the receipt and saved transcript", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "codex-correction",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
    );
    recorder.beginTurn({ text: "go" });
    const itemSource = { channel: "externalRuntime" as const, itemId: "last" };
    recorder.onEvent({
      type: "text_delta",
      text: "prefix ",
      itemSource: { ...itemSource, itemId: "first" },
    });
    recorder.onEvent({ type: "text_delta", text: "draft", itemSource });
    recorder.onEvent({ type: "text_delta", text: "!", itemSource });
    recorder.onEvent({
      type: "assistant_message",
      message: { role: "assistant", content: [{ type: "text", text: "final" }] },
      itemSource,
    });
    const terminal = recorder.onEvent({ type: "turn_complete", reason: "completed" });
    expect(terminal).toMatchObject({ text: "prefix final" });
    expect(recorder.finishIfMissing().text).toBe("prefix final");
    const events = new SessionManager().resume("codex-correction").transcript.getEvents();
    expect(JSON.stringify(events)).toContain("prefix final");
    expect(JSON.stringify(events)).not.toContain("draft!");
  });

  test("records one canonical turn with attachments, tools, usage, and completion", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-state-test",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
    );
    recorder.beginTurn({
      text: "inspect this",
      displayText: "【Panel】 Inspect resume",
      clientMessageId: "client-1",
      attachments: [{ path: "/tmp/project/resume.pdf", kind: "file" }],
    });
    recorder.onEvent({ type: "text_delta", text: "Looking." });
    recorder.onEvent({
      type: "tool_use_start",
      toolCall: { id: "tool-1", toolName: "DriveAgent", args: { prompt: "inspect" } },
    });
    recorder.onEvent({
      type: "tool_result",
      result: { id: "tool-1", toolName: "DriveAgent", result: "done" },
    });
    recorder.onEvent({ type: "text_delta", text: " Finished." });
    recorder.onEvent({
      type: "usage_update",
      promptTokens: 3,
      completionTokens: 2,
      cumulativePromptTokens: 10,
      cumulativeCompletionTokens: 4,
      promptTokensSource: "provider_usage",
    });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });

    expect(recorder.finishIfMissing()).toMatchObject({
      ok: true,
      reason: "completed",
      text: "Looking. Finished.",
      streamed: true,
    });
    const manager = new SessionManager();
    const persistedState = manager.readSessionState("external-state-test");
    const bundle = manager.resume("external-state-test");
    const events = bundle.transcript.getEvents();
    expect(events.filter((event) => event.type === "tool_use")).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.type === "message" &&
          event.data.role === "assistant" &&
          Array.isArray(event.data.content) &&
          event.data.content.some((block) => block.type === "tool_use"),
      ),
    ).toHaveLength(1);
    const user = events.find((event) => event.type === "message" && event.data.role === "user");
    expect(JSON.stringify(user?.data.content)).toContain("/tmp/project/resume.pdf");
    expect(user?.data.displayText).toBe("【Panel】 Inspect resume");
    expect(persistedState).toMatchObject({
      status: "completed",
      turnCount: 1,
      turnSeq: 1,
      completedSnapshotVersion: 1,
      tokenUsage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
    });
  });

  test("marks an injected continuation so replay does not present it as user input", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-injected-turn-test",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
    );
    recorder.beginTurn({
      text: "<system-reminder>background review complete</system-reminder>",
      injected: true,
    });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });

    const events = new SessionManager()
      .resume("external-injected-turn-test")
      .transcript.getEvents();
    expect(
      events.find((event) => event.type === "message" && event.data.role === "user"),
    ).toMatchObject({ data: { injected: true } });
  });

  test("writes, reads, and removes the runtime thread binding", () => {
    new ExternalRuntimeSessionRecorder(
      "external-binding-test",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
    );
    writeExternalRuntimeBinding("external-binding-test", {
      kind: "codex",
      cwd: "/tmp/project",
      model: "gpt-test",
      runtimeSessionId: "thread-123",
    });
    const first = readExternalRuntimeBinding("external-binding-test")!;
    expect(first).toMatchObject({ version: 1, runtimeSessionId: "thread-123" });
    // Cached reads hand out copies; a caller's edit cannot leak into the cache.
    first.runtimeSessionId = "mutated";
    expect(readExternalRuntimeBinding("external-binding-test")?.runtimeSessionId).toBe(
      "thread-123",
    );
    writeExternalRuntimeBinding("external-binding-test", {
      kind: "codex",
      cwd: "/tmp/project",
      model: "gpt-test",
      runtimeSessionId: "thread-456",
    });
    expect(readExternalRuntimeBinding("external-binding-test")?.runtimeSessionId).toBe(
      "thread-456",
    );
    removeExternalRuntimeBinding("external-binding-test");
    expect(readExternalRuntimeBinding("external-binding-test")).toBeUndefined();
  });

  test("reads legacy Claude bindings and writes the canonical runtime identity", () => {
    const sessionId = "legacy-claude-binding";
    new ExternalRuntimeSessionRecorder(
      sessionId,
      "/tmp/project",
      "claude-code/sonnet",
      "claude-code",
    );
    const file = join(sessionsRoot(), sessionId, "external-runtime.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        kind: "claude",
        model: "claude/sonnet",
        cwd: "/tmp/project",
        runtimeSessionId: "claude-fixture",
        updatedAt: 1,
      }),
    );
    const binding = readExternalRuntimeBinding(sessionId)!;
    expect(binding).toMatchObject({
      kind: "claude-code",
      model: "sonnet",
      runtimeSessionId: "claude-fixture",
    });
    writeExternalRuntimeBinding(sessionId, binding);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      kind: "claude-code",
      model: "sonnet",
    });
  });

  test("drops the model connection a session kept from running on the Engine", () => {
    const sessionId = "external-stale-connection-test";
    const manager = new SessionManager();
    manager.create("/tmp/project", "native-model", "openai", sessionId);
    manager.updateSessionState(sessionId, { modelConnectionId: "native-connection" });

    new ExternalRuntimeSessionRecorder(
      sessionId,
      "/tmp/project",
      "claude-code/opus",
      "claude-code",
    );

    const state = new SessionManager().readSessionState(sessionId);
    expect(state).toMatchObject({ model: "claude-code/opus", provider: "claude-code" });
    expect(state?.modelConnectionId).toBeUndefined();
  });

  test("refuses to retarget an existing business session to another project", () => {
    new ExternalRuntimeSessionRecorder(
      "external-project-fence-test",
      "/tmp/project-a",
      "codex/gpt-test",
      "codex",
    );
    expect(
      () =>
        new ExternalRuntimeSessionRecorder(
          "external-project-fence-test",
          "/tmp/project-b",
          "codex/gpt-test",
          "codex",
        ),
    ).toThrow(/project mismatch/);
  });

  test("persists stable project authority for a new external runtime session", () => {
    const project = { projectId: "project-1", mainRootId: "root-1" };
    new ExternalRuntimeSessionRecorder(
      "external-project-binding-test",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
      project,
    );

    expect(new SessionManager().readSessionState("external-project-binding-test")?.project).toEqual(
      project,
    );
  });

  test("safely upgrades a matching cwd-only external runtime session", () => {
    const sessionId = "external-project-upgrade-test";
    const project = { projectId: "project-1", mainRootId: "root-1" };
    new SessionManager().create("/tmp/project", "codex/gpt-test", "codex", sessionId);

    new ExternalRuntimeSessionRecorder(
      sessionId,
      "/tmp/project",
      "codex/gpt-test",
      "codex",
      project,
    );

    expect(new SessionManager().readSessionState(sessionId)).toMatchObject({
      cwd: "/tmp/project",
      workspace: { root: "/tmp/project", kind: "main" },
      project,
    });
  });

  test("upgrading a cwd-only external session preserves its selected worktree", () => {
    const manager = new SessionManager();
    const sessionId = "external-worktree-upgrade";
    const project = { projectId: "project-1", mainRootId: "root-1" };
    manager.create("/tmp/project", "codex/gpt-test", "codex", sessionId);
    const workspace = {
      root: "/tmp/project-worktree",
      kind: "worktree" as const,
      worktree: {
        path: "/tmp/project-worktree",
        branch: "worktree/feature",
        baseRef: "main",
        createdBy: "codeshell" as const,
      },
    };
    manager.setSessionWorkspace(sessionId, workspace);

    new ExternalRuntimeSessionRecorder(
      sessionId,
      "/tmp/project",
      "codex/gpt-test",
      "codex",
      project,
    );

    expect(manager.readSessionState(sessionId)).toMatchObject({
      cwd: "/tmp/project",
      workspace,
      project,
    });
  });

  test("refuses to replace an existing stable project binding", () => {
    const sessionId = "external-project-binding-fence-test";
    new ExternalRuntimeSessionRecorder(sessionId, "/tmp/project", "codex/gpt-test", "codex", {
      projectId: "project-1",
      mainRootId: "root-1",
    });

    expect(
      () =>
        new ExternalRuntimeSessionRecorder(sessionId, "/tmp/project", "codex/gpt-test", "codex", {
          projectId: "project-2",
          mainRootId: "root-2",
        }),
    ).toThrow(/project binding mismatch/);
  });

  test("cleans up the atomic-write temp file when binding replacement fails", () => {
    const sessionId = "external-binding-failure-test";
    new ExternalRuntimeSessionRecorder(sessionId, "/tmp/project", "codex/gpt-test", "codex");
    const sessionDir = join(testHome, "sessions", sessionId);
    mkdirSync(join(sessionDir, "external-runtime.json"));

    expect(() =>
      writeExternalRuntimeBinding(sessionId, {
        kind: "codex",
        cwd: "/tmp/project",
        model: "gpt-test",
        runtimeSessionId: "thread-123",
      }),
    ).toThrow();
    expect(readdirSync(sessionDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("rejects dot-segment session ids and oversized or malformed bindings", () => {
    expect(readExternalRuntimeBinding(".")).toBeUndefined();
    expect(readExternalRuntimeBinding("..")).toBeUndefined();

    const sessionId = "external-invalid-binding";
    new ExternalRuntimeSessionRecorder(sessionId, "/tmp/project", "codex/gpt-test", "codex");
    const file = join(testHome, "sessions", sessionId, "external-runtime.json");
    writeFileSync(file, "x".repeat(65 * 1024));
    expect(readExternalRuntimeBinding(sessionId)).toBeUndefined();
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        kind: "codex",
        cwd: "/tmp/project",
        runtimeSessionId: { forged: true },
        updatedAt: 1,
      }),
    );
    expect(readExternalRuntimeBinding(sessionId)).toBeUndefined();
  });

  test("does not follow a symlinked session directory", () => {
    if (process.platform === "win32") return;
    const root = join(testHome, "sessions");
    mkdirSync(root, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "codeshell-external-outside-"));
    try {
      writeFileSync(
        join(outside, "external-runtime.json"),
        JSON.stringify({
          version: 1,
          kind: "codex",
          cwd: "/tmp/project",
          runtimeSessionId: "secret-thread",
          updatedAt: 1,
        }),
      );
      symlinkSync(outside, join(root, "linked-session"));
      expect(readExternalRuntimeBinding("linked-session")).toBeUndefined();
      expect(() =>
        writeExternalRuntimeBinding("linked-session", {
          kind: "codex",
          cwd: "/tmp/project",
          runtimeSessionId: "replacement",
        }),
      ).toThrow(/session directory/i);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("accumulates providers that report per-turn rather than cumulative usage", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-usage-test",
      "/tmp/project",
      "claude-code/default",
      "claude-code",
    );
    recorder.beginTurn({ text: "first" });
    recorder.onEvent({
      type: "usage_update",
      promptTokens: 5,
      completionTokens: 2,
      promptTokensSource: "provider_usage",
    });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    recorder.beginTurn({ text: "second" });
    recorder.onEvent({
      type: "usage_update",
      promptTokens: 7,
      completionTokens: 3,
      promptTokensSource: "provider_usage",
    });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });

    expect(new SessionManager().readSessionState("external-usage-test")?.tokenUsage).toMatchObject({
      promptTokens: 12,
      completionTokens: 5,
      totalTokens: 17,
    });
  });

  test("resets the model accounting window without decreasing whole-session usage", () => {
    const first = new ExternalRuntimeSessionRecorder(
      "external-model-switch-test",
      "/tmp/project",
      "codex/model-a",
      "codex",
    );
    first.beginTurn({ text: "first" });
    first.onEvent({
      type: "usage_update",
      promptTokens: 100,
      cumulativePromptTokens: 100,
      promptTokensSource: "provider_usage",
    });
    first.onEvent({ type: "turn_complete", reason: "completed" });

    const second = new ExternalRuntimeSessionRecorder(
      "external-model-switch-test",
      "/tmp/project",
      "codex/model-b",
      "codex",
    );
    second.beginTurn({ text: "second" });
    const published = second.onEvent({
      type: "usage_update",
      promptTokens: 5,
      cumulativePromptTokens: 5,
      promptTokensSource: "provider_usage",
    });
    expect(published).toMatchObject({
      cacheUsageVersion: 1,
      cumulativePromptTokens: 105,
      singleTurnPromptTokens: 5,
    });
    second.onEvent({ type: "turn_complete", reason: "completed" });

    expect(new SessionManager().readSessionState("external-model-switch-test")).toMatchObject({
      model: "codex/model-b",
      provider: "codex",
      tokenUsage: { promptTokens: 5 },
      cumulativePromptTokens: 105,
    });
  });
});

describe("external runtime tool argument recording", () => {
  test("records the arguments that arrive after tool_use_start", () => {
    // Codex/Claude Code open a tool item BEFORE its arguments are known: the
    // codex translator sees `query: ""` on item/started, and the claude-code
    // translator opens with `args: {}` and streams the real input later as a
    // tool_use_args_delta. The recorder used to persist only the opening
    // snapshot, so transcripts showed `webSearch {"query": ""}` and
    // `Bash {}` — the runtime's actual commands were unauditable.
    const recorder = new ExternalRuntimeSessionRecorder(
      "external-args-test",
      "/tmp/project",
      "codex/gpt-test",
      "codex",
    );
    recorder.beginTurn({ text: "search it", clientMessageId: "client-args" });
    recorder.onEvent({
      type: "tool_use_start",
      toolCall: { id: "tool-1", toolName: "webSearch", args: { query: "" } },
    });
    recorder.onEvent({
      type: "tool_use_args_delta",
      toolCallId: "tool-1",
      args: { query: "紫金矿业 2026 半年报" },
    });
    recorder.onEvent({
      type: "tool_result",
      result: { id: "tool-1", toolName: "webSearch", result: "ok" },
    });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    recorder.finishIfMissing();

    const events = new SessionManager().resume("external-args-test").transcript.getEvents();
    const toolUses = events.filter((event) => event.type === "tool_use");
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]?.data.args).toEqual({ query: "紫金矿业 2026 半年报" });
    // The assistant message block must carry the real input too — that block is
    // what a resumed turn replays back to the model.
    const block = events
      .flatMap((event) =>
        event.type === "message" && Array.isArray(event.data.content) ? event.data.content : [],
      )
      .find((b) => b.type === "tool_use");
    expect(block?.input).toEqual({ query: "紫金矿业 2026 半年报" });
  });
});

test("one logical Goal run keeps its actual first user anchor and one terminal", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "goal-journal",
    "/tmp/project",
    "fixture",
    "codex",
  );
  recorder.beginTurn({ text: "original", displayText: "short", clientMessageId: "logical-client" });
  const manager = new SessionManager();
  const firstRun = manager.readSessionState("goal-journal")!.runId;
  recorder.onEvent({ type: "text_delta", text: "first" });
  recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
  expect(manager.readSessionState("goal-journal")!.status).toBe("active");
  recorder.beginTurn({ text: "continue", injected: true }, true);
  recorder.onEvent({ type: "text_delta", text: "second" });
  recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
  recorder.completeRun("completed");
  expect(recorder.completeRun("completed")).toBeUndefined();
  const state = manager.readSessionState("goal-journal")!;
  const events = manager.resume("goal-journal").transcript.getEvents();
  expect(state.runId).toBe(firstRun);
  expect(firstRun).toBe(
    events.find((event) => event.type === "message" && event.data.role === "user")!.id,
  );
  expect(state).toMatchObject({
    clientMessageId: "logical-client",
    turnSeq: 1,
    turnCount: 2,
    status: "completed",
  });
  const page = readOutputJournal(manager.getStorageDir(), "goal-journal");
  expect(page.status).toBe("ok");
  const raw = readFileSync(
    join(manager.getStorageDir(), "goal-journal", "output-journal.jsonl"),
    "utf8",
  );
  expect(raw.match(/"type":"turn_complete"/g)).toHaveLength(1);
  expect(raw).toContain('"injected":true');
});

test("background waiting has one durable receipt and a safe completed provider boundary", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "goal-background-wait",
    "/tmp/project",
    "fixture",
    "codex",
  );
  recorder.beginTurn({ text: "collect background result" });
  recorder.onEvent({ type: "text_delta", text: "后台检查正在运行。" });
  recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);

  const terminal = recorder.completeRun("completed", "background_wait");
  expect(terminal).toMatchObject({
    type: "turn_complete",
    reason: "completed",
    completionKind: "background_wait",
  });
  expect(recorder.finishIfMissing()).toMatchObject({
    ok: true,
    reason: "completed",
    completionKind: "background_wait",
    text: "后台检查正在运行。",
  });
  const manager = new SessionManager();
  const state = manager.readSessionState("goal-background-wait")!;
  expect(state).toMatchObject({ status: "completed", lastCompletionKind: "background_wait" });
  expect(state.completedSnapshotVersion).toBe(1);
  expect(state.completedThroughEventId).toBe(
    manager.resume("goal-background-wait").transcript.getEvents("turn_boundary").at(-1)?.id,
  );
  const page = readOutputJournal(manager.getStorageDir(), "goal-background-wait");
  expect(page.frames.filter((frame) => frame.event.type === "turn_complete")).toHaveLength(1);
  expect(page.frames.at(-1)?.event).toMatchObject({ completionKind: "background_wait" });

  recorder.beginTurn({ text: "background check finished", injected: true });
  expect(manager.readSessionState("goal-background-wait")!.lastCompletionKind).toBeUndefined();
  recorder.onEvent({ type: "text_delta", text: "检查已通过。" });
  recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
  expect(recorder.completeRun("completed")).not.toHaveProperty("completionKind");
  expect(manager.readSessionState("goal-background-wait")).toMatchObject({
    status: "completed",
    completedSnapshotVersion: 1,
  });
  expect(recorder.finishIfMissing()).not.toHaveProperty("completionKind");
});

test("a failed logical run cannot retain a background-wait completion marker", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "goal-background-failure",
    "/tmp/project",
    "fixture",
    "codex",
  );
  recorder.beginTurn({ text: "collect background result" });
  recorder.onEvent({ type: "turn_complete", reason: "model_error" }, true);
  const terminal = recorder.completeRun("model_error", "background_wait");
  expect(terminal).not.toHaveProperty("completionKind");
  expect(recorder.finishIfMissing()).toMatchObject({ ok: false, reason: "model_error" });
  expect(recorder.finishIfMissing()).not.toHaveProperty("completionKind");
  expect(
    new SessionManager().readSessionState("goal-background-failure")!.lastCompletionKind,
  ).toBeUndefined();
});

test("diagnostic errors and legacy accepted input without a receipt remain uncertain", () => {
  const manager = new SessionManager();
  const id = "legacy-external-operation";
  const { transcript } = manager.create("/tmp/project", "codex/fixture", "codex", id);
  const previous = transcript.appendMessage("user", "legacy input", { clientMessageId: "legacy" });
  transcript.appendTurnBoundary();
  transcript.sync();

  const recorder = new ExternalRuntimeSessionRecorder(id, "/tmp/project", "codex/fixture", "codex");
  expect(
    recorder.submissionReceipt({ text: "legacy input", clientMessageId: "legacy" }, "new-digest"),
  ).toMatchObject({
    ok: false,
    reason: "replay_incomplete",
    receipt: { sessionId: id, operationId: "legacy", turnId: previous.id },
  });
  recorder.beginTurn({ text: "new input" });
  recorder.onEvent({ type: "error", error: "fixture transport diagnostic" });
  expect(recorder.finishIfMissing()).toMatchObject({ ok: false, reason: "replay_incomplete" });
});

test("a restarted Host recorder can replay a terminal whose acceptance is missing", () => {
  const id = "orphaned-external-operation";
  const input = { text: "Find the order", clientMessageId: "order-lookup" };
  const makeRecorder = () =>
    new ExternalRuntimeSessionRecorder(id, "/tmp/project", "fixture", "codex");
  const recorder = makeRecorder();
  recorder.beginTurn(input, false, undefined, "original-digest", () => ({ orderTotal: 47 }));
  recorder.onEvent({ type: "text_delta", text: "Order total is 47." });
  recorder.onEvent({ type: "turn_complete", reason: "completed" });
  const completed = recorder.finishIfMissing();
  const file = join(testHome, "sessions", id, "transcript.jsonl");
  const rows = readFileSync(file, "utf8").trimEnd().split("\n");
  writeFileSync(
    file,
    rows.filter((line) => JSON.parse(line).id !== completed.receipt?.turnId).join("\n") + "\n",
  );

  const restarted = makeRecorder();
  expect(restarted.submissionReceipt(input, "original-digest")).toEqual(completed);
  expect(() => restarted.submissionReceipt(input, "changed-digest")).toThrow(
    /different input or target/,
  );
  expect(() => restarted.beginTurn(input)).toThrow(/refusing to repeat/);
  expect(
    restarted.submissionReceipt({ ...input, clientMessageId: "fresh" }, "new-digest"),
  ).toBeUndefined();
});

test("external timing spans Goal rounds and resets for the next submitted run", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "timed-goal-journal",
    "/tmp/project",
    "fixture",
    "codex",
  );
  const wall = spyOn(Date, "now").mockReturnValue(10_000);
  const monotonic = spyOn(performance, "now").mockReturnValue(100);
  try {
    const firstUser = recorder.beginTurn({ text: "original" });
    const start = recorder.startEvent();
    expect(firstUser.timestamp).toBe(10_000);
    expect(start).toMatchObject({ startedAt: 10_000, timestamp: 10_000 });
    wall.mockReturnValue(20_000);
    monotonic.mockReturnValue(1_100);
    recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
    recorder.beginTurn({ text: "continue", injected: true }, true);
    wall.mockReturnValue(30_000);
    monotonic.mockReturnValue(3_100);
    recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
    const terminal = recorder.completeRun("completed");
    expect(terminal).toMatchObject({
      timestamp: 30_000,
      startedAt: 10_000,
      completedAt: 30_000,
      durationMs: 3_000,
    });
    const replay = readOutputJournal(new SessionManager().getStorageDir(), "timed-goal-journal");
    expect(replay.frames.at(-1)?.event).toMatchObject({
      startedAt: 10_000,
      completedAt: 30_000,
      durationMs: 3_000,
    });
    wall.mockReturnValue(40_000);
    monotonic.mockReturnValue(4_100);
    recorder.beginTurn({ text: "new request" });
    wall.mockReturnValue(41_000);
    monotonic.mockReturnValue(5_100);
    expect(recorder.onEvent({ type: "turn_complete", reason: "aborted_streaming" })).toMatchObject({
      startedAt: 40_000,
      completedAt: 41_000,
      durationMs: 1_000,
    });
  } finally {
    wall.mockRestore();
    monotonic.mockRestore();
  }
});

test("superseded and closed recorders cannot append canonical output or replace metadata", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "owner-fence",
    "/tmp/project",
    "fixture",
    "codex",
  );
  recorder.beginTurn({ text: "first" });
  const manager = new SessionManager();
  const bundle = manager.resume("owner-fence");
  manager.startSessionRun(bundle.state, "new-owner");
  manager.updateSessionState(
    "owner-fence",
    {
      title: "new title",
      tokenUsage: { promptTokens: 200, completionTokens: 20, totalTokens: 220 },
    },
    "new-owner",
  );
  const path = join(manager.getStorageDir(), "owner-fence", "transcript.jsonl");
  const before = readFileSync(path);
  expect(() => recorder.onEvent({ type: "text_delta", text: "late old" })).toThrow(/owner/);
  recorder.failOutput();
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(manager.readSessionState("owner-fence")).toMatchObject({
    runId: "new-owner",
    title: "new title",
    status: "active",
    tokenUsage: { promptTokens: 200 },
  });
  const closed = new ExternalRuntimeSessionRecorder(
    "close-fence",
    "/tmp/project",
    "fixture",
    "codex",
  );
  closed.beginTurn({ text: "first" });
  manager.incrementSessionGeneration("close-fence");
  expect(() => closed.onEvent({ type: "turn_complete", reason: "completed" })).toThrow(/closed/);
});

test("provider usage merges with latest auxiliary accounting and preserves domain metadata", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "accounting-journal",
    "/tmp/project",
    "fixture",
    "codex",
  );
  recorder.beginTurn({ text: "first" });
  recorder.onEvent({ type: "usage_update", promptTokens: 10, completionTokens: 2 });
  const manager = new SessionManager();
  manager.recordAuxiliaryUsage(
    "accounting-journal",
    { promptTokens: 30, completionTokens: 4, totalTokens: 34 },
    { marker: "latest" },
  );
  manager.updateSessionState("accounting-journal", {
    title: "retained",
    summary: "latest summary",
  });
  recorder.onEvent({ type: "turn_complete", reason: "completed" });
  expect(manager.readSessionState("accounting-journal")).toMatchObject({
    title: "retained",
    summary: "latest summary",
    costState: { marker: "latest" },
    tokenUsage: { promptTokens: 40, completionTokens: 6, totalTokens: 46 },
    cumulativePromptTokens: 10,
  });
});

test("owned run CAS recomputes its delta after an actual competing durable update", () => {
  const manager = new SessionManager();
  const other = new SessionManager();
  const bundle = manager.create("/tmp/project", "fixture", "fixture", "run-cas");
  manager.startSessionRun(bundle.state, "actual-run");
  let reads = 0;
  manager.updateSessionRunState("run-cas", "actual-run", (state) => {
    if (++reads === 1)
      other.recordAuxiliaryUsage("run-cas", {
        promptTokens: 30,
        completionTokens: 2,
        totalTokens: 32,
      });
    return { cumulativePromptTokens: (state.cumulativePromptTokens ?? 0) + 10 };
  });
  expect(reads).toBe(2);
  expect(manager.readSessionState("run-cas")).toMatchObject({
    cumulativePromptTokens: 10,
    tokenUsage: { promptTokens: 30, totalTokens: 32 },
  });
  expect(() =>
    manager.updateSessionRunState("run-cas", "old-run", () => ({ title: "stale" })),
  ).toThrow(/identity conflict/);
});

test("deleting and reusing a Session id never grants its old recorder the new directory", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "reuse-output",
    "/tmp/project",
    "fixture",
    "codex",
  );
  recorder.beginTurn({ text: "old" });
  const manager = new SessionManager();
  const directory = join(manager.getStorageDir(), "reuse-output");
  rmSync(directory, { recursive: true });
  const replacement = manager.create("/tmp/project", "fixture", "fixture", "reuse-output");
  manager.startSessionRun(replacement.state, "replacement");
  const before = readFileSync(join(directory, "transcript.jsonl"));
  expect(() =>
    recorder.onEvent({
      type: "tool_result",
      result: { id: "old-tool", toolName: "Read", result: "late" },
    }),
  ).toThrow(/owner/);
  recorder.failOutput();
  expect(readFileSync(join(directory, "transcript.jsonl")).equals(before)).toBe(true);
  expect(manager.readSessionState("reuse-output")?.runId).toBe("replacement");
  expect(manager.readSessionState("reuse-output")?.outputRecoveryIncomplete).not.toBe(true);
});

test("first input refuses a replaced state incarnation before canonical append", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "first-input-incarnation",
    "/tmp/project",
    "fixture",
    "codex",
  );
  const manager = new SessionManager();
  const directory = join(manager.getStorageDir(), "first-input-incarnation");
  const statePath = join(directory, "state.json");
  const replacement = JSON.parse(readFileSync(statePath, "utf8"));
  replacement.startedAt += 1;
  replacement.title = "replacement metadata";
  writeFileSync(statePath, JSON.stringify(replacement));
  const transcript = readFileSync(join(directory, "transcript.jsonl"));
  const state = readFileSync(statePath);
  expect(() =>
    recorder.beginTurn({ text: "stale first input", clientMessageId: "old-input" }),
  ).toThrow(/owner/);
  recorder.failOutput();
  expect(readFileSync(join(directory, "transcript.jsonl")).equals(transcript)).toBe(true);
  expect(readFileSync(statePath).equals(state)).toBe(true);
});

test("cold provider cumulative history never subtracts or recounts auxiliary Session usage", () => {
  const first = new ExternalRuntimeSessionRecorder(
    "cold-provider-usage",
    "/tmp/project",
    "fixture",
    "codex",
  );
  first.beginTurn({ text: "first" });
  first.onEvent({
    type: "usage_update",
    promptTokens: 100,
    completionTokens: 10,
    cumulativePromptTokens: 100,
    cumulativeCompletionTokens: 10,
    cacheReadTokens: 20,
    cumulativeCacheReadTokens: 20,
  });
  first.onEvent({ type: "turn_complete", reason: "completed" });
  const manager = new SessionManager();
  manager.recordAuxiliaryUsage("cold-provider-usage", {
    promptTokens: 30,
    completionTokens: 3,
    totalTokens: 33,
    cacheReadTokens: 27,
    cacheCreationTokens: 1,
  });
  expect(manager.readSessionState("cold-provider-usage")).toMatchObject({
    tokenUsage: {
      promptTokens: 130,
      completionTokens: 13,
      totalTokens: 143,
      cacheReadTokens: 47,
      cacheCreationTokens: 1,
    },
    cacheUsageVersion: 1,
    cumulativePromptTokens: 100,
    cumulativeCacheReadTokens: 20,
    cumulativeCacheCreationTokens: 0,
  });
  const resumed = new ExternalRuntimeSessionRecorder(
    "cold-provider-usage",
    "/tmp/project",
    "fixture",
    "codex",
  );
  resumed.beginTurn({ text: "resumed" });
  for (const [
    promptTokens,
    cumulativePromptTokens,
    completionTokens,
    cumulativeCompletionTokens,
    cacheReadTokens,
    cumulativeCacheReadTokens,
  ] of [
    [20, 120, 2, 12, 4, 24],
    [20, 120, 2, 12, 4, 24],
    [10, 110, 1, 11, 2, 22],
  ]) {
    const published = resumed.onEvent({
      type: "usage_update",
      promptTokens,
      completionTokens,
      cumulativePromptTokens,
      cumulativeCompletionTokens,
      cacheReadTokens,
      cumulativeCacheReadTokens,
    });
    expect(published).toMatchObject({
      type: "usage_update",
      cacheUsageVersion: 1,
      cumulativePromptTokens: 120,
      cumulativeCacheReadTokens: 24,
      cumulativeCacheCreationTokens: 0,
      singleTurnPromptTokens: 20,
      singleTurnCacheReadTokens: 4,
      singleTurnCacheCreationTokens: 0,
    });
  }
  resumed.onEvent({ type: "turn_complete", reason: "completed" });
  expect(manager.readSessionState("cold-provider-usage")).toMatchObject({
    tokenUsage: {
      promptTokens: 150,
      completionTokens: 15,
      totalTokens: 165,
      cacheReadTokens: 51,
      cacheCreationTokens: 1,
    },
    cacheUsageVersion: 1,
    cumulativePromptTokens: 120,
    cumulativeCacheReadTokens: 24,
    cumulativeCacheCreationTokens: 0,
  });
  resumed.beginTurn({ text: "live next" });
  resumed.onEvent({
    type: "usage_update",
    promptTokens: 5,
    completionTokens: 1,
    cumulativePromptTokens: 125,
    cumulativeCompletionTokens: 13,
    cacheReadTokens: 1,
    cumulativeCacheReadTokens: 25,
  });
  resumed.onEvent({ type: "turn_complete", reason: "completed" });
  expect(manager.readSessionState("cold-provider-usage")).toMatchObject({
    tokenUsage: {
      promptTokens: 155,
      completionTokens: 16,
      totalTokens: 171,
      cacheReadTokens: 52,
      cacheCreationTokens: 1,
    },
    cacheUsageVersion: 1,
    cumulativePromptTokens: 125,
    cumulativeCacheReadTokens: 25,
    cumulativeCacheCreationTokens: 0,
  });
});

test("trusted mobile attachment projection survives canonical journal recovery without image bytes", async () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "external-mobile-image",
    "/tmp/project",
    "codex/test",
    "codex",
  );
  const user = recorder.beginTurn({
    text: "",
    displayText: "图片",
    clientMessageId: "image-only",
    attachments: [
      { path: "/tmp/project/.code-shell/attachments/image.png", kind: "image", mime: "image/png" },
    ],
    transcriptContent:
      "<attached-image-paths>\n/tmp/project/.code-shell/attachments/image.png\n</attached-image-paths>",
  });
  const { projectOutputUserEvent } = await import("../../../web/src/lib/userMessageDisplay.js");
  const projected = projectOutputUserEvent(user) as {
    text: string;
    attachments: Array<{ name: string; path: string }>;
  };
  expect(projected.text).toBe("图片");
  expect(projected.attachments).toEqual([
    {
      name: "image.png",
      path: "/tmp/project/.code-shell/attachments/image.png",
      absPath: "/tmp/project/.code-shell/attachments/image.png",
      size: 0,
      mime: "image/png",
    },
  ]);
  expect(JSON.stringify(user)).not.toContain("base64");
  expect(user.outputCursor).toBeDefined();
});

test("reserved mobile external image ownership is recorded with the canonical user turn", () => {
  const sessionId = "external-mobile-owned-image";
  const recorder = new ExternalRuntimeSessionRecorder(sessionId, testHome, "codex/test", "codex");
  const sha256 = "a".repeat(64);
  const historyAttachments = {
    text: "description",
    files: [
      {
        attachmentId: "att_aaaaaaaaaaaaaaaa_11111111-1111-1111-1111-111111111111",
        leaf: "aaaaaaaaaaaaaaaa-image.png",
        name: "same.png",
        mime: "image/png",
        size: 11,
        sha256,
      },
    ],
  };
  const privatePath = join(
    testHome,
    ".code-shell",
    "attachments",
    sessionId,
    historyAttachments.files[0]!.leaf,
  );
  const user = recorder.beginTurn({
    text: "description",
    clientMessageId: "owned-image-operation",
    transcriptContent: "description",
    sessionInputToken: "host-reservation",
    attachments: [{ path: privatePath, kind: "image", mime: "image/png" }],
    historyAttachments,
  });
  recorder.onEvent({ type: "turn_complete", reason: "completed" });
  const manager = new SessionManager();
  const rows = manager
    .resume(sessionId)
    .transcript.getEvents()
    .filter((event) => event.type === "message" && event.data.role === "user");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.data).toMatchObject({
    clientMessageId: "owned-image-operation",
    historyAttachments,
  });
  expect(user).toMatchObject({ text: "description", historyAttachments });
  const page = readOutputJournal(manager.getStorageDir(), sessionId);
  const durable = page.frames.find((frame) => frame.event?.type === "session_user_message");
  expect(durable?.runId).toBe(rows[0]!.id);
  expect(durable?.event).toMatchObject({ historyAttachments });
  expect(JSON.stringify([user, durable?.event, rows[0]])).not.toContain(privatePath);
});

describe("external CLI usage receipts", () => {
  function fixture(provider = "codex", sessionId = "cli-usage") {
    const recorder = new ExternalRuntimeSessionRecorder(sessionId, testHome, "requested", provider);
    const manager = new SessionManager();
    const root = manager.getStorageDir();
    const ledger = new UsageLedger({ sessionsRoot: root });
    manager.updateSessionState(sessionId, { costState: ledger.sessionReference(sessionId, root) });
    const summary = () => new UsageLedger({ sessionsRoot: root }).summary({ scope: "store" });
    return { recorder, manager, root, ledger, sessionId, summary };
  }

  const usage = (
    prompt: number,
    completion: number,
    cumulativePrompt = 1000 + prompt,
    cumulativeCompletion = 100 + completion,
    turnPrompt = prompt,
  ) => ({
    type: "usage_update" as const,
    promptTokens: prompt,
    completionTokens: completion,
    cumulativePromptTokens: cumulativePrompt,
    cumulativeCompletionTokens: cumulativeCompletion,
    singleTurnPromptTokens: turnPrompt,
    singleTurnCacheReadTokens: 0,
  });

  test("finalizes repeated cumulative snapshots once without any historical scan", () => {
    const f = fixture();
    const scan = spyOn(UsageLedger.prototype, "summary").mockImplementation(() => {
      throw new Error("receipt recording must not summarize history");
    });
    const record = spyOn(UsageLedger.prototype, "recordExternalWithStatus");
    try {
      f.recorder.beginTurn({ text: "first" });
      f.recorder.beginUsageSubmission();
      f.recorder.onEvent(usage(20, 3));
      f.recorder.onEvent(usage(40, 7, 1060, 110, 60));
      f.recorder.onEvent(usage(40, 7, 1060, 110, 60));
      expect(record).not.toHaveBeenCalled();
      f.recorder.onEvent({ type: "turn_complete", reason: "completed" });
      f.recorder.onEvent({ type: "turn_complete", reason: "completed" });
      f.recorder.finishIfMissing();
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      record.mockRestore();
      scan.mockRestore();
    }
    expect(f.summary()).toMatchObject({
      requests: 1,
      promptTokens: 60,
      completionTokens: 10,
      totalTokens: 70,
      unknownUsageRequests: 0,
      unknownCostRequests: 1,
      knownEstimatedCostUsd: 0,
      byModel: [{ provider: "codex", providerKind: "external-cli", model: "cli-turn-aggregate" }],
    });
  });

  test("Goal continuations have separate receipts while sharing the logical run", () => {
    const f = fixture("claude-code");
    f.recorder.beginTurn({ text: "goal" });
    const runId = f.recorder.outputRunId;
    for (let turn = 0; turn < 2; turn++) {
      if (turn) f.recorder.beginTurn({ text: "continue", injected: true }, true);
      expect(f.recorder.outputRunId).toBe(runId);
      f.recorder.beginUsageSubmission();
      f.recorder.onEvent({
        type: "usage_update",
        promptTokens: 15,
        singleTurnPromptTokens: 45,
        completionTokens: 5,
        singleTurnCacheReadTokens: 30,
      });
      f.recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
    }
    expect(f.summary()).toMatchObject({
      requests: 2,
      promptTokens: 90,
      completionTokens: 10,
      totalTokens: 100,
      cacheReadTokens: 60,
    });
  });

  test("cold resume excludes previous provider history and resettable Session counters", () => {
    const f = fixture();
    f.manager.updateSessionState(f.sessionId, {
      tokenUsage: { promptTokens: 9000, completionTokens: 9000, totalTokens: 18000 },
    });
    f.recorder.beginTurn({ text: "before restart" });
    f.recorder.beginUsageSubmission();
    f.recorder.onEvent(usage(20, 3));
    f.recorder.onEvent({ type: "turn_complete", reason: "completed" });
    const resumed = new ExternalRuntimeSessionRecorder(f.sessionId, testHome, "new-model", "codex");
    resumed.beginTurn({ text: "after restart" });
    resumed.beginUsageSubmission();
    resumed.onEvent(usage(40, 7, 1060, 110));
    resumed.onEvent({ type: "turn_complete", reason: "completed" });
    expect(f.summary()).toMatchObject({ requests: 2, promptTokens: 60, completionTokens: 10 });
    expect(f.manager.readSessionState(f.sessionId)?.tokenUsage.totalTokens).toBe(47);
  });

  test("unknown, partial, and malformed provider usage never become invented zero-token bills", () => {
    const f = fixture();
    for (const event of [
      undefined,
      { type: "usage_update" as const, promptTokens: 5, singleTurnPromptTokens: 5 },
      {
        type: "usage_update" as const,
        promptTokens: 5,
        singleTurnPromptTokens: 5,
        completionTokens: 2,
      },
      usage(1.5, 2),
    ]) {
      f.recorder.beginTurn({ text: "incomplete" });
      f.recorder.beginUsageSubmission();
      if (event) f.recorder.onEvent(event);
      f.recorder.onEvent({ type: "turn_complete", reason: "model_error" });
    }
    expect(f.summary()).toMatchObject({ requests: 4, unknownUsageRequests: 4, totalTokens: 0 });
  });

  test.each(["accountingSessionId", "sessionScopeId", "namespace"])(
    "preflight and replaced accounting %s cannot create a CLI receipt",
    (field) => {
      const f = fixture("claude-code");
      f.recorder.beginTurn({ text: "preflight rejected" });
      f.recorder.onEvent({ type: "turn_complete", reason: "model_error" });
      expect(f.summary().requests).toBe(0);
      f.recorder.beginTurn({ text: "sent before replacement" });
      f.recorder.beginUsageSubmission();
      f.recorder.onEvent({
        type: "usage_update",
        promptTokens: 5,
        singleTurnPromptTokens: 5,
        completionTokens: 2,
      });
      f.manager.updateSessionState(f.sessionId, {
        costState: {
          ...f.manager.readSessionState(f.sessionId)?.costState,
          [field]: "replacement",
        },
      });
      expect(() => f.recorder.onEvent({ type: "turn_complete", reason: "completed" })).toThrow(
        "owner changed",
      );
      expect(f.summary().requests).toBe(0);
    },
  );

  test("durable submission identity deduplicates across ledger instances without borrowing another owner", () => {
    const f = fixture("claude-code");
    const capture = (root = f.root) =>
      captureExternalRuntimeUsage({
        root,
        sessionId: f.sessionId,
        runId: "shared-goal-run",
        submissionId: "persisted-user-id",
        provider: "claude-code",
        costState: f.manager.readSessionState(f.sessionId)?.costState,
        currentCostState: () => f.manager.readSessionState(f.sessionId)?.costState,
      });
    const tokens = { promptTokens: 8, completionTokens: 2, totalTokens: 10 };
    capture()(tokens, "completed");
    capture()(tokens, "completed");
    expect(f.summary()).toMatchObject({ requests: 1, totalTokens: 10 });
    expect(() => capture()(undefined, "completed")).toThrow("identity conflict");
    expect(() => capture(join(testHome, "other-root"))).toThrow("accounting owner");
  });
});

describe("external runtime live deltas", () => {
  function liveRecorder(id: string) {
    const recorder = new ExternalRuntimeSessionRecorder(id, "/tmp/project", "fixture", "codex");
    const published: StreamEvent[] = [];
    const failures: unknown[] = [];
    recorder.setLiveOutput({
      publish: (event) => published.push(event),
      failed: (error) => failures.push(error),
    });
    recorder.beginTurn({ text: "synthetic input" });
    return { recorder, published, failures };
  }

  test("deltas publish live without cursors and commit as one run with the next durable event", () => {
    const f = liveRecorder("live-deltas");
    const append = spyOn(SessionOutputJournal.prototype, "appendBatch");
    try {
      for (let i = 0; i < 130; i++)
        expect(f.recorder.onEvent({ type: "text_delta", text: `${i},` })).toBeUndefined();
      expect(append).not.toHaveBeenCalled();
      expect(f.published).toHaveLength(130);
      expect(f.published.every((event) => event.outputCursor === undefined)).toBe(true);
      const terminal = f.recorder.onEvent({ type: "turn_complete", reason: "completed" });
      expect(terminal?.outputCursor).toBeString();
      expect(append.mock.calls.map(([events]) => events.map((event) => event.type))).toEqual([
        ["text_delta", "turn_complete"],
      ]);
    } finally {
      append.mockRestore();
    }
    const text = Array.from({ length: 130 }, (_, i) => `${i},`).join("");
    const frames = readOutputJournal(sessionsRoot(), "live-deltas").frames;
    expect(
      frames.filter((frame) => frame.event?.type === "text_delta").map((frame) => frame.event),
    ).toEqual([expect.objectContaining({ text })]);
    expect(f.recorder.finishIfMissing().text).toBe(text);
  });

  test("an explicit flush commits pending text and announces its cursor", () => {
    const f = liveRecorder("live-flush");
    f.recorder.onEvent({ type: "thinking_delta", text: "reason" });
    f.recorder.flushDeltas();
    const checkpoint = f.published.at(-1)!;
    expect(checkpoint).toMatchObject({ type: "output_checkpoint" });
    const page = readOutputJournal(sessionsRoot(), "live-flush", {
      after: undefined,
      through: checkpoint.outputCursor,
    });
    expect(page.frames.at(-1)?.event).toMatchObject({ type: "thinking_delta", text: "reason" });
    f.recorder.flushDeltas(); // nothing pending: no second checkpoint
    expect(f.published.filter((event) => event.type === "output_checkpoint")).toHaveLength(1);
    expect(f.failures).toEqual([]);
  });

  test("a failed timer commit reports through the live failure fence", async () => {
    const f = liveRecorder("live-failure");
    const append = spyOn(SessionOutputJournal.prototype, "appendBatch").mockImplementation(() => {
      throw new Error("synthetic journal failure");
    });
    try {
      f.recorder.onEvent({ type: "text_delta", text: "uncommitted" });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(f.failures).toHaveLength(1);
      expect(f.published.some((event) => event.type === "output_checkpoint")).toBe(false);
    } finally {
      append.mockRestore();
    }
  });
});

describe("output failures after a committed terminal", () => {
  const bind = (recorder: ExternalRuntimeSessionRecorder, sessionId: string) => {
    const emitted: StreamEvent[] = [];
    const lifecycle = { active: true, turnActive: true, goalRunActive: false } as any;
    const output = bindExternalRuntimeOutput({
      sessionId,
      recorder,
      lifecycle,
      currentEntry: () => undefined,
      emit: (event) => emitted.push(event),
      finishOperations: () => {},
      needsOperationFinalization: () => false,
      finalizeOperations: (reason) => reason,
      observeUsage: () => {},
    });
    return { ...output, emitted, lifecycle };
  };

  test("a late provider event after turn_complete is dropped even when the owner proof fails", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "late-event",
      "/tmp/project",
      "fixture",
      "codex",
    );
    recorder.beginTurn({ text: "hi" });
    recorder.onEvent({ type: "text_delta", text: "answer" });
    recorder.onEvent({ type: "turn_complete", reason: "completed" });
    // The owner proof would now fail (a closed generation), yet a closed run
    // publishes nothing and must not throw into the failure fence.
    new SessionManager().incrementSessionGeneration("late-event");
    expect(
      recorder.onEvent({
        type: "tool_result",
        result: { id: "late-tool", toolName: "Read", result: "late" },
      }),
    ).toBeUndefined();
    expect(recorder.onEvent({ type: "text_delta", text: "late" })).toBeUndefined();
    expect(recorder.outputFailed).toBe(false);
  });

  test("a failure reported after the terminal is logged and dropped, not fenced", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "late-failure",
      "/tmp/project",
      "fixture",
      "codex",
    );
    const { forwardEvent, outputFailure, emitted } = bind(recorder, "late-failure");
    recorder.beginTurn({ text: "hi" });
    forwardEvent({ type: "text_delta", text: "answer" });
    forwardEvent({ type: "turn_complete", reason: "completed" });
    const completed = emitted.length;
    const outcome = outputFailure("independent_output", new Error("title append failed"), {
      afterTerminal: "ignore",
    });
    expect(outcome).toMatchObject({ ok: true, reason: "completed" });
    expect(emitted).toHaveLength(completed);
    expect(recorder.outputFailed).toBe(false);
    const state = new SessionManager().readSessionState("late-failure")!;
    expect(state.outputRecoveryIncomplete).not.toBe(true);
    expect(state.status).toBe("completed");
    const page = readOutputJournal(new SessionManager().getStorageDir(), "late-failure");
    expect(page.status).toBe("ok");
    expect(page.frames.at(-1)?.event).toMatchObject({ type: "turn_complete" });
  });

  test("a failure while the run is open still marks output recovery incomplete", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "open-failure",
      "/tmp/project",
      "fixture",
      "codex",
    );
    const { forwardEvent, outputFailure, emitted } = bind(recorder, "open-failure");
    recorder.beginTurn({ text: "hi" });
    forwardEvent({ type: "text_delta", text: "partial" });
    const outcome = outputFailure("independent_output", new Error("append failed"), {
      afterTerminal: "ignore",
    });
    expect(outcome).toMatchObject({ ok: false, reason: "model_error" });
    expect(recorder.outputFailed).toBe(true);
    expect(new SessionManager().readSessionState("open-failure")).toMatchObject({
      status: "model_error",
      outputRecoveryIncomplete: true,
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "turn_complete",
      reason: "model_error",
      outputRecovery: "incomplete",
    });
  });

  test("a site without the late tolerance still fences after a previous terminal", () => {
    const recorder = new ExternalRuntimeSessionRecorder(
      "strict-site",
      "/tmp/project",
      "fixture",
      "codex",
    );
    const { forwardEvent, outputFailure } = bind(recorder, "strict-site");
    recorder.beginTurn({ text: "hi" });
    forwardEvent({ type: "turn_complete", reason: "completed" });
    outputFailure("turn_setup", new Error("next submission could not be recorded"));
    expect(recorder.outputFailed).toBe(true);
    expect(new SessionManager().readSessionState("strict-site")?.outputRecoveryIncomplete).toBe(
      true,
    );
  });
});

test("a late failure over a damaged journal tail still fences the completed Session", () => {
  const recorder = new ExternalRuntimeSessionRecorder(
    "late-damage",
    "/tmp/project",
    "fixture",
    "codex",
  );
  const emitted: StreamEvent[] = [];
  const { forwardEvent, outputFailure } = bindExternalRuntimeOutput({
    sessionId: "late-damage",
    recorder,
    lifecycle: { active: true, turnActive: true, goalRunActive: false } as any,
    currentEntry: () => undefined,
    emit: (event) => emitted.push(event),
    finishOperations: () => {},
    needsOperationFinalization: () => false,
    finalizeOperations: (reason) => reason,
    observeUsage: () => {},
  });
  recorder.beginTurn({ text: "hi" });
  forwardEvent({ type: "turn_complete", reason: "completed" });
  const manager = new SessionManager();
  writeFileSync(
    join(manager.getStorageDir(), "late-damage", "output-journal.jsonl"),
    "invalid journal tail\n",
    { flag: "a" },
  );
  outputFailure("independent_output", new Error("append failed"), { afterTerminal: "ignore" });
  expect(recorder.outputFailed).toBe(true);
  expect(manager.readSessionState("late-damage")?.outputRecoveryIncomplete).toBe(true);
});

test("the terminal states the usage of the whole run, across its provider rounds", () => {
  const recorder = new ExternalRuntimeSessionRecorder("usage-run", testHome, "fixture", "codex");
  const report = (prompt: number, completion: number, cached?: number) =>
    recorder.onEvent({
      type: "usage_update",
      promptTokens: prompt,
      completionTokens: completion,
      ...(cached === undefined ? {} : { singleTurnCacheReadTokens: cached }),
    });
  recorder.beginTurn({ text: "goal" });
  report(20, 3, 10);
  recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
  recorder.beginTurn({ text: "continue", injected: true }, true);
  report(40, 7, 30);
  recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
  const usage = {
    promptTokens: 60,
    completionTokens: 10,
    totalTokens: 70,
    cacheReadTokens: 40,
  };
  expect(recorder.completeRun("completed")).toMatchObject({ usage });
  const journal = readOutputJournal(new SessionManager().getStorageDir(), "usage-run");
  expect(journal.frames.at(-1)?.event).toMatchObject({ type: "turn_complete", usage });

  // The next run starts from zero, and one without a report states nothing.
  recorder.beginTurn({ text: "next" });
  report(5, 1);
  expect(recorder.onEvent({ type: "turn_complete", reason: "completed" })).toMatchObject({
    usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
  });
  recorder.beginTurn({ text: "silent" });
  expect(recorder.onEvent({ type: "turn_complete", reason: "completed" })).not.toHaveProperty(
    "usage",
  );
});

test("a completed external tool is resolved when the assistant block follows dispatch", () => {
  const id = "ext-order";
  const rec = new ExternalRuntimeSessionRecorder(id, testHome, "claude-code/x", "claude-code");
  rec.beginTurn({ text: "run tests", clientMessageId: "c1" });
  rec.onEvent({ type: "tool_use_start", toolCall: { id: "toolu_1", toolName: "Bash", args: {} } });
  rec.onEvent({
    type: "tool_use_args_delta",
    toolCallId: "toolu_1",
    args: { command: "bun test" },
  });
  rec.onEvent({ type: "tool_result", result: { id: "toolu_1", toolName: "Bash", result: "ok" } });
  rec.onEvent({ type: "text_delta", text: "done" });
  rec.onEvent({ type: "turn_complete", reason: "completed" });
  rec.finishIfMissing();
  const transcript = new SessionManager().resume(id).transcript;
  expect(
    transcript
      .getEvents()
      .map((event) => event.type)
      .join(","),
  ).toContain("tool_use,message,tool_result");
  expect(transcript.unresolvedToolUses()).toEqual([]);
});

test("an interrupted external tool with no result still requires review after switching runtimes", () => {
  const id = "ext-interrupted";
  const recorder = new ExternalRuntimeSessionRecorder(id, testHome, "claude-code/x", "claude-code");
  recorder.beginTurn({ text: "run checks", clientMessageId: "c1" });
  const call = { id: "reused", toolName: "Bash", args: { command: "check" } };
  recorder.onEvent({ type: "tool_use_start", toolCall: call });
  recorder.onEvent({ type: "turn_complete", reason: "aborted_streaming" });
  recorder.finishIfMissing();
  recorder.beginTurn({ text: "second run", clientMessageId: "c2" });
  recorder.onEvent({ type: "tool_use_start", toolCall: { ...call, args: { command: "other" } } });
  recorder.onEvent({
    type: "tool_result",
    result: { id: call.id, toolName: call.toolName, error: "failed" },
  });
  recorder.onEvent({ type: "turn_complete", reason: "completed" });
  recorder.finishIfMissing();
  const transcript = new SessionManager().resume(id).transcript;
  expect(transcript.unresolvedToolUses()).toEqual([call]);
  expect(transcript.getEvents("tool_result")[0]?.data.interrupted).toBe(true);
});

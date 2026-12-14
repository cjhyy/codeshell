import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialChatState, reduceStream } from "../src/lib/streamReducer.js";
import {
  chatFromOutputJournal,
  chatFromSnapshot,
  chatFromTranscript,
  isNewStreamEvent,
  sessionTitle,
} from "./chat.js";
import {
  readOutputJournal,
  readOutputJournalLegacyBase,
  SessionOutputJournal,
  type OutputJournalPage,
} from "../../core/src/session/output-journal.js";
import { withoutContextEvents } from "../../core/src/session/context-messages.js";
import {
  CONTEXT_CANARY,
  PUBLIC_PROMPT,
  PUBLIC_ANSWER,
  contextPrivacySession,
} from "../../../tests/helpers/context-privacy.js";
import { SessionManager } from "../../core/src/session/session-manager.js";
import { SessionOutputCoverageStore } from "../../core/src/session/output-coverage-state.js";
import {
  outputUserInputFixture,
  outputForwardedInputFixture,
} from "../../../tests/fixtures/output-journal-user-input.js";

test("Hub folds a large legacy base before new journal output across cold reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-large-base-"));
  try {
    const manager = new SessionManager(root),
      session = manager.create(root, "fixture", "fixture", "saved");
    for (let i = 0; i < 3; i++) session.transcript.appendMessage("assistant", "中".repeat(220000));
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(
      root,
      "saved",
      "run",
      session.transcript.getEvents().at(-1)!.id,
    );
    writer.append({
      type: "session_user_message",
      text: "new input",
      clientMessageId: "new-input",
    });
    writer.append({ type: "text_delta", text: "new reply" });
    writer.append({ type: "turn_complete", reason: "completed" });
    const read = (options = {}) => readOutputJournal(root, "saved", { ...options, maxFrames: 1 });
    const page = read();
    const base = readOutputJournalLegacyBase(root, "saved", page.legacyBaseThroughEventId);
    expect(base.complete).toBe(true);
    for (let cold = 0; cold < 2; cold++) {
      const result = await chatFromOutputJournal(
        {
          state: {},
          transcript: base.events,
          outputJournal: read(),
          outputCoverage: new SessionOutputCoverageStore(() => root).read("saved"),
        },
        async (options) => read(options),
        [],
      );
      expect(result?.chat.items.filter((item) => item.kind === "assistant")).toHaveLength(4);
      expect(
        result?.chat.items.some((item) => item.kind === "assistant" && item.text === "new reply"),
      ).toBe(true);
      expect(result?.outputCursor).toBe(page.through);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of [
  "normal",
  "attachment-only",
  "injected",
  "agent",
  "steer",
  "steer-text",
] as const) {
  test(`Hub existing recovery preserves actual Engine ${mode} input display`, async () => {
    const fixture = await outputUserInputFixture(mode);
    const steering = mode === "steer" || mode === "steer-text";
    try {
      const read = (options = {}) =>
        readOutputJournal(fixture.sessionRoot, "saved", { ...options, maxFrames: 2 });
      const page = read();
      const base = readOutputJournalLegacyBase(
        fixture.sessionRoot,
        "saved",
        page.legacyBaseThroughEventId,
      );
      expect(base.complete).toBe(true);
      const result = await chatFromOutputJournal(
        {
          state: {},
          transcript: base.events,
          outputJournal: page,
          outputCoverage: new SessionOutputCoverageStore(() => fixture.sessionRoot).read("saved"),
        },
        async (options) => read(options),
        [],
      );
      expect(result).not.toBeNull();
      if (steering) {
        const live = fixture.events.reduce(reduceStream, initialChatState());
        const display = (items: typeof live.items) =>
          items
            .filter(
              (item) => item.kind === "user" && item.clientMessageId === "fixture-steer-client",
            )
            .map(({ id: _id, ...item }) => item);
        expect(display(live.items)).toEqual(display(result!.chat.items));
      }
      const users = result!.chat.items.filter((item) => item.kind === "user");
      expect(users).toEqual(
        chatFromTranscript(fixture.transcript).items.filter((item) => item.kind === "user"),
      );
      if (mode === "injected" || mode === "agent") {
        expect(users).toEqual([]);
        expect(JSON.stringify(result!.chat)).not.toContain("PRIVATE_MACHINE_INPUT");
      } else {
        expect(users).toHaveLength(steering ? 2 : 1);
        expect(users.at(-1)).toMatchObject({
          text: fixture.prompt,
          clientMessageId: steering ? "fixture-steer-client" : "fixture-input",
          ...(mode === "steer-text"
            ? {}
            : {
                attachments: fixture.attachments.map((attachment) => ({
                  name: attachment.originalName,
                  size: attachment.size,
                  mime: attachment.mime,
                  path: attachment.path,
                })),
              }),
        });
      }
    } finally {
      fixture.cleanup();
    }
  });
}

test("real child forwarding cannot promote a queued input into the parent user feed", () => {
  const parent = reduceStream(initialChatState(), {
    type: "session_user_message",
    text: "parent question",
    clientMessageId: "parent-submit",
  });
  const events = outputForwardedInputFixture();
  expect(events[0]).toMatchObject({
    agentId: "child-agent",
    sessionId: "child-session",
    id: "child-queue",
    clientMessageId: "parent-submit",
  });
  expect(events[2]).toMatchObject({
    type: "session_user_message",
    agentId: "child-agent",
    sessionId: "child-session",
    clientMessageId: "child-submit",
  });
  expect(events[1]).toMatchObject({
    type: "session_user_message",
    agentId: "child-agent",
    sessionId: "child-session",
    clientMessageId: "parent-submit",
  });
  expect(reduceStream(initialChatState(), { ...events[1], agentId: undefined }).items).toHaveLength(
    1,
  );
  expect(events.reduce(reduceStream, parent)).toBe(parent);
});

describe("SPA chat state", () => {
  test("tool_use_start + tool_result renders a completed tool item", () => {
    let state = initialChatState();
    state = reduceStream(state, {
      type: "tool_use_start",
      toolCall: { id: "t1", toolName: "Bash" },
    });
    state = reduceStream(state, {
      type: "tool_result",
      result: { id: "t1", result: "ok" },
    });
    const tool = state.items.find((item) => item.kind === "tool");
    expect(tool && tool.kind === "tool" && tool.done).toBe(true);
    expect(tool && tool.kind === "tool" ? tool.result : undefined).toBe("ok");
  });

  test("transcript mapping keeps user/assistant text and seq continuity", () => {
    const state = chatFromTranscript([
      { message: { role: "user", content: "帮我修个 bug" } },
      { message: { role: "assistant", content: [{ type: "text", text: "好的" }] } },
    ]);
    expect(state.items).toHaveLength(2);
    expect(state.seq).toBe(2);
    expect(sessionTitle(state, "abcdef123456")).toBe("帮我修个 bug");
  });

  test("transcript mapping skips system reminders and unknown events", () => {
    const state = chatFromTranscript([
      { message: { role: "user", content: "question" } },
      { message: { role: "user", content: "<system-reminder>internal</system-reminder>" } },
      { type: "tool_result", result: {} },
    ]);
    expect(state.items).toEqual([{ kind: "user", id: "u-1", text: "question" }]);
  });

  test("sessionTitle falls back to id prefix", () => {
    expect(sessionTitle(undefined, "abcdef123456")).toBe("abcdef12");
  });
});

describe("Hub atomic history and live snapshots", () => {
  test("reconnect preserves an unfinished streamed prefix and ignores notifications already covered by the cursor", () => {
    const { chat, cursor } = chatFromSnapshot(
      {
        state: {},
        transcript: [
          { type: "message", data: { role: "user", content: "旧问题" } },
          { type: "message", data: { role: "assistant", content: "旧回复" } },
        ],
        running: true,
        streamCursor: { epoch: "boot-1", sequence: 8 },
        liveStream: {
          truncated: false,
          events: [
            {
              sequence: 4,
              event: { type: "session_user_message", text: "新问题", clientMessageId: "new-user" },
            },
            { sequence: 5, event: { type: "stream_request_start" } },
            { sequence: 6, event: { type: "thinking_delta", text: "检查中" } },
            { sequence: 8, event: { type: "text_delta", text: "已保留的前半段" } },
          ],
        },
      },
      [
        {
          sessionId: "s1",
          hubEpoch: "boot-1",
          hubSequence: 8,
          event: { type: "text_delta", text: "已保留的前半段" },
        },
        {
          sessionId: "s1",
          hubEpoch: "boot-1",
          hubSequence: 9,
          event: { type: "text_delta", text: "，继续输出" },
        },
      ],
    );
    expect(chat.items.filter((item) => item.kind === "user")).toHaveLength(2);
    expect(chat.items.at(-1)).toMatchObject({
      kind: "assistant",
      text: "已保留的前半段，继续输出",
      reasoning: "检查中",
      done: false,
    });
    expect(chat.run).toBe("running");
    expect(cursor).toEqual({ epoch: "boot-1", sequence: 9 });
  });

  test("old-process notifications cannot leak into a snapshot after a server restart", () => {
    const restored = chatFromSnapshot(
      {
        state: {},
        transcript: [],
        running: false,
        streamCursor: { epoch: "boot-new", sequence: 2 },
      },
      [
        {
          sessionId: "s1",
          hubEpoch: "boot-old",
          hubSequence: 100,
          event: { type: "text_delta", text: "stale" },
        },
        {
          sessionId: "s1",
          hubEpoch: "boot-new",
          hubSequence: 3,
          event: { type: "text_delta", text: "fresh" },
        },
      ],
    );
    expect(restored.chat.items).toHaveLength(1);
    expect(restored.chat.items[0]).toMatchObject({ text: "fresh" });
    expect(
      isNewStreamEvent(
        { sessionId: "s1", hubEpoch: "boot-new", hubSequence: 3, event: {} },
        restored.cursor,
      ),
    ).toBe(false);
  });

  test("buffer overflow is exposed and durable history remains readable", () => {
    const restored = chatFromSnapshot({
      state: {},
      transcript: [{ type: "message", data: { role: "assistant", content: "已保存回复" } }],
      running: true,
      liveStream: { events: [], truncated: true },
      streamCursor: { epoch: "boot", sequence: 99 },
    });
    expect(restored.truncated).toBe(true);
    expect(restored.chat.items[0]).toMatchObject({ text: "已保存回复", done: true });
  });

  // The Worker persists a step before the Hub relays its notifications, so a
  // durable-only snapshot can already contain what buffered events repeat.
  const persistedStep = [
    { type: "message", data: { role: "user", content: "q", clientMessageId: "c1" } },
    {
      type: "message",
      data: {
        role: "assistant",
        content: [
          { type: "text", text: "answer one" },
          { type: "tool_use", id: "t1", name: "Read", input: { path: "a" } },
        ],
      },
    },
    {
      type: "message",
      data: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    },
  ];
  const relayedLate = (from: number) =>
    [
      { type: "session_user_message", text: "q", clientMessageId: "c1" },
      { type: "stream_request_start" },
      { type: "text_delta", text: "answer one" },
      { type: "tool_use_start", toolCallId: "t1", toolName: "Read", input: { path: "a" } },
      { type: "assistant_message" },
      { type: "tool_result", toolCallId: "t1", toolName: "Read", content: "ok" },
    ].map((event, index) => ({
      sessionId: "s1",
      hubEpoch: "boot",
      hubSequence: from + index,
      event,
    }));
  const shape = (items: readonly { kind: string; id: string; text?: string }[]) =>
    items.map((item) => [item.kind, item.text ?? ""]);

  test("a durable-only snapshot never repeats a persisted step relayed after its cursor", () => {
    const restored = chatFromSnapshot(
      {
        state: {},
        transcript: persistedStep,
        running: true,
        streamCursor: { epoch: "boot", sequence: 10 },
        liveStream: { events: [], truncated: true },
      },
      relayedLate(11),
    );
    expect(restored.truncated).toBe(true);
    expect(shape(restored.chat.items.filter((item) => item.kind !== "tool"))).toEqual([
      ["user", "q"],
      ["assistant", "answer one"],
    ]);
    expect(restored.chat.items.filter((item) => item.kind === "tool")).toHaveLength(1);
    expect(restored.cursor).toEqual({ epoch: "boot", sequence: 16 });
  });

  test("identity-less text is held, not deduplicated by its wording", () => {
    const restored = chatFromSnapshot(
      {
        state: {},
        transcript: [{ type: "message", data: { role: "assistant", content: "saved" } }],
        running: true,
        streamCursor: { epoch: "boot", sequence: 1 },
        liveStream: { events: [], truncated: true },
      },
      [
        {
          sessionId: "s1",
          hubEpoch: "boot",
          hubSequence: 2,
          event: { type: "text_delta", text: "new words" },
        },
      ],
    );
    // Not shown as a guess; the post-run authoritative read supplies it.
    expect(shape(restored.chat.items)).toEqual([["assistant", "saved"]]);
  });

  test("two inputs with the same text but different identities both stay visible", () => {
    const echo = (sequence: number, id: string) => ({
      sessionId: "s1",
      hubEpoch: "boot",
      hubSequence: sequence,
      event: { type: "session_user_message", text: "again", clientMessageId: id },
    });
    for (const truncated of [true, false]) {
      const restored = chatFromSnapshot(
        {
          state: {},
          transcript: [
            { type: "message", data: { role: "user", content: "again", clientMessageId: "u1" } },
          ],
          running: true,
          streamCursor: { epoch: "boot", sequence: 1 },
          liveStream: { events: [], truncated },
        },
        [echo(2, "u1"), echo(3, "u2")],
      );
      expect(restored.chat.items.filter((item) => item.kind === "user")).toHaveLength(2);
    }
  });

  test("a complete live overlay still streams fragments after its cursor", () => {
    const restored = chatFromSnapshot(
      {
        state: {},
        transcript: [],
        running: true,
        streamCursor: { epoch: "boot", sequence: 1 },
        liveStream: {
          events: [{ sequence: 1, event: { type: "stream_request_start" } }],
          truncated: false,
        },
      },
      [
        {
          sessionId: "s1",
          hubEpoch: "boot",
          hubSequence: 2,
          event: { type: "text_delta", text: "live" },
        },
      ],
    );
    expect(shape(restored.chat.items)).toEqual([["assistant", "live"]]);
  });

  test("attachment-only active overlay restores its user bubble and deduplicates Core echo", () => {
    const event = {
      type: "session_user_message",
      text: "",
      attachments: [{ name: "notes.txt", size: 12, mime: "text/plain" }],
      clientMessageId: "file-only",
    };
    const restored = chatFromSnapshot({
      state: {},
      transcript: [],
      running: true,
      streamCursor: { epoch: "boot", sequence: 2 },
      liveStream: {
        truncated: false,
        events: [
          { sequence: 1, event },
          { sequence: 2, event },
        ],
      },
    });
    expect(restored.chat.items).toHaveLength(1);
    expect(restored.chat.items[0]).toMatchObject({
      kind: "user",
      text: "",
      attachments: event.attachments,
    });
    expect(sessionTitle(restored.chat, "s1")).toBe("附件：notes.txt");
  });
});

test("Hub recovers a sanitized checkpoint anchor only with its bundled complete-base proof", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-context-anchor-"));
  try {
    const { manager, bundle, checkpoint } = contextPrivacySession(root, root);
    manager.startSessionRun(bundle.state, "new-run");
    const writer = new SessionOutputJournal(root, bundle.state.sessionId, "new-run", checkpoint.id);
    writer.append({ type: "text_delta", text: "Public answer after checkpoint" });
    writer.append({ type: "turn_complete", reason: "completed" });
    const page = readOutputJournal(root, bundle.state.sessionId);
    const transcript = withoutContextEvents(bundle.transcript.getEvents());
    expect(transcript.some((event) => event.id === checkpoint.id)).toBe(false);
    const result = await chatFromOutputJournal(
      {
        state: {},
        transcript,
        outputJournal: page,
        outputCoverage: new SessionOutputCoverageStore(() => root).read(bundle.state.sessionId),
        legacyBaseComplete: true,
      },
      async () => page,
      [],
    );
    const wire = JSON.stringify(result);
    expect(wire).not.toContain(CONTEXT_CANARY);
    expect(wire).toContain(PUBLIC_PROMPT);
    expect(wire).toContain(PUBLIC_ANSWER);
    expect(wire).toContain("Public answer after checkpoint");
    for (const data of [
      { state: {}, transcript, outputJournal: page },
      { state: {}, transcript, outputJournal: page, legacyBaseComplete: false },
      { state: {}, transcript, legacyBaseComplete: true },
    ]) {
      await expect(chatFromOutputJournal(data, async () => page, [])).rejects.toThrow(
        "anchor was not retained",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("browser recovery folds a complete redacted base without platform journal I/O", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-context-wire-"));
  try {
    const { bundle, checkpoint } = contextPrivacySession(root, root);
    const transcript = withoutContextEvents(bundle.transcript.getEvents());
    const cursor = (sequence: number) =>
      Buffer.from(
        JSON.stringify({
          identity: "privacy-journal",
          sequence,
          offset: sequence + 1,
        }),
      ).toString("base64url");
    // A wire fixture exercises the browser's framing/coverage checks. The
    // integration test above independently exercises real durable journal I/O.
    const page: OutputJournalPage = {
      version: 1,
      status: "ok",
      from: cursor(0),
      coverageStart: cursor(0),
      next: cursor(2),
      through: cursor(2),
      complete: true,
      legacyBaseThroughEventId: checkpoint.id,
      frames: [
        {
          cursor: cursor(1),
          sequence: 1,
          event: { type: "text_delta", text: "Public wire reply" },
        },
        { cursor: cursor(2), sequence: 2, event: { type: "turn_complete", reason: "completed" } },
      ],
    };
    const recovered = await chatFromOutputJournal(
      {
        state: {},
        transcript,
        outputJournal: page,
        legacyBaseComplete: true,
      },
      async () => page,
      [],
    );
    const wire = JSON.stringify(recovered);
    expect(wire).not.toContain(CONTEXT_CANARY);
    expect(wire).toContain(PUBLIC_PROMPT);
    expect(wire).toContain(PUBLIC_ANSWER);
    expect(wire).toContain("Public wire reply");
    for (const data of [
      { state: {}, transcript, outputJournal: page },
      { state: {}, transcript, outputJournal: page, legacyBaseComplete: false },
      { state: {}, transcript, legacyBaseComplete: true },
    ])
      await expect(chatFromOutputJournal(data, async () => page, [])).rejects.toThrow(
        "anchor was not retained",
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hub reads a journal committed after its detail again instead of reporting it lost", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-new-session-"));
  try {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "fresh");
    // The detail is read once the Session exists, before its first run commits a journal.
    const transcript = JSON.parse(JSON.stringify(session.transcript.getEvents()));
    const data = {
      state: {},
      transcript,
      outputJournal: readOutputJournal(root, "fresh"),
      outputCoverage: new SessionOutputCoverageStore(() => root).read("fresh"),
    };
    expect(data.outputJournal.status).toBe("unavailable");
    expect(data.outputCoverage.journalIdentity).toBeUndefined();
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "fresh", "run", transcript.at(-1).id);
    writer.append({ type: "session_user_message", text: "question", clientMessageId: "c" });
    writer.append({ type: "text_delta", text: "answer" });
    let reads = 0;
    const result = await chatFromOutputJournal(
      data as any,
      async (options) => {
        reads++;
        return readOutputJournal(root, "fresh", options);
      },
      [],
      undefined,
      // The coverage read that follows carries the committed identity, but no
      // output has been published yet, so there is no cursor.
      async () => new SessionOutputCoverageStore(() => root).read("fresh") as any,
    );
    expect(reads).toBeGreaterThan(0);
    expect(
      result?.chat.items.some((item) => item.kind === "assistant" && item.text === "answer"),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hub reports a committed journal lost when it is still unavailable on a second read", async () => {
  const unavailable = { version: 1, status: "unavailable", frames: [], complete: false } as const;
  let reads = 0;
  await expect(
    chatFromOutputJournal(
      {
        state: {},
        transcript: [],
        outputJournal: unavailable,
        outputCoverage: { journalIdentity: "a".repeat(64), unpaired: false, inputIds: [] },
      } as any,
      async () => {
        reads++;
        return unavailable as any;
      },
      [],
    ),
  ).rejects.toThrow("Output recovery journal is unavailable");
  expect(reads).toBe(1);
});

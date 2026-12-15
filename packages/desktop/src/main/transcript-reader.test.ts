import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  transcriptToFoldItems,
  getSessionTranscript,
  getSessionTranscriptPage,
} from "./transcript-reader";
import { foldTranscript } from "../renderer/automation/foldTranscript";
import { buildSessionHistory } from "@cjhyy/code-shell-server/mobile-remote";
import {
  CONTEXT_CANARY,
  PUBLIC_PROMPT,
  PUBLIC_ANSWER,
  contextPrivacySession,
} from "../../../../tests/helpers/context-privacy.js";
import { listDiskSessions, listSessions } from "@cjhyy/code-shell-server/storage";

function line(type: string, data: Record<string, unknown>, id = "x"): string {
  return JSON.stringify({ id, type, timestamp: 1, turnNumber: 0, data });
}

describe("transcriptToFoldItems", () => {
  it("preserves exact user-event identity without fabricating a cursor from invalid metadata", () => {
    const user = (id: unknown, clientMessageId?: unknown) =>
      transcriptToFoldItems(
        JSON.stringify({
          id,
          type: "message",
          timestamp: 1,
          turnNumber: 0,
          data: { role: "user", content: "same", clientMessageId },
        }),
      )[0];
    expect(user("raw-user", "submit-id")).toMatchObject({
      sourceEventId: "raw-user",
      clientMessageId: "submit-id",
    });
    for (const id of [undefined, 12, "", "x".repeat(513), "raw\0user"])
      expect(user(id)).not.toHaveProperty("sourceEventId");
    expect(user("raw-user", 12)).not.toHaveProperty("clientMessageId");
  });
  it("keeps missing or corrupt persisted time unknown instead of manufacturing epoch timestamps", () => {
    for (const timestamp of [undefined, null, "yesterday", -1, Infinity]) {
      const items = transcriptToFoldItems(
        JSON.stringify({ type: "message", timestamp, data: { role: "user", content: "hello" } }),
      );
      expect(items).toEqual([{ kind: "user", text: "hello", timestamp: undefined }]);
    }
  });
  it("does not complete a persisted user submission that received no reply after the previous boundary", () => {
    for (const user of [
      { role: "user", content: "next unanswered question" },
      { role: "user", content: "internal wake", injected: true, clientMessageId: "wake" },
    ]) {
      const items = transcriptToFoldItems(
        [
          line("message", { role: "user", content: "first question" }),
          line("message", { role: "assistant", content: "first answer" }),
          line("turn_boundary", { turnNumber: 1 }),
          line("message", user),
        ].join("\n"),
      );
      expect(items.at(-1)?.kind).toBe("user");
      expect(
        items.filter((item) => item.kind === "stream" && item.event.type === "turn_complete"),
      ).toHaveLength(1);
    }
  });
  it("preserves interruption and error terminals after legacy content instead of appending success", () => {
    for (const terminal of ["turn_stopped", "error"]) {
      const items = transcriptToFoldItems(
        [
          line("message", { role: "user", content: "question" }),
          line("turn_boundary", { turnNumber: 1 }),
          line("message", { role: "assistant", content: "partial answer" }),
          line(terminal, { error: "provider interrupted" }),
        ].join("\n"),
      );
      expect(
        items.filter((item) => item.kind === "stream" && item.event.type === "turn_complete"),
      ).toHaveLength(1);
      expect(items.at(-1)).toMatchObject(
        terminal === "turn_stopped"
          ? { kind: "turn_stopped" }
          : { kind: "stream", event: { type: "error" } },
      );
    }
  });
  it("requires per-turn evidence when an exported journal has lost its identity", () => {
    const rows = [
      line("message", { role: "user", content: "known native call" }),
      line("model_request_boundary", { version: 1, logicalCallId: "native" }),
      line("message", { role: "assistant", content: "native answer" }),
      line("turn_boundary", {}),
      line("message", { role: "user", content: "external error" }, "external-input"),
      line("error", { error: "provider failed", source: "external-runtime" }),
      line("turn_boundary", {}),
      line("message", { role: "user", content: "unattributed" }),
      line("message", { role: "assistant", content: "partial" }),
      line("turn_boundary", {}),
      line("message", { role: "user", content: "receipted native", clientMessageId: "native-id" }),
      line("message", { role: "assistant", content: "native response" }),
      line("turn_boundary", {}),
      line("run_result", { clientMessageId: "native-id", result: { reason: "completed" } }),
    ];
    const items = transcriptToFoldItems(rows.join("\n"), { journalIdentityLost: () => true });
    expect(
      items.flatMap((item) =>
        item.kind === "stream" && item.event.type === "turn_complete" ? [item.event.reason] : [],
      ),
    ).toEqual(["completed", "replay_incomplete", "replay_incomplete", "completed"]);
    expect(items).toContainEqual({
      kind: "stream",
      event: { type: "error", error: "provider failed" },
      timestamp: 1,
    });
  });
  it("restores a paired native failure without a boundary in an exported history", () => {
    const rows = [
      line("message", { role: "user", content: "old question", clientMessageId: "old-id" }),
      line("message", { role: "assistant", content: "old partial answer" }),
      line("turn_boundary", {}),
      line(
        "message",
        { role: "user", content: "Find the order.", clientMessageId: "order-id" },
        "order-run",
      ),
      line("run_result", {
        clientMessageId: "order-id",
        result: { runId: "other", reason: "completed" },
      }),
      line("run_result", {
        clientMessageId: "other-id",
        result: { runId: "order-run", reason: "completed" },
      }),
      line("run_result", {
        clientMessageId: "order-id",
        result: { runId: "order-run", reason: "model_error" },
      }),
    ];
    const readReasons = (lines: string[]) =>
      transcriptToFoldItems(lines.join("\n"), { journalIdentityLost: () => true }).flatMap(
        (item) =>
          item.kind === "stream" && item.event.type === "turn_complete" ? [item.event.reason] : [],
      );
    expect(readReasons(rows.slice(0, -1))).toEqual(["replay_incomplete"]);
    expect(readReasons(rows)).toEqual(["replay_incomplete", "model_error"]);
    expect(readReasons([...rows, rows.at(-1)!, line("turn_boundary", {})])).toEqual([
      "replay_incomplete",
      "model_error",
    ]);
  });
  it("maps a simple user→assistant turn", () => {
    const jsonl = [
      line("session_meta", { sessionId: "sess-1", cwd: "/repo" }),
      line("message", { role: "user", content: "hello" }),
      line("message", { role: "assistant", content: "hi there" }),
      line("turn_boundary", { turnNumber: 1 }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    // Each FoldItem carries the event's original persisted timestamp (the
    // fixture stamps every line with timestamp:1) so replay can recover the
    // real asked-at / answered-at and elapsed instead of showing 0s.
    expect(items[0]).toEqual({
      kind: "stream",
      event: { type: "session_started", sessionId: "sess-1", promptTokens: 0 },
      timestamp: 1,
    });
    expect(items[1]).toEqual({ kind: "user", text: "hello", sourceEventId: "x", timestamp: 1 });
    expect(items[2]).toEqual({
      kind: "stream",
      event: { type: "stream_request_start", turnNumber: 0 },
      timestamp: 1,
    });
    expect(items[3]).toEqual({
      kind: "stream",
      event: { type: "text_delta", text: "hi there" },
      timestamp: 1,
    });
    expect(items[4]).toEqual({
      kind: "stream",
      event: { type: "assistant_message", message: { role: "assistant", content: "hi there" } },
      timestamp: 1,
    });
    expect(items[5]).toEqual({
      kind: "stream",
      event: { type: "turn_complete", reason: "completed" },
      timestamp: 1,
    });
  });

  it("replays a host receipt as the text it holds", () => {
    // Mimi's chat log, not the transcript, decides what her chat shows.
    const content = "消息已提交到 微信，平台已接受发送请求。";
    const items = transcriptToFoldItems(
      line("message", {
        role: "assistant",
        content,
        clientMessageId: "pet-host-action-pet-turn-accepted",
      }),
    );

    expect(items[1]).toMatchObject({
      kind: "stream",
      event: { type: "text_delta", text: content },
    });
  });

  it("carries a persisted steerId onto the user FoldItem (step-in dedup key)", () => {
    // Step-gap steering messages are persisted as a real user turn (unmarked),
    // now stamped with the queued-draft id so hydrate can dedup the optimistic
    // bubble against the disk snapshot (session s-mr8s3w5i loss bug).
    const jsonl = [
      line("message", {
        role: "user",
        content: "直接搜一下 给我第8个",
        steerId: "q-1",
        clientMessageId: "client-1",
      }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    expect(items[0]).toEqual({
      kind: "user",
      text: "直接搜一下 给我第8个",
      steerId: "q-1",
      clientMessageId: "client-1",
      sourceEventId: "x",
      timestamp: 1,
    });
  });

  it("marks a raw image input so history clients can hide its attachment envelope", () => {
    const envelope =
      "look at this\n\n<attached-image-paths>\n/repo/.code-shell/attachments/s/0123456789abcdef-shot.png\n</attached-image-paths>\n(上面附带的图片在工作区的真实路径，如需把它们作为工具输入，直接使用这些路径。)";
    const items = transcriptToFoldItems(
      line("message", {
        role: "user",
        content: [
          { type: "text", text: envelope },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
        ],
        clientMessageId: "legacy-image",
      }),
    );
    expect(items[0]).toMatchObject({ kind: "user", text: envelope, images: 1 });
    const withDisplay = transcriptToFoldItems(
      line("message", {
        role: "user",
        content: [
          { type: "text", text: envelope },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
        ],
        displayText: "look at this",
      }),
    );
    expect(withDisplay[0]).not.toHaveProperty("images");
  });

  it("replays an external-runtime turn as its typed text plus attachments", () => {
    const image = "/repo/.code-shell/attachments/s-1/abc-shot.png";
    const items = transcriptToFoldItems(
      line("message", {
        role: "user",
        content: [
          "修复一下",
          "",
          "<codeshell_attachments>",
          "The user explicitly attached these local paths. Inspect them when relevant:",
          `- image: ${image}`,
          "</codeshell_attachments>",
        ].join("\n"),
        clientMessageId: "c1",
      }),
    );
    expect(items[0]).toMatchObject({
      kind: "user",
      text: "修复一下",
      attachments: [
        { kind: "image", path: image, absPath: image, sessionId: "", originalName: "abc-shot.png" },
      ],
    });
    const folded = foldTranscript(items);
    const bubble = folded.messages.find((message) => message.kind === "user");
    expect(bubble).toMatchObject({ text: "修复一下", attachments: [{ absPath: image }] });
  });

  it("replays a panel displayText instead of its model-facing context envelope", () => {
    const items = transcriptToFoldItems(
      line("message", {
        role: "user",
        content: 'INTERNAL PANEL CONTEXT\n{"selection":["hero-title"]}',
        displayText: "【Design Studio】 把标题改得更醒目",
        clientMessageId: "panel:design-studio:1",
      }),
    );

    expect(items[0]).toEqual({
      kind: "user",
      text: "【Design Studio】 把标题改得更醒目",
      clientMessageId: "panel:design-studio:1",
      sourceEventId: "x",
      timestamp: 1,
    });
  });

  it("skips a synthetic injected user message (background-wakeup system-reminder)", () => {
    // Background-job completion notifications are submitted as a `role:user`
    // turn (the model must see them as a user message), but they are NOT the
    // real user's input — live, the renderer never shows them as a user
    // bubble, only the assistant's reply. The engine persists them with
    // `injected:true`; the reader must drop them on replay so a disk rebuild
    // matches live (no phantom user bubble like "10分钟到了，打开小红书").
    const jsonl = [
      line("message", { role: "user", content: "真正的用户问题" }),
      line("message", {
        role: "user",
        content: "<system-reminder>\n后台任务完成\n</system-reminder>",
        injected: true,
      }),
      line("message", { role: "assistant", content: "好的" }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    const userItems = items.filter((i) => i.kind === "user");
    // Only the REAL user message survives as a bubble; the injected one is gone.
    expect(userItems).toEqual([
      { kind: "user", text: "真正的用户问题", sourceEventId: "x", timestamp: 1 },
    ]);
  });

  it("retains an internal submission as an empty run anchor without its machine prompt", () => {
    const items = transcriptToFoldItems(
      [
        line("message", { role: "user", content: "Start the work", clientMessageId: "request" }),
        line("message", {
          role: "user",
          content: "<system-reminder>Private completion payload</system-reminder>",
          displayText: "Must also stay hidden",
          injected: true,
          clientMessageId: "internal-completion",
        }),
        line("message", { role: "assistant", content: "Work completed" }),
      ].join("\n"),
    );
    expect(items.filter((item) => item.kind === "user")).toEqual([
      {
        kind: "user",
        text: "Start the work",
        clientMessageId: "request",
        sourceEventId: "x",
        timestamp: 1,
      },
      {
        kind: "user",
        text: "",
        injected: true,
        clientMessageId: "internal-completion",
        sourceEventId: "x",
        timestamp: 1,
      },
    ]);
    expect(JSON.stringify(items)).not.toContain("Private completion payload");
    expect(JSON.stringify(items)).not.toContain("Must also stay hidden");
    expect(
      foldTranscript(items).messages.filter((message) => message.kind === "user")[1],
    ).toMatchObject({
      text: "",
      injected: true,
      clientMessageId: "internal-completion",
    });
  });

  it("replays persisted external changed files into the renderer stream", () => {
    const items = transcriptToFoldItems(
      line("external_file_changes", {
        jobId: "cc-files",
        cli: "claude",
        cwd: "/repo",
        description: "DriveAgent(claude): edit feature",
        status: "completed",
        changedFiles: ["src/a.ts", "src/b.ts"],
        originClientMessageId: "client-turn-1",
      }),
    );

    expect(items).toEqual([
      {
        kind: "stream",
        event: {
          type: "background_agent_completed",
          agentId: "cc-files",
          description: "DriveAgent(claude): edit feature",
          status: "completed",
          workKind: "cc",
          changedFiles: ["src/a.ts", "src/b.ts"],
          cwd: "/repo",
          originClientMessageId: "client-turn-1",
          enqueuedAt: 1,
        },
        timestamp: 1,
      },
    ]);
  });

  it.each([true, false])(
    "sanitizes external transcript provenance without losing the completion (valid=%s)",
    (valid) => {
      const provenance = {
        schemaVersion: valid ? 1 : 9,
        cli: "claude",
        observedAt: 123,
        capture: "completion",
        files: [{ path: "a.ts", absolutePath: "/repo/a.ts", presence: "missing" }],
      };
      const items = transcriptToFoldItems(
        line("external_file_changes", {
          jobId: "external",
          cwd: "/repo",
          changedFiles: ["a.ts"],
          provenance,
        }),
      );
      expect(items).toHaveLength(1);
      const event = (items[0] as any).event;
      expect(event.type).toBe("background_agent_completed");
      expect(event.changedFilesProvenance).toEqual(valid ? provenance : undefined);
    },
  );

  it("preserves the legacy completed projection for cancelled external changes", () => {
    const provenance = {
      schemaVersion: 1,
      cli: "claude",
      observedAt: 123,
      capture: "completion",
      files: [{ path: "a.ts", absolutePath: "/repo/a.ts", presence: "present" }],
    };
    const items = transcriptToFoldItems(
      line("external_file_changes", {
        jobId: "cancelled-external",
        cwd: "/repo",
        status: "cancelled",
        changedFiles: ["a.ts"],
        provenance,
      }),
    );
    expect(items).toHaveLength(1);
    expect((items[0] as any).event).toMatchObject({
      type: "background_agent_completed",
      status: "completed",
      changedFilesProvenance: provenance,
    });
  });

  it("maps tool_use + tool_result", () => {
    const jsonl = [
      line("tool_use", { toolName: "Bash", toolCallId: "tc1", args: { command: "ls" } }),
      line("tool_result", { toolCallId: "tc1", toolName: "Bash", result: "a\nb" }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    expect(items[0]).toEqual({
      kind: "stream",
      event: {
        type: "tool_use_start",
        toolCall: { id: "tc1", toolName: "Bash", args: { command: "ls" } },
      },
      timestamp: 1,
    });
    expect(items[1]).toEqual({
      kind: "stream",
      event: {
        type: "tool_result",
        result: { id: "tc1", toolName: "Bash", result: "a\nb", error: undefined },
      },
      timestamp: 1,
    });
  });

  it("extracts text from assistant content blocks", () => {
    const jsonl = line("message", {
      role: "assistant",
      content: [
        { type: "text", text: "block one" },
        { type: "tool_use", id: "t", name: "X", input: {} },
      ],
    });
    const items = transcriptToFoldItems(jsonl);
    const delta = items.find((i) => i.kind === "stream" && i.event.type === "text_delta");
    expect(delta).toEqual({
      kind: "stream",
      event: { type: "text_delta", text: "block one" },
      timestamp: 1,
    });
  });

  it("skips malformed lines without throwing", () => {
    const jsonl = [
      "not json",
      "null",
      "[]",
      JSON.stringify({ type: "message", data: null }),
      line("message", { role: "user", content: "ok" }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    expect(items).toEqual([{ kind: "user", text: "ok", sourceEventId: "x", timestamp: 1 }]);
  });

  it("maps summary and error", () => {
    const jsonl = [line("summary", { summary: "s" }), line("error", { error: "boom" })].join("\n");
    const items = transcriptToFoldItems(jsonl);
    expect(items[0]).toEqual({
      kind: "stream",
      event: { type: "context_compact", strategy: "summary", before: 0, after: 0 },
      timestamp: 1,
    });
    expect(items[1]).toEqual({
      kind: "stream",
      event: { type: "error", error: "boom" },
      timestamp: 1,
    });
  });

  it("restores a notes boundary without displaying the note or checkpoint replay snapshot", () => {
    const jsonl = [
      line("session_meta", { sessionId: "notes-session", cwd: "/repo" }),
      line("message", { role: "user", content: "继续原会话" }),
      line("message", { role: "assistant", content: "已记下当前进度" }),
      line("turn_boundary", { turnNumber: 1 }),
      line("context_note", {
        text: "internal working note",
        coveredThroughEventId: "old-context",
      }),
      line("context_checkpoint", {
        version: 1,
        noteId: "note-1",
        coveredThroughEventId: "old-context",
        checksum: "checkpoint-checksum",
        messages: [{ role: "user", content: "internal replay snapshot" }],
        clientMessageIds: [],
      }),
    ].join("\n");

    const items = transcriptToFoldItems(jsonl);
    const state = foldTranscript(items);
    expect(state.sessionId).toBe("notes-session");
    expect(state.messages.filter((message) => message.kind === "context_boundary")).toEqual([
      expect.objectContaining({ kind: "context_boundary", strategy: "notes", before: 0, after: 0 }),
    ]);
    expect(state.messages.filter((message) => message.kind === "user")).toEqual([
      expect.objectContaining({ text: "继续原会话" }),
    ]);
    expect(JSON.stringify(state)).toContain("已记下当前进度");
    expect(JSON.stringify(items)).not.toContain("internal working note");
    expect(JSON.stringify(items)).not.toContain("internal replay snapshot");
  });

  it("labels an automatic compaction boundary with the strategy its note records", () => {
    const event = (id: string, type: string, data: Record<string, unknown>) =>
      JSON.stringify({ id, type, timestamp: 1, turnNumber: 0, data });
    const checkpoint = (noteId: string) => ({
      version: 1,
      noteId,
      coveredThroughEventId: "m1",
      checksum: "checkpoint-checksum",
      messages: [{ role: "user", content: "internal replay snapshot" }],
      clientMessageIds: [],
    });
    const jsonl = [
      event("m1", "message", { role: "user", content: "检查发布失败" }),
      event("auto", "context_note", {
        text: "Automatic context compaction.",
        coveredThroughEventId: "m1",
        compaction: "summary",
      }),
      event("cp-auto", "context_checkpoint", checkpoint("auto")),
      event("working", "context_note", { text: "working note", coveredThroughEventId: "m1" }),
      event("cp-working", "context_checkpoint", checkpoint("working")),
    ].join("\n");

    const boundaries = foldTranscript(transcriptToFoldItems(jsonl)).messages.filter(
      (message) => message.kind === "context_boundary",
    );
    expect(boundaries.map((message) => (message as { strategy?: string }).strategy)).toEqual([
      "summary",
      "notes",
    ]);
  });

  it("ignores incomplete or unsupported checkpoint records", () => {
    expect(
      transcriptToFoldItems(
        [
          line("context_checkpoint", { version: 1 }),
          line("context_checkpoint", {
            version: 2,
            noteId: "note-1",
            coveredThroughEventId: "old-context",
            checksum: "checkpoint-checksum",
            messages: [],
            clientMessageIds: [],
          }),
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("replays a context_transfer event with its package provenance", () => {
    const items = transcriptToFoldItems(
      line("context_transfer", {
        summary: "portable background",
        sourceRange: { sessionId: "source", fromEventId: "a", toEventId: "z" },
        sourceEventCount: 12,
        estimatedTokens: 1500,
      }),
    );

    expect(items[0]).toEqual({
      kind: "stream",
      event: {
        type: "context_transfer",
        summary: "portable background",
        sourceSessionId: "source",
        fromEventId: "a",
        toEventId: "z",
        sourceEventCount: 12,
        estimatedTokens: 1500,
      },
      timestamp: 1,
    });
  });

  it("replays persisted goal_progress markers (so history shows the rounds)", () => {
    const jsonl = [
      line("goal_progress", { status: "not_met", round: 1, gaps: "缺测试" }),
      line("goal_progress", { status: "met", round: 2 }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    expect(items[0]).toEqual({
      kind: "stream",
      event: { type: "goal_progress", status: "not_met", round: 1, gaps: "缺测试" },
      timestamp: 1,
    });
    // No gaps field when absent (met / no-gap rounds).
    expect(items[1]).toEqual({
      kind: "stream",
      event: { type: "goal_progress", status: "met", round: 2 },
      timestamp: 1,
    });
  });

  it("replays a goal's waits and accounting, dropping malformed parts", () => {
    const jsonl = [
      line("goal_progress", {
        status: "not_met",
        round: 7,
        waiting: {
          kind: "background_work",
          sinceMs: 500,
          tasks: [{ kind: "job", label: "DriveAgent(codex)" }, { kind: 1 }],
        },
        progress: { rounds: 7, activeMs: 9_000, atMs: 500 },
        waitingForUser: "要发布吗？",
        waitingForUserDetail: { level: "consent", options: ["是", 3], default: 1 },
      }),
      line("goal_progress", {
        status: "not_met",
        round: 8,
        waiting: { sinceMs: "soon" },
        progress: { rounds: 8, activeMs: -1, atMs: 1 },
      }),
      line("goal_progress", {
        status: "not_met",
        round: 9,
        waitingForUser: "连不上生产服务器。",
        waitingForUserDetail: {
          level: "preference",
          questions: [
            {
              id: "deploy",
              header: "部署方式",
              question: "怎么部署？",
              options: [{ label: "执行机", description: "我写清单" }, { label: "不部署" }, 7],
              default: "不部署",
            },
          ],
        },
        // The field an unmerged draft used is not a second source of choices.
        waitingQuestions: [{ id: "x", question: "?", options: [{ label: "a" }, { label: "b" }] }],
      }),
      line("goal_progress", {
        status: "not_met",
        round: 10,
        waitingForUser: "发哪个？",
        waitingForUserDetail: {
          level: "preference",
          questions: [
            {
              id: "release",
              question: "发哪个？",
              options: [{ label: "rc", description: "先验证" }, { label: "正式版" }],
              default: "正式版",
            },
          ],
        },
      }),
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    expect(items[0]).toEqual({
      kind: "stream",
      event: {
        type: "goal_progress",
        status: "not_met",
        round: 7,
        waitingForUser: "要发布吗？",
        waitingForUserDetail: { level: "consent" },
        waiting: {
          kind: "background_work",
          sinceMs: 500,
          tasks: [{ kind: "job", label: "DriveAgent(codex)" }],
        },
        progress: { rounds: 7, activeMs: 9_000, atMs: 500 },
      },
      timestamp: 1,
    });
    expect(items[1]).toEqual({
      kind: "stream",
      event: { type: "goal_progress", status: "not_met", round: 8 },
      timestamp: 1,
    });
    // One malformed option drops the choices, never the question itself.
    expect(items[2]).toEqual({
      kind: "stream",
      event: {
        type: "goal_progress",
        status: "not_met",
        round: 9,
        waitingForUser: "连不上生产服务器。",
        waitingForUserDetail: { level: "preference" },
      },
      timestamp: 1,
    });
    expect(items[3]).toMatchObject({
      event: {
        waitingForUser: "发哪个？",
        waitingForUserDetail: {
          level: "preference",
          questions: [
            {
              id: "release",
              question: "发哪个？",
              options: [{ label: "rc", description: "先验证" }, { label: "正式版" }],
              default: "正式版",
            },
          ],
        },
      },
    });
  });

  it("reconstructs the task panel from a TodoWrite tool_use (so todos survive a disk reload)", () => {
    // A persistent todo list lives only as the args.todos snapshot on the
    // TodoWrite tool_use event — it is NOT re-emitted on a plain session
    // reopen (engine only replays it inside run()). So when the renderer
    // rebuilds from the disk transcript, the TodoWrite tool_use must ALSO
    // yield a synthetic task_update or the task panel comes back empty.
    const jsonl = line("tool_use", {
      toolName: "TodoWrite",
      toolCallId: "tc1",
      args: {
        todos: [
          { content: "写代码", status: "completed", activeForm: "写代码中" },
          { content: "跑测试", status: "in_progress", activeForm: "跑测试中" },
        ],
      },
    });
    const items = transcriptToFoldItems(jsonl);
    // The tool card itself still replays (matches live behavior — TodoWrite
    // emits both a tool_use_start and a task_update).
    expect(items[0]).toEqual({
      kind: "stream",
      event: {
        type: "tool_use_start",
        toolCall: {
          id: "tc1",
          toolName: "TodoWrite",
          args: {
            todos: [
              { content: "写代码", status: "completed", activeForm: "写代码中" },
              { content: "跑测试", status: "in_progress", activeForm: "跑测试中" },
            ],
          },
        },
      },
      timestamp: 1,
    });
    // …followed by the reconstructed task panel (position-based ids, content→subject).
    expect(items[1]).toEqual({
      kind: "stream",
      event: {
        type: "task_update",
        tasks: [
          { id: "1", subject: "写代码", activeForm: "写代码中", status: "completed" },
          { id: "2", subject: "跑测试", activeForm: "跑测试中", status: "in_progress" },
        ],
      },
      timestamp: 1,
    });
  });

  it("a TodoWrite where everything is completed clears the panel (all-done → empty)", () => {
    const jsonl = line("tool_use", {
      toolName: "TodoWrite",
      toolCallId: "tc2",
      args: { todos: [{ content: "done", status: "completed", activeForm: "doing" }] },
    });
    const items = transcriptToFoldItems(jsonl);
    expect(items[1]).toEqual({
      kind: "stream",
      event: { type: "task_update", tasks: [] },
      timestamp: 1,
    });
  });

  // Robustness: a corrupt/hand-edited transcript line with a non-numeric `round`
  // must not produce `round: NaN` (Number("abc") === NaN) and propagate invalid
  // state into the rendered FoldItem. Fall back to 0.
  it("coerces a corrupt non-numeric goal_progress round to 0, not NaN", () => {
    const jsonl = [
      line("goal_progress", { status: "not_met", round: "oops" }),
      line("goal_progress", { status: "not_met" }), // missing round
    ].join("\n");
    const items = transcriptToFoldItems(jsonl);
    const r0 = (items[0] as { event: { round: number } }).event.round;
    const r1 = (items[1] as { event: { round: number } }).event.round;
    expect(Number.isFinite(r0)).toBe(true);
    expect(r0).toBe(0);
    expect(r1).toBe(0);
  });

  it("uses the event's turn number for assistant stream_request_start", () => {
    const t1 = JSON.stringify({
      id: "x",
      type: "message",
      timestamp: 1,
      turnNumber: 1,
      data: { role: "assistant", content: "second" },
    });
    const items = transcriptToFoldItems(t1);
    const reqStart = items.find(
      (i) => i.kind === "stream" && i.event.type === "stream_request_start",
    );
    expect(reqStart).toEqual({
      kind: "stream",
      event: { type: "stream_request_start", turnNumber: 1 },
      timestamp: 1,
    });
  });
});

describe("getSessionTranscript", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-tr-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns [] for a missing session", async () => {
    expect(await getSessionTranscript("nope", dir)).toEqual([]);
    expect(await getSessionTranscript("a".repeat(129), dir)).toEqual([]);
  });

  it("does not follow a symlinked session directory", async () => {
    if (process.platform === "win32") return;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cs-tr-outside-"));
    try {
      fs.writeFileSync(
        path.join(outside, "transcript.jsonl"),
        line("message", { role: "user", content: "secret" }),
      );
      fs.symlinkSync(outside, path.join(dir, "linked"));
      expect(await getSessionTranscript("linked", dir)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reads a session dir transcript.jsonl", async () => {
    const sdir = path.join(dir, "sess-9");
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(
      path.join(sdir, "transcript.jsonl"),
      line("message", { role: "user", content: "yo" }) + "\n",
    );
    expect(await getSessionTranscript("sess-9", dir)).toEqual([
      { kind: "user", text: "yo", sourceEventId: "x", timestamp: 1 },
    ]);
  });

  it("keeps a transcript export, its state and expired fork staging read-only", async () => {
    const id = "read-only";
    const session = path.join(dir, id);
    const state = path.join(session, "state.json");
    const transcript = path.join(session, "transcript.jsonl");
    const expired = path.join(dir, ".pending-fork-export-12345678");
    fs.mkdirSync(session);
    fs.mkdirSync(expired);
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.writeFileSync(path.join(expired, "state.json"), "pending");
    fs.utimesSync(expired, old, old);
    fs.writeFileSync(
      state,
      JSON.stringify({ sessionId: id, provider: "openai", status: "completed" }),
    );
    fs.writeFileSync(
      transcript,
      line("message", { role: "user", content: "exported input" }) + "\n",
    );
    if (process.platform !== "win32") {
      fs.chmodSync(dir, 0o750);
      fs.chmodSync(session, 0o750);
      fs.chmodSync(state, 0o640);
    }
    const paths = [dir, session, state, transcript, expired, path.join(expired, "state.json")];
    const snapshot = () =>
      paths.map((name) => {
        const stat = fs.statSync(name);
        return {
          mode: stat.mode,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          contents: stat.isDirectory()
            ? fs.readdirSync(name).sort()
            : fs.readFileSync(name, "utf8"),
        };
      });
    const before = snapshot();
    expect((await getSessionTranscriptPage(id, {}, dir)).items).toMatchObject([
      { kind: "user", text: "exported input" },
    ]);
    expect(snapshot()).toEqual(before);
  });

  it("reads archived, TUI and legacy history without exposing them in the resumable sidebar catalog", async () => {
    for (const [id, state] of Object.entries({
      archived: { origin: "desktop", parentSessionId: null, archivedAt: 1 },
      tui: { origin: "tui", parentSessionId: null },
      legacy: {},
    })) {
      const directory = path.join(dir, id);
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify(state));
      fs.writeFileSync(
        path.join(directory, "transcript.jsonl"),
        line("message", { role: "user", content: `history-${id}` }),
      );
      expect((await getSessionTranscriptPage(id, {}, dir)).items).toContainEqual({
        kind: "user",
        text: `history-${id}`,
        sourceEventId: "x",
        timestamp: 1,
      });
    }
    expect((await listSessions(dir)).map((session) => session.id).sort()).toEqual([
      "archived",
      "legacy",
      "tui",
    ]);
    expect((await listDiskSessions({ limit: 20 }, dir)).sessions).toEqual([]);
  });

  it.each(["jsonl", "json"] as const)(
    "pages legacy flat %s transcripts through the existing fold contract",
    async (format) => {
      const events = Array.from({ length: 8 }, (_, index) =>
        JSON.parse(line("message", { role: "user", content: `flat-${index}-${"x".repeat(120)}` })),
      );
      const content =
        format === "jsonl"
          ? `${events.map(JSON.stringify).join("\n")}\n`
          : JSON.stringify(events, null, 2);
      fs.writeFileSync(path.join(dir, `flat.${format}`), content);
      const recent = await getSessionTranscriptPage("flat", { maxBytes: 400 }, dir);
      expect(recent.loadedBytes).toBe(400);
      expect(recent.hasMore).toBe(true);
      expect(
        recent.items.some((item) => item.kind === "user" && item.text.startsWith("flat-7-")),
      ).toBe(true);
      expect(
        recent.items.some((item) => item.kind === "user" && item.text.startsWith("flat-0-")),
      ).toBe(false);
      const expanded = await getSessionTranscriptPage("flat", { maxBytes: 8_000 }, dir);
      expect(expanded.hasMore).toBe(false);
      expect(expanded.items).toHaveLength(8);
      expect(await getSessionTranscript("flat", dir)).toEqual(expanded.items);
    },
  );

  it("prefers modern directories and never revives stale flat copies when their transcript is absent", async () => {
    fs.writeFileSync(
      path.join(dir, "migrated.jsonl"),
      line("message", { role: "user", content: "stale" }),
    );
    fs.mkdirSync(path.join(dir, "migrated"));
    expect(await getSessionTranscript("migrated", dir)).toEqual([]);
    fs.writeFileSync(
      path.join(dir, "migrated", "transcript.jsonl"),
      line("message", { role: "user", content: "current" }),
    );
    expect(await getSessionTranscript("migrated", dir)).toEqual([
      { kind: "user", text: "current", sourceEventId: "x", timestamp: 1 },
    ]);
  });

  it("rejects linked flat transcripts and ignores unsupported JSON objects", async () => {
    fs.writeFileSync(
      path.join(dir, "unknown.json"),
      JSON.stringify({ messages: [{ role: "user", content: "not a transcript event" }] }),
    );
    expect(await getSessionTranscript("unknown", dir)).toEqual([]);
    if (process.platform === "win32") return;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cs-tr-flat-outside-"));
    try {
      const target = path.join(outside, "secret.jsonl");
      fs.writeFileSync(target, line("message", { role: "user", content: "secret" }));
      fs.symlinkSync(target, path.join(dir, "linked.jsonl"));
      fs.writeFileSync(
        path.join(dir, "linked.json"),
        JSON.stringify([JSON.parse(line("message", { role: "user", content: "stale copy" }))]),
      );
      expect(await getSessionTranscript("linked", dir)).toEqual([]);
      expect(await getSessionTranscriptPage("linked", {}, dir)).toEqual({
        items: [],
        loadedBytes: 0,
        hasMore: false,
      });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects oversized legacy JSON before attempting to allocate or parse it", async () => {
    const file = path.join(dir, "huge.json");
    fs.writeFileSync(file, "[]");
    fs.truncateSync(file, 128 * 1024 * 1024 + 1);
    await expect(getSessionTranscriptPage("huge", {}, dir)).rejects.toThrow(
      "file exceeds the size limit",
    );
  });

  it("hydrates a bounded recent window and expands it for older history", async () => {
    const sdir = path.join(dir, "paged");
    fs.mkdirSync(sdir, { recursive: true });
    const lines = Array.from({ length: 8 }, (_, index) =>
      line("message", {
        role: "user",
        content: `history-${index}-${"x".repeat(120)}`,
        clientMessageId: `m-${index}`,
      }),
    );
    fs.writeFileSync(path.join(sdir, "transcript.jsonl"), `${lines.join("\n")}\n`);

    const recent = await getSessionTranscriptPage("paged", { maxBytes: 400 }, dir);
    const recentTexts = recent.items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
    expect(recent.hasMore).toBe(true);
    expect(recent.loadedBytes).toBe(400);
    expect(recentTexts.some((text) => text.startsWith("history-7-"))).toBe(true);
    expect(recentTexts.some((text) => text.startsWith("history-0-"))).toBe(false);

    const expanded = await getSessionTranscriptPage("paged", { maxBytes: 8_000 }, dir);
    const expandedTexts = expanded.items.flatMap((item) =>
      item.kind === "user" ? [item.text] : [],
    );
    expect(expanded.hasMore).toBe(false);
    expect(expandedTexts.some((text) => text.startsWith("history-0-"))).toBe(true);
    expect(expandedTexts.some((text) => text.startsWith("history-7-"))).toBe(true);
  });

  // ── replay-subagent-cards: rebuild sub-agent cards from "subagent" anchors ──
  function writeSub(id: string, status: string, assistantText: string) {
    const sd = path.join(dir, id);
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, "state.json"), JSON.stringify({ sessionId: id, status }));
    fs.writeFileSync(
      path.join(sd, "transcript.jsonl"),
      line("message", { role: "assistant", content: assistantText }) + "\n",
    );
  }

  function evTypes(items: { kind: string; event?: { type: string } }[]): string[] {
    return items.filter((i) => i.kind === "stream").map((i) => i.event!.type);
  }

  it("rebuilds a COMPLETED sub-agent into a done card with its output", async () => {
    const parent = path.join(dir, "p1");
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, "transcript.jsonl"),
      line("subagent", { agentId: "childA", description: "分析 ep01" }) + "\n",
    );
    writeSub("childA", "completed", "导演分析完成,已写入 01-director-analysis.md");

    const items = await getSessionTranscript("p1", dir);
    expect(evTypes(items)).toEqual(["agent_start", "text_delta", "agent_end"]);
    const end = items.find(
      (i) => i.kind === "stream" && (i as { event: { type: string } }).event.type === "agent_end",
    ) as { event: { error?: string; text?: string } } | undefined;
    expect(end!.event.error).toBeUndefined(); // completed → no error
    expect(end!.event.text).toContain("01-director-analysis.md");
  });

  it("replays child tools, outputs and prose inside their own card with original timing", async () => {
    const parent = path.join(dir, "parent-details");
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, "transcript.jsonl"),
      [
        line("session_meta", { sessionId: "parent-details" }),
        line("message", { role: "user", content: "parent request" }),
        line("subagent", { agentId: "child-details", description: "inspect the project" }),
        line("message", { role: "assistant", content: "parent answer" }),
      ].join("\n"),
    );
    writeSub("child-details", "completed", "");
    const image = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
    };
    const timedLine = (type: string, data: Record<string, unknown>, timestamp: number) =>
      JSON.stringify({ id: `event-${timestamp}`, type, timestamp, turnNumber: 1, data });
    fs.writeFileSync(
      path.join(dir, "child-details", "transcript.jsonl"),
      [
        timedLine("session_meta", { sessionId: "child-details" }, 5),
        timedLine("message", { role: "user", content: "private child instruction" }, 10),
        timedLine("message", { role: "assistant", content: "Reading the configuration." }, 20),
        timedLine(
          "tool_use",
          { toolCallId: "read", toolName: "Read", args: { file_path: "/repo/config.json" } },
          30,
        ),
        timedLine(
          "tool_result",
          {
            toolCallId: "read",
            toolName: "Read",
            result: "configuration contents",
            contentBlocks: [image],
          },
          80,
        ),
        timedLine(
          "tool_use",
          { toolCallId: "check", toolName: "Bash", args: { command: "bun test" } },
          100,
        ),
        timedLine(
          "tool_result",
          {
            toolCallId: "check",
            toolName: "Bash",
            result: "test output",
            error: "one check failed",
          },
          140,
        ),
        // Neither a child task list nor its run boundaries can affect the parent.
        timedLine(
          "tool_use",
          {
            toolCallId: "todo",
            toolName: "TodoWrite",
            args: { todos: [{ content: "child work", status: "in_progress" }] },
          },
          150,
        ),
        timedLine("turn_boundary", {}, 160),
        timedLine(
          "message",
          { role: "assistant", content: [{ type: "text", text: "Inspection complete." }] },
          180,
        ),
      ].join("\n"),
    );

    const full = await getSessionTranscript("parent-details", dir);
    const paged = await getSessionTranscriptPage("parent-details", {}, dir);
    expect(paged.items).toEqual(full);
    const state = foldTranscript(full);
    expect(state.sessionId).toBe("parent-details");
    expect(state.messages.filter((m) => m.kind === "user").map((m) => m.text)).toEqual([
      "parent request",
    ]);
    expect(state.messages.filter((m) => m.kind === "assistant").map((m) => m.text)).toEqual([
      "parent answer",
    ]);
    expect(state.messages.some((m) => m.kind === "tool" || m.kind === "task_list")).toBe(false);
    const agent = state.messages.find((m) => m.kind === "agent");
    expect(agent?.kind).toBe("agent");
    if (agent?.kind !== "agent") throw new Error("missing child card");
    expect(agent.text).toBe("Reading the configuration.\n\nInspection complete.");
    expect(agent.textBuffer).toBe("");
    expect(agent.done).toBe(true);
    expect(agent.error).toBeUndefined();
    expect(agent.endedAt).toBe(180);
    expect(agent.toolCalls.map((tool) => tool.id)).toEqual(["read", "check", "todo"]);
    expect(agent.toolCalls[0]).toMatchObject({
      args: JSON.stringify({ file_path: "/repo/config.json" }),
      result: "configuration contents",
      status: "succeeded",
      startedAt: 30,
      endedAt: 80,
      durationMs: 50,
      images: [{ mediaType: "image/png", data: "aW1hZ2U=" }],
    });
    expect(agent.toolCalls[1]).toMatchObject({
      result: "test output",
      error: "one check failed",
      status: "failed",
      durationMs: 40,
    });
    expect(agent.toolCalls[2]?.status).not.toBe("running");
  });

  it("keeps failed child errors on the child card and preserves the parent answer", async () => {
    const parent = path.join(dir, "parent-failed-child");
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, "transcript.jsonl"),
      [
        line("subagent", { agentId: "child-failed", description: "inspect" }),
        line("message", { role: "assistant", content: "parent can continue" }),
      ].join("\n"),
    );
    writeSub("child-failed", "model_error", "partial progress");
    fs.appendFileSync(
      path.join(dir, "child-failed", "transcript.jsonl"),
      line("error", { error: "provider unavailable" }) + "\n",
    );

    const state = foldTranscript(await getSessionTranscript("parent-failed-child", dir));
    expect(state.messages.find((m) => m.kind === "agent")).toMatchObject({
      done: true,
      text: "partial progress",
      error: "provider unavailable",
    });
    expect(state.messages.some((m) => m.kind === "system")).toBe(false);
    expect(state.messages.find((m) => m.kind === "assistant")).toMatchObject({
      text: "parent can continue",
    });
  });

  it("retains child tools when assistant prose is missing or a transcript line is malformed", async () => {
    const parent = path.join(dir, "parent-tools-only");
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, "transcript.jsonl"),
      line("subagent", { agentId: "child-tools-only", description: "run a check" }),
    );
    writeSub("child-tools-only", "cancelled", "");
    fs.writeFileSync(
      path.join(dir, "child-tools-only", "transcript.jsonl"),
      [
        "{malformed",
        JSON.stringify({ type: "message", data: [] }),
        line("tool_use", { toolCallId: "call", toolName: "Bash", args: { command: "bun test" } }),
        line("tool_result", {
          toolCallId: "call",
          toolName: "Bash",
          result: "interrupted",
          isError: true,
        }),
      ].join("\n"),
    );

    const state = foldTranscript(await getSessionTranscript("parent-tools-only", dir));
    const agent = state.messages.find((m) => m.kind === "agent");
    expect(agent).toMatchObject({ done: true, error: "子代理已取消", toolCount: 1 });
    if (agent?.kind !== "agent") throw new Error("missing child card");
    expect(agent.toolCalls[0]).toMatchObject({ result: "interrupted", status: "failed" });
  });

  it("rebuilds an INTERRUPTED (stuck active) sub-agent into an interrupted card", async () => {
    const parent = path.join(dir, "p2");
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, "transcript.jsonl"),
      line("subagent", { agentId: "childB", description: "复审 ep01" }) + "\n",
    );
    writeSub("childB", "active", "做了一半"); // active = never wrapped up

    const items = await getSessionTranscript("p2", dir);
    const end = items.find(
      (i) => i.kind === "stream" && (i as { event: { type: string } }).event.type === "agent_end",
    ) as { event: { error?: string } } | undefined;
    expect(end).toBeDefined();
    expect(end!.event.error).toContain("中断"); // interrupted → error marker
  });

  it("leaves a bare agent_start (running) when the sub-agent session is gone", async () => {
    const parent = path.join(dir, "p3");
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, "transcript.jsonl"),
      line("subagent", { agentId: "ghostX", description: "d" }) + "\n",
    );
    // no sessions/ghostX → can't enrich
    const items = await getSessionTranscript("p3", dir);
    expect(evTypes(items)).toEqual(["agent_start"]); // bare → card shows running
  });
});

it("native mobile history keeps public conversation and a notes boundary without local context", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-mobile-privacy-"));
  try {
    const { bundle } = contextPrivacySession(root, root);
    const raw = fs.readFileSync(bundle.transcript.getFilePath(), "utf8");
    const events = await buildSessionHistory(bundle.state.sessionId, async () =>
      transcriptToFoldItems(raw),
    );
    const wire = JSON.stringify(events);
    expect(wire).not.toContain(CONTEXT_CANARY);
    expect(wire).toContain(PUBLIC_PROMPT);
    expect(wire).toContain(PUBLIC_ANSWER);
    expect(events).toContainEqual({
      type: "context_compact",
      strategy: "notes",
      before: 0,
      after: 0,
    });
    expect(fs.readFileSync(bundle.transcript.getFilePath(), "utf8")).toBe(raw);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("cold Goal history and both previews require an admission for the exact attempt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-cold-view-"));
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { readTranscriptLastMessage, withoutContextEvents } =
      await import("@cjhyy/code-shell-core/internal");
    const sid = "goal-attempts";
    const manager = new SessionManager(root);
    const { transcript } = manager.create(root, "fixture", "fixture", sid);
    const ordinary = transcript.appendMessage("user", "same");
    const admitted = transcript.appendMessage("user", "same", {
      clientMessageId: "accepted", pendingRunInput: true, displayText: "visible",
    });
    transcript.admitRunInput(admitted.id);
    transcript.appendMessage("user", "same", {
      injected: true, pendingRunInput: true, clientMessageId: "held",
    });
    const pending = transcript.appendMessage("user", "same", {
      pendingRunInput: true, clientMessageId: "conflict", displayText: "refused",
    });
    transcript.sync();
    const file = transcript.getFilePath();
    const bytes = fs.readFileSync(file);
    const check = async () => {
      const disk = new SessionManager(root);
      const events = disk.resume(sid).transcript.getEvents();
      const page = await getSessionTranscriptPage(sid, {}, root);
      const mobile = await buildSessionHistory(sid, async () => page.items);
      return {
        detail: withoutContextEvents(events).filter((e) => e.type === "message").map((e) => e.id),
        desktop: page.items.filter((i) => i.kind === "user").map((i) => i.sourceEventId),
        mobile: mobile.filter((e: any) => e.type === "user_message").map((e: any) => e.text),
        preview: disk.list()[0]?.preview,
        last: (await readTranscriptLastMessage(file))?.text,
      };
    };
    const visible = [ordinary.id, admitted.id];
    expect(await check()).toEqual({
      detail: visible, desktop: visible, mobile: ["same", "visible"], preview: "visible", last: "visible",
    });
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    transcript.admitRunInput(pending.id);
    transcript.sync();
    expect(await check()).toEqual({
      detail: [...visible, pending.id], desktop: [...visible, pending.id],
      mobile: ["same", "visible", "refused"], preview: "refused", last: "refused",
    });
    expect(fs.readFileSync(file).subarray(0, bytes.length).equals(bytes)).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("an early, malformed or unrelated marker cannot admit a later Goal attempt", () => {
  const text = [
    line("run_input_admitted", { inputEventId: "later" }, "before"),
    line("message", { role: "user", content: "held", pendingRunInput: true }, "later"),
    line("run_input_admitted", { inputEventId: "unknown" }, "other"),
    '{"type":"run_input_admitted","data":{"inputEventId":"later"}',
  ].join("\n");
  expect(transcriptToFoldItems(text).filter((item) => item.kind === "user")).toEqual([]);
});

it("Goal admission stays tied to the same input across a hot tail, truncation and rebuild", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-cache-tail-"));
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { readTranscriptLastMessage, withoutContextEvents } =
      await import("@cjhyy/code-shell-core/internal");
    const manager = new SessionManager(root);
    const id = "goal-tail";
    const { transcript } = manager.create(root, "fixture", "fixture", id);
    const file = transcript.getFilePath();
    const ordinary = transcript.appendMessage("user", "same", { clientMessageId: "ordinary" });
    transcript.appendMessage("user", "same", {
      clientMessageId: "rejected",
      pendingRunInput: true,
    });
    const prefix = fs.readFileSync(file);
    const accepted = transcript.appendMessage("user", "same", {
      pendingRunInput: true,
      displayText: "accepted",
      clientMessageId: "late",
    });
    transcript.sync();
    const pending = fs.readFileSync(file);
    const check = async (keys: string[]) => {
      for (const reader of [manager, new SessionManager(root)]) {
        const audit = reader.resume(id).transcript;
        const view = reader.resumeForRun(id).transcript.toMessagesWithIndex();
        expect([...view.liveIndexByClientMessageId.keys()]).toEqual(keys);
        expect(view.messages.map((m) => m.content)).toEqual(keys.map(() => "same"));
        expect(
          withoutContextEvents(audit.getEvents())
            .filter((e) => e.type === "message")
            .map((e) => e.data.clientMessageId),
        ).toEqual(keys);
      }
      const users = (await getSessionTranscriptPage(id, {}, root)).items.filter(
        (i) => i.kind === "user",
      );
      expect(users.map((i) => i.clientMessageId)).toEqual(keys);
    };
    await check(["ordinary"]);
    manager.prepareNextRun(id);
    await Bun.sleep(2100);
    await check(["ordinary"]);
    expect(manager.resume(id).transcript.hasClientMessageId("rejected")).toBe(true);
    expect(manager.resume(id).transcript.hasClientMessageId("late")).toBe(true);
    new SessionManager(root).resume(id).transcript.admitRunInput(accepted.id);
    const complete = fs.readFileSync(file);
    expect(complete.subarray(0, pending.length).equals(pending)).toBe(true);
    await check(["ordinary", "late"]);
    expect((await readTranscriptLastMessage(file))?.text).toBe("accepted");
    const ids = async (maxBytes: number) =>
      (await getSessionTranscriptPage(id, { maxBytes }, root)).items
        .filter((i) => i.kind === "user")
        .map((i) => i.sourceEventId);
    expect(await ids(complete.length - pending.length)).toEqual([]);
    expect(await ids(complete.length - prefix.length - 1)).toEqual([]);
    expect(await ids(complete.length - prefix.length + 1)).toEqual([accepted.id]);
    expect(await ids(complete.length)).toEqual([ordinary.id, accepted.id]);
    // Only damage a disposable copy. Keep the complete audit and the old directory intact.
    const copy = path.join(root, "truncated");
    fs.writeFileSync(copy, complete.subarray(0, complete.length - 4));
    fs.renameSync(file, path.join(root, "complete"));
    fs.renameSync(copy, file);
    await check(["ordinary"]);
    expect((await readTranscriptLastMessage(file))?.text).toBe("same");
    fs.appendFileSync(file, complete.subarray(-4));
    await check(["ordinary", "late"]);
    const other = manager.create(root, "fixture", "fixture", "other").transcript;
    other.appendMessage("user", "other", { clientMessageId: "late" });
    expect(manager.resumeForRun("other").transcript.toMessages()[0]?.content).toBe("other");
    fs.renameSync(path.join(root, id), path.join(root, "original"));
    const replacement = new SessionManager(root).create(root, "fixture", "fixture", id).transcript;
    replacement.appendMessage("user", "same", { clientMessageId: "new" });
    replacement.appendMessage("user", "same", { clientMessageId: "late", pendingRunInput: true });
    await check(["new"]);
    expect(fs.readFileSync(path.join(root, "original", "transcript.jsonl")).equals(complete)).toBe(
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("an admitted Goal exactly at the first byte of a bounded tail survives expansion", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-aligned-"));
  try {
    const { readTranscriptLastMessage } = await import("@cjhyy/code-shell-core/internal");
    const input = line(
      "message",
      { role: "user", pendingRunInput: true, content: "visible" },
      "run",
    );
    const marker = line("run_input_admitted", { inputEventId: "run" }, "commit");
    const suffix = input + "\n" + marker + "\n";
    const head = line("message", { role: "user", content: "x".repeat(300_000) }, "prior");
    const file = path.join(root, "page.jsonl");
    fs.writeFileSync(file, head + "\n" + suffix);
    fs.writeFileSync(path.join(root, "export.json"), "[" + [head, input, marker].join(",") + "]");
    const maxBytes = Buffer.byteLength(suffix);
    const views = [];
    for (const sid of ["page", "export"]) {
      const page = await getSessionTranscriptPage(sid, { maxBytes }, root);
      expect(page).toMatchObject({ hasMore: true, loadedBytes: maxBytes });
      views.push(page.items.filter((i) => i.kind === "user").map((i) => i.sourceEventId));
    }
    expect({
      views,
      last: (await readTranscriptLastMessage(file, { maxScanBytes: maxBytes }))?.text,
    }).toEqual({ views: [["run"], ["run"]], last: "visible" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("both Goal previews decode a complete user line across the UTF-8 chunk boundary", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-utf8-"));
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { readTranscriptLastMessage } = await import("@cjhyy/code-shell-core/internal");
    const manager = new SessionManager(root);
    const { transcript } = manager.create(root, "fixture", "fixture", "preview");
    const input = transcript.appendMessage("user", "任务", { pendingRunInput: true });
    transcript.admitRunInput(input.id);
    const file = transcript.getFilePath();
    const bytes = fs.readFileSync(file);
    const tailSize = bytes.length - bytes.indexOf("任务") - 1;
    const padding = line("tool_result", { output: "" }) + "\n";
    fs.appendFileSync(
      file,
      padding.replace('""', '"' + "x".repeat(65536 - tailSize - padding.length) + '"'),
    );
    expect([manager.list()[0]?.preview, (await readTranscriptLastMessage(file))?.text]).toEqual([
      "任务",
      "任务",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

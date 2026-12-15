import { describe, expect, it } from "bun:test";
import type { RawTranscriptEvent } from "../preload/types";
import {
  buildSelectableContextTurns,
  alignContextSelectionGroups,
  copyContextPackageOverrides,
  groupStreamItemsIntoContextTurns,
  handoffSummaryFromTurn,
  selectedTurnRanges,
} from "./contextSelection";
import { buildExternalRuntimeHandoff } from "./externalRuntimeRun";
import type { Message } from "./types";

const event = (
  id: string,
  type: string,
  turnNumber: number,
  data: Record<string, unknown> = {},
): RawTranscriptEvent => ({ id, type, turnNumber, timestamp: turnNumber, data });

describe("MessageStream context selection", () => {
  it("aligns a same-text tail by durable event identity, independently of its local row index", () => {
    const turns = buildSelectableContextTurns(
      [
        event("old", "message", 0, { role: "user", content: "continue" }),
        event("b1", "turn_boundary", 1),
        event("recent", "message", 1, { role: "user", content: "continue" }),
        event("b2", "turn_boundary", 2),
      ],
      false,
    );
    const groups = groupStreamItemsIntoContextTurns([
      { id: "random-renderer-id", kind: "user", text: "continue", sourceEventId: "recent" },
    ]);
    expect(groups[0]?.selectionIndex).toBe(0);
    expect(alignContextSelectionGroups(groups, turns)?.[0]?.selectionIndex).toBe(1);
  });

  it("does not replace a missing raw identity with a coincident submit id or UI position", () => {
    const turns = buildSelectableContextTurns(
      [
        event("u1", "message", 0, { role: "user", content: "one", clientMessageId: "client" }),
        event("b1", "turn_boundary", 1),
      ],
      false,
    );
    for (const user of [
      { id: "ui", kind: "user", text: "one" },
      { id: "ui", kind: "user", text: "one", sourceEventId: "missing", clientMessageId: "client" },
    ])
      expect(
        alignContextSelectionGroups(groupStreamItemsIntoContextTurns([user]), turns),
      ).toBeNull();
    expect(
      alignContextSelectionGroups(
        groupStreamItemsIntoContextTurns([{ id: "ui", kind: "user", clientMessageId: "client" }]),
        turns,
      )?.[0]?.selectionIndex,
    ).toBe(0);
  });

  it("rejects reordered or noncontiguous display windows rather than forwarding unseen turns", () => {
    const turns = buildSelectableContextTurns(
      [0, 1, 2].flatMap((index) => [
        event(`u${index}`, "message", index, { role: "user", content: "same" }),
        event(`b${index}`, "turn_boundary", index + 1),
      ]),
      false,
    );
    for (const indices of [
      [2, 1],
      [0, 2],
    ])
      expect(
        alignContextSelectionGroups(
          groupStreamItemsIntoContextTurns(
            indices.map((index) => ({
              id: `ui${index}`,
              kind: "user",
              sourceEventId: `u${index}`,
            })),
          ),
          turns,
        ),
      ).toBeNull();
  });

  it("groups complete turns, keeps tool cards with their turn and excludes a streaming tail", () => {
    const turns = buildSelectableContextTurns(
      [
        event("meta", "session_meta", 0),
        event("u1", "message", 0, { role: "user", content: "first" }),
        event("a1", "message", 0, { role: "assistant", content: "answer" }),
        event("tu1", "tool_use", 0, { toolCallId: "call-1" }),
        event("tr1", "tool_result", 0, { toolCallId: "call-1", result: "ok" }),
        event("b1", "turn_boundary", 1),
        event("u2", "message", 1, { role: "user", content: "streaming" }),
      ],
      true,
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      turnNumber: 0,
      fromEventId: "u1",
      toEventId: "b1",
      eventIds: ["u1", "a1", "tu1", "tr1", "b1"],
    });
  });

  it("only exposes units anchored by a user message", () => {
    const turns = buildSelectableContextTurns(
      [
        event("context", "context_transfer", 0, { summary: "background" }),
        event("context-boundary", "turn_boundary", 1),
        event("assistant-only", "message", 1, { role: "assistant", content: "orphan" }),
        event("assistant-boundary", "turn_boundary", 2),
        event("u1", "message", 2, { role: "user", content: "recognizable turn" }),
        event("a1", "message", 2, { role: "assistant", content: "answer" }),
        event("b1", "turn_boundary", 3),
      ],
      false,
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      fromEventId: "u1",
      toEventId: "b1",
      eventIds: ["u1", "a1", "b1"],
      preview: "recognizable turn",
    });
  });

  it("merges injected system-reminder work into the preceding task turn", () => {
    const turns = buildSelectableContextTurns(
      [
        event("u1", "message", 0, { role: "user", content: "ship the release" }),
        event("a1", "message", 0, { role: "assistant", content: "starting" }),
        event("b1", "turn_boundary", 1),
        event("reminder", "message", 1, {
          role: "user",
          content: "<system-reminder>background task finished</system-reminder>",
          injected: true,
        }),
        event("task-reply", "message", 1, { role: "assistant", content: "verified" }),
        event("b2", "turn_boundary", 2),
        event("u2", "message", 2, { role: "user", content: "next request" }),
        event("a2", "message", 2, { role: "assistant", content: "done" }),
        event("b3", "turn_boundary", 3),
      ],
      false,
    );

    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      preview: "ship the release",
      fromEventId: "u1",
      toEventId: "b2",
      eventIds: ["u1", "a1", "b1", "reminder", "task-reply", "b2"],
    });
    expect(turns[1]).toMatchObject({ preview: "next request", fromEventId: "u2" });
  });

  it("groups rendered reminder continuations inside the same selectable task", () => {
    const messages: Message[] = [
      { kind: "user", id: "ui-u1", text: "ship the release" },
      { kind: "assistant", id: "ui-a1", text: "starting", done: true },
      {
        kind: "user",
        id: "ui-reminder",
        text: "<system-reminder>background task finished</system-reminder>",
        injected: true,
      },
      { kind: "assistant", id: "ui-task-reply", text: "verified", done: true },
      { kind: "user", id: "ui-u2", text: "next request" },
      { kind: "assistant", id: "ui-a2", text: "done", done: true },
    ];

    const groups = groupStreamItemsIntoContextTurns(messages);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.selectionIndex).toBe(0);
    expect(groups[0]?.items.map((item) => item.id)).toEqual([
      "ui-u1",
      "ui-a1",
      "ui-reminder",
      "ui-task-reply",
    ]);
    expect(groups[1]?.selectionIndex).toBe(1);
  });

  it("returns one closed event range for a continuous turn selection", () => {
    const turns = buildSelectableContextTurns(
      [
        event("u1", "message", 0, { role: "user", content: "one" }),
        event("b1", "turn_boundary", 1),
        event("u2", "message", 1, { role: "user", content: "two" }),
        event("b2", "turn_boundary", 2),
        event("u3", "message", 2, { role: "user", content: "three" }),
        event("b3", "turn_boundary", 3),
      ],
      false,
    );

    expect(selectedTurnRanges(turns, [1, 0])).toEqual([{ fromEventId: "u1", toEventId: "b2" }]);
    expect(selectedTurnRanges(turns, new Set([2, 0]))).toEqual([
      { fromEventId: "u1", toEventId: "b1" },
      { fromEventId: "u3", toEventId: "b3" },
    ]);
    expect(() => selectedTurnRanges(turns, [3])).toThrow(/outside/i);
  });

  it("pins the source model and permission/plan mode onto the target without inheriting goal", () => {
    expect(
      copyContextPackageOverrides({
        sourceBucket: "repo::source",
        targetBucket: "repo::target",
        modelOverrides: {},
        permissionOverrides: {},
        goalOverrides: { "repo::source": true },
        defaultModel: "global-model",
        defaultPermission: "plan",
      }),
    ).toEqual({
      modelOverrides: { "repo::target": "global-model" },
      permissionOverrides: { "repo::target": "plan" },
      goalOverrides: { "repo::source": true, "repo::target": false },
    });
  });

  it("reads the handoff summary only from the completed turn that was asked for it", () => {
    const user = (id: string, clientMessageId: string): Message =>
      ({ kind: "user", id, text: "ask", clientMessageId }) as Message;
    const assistant = (id: string, text: string, done = true): Message => ({
      kind: "assistant",
      id,
      text,
      done,
    });
    const asked = [user("u1", "earlier"), assistant("a1", "older answer"), user("u2", "handoff")];

    expect(handoffSummaryFromTurn(asked, "handoff")).toEqual({ status: "pending" });
    expect(handoffSummaryFromTurn(asked, "unknown")).toEqual({ status: "pending" });
    expect(
      handoffSummaryFromTurn([...asked, assistant("a2", "still writing", false)], "handoff"),
    ).toEqual({ status: "pending" });
    // The last finished assistant text of that turn wins; a later turn is not part of it.
    expect(
      handoffSummaryFromTurn(
        [
          ...asked,
          assistant("a2", "let me look"),
          assistant("a3", " the summary "),
          user("u3", "next"),
          assistant("a4", "unrelated"),
        ],
        "handoff",
      ),
    ).toEqual({ status: "ready", summary: "the summary" });
    expect(
      handoffSummaryFromTurn(
        [...asked, assistant("a2", "partial"), { kind: "turn_end", id: "e1", reason: "stopped" }],
        "handoff",
      ),
    ).toEqual({ status: "failed" });
  });

  it("excludes this submission's echo or replay while preserving distinct same-text history", () => {
    const echo: Message = { kind: "user", id: "echo", clientMessageId: "current", text: "repeat" };
    expect(buildExternalRuntimeHandoff([echo], "current")).toBeUndefined();
    const context = buildExternalRuntimeHandoff(
      [
        { kind: "user", id: "older", clientMessageId: "prior", text: "repeat" },
        { kind: "system", id: "note", text: "required context" },
        echo,
        { ...echo, id: "replayed" },
      ],
      "current",
    );
    expect(context?.match(/USER: repeat/g)).toHaveLength(1);
    expect(context).toContain("SYSTEM NOTE: required context");
  });

  it("hands a forwarded session's summary to the external runtime ahead of the tail", () => {
    const card: Message = {
      kind: "context_boundary",
      id: "card",
      strategy: "summary",
      before: 0,
      after: 0,
      contextTransfer: {
        summary: "where the previous session stopped",
        sourceSessionId: "source",
        fromEventId: "a",
        toEventId: "z",
        sourceEventCount: 9,
        estimatedTokens: 7,
      },
    };
    expect(buildExternalRuntimeHandoff([card])).toContain(
      "BACKGROUND SUMMARY OF THE PREVIOUS SESSION: where the previous session stopped",
    );

    const crowded = buildExternalRuntimeHandoff([
      card,
      ...Array.from(
        { length: 6 },
        (_, index) =>
          ({
            kind: "user",
            id: `u${index}`,
            text: `turn-${index}-${"x".repeat(12_000)}`,
          }) as Message,
      ),
    ]);
    expect(crowded).toContain("where the previous session stopped");
    expect(crowded).toContain("turn-5-");
    expect(crowded).not.toContain("turn-0-");
  });

  it("sizes each turn the way the external handoff counts it", () => {
    const turns = buildSelectableContextTurns(
      [
        event("u1", "message", 0, { role: "user", content: "x".repeat(100) }),
        event("a1", "message", 0, { role: "assistant", content: "y".repeat(20_000) }),
        event("tool1", "tool_result", 0, { result: "z".repeat(20_000) }),
        event("b1", "turn_boundary", 1),
        event("u2", "message", 1, { role: "user", content: "short" }),
        event("b2", "turn_boundary", 2),
      ],
      false,
    );
    // One line is capped at 12k, so a huge reply cannot claim more than that.
    expect(turns.map((turn) => turn.handoffChars)).toEqual([24_100, 5]);
    expect(turns.map((turn) => turn.conversationChars)).toEqual([12_100, 5]);
  });
});

it("the context picker skips held Goal input without hiding a later same-text turn", () => {
  const attempt = (id: string) =>
    event(id, "message", 1, {
      role: "user",
      content: "same",
      clientMessageId: id,
      pendingRunInput: true,
    });
  const raw = [
    event("before", "run_input_admitted", 0, { inputEventId: "held" }),
    attempt("held"),
    event("init", "error", 1, { phase: "initialization", runId: "held" }),
    attempt("current"),
    event("commit", "run_input_admitted", 1, { inputEventId: "current" }),
    event("done", "turn_boundary", 1),
    event("ordinary", "message", 2, { role: "user", content: "same" }),
    event("background", "message", 2, {
      role: "user",
      content: "machine",
      pendingRunInput: true,
      injected: true,
    }),
    event("last", "turn_boundary", 2),
  ];
  const turns = buildSelectableContextTurns(raw, false);
  expect(turns.map((turn) => turn.fromEventId)).toEqual(["current", "ordinary"]);
  expect(turns.map((turn) => turn.conversationChars)).toEqual([4, 4]);
  expect(turns.flatMap((turn) => turn.eventIds)).not.toContain("background");
  expect(buildSelectableContextTurns(raw.slice(0, 4), false)).toEqual([]);
  expect(raw[1]?.data.pendingRunInput).toBe(true);
});

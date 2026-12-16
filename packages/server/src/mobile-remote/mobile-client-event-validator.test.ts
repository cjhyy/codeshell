import { describe, expect, test } from "bun:test";
import { sessionV2, sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { parseMobileClientEvent } from "./mobile-client-event-validator.js";
import { MAX_MOBILE_ATTACHMENTS, MAX_MOBILE_IMAGE_BYTES } from "./mobile-limits.js";

describe("parseMobileClientEvent", () => {
  test("only known session methods and unmodified request envelopes reach the socket reader", () => {
    const frame = { type: "session.v2.read", requestId: "r", method: "initialize", params: {} };
    for (const method of Object.keys({ ...sessionV2, ...sessionV3 })) {
      expect(parseMobileClientEvent({ ...frame, method })).toEqual({ ...frame, method });
    }
    for (const method of [
      "constructor",
      "__proto__",
      "toString",
      "session-v2/unknown",
      "session-v2/sessions/open/",
      ["session-v2/sessions/open"],
    ]) {
      expect(parseMobileClientEvent({ ...frame, method })).toBeUndefined();
    }
    for (const extra of [
      { sessionVersion: 3 },
      { deviceId: "other" },
      { viewerId: "other" },
      { params: [] },
      { requestId: "x".repeat(129) },
    ]) {
      expect(parseMobileClientEvent({ ...frame, ...extra })).toBeUndefined();
    }
  });

  test("room item detail reads are bounded and carry their scope", () => {
    const read = {
      type: "room.itemDetail",
      roomId: "room-1",
      detailId: "00000000-0000-4000-8000-000000000001",
      toolId: "fc-1",
      part: "text",
      offset: 32768,
      requestId: "detail:1",
    };
    expect(parseMobileClientEvent(read) as unknown).toEqual(read);
    expect(parseMobileClientEvent({ ...read, part: 3 })).toBeDefined();
    expect(parseMobileClientEvent({ ...read, part: 200 })).toBeUndefined();
    expect(parseMobileClientEvent({ ...read, part: "diff" })).toBeUndefined();
    expect(parseMobileClientEvent({ ...read, offset: -1 })).toBeUndefined();
    expect(parseMobileClientEvent({ ...read, requestId: undefined })).toBeUndefined();
    expect(parseMobileClientEvent({ ...read, toolId: undefined })).toBeUndefined();
    expect(parseMobileClientEvent({ ...read, cwd: "/elsewhere" })).toBeUndefined();
  });

  test("room approval catalog and scoped detail requests", () => {
    expect(
      parseMobileClientEvent({ type: "room.list", includePendingApprovals: true }),
    ).toBeDefined();
    expect(
      parseMobileClientEvent({ type: "room.list", includePendingApprovals: 1 }),
    ).toBeUndefined();
    const inspect = {
      type: "ccRoom.inspectApproval",
      roomId: "room",
      requestId: "request",
      readId: "view-1",
    };
    expect(parseMobileClientEvent(inspect)).toEqual(inspect);
    for (const field of ["roomId", "requestId", "readId"]) {
      expect(parseMobileClientEvent({ ...inspect, [field]: "" })).toBeUndefined();
    }
  });

  test("subagent commands are explicit, size bounded and identify one attempt", () => {
    const event = {
      type: "session.subagentControl",
      requestId: "r1",
      parentSessionId: "parent",
      sessionId: "child",
      attempt: "0fddd200-12ff-4355-8e2a-1362174d18cb",
      action: "guide",
      prompt: "Read chapter two",
    };
    expect(parseMobileClientEvent(event)).toEqual(event);
    expect(parseMobileClientEvent({ ...event, action: "stop", prompt: undefined })?.type).toBe(
      event.type,
    );
    for (const changes of [
      { action: "restart" },
      { action: "stop" },
      { attempt: "" },
      { parentSessionId: "" },
      { prompt: " " },
      { prompt: "x".repeat(8001) },
    ])
      expect(parseMobileClientEvent({ ...event, ...changes })).toBeUndefined();
  });

  test("subagent reads carry a request id and bounded Session ids", () => {
    const list = { type: "session.subagents", requestId: "r1", sessionId: "s1" };
    expect(parseMobileClientEvent(list)).toEqual(list);
    expect(parseMobileClientEvent({ ...list, cursor: "c" })?.type).toBe("session.subagents");
    for (const change of [
      { requestId: "" },
      { sessionId: "" },
      { sessionId: "x".repeat(513) },
      { cursor: "x".repeat(513) },
      { cursor: 1 },
    ])
      expect(parseMobileClientEvent({ ...list, ...change })).toBeUndefined();
    const detail = {
      type: "session.subagentTranscript",
      requestId: "t1",
      parentSessionId: "s1",
      sessionId: "c1",
    };
    expect(parseMobileClientEvent(detail)).toEqual(detail);
    expect(parseMobileClientEvent({ ...detail, parentSessionId: undefined })).toBeUndefined();
  });

  test("CLI take-over and paged history requests are bounded", () => {
    const takeOver = {
      type: "ccRoom.takeOver",
      roomId: "r1",
      sessionId: "s1",
      cwd: "/repo",
      kind: "codex",
      requestId: "take-1",
    };
    expect(parseMobileClientEvent(takeOver)).toEqual(takeOver);
    for (const change of [{ kind: "other" }, { kind: undefined }, { requestId: "" }, { cwd: "" }])
      expect(parseMobileClientEvent({ ...takeOver, ...change })).toBeUndefined();
    const page = { type: "ccRoom.readHistory", cwd: "/repo", sessionId: "s1", limit: 100 };
    expect(parseMobileClientEvent(page)).toEqual(page);
    expect(parseMobileClientEvent({ ...page, before: 0 })?.type).toBe("ccRoom.readHistory");
    for (const before of [-1, 1.5, "8", Infinity])
      expect(parseMobileClientEvent({ ...page, before })).toBeUndefined();
  });
  test("approval replies retain the worker route and reject malformed generations", () => {
    const reply = {
      type: "approval.respond",
      sessionId: "s1",
      approvalId: "a1",
      decision: "approve",
      connectionId: "worker",
      generation: 2,
      answer: "允许本次",
    };
    expect(parseMobileClientEvent(reply)).toEqual(reply);
    for (const generation of [-1, 1.5, "2", Infinity])
      expect(parseMobileClientEvent({ ...reply, generation })).toBeUndefined();
    expect(parseMobileClientEvent({ ...reply, connectionId: "" })).toBeUndefined();
  });
  test("history recovery requires a correlated plan and explicit acceptance without client paths", () => {
    const plan = { type: "session.outputRecovery.plan", sessionId: "s1", requestId: "r1" };
    const apply = {
      ...plan,
      type: "session.outputRecovery.apply",
      planId: "reviewed-plan",
      acceptHistoricalGap: true,
    };
    expect(parseMobileClientEvent(plan)).toEqual(plan);
    expect(parseMobileClientEvent(apply)).toEqual(apply);
    for (const changed of [
      { requestId: "" },
      { sessionId: "x".repeat(129) },
      { cwd: "/somewhere" },
      { epoch: "new" },
    ]) {
      expect(parseMobileClientEvent({ ...plan, ...changed })).toBeUndefined();
      expect(parseMobileClientEvent({ ...apply, ...changed })).toBeUndefined();
    }
    for (const changed of [
      { planId: "" },
      { planId: "x".repeat(129) },
      { acceptHistoricalGap: false },
      { acceptHistoricalGap: undefined },
      { acceptHistoricalGap: "true" },
    ])
      expect(parseMobileClientEvent({ ...apply, ...changed })).toBeUndefined();
  });
  test("accepts bounded correlated session pages and rejects malformed filters", () => {
    expect(
      parseMobileClientEvent({ type: "ccRoom.listSessions", cwd: "/repo", all: true }),
    ).toBeDefined();
    expect(
      parseMobileClientEvent({ type: "ccRoom.listSessions", cwd: "/repo", all: "yes" }),
    ).toBeUndefined();
    const request = {
      type: "session.list",
      requestId: "page-1",
      cursor: "v1:123:s1",
      cwds: ["/repo", "/extra"],
    };
    expect(parseMobileClientEvent(request)).toEqual(request);
    for (const fields of [
      { cursor: "" },
      { requestId: "x".repeat(129) },
      { cwds: [] },
      { cwds: ["/repo\0bad"] },
      { cwds: Array(257).fill("/repo") },
    ])
      expect(parseMobileClientEvent({ type: "session.list", ...fields })).toBeUndefined();
  });
  test("accepts representative authenticated protocol events", () => {
    expect(parseMobileClientEvent({ type: "session.list" })?.type).toBe("session.list");
    expect(
      parseMobileClientEvent({
        type: "chat.send",
        text: "hello",
        attachments: [
          {
            transport: "upload",
            clientId: "c1",
            name: "photo.png",
            mime: "image/png",
            size: 12,
            uploadId: "u1",
          },
        ],
      })?.type,
    ).toBe("chat.send");
    expect(
      parseMobileClientEvent({
        type: "ccRoom.respondApproval",
        roomId: "r1",
        requestId: "q1",
        decision: { behavior: "deny", message: "no" },
      })?.type,
    ).toBe("ccRoom.respondApproval");
    expect(
      parseMobileClientEvent({
        type: "ccRoom.respondApproval",
        roomId: "r1",
        requestId: "q2",
        decision: { behavior: "allow", answers: { "Lang?": "Go", "Tests?": "unit, e2e" } },
      })?.type,
    ).toBe("ccRoom.respondApproval");
    expect(
      parseMobileClientEvent({
        type: "session.create",
        projectId: "project-1",
        rootId: "root-2",
      }),
    ).toEqual({ type: "session.create", projectId: "project-1", rootId: "root-2" });
    expect(parseMobileClientEvent({ type: "session.create", projectId: null })).toEqual({
      type: "session.create",
      projectId: null,
    });
  });

  test("rejects non-objects, unknown types, and malformed privileged events", () => {
    expect(parseMobileClientEvent(null)).toBeUndefined();
    expect(parseMobileClientEvent([])).toBeUndefined();
    expect(parseMobileClientEvent({ type: "admin.root" })).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "permission.setMode",
        mode: "bypassEverything",
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "goal.extend",
        sessionId: "s1",
        addTokenBudget: -1,
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "room.create",
        cwd: { path: "/repo" },
      }),
    ).toBeUndefined();
    expect(parseMobileClientEvent({ type: "session.create", cwd: "" })).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "session.create", projectId: "project-1", rootId: "" }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "session.create", projectId: null, rootId: "root-1" }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "session.create", rootId: "root-without-project" }),
    ).toBeUndefined();
    expect(parseMobileClientEvent({ type: "room.create", cwd: "/repo\0escape" })).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "room.create", cwd: "/repo", requestId: { id: "r1" } }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "room.create", cwd: "/repo", requestId: "x".repeat(10_000) }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "room.create",
        cwd: "/repo",
        kind: "codex",
        permissionMode: "acceptEdits",
        requestId: "cc-create-1",
      }),
    ).toEqual({
      type: "room.create",
      cwd: "/repo",
      kind: "codex",
      permissionMode: "acceptEdits",
      requestId: "cc-create-1",
    });
    expect(
      parseMobileClientEvent({
        type: "pair.complete",
        token: "token",
        name: "   ",
        secretHash: "secret",
      }),
    ).toBeUndefined();
    expect(parseMobileClientEvent({ type: "goal.extend", sessionId: "s1" })).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "ccRoom.respondApproval",
        roomId: "r1",
        requestId: "q1",
        decision: { behavior: "allow", updatedInput: "not-an-object" },
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "ccRoom.respondApproval",
        roomId: "r1",
        requestId: "q1",
        decision: { behavior: "allow", answers: { "Which?": 1 } },
      }),
    ).toBeUndefined();
  });

  test("Goal consent needs a selected request, exact revision and binary choice", () => {
    const reply = {
      type: "goal.consent.reply",
      sessionId: "session",
      selectionId: "selection",
      requestId: "question",
      goalId: "goal",
      revision: 1,
      decision: "agree",
    };
    expect(parseMobileClientEvent(reply)).toEqual(reply);
    expect(parseMobileClientEvent({ ...reply, decision: "disagree" })).toBeDefined();
    expect(parseMobileClientEvent({ ...reply, decision: "approve" })).toBeUndefined();
    expect(parseMobileClientEvent({ ...reply, revision: 0.5 })).toBeUndefined();
    expect(parseMobileClientEvent({ ...reply, requestId: "" })).toBeUndefined();
    expect(parseMobileClientEvent({ ...reply, selectionId: undefined })).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "session.select", sessionId: "s", goalConsentId: [] }),
    ).toBeUndefined();
  });

  test("rejects malformed attachment metadata before it reaches storage", () => {
    expect(
      parseMobileClientEvent({
        type: "chat.send",
        text: "hello",
        attachments: [{ transport: "upload", uploadId: "u1", size: -1 }],
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "attachment.upload.begin",
        clientId: "c1",
        name: "x.png",
        mime: "image/png",
        size: Number.NaN,
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "attachment.upload.begin",
        clientId: "c1",
        name: "x.svg",
        mime: "bad/mime\r\nextra",
        size: 100,
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "attachment.upload.begin",
        clientId: "c1",
        name: "x.png",
        mime: "image/png",
        size: MAX_MOBILE_IMAGE_BYTES + 1,
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "chat.send",
        text: "hello",
        attachments: Array.from({ length: MAX_MOBILE_ATTACHMENTS + 1 }, (_, index) => ({
          transport: "upload",
          clientId: `c${index}`,
          name: "x.png",
          mime: "image/png",
          size: 1,
          uploadId: `u${index}`,
        })),
      }),
    ).toBeUndefined();
  });

  test("accepts generic files only via upload tickets and allows empty regular files", () => {
    const base = { clientId: "f", name: "note.txt", mime: "text/plain", size: 0 };
    expect(parseMobileClientEvent({ type: "attachment.upload.begin", ...base })).toBeDefined();
    for (const target of [
      { type: "chat.send", sessionId: "s" },
      { type: "room.send", roomId: "r" },
    ]) {
      const uploadedFile = { ...base, transport: "upload", uploadId: "t" };
      expect(parseMobileClientEvent({ ...target, attachments: [uploadedFile] })).toBeUndefined();
      expect(
        parseMobileClientEvent({
          ...target,
          text: "",
          attachments: [uploadedFile],
        }),
      ).toBeDefined();
      expect(
        parseMobileClientEvent({
          ...target,
          text: "",
          attachments: [{ ...base, transport: "inline", dataUrl: "data:text/plain;base64," }],
        }),
      ).toBeUndefined();
    }
  });

  test("caps history work and oversized identifiers", () => {
    expect(
      parseMobileClientEvent({
        type: "ccRoom.readHistory",
        cwd: "/repo",
        sessionId: "s1",
        limit: 501,
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "session.history",
        sessionId: "x".repeat(513),
      }),
    ).toBeUndefined();
  });
});

test("session creation accepts bounded optional client correlation without changing legacy requests", () => {
  const event = { type: "session.create", projectId: null, clientRequestId: "browser-create-1" };
  expect(parseMobileClientEvent(event)).toEqual(event);
  for (const invalid of ["", "x".repeat(513), 1, null])
    expect(parseMobileClientEvent({ ...event, clientRequestId: invalid })).toBeUndefined();
  expect(parseMobileClientEvent({ type: "session.create" })).toEqual({ type: "session.create" });
});

test("creation and sends carry only valid optional permission intent while preserving legacy requests", () => {
  for (const event of [{ type: "session.create" }, { type: "chat.send", text: "fixture" }]) {
    expect(parseMobileClientEvent(event)).toEqual(event);
    for (const permissionMode of ["default", "acceptEdits", "bypassPermissions"])
      expect(parseMobileClientEvent({ ...event, permissionMode })).toEqual({
        ...event,
        permissionMode,
      });
    for (const permissionMode of ["", "skip", null, true, {}, []])
      expect(parseMobileClientEvent({ ...event, permissionMode })).toBeUndefined();
  }
});

test("session sync accepts optional bounded epochs and rejects malformed lifetime identifiers", () => {
  const legacy = { type: "session.sync", sessionId: "s1", sinceSeq: 100 };
  expect(parseMobileClientEvent(legacy)).toEqual(legacy);
  for (const epoch of ["main-lifetime-1", "x".repeat(512)]) {
    expect(parseMobileClientEvent({ ...legacy, epoch })).toEqual({ ...legacy, epoch });
  }
  for (const epoch of ["", "   ", "x".repeat(513), 1, null, {}, []]) {
    expect(parseMobileClientEvent({ ...legacy, epoch })).toBeUndefined();
  }
});

test("journal negotiation and pages bound opaque selection/request/cursor fields", () => {
  const selected = { type: "session.select", sessionId: "native", recoveryId: "selection" };
  const page = {
    type: "session.outputJournal",
    sessionId: "native",
    recoveryId: "selection",
    requestId: "page",
    after: "opaque",
    through: "frozen",
  };
  expect(parseMobileClientEvent(selected)).toEqual(selected);
  expect(parseMobileClientEvent(page)).toEqual(page);
  expect(parseMobileClientEvent({ type: "session.recovery.cancel" })).toEqual({
    type: "session.recovery.cancel",
  });
  for (const field of ["recoveryId", "requestId"])
    for (const value of ["", "x".repeat(129), null, 1])
      expect(parseMobileClientEvent({ ...page, [field]: value })).toBeUndefined();
  for (const field of ["after", "through"])
    for (const value of ["", "x".repeat(2049), null, 1])
      expect(parseMobileClientEvent({ ...page, [field]: value })).toBeUndefined();
  expect(parseMobileClientEvent({ ...selected, recoveryId: "x".repeat(129) })).toBeUndefined();
  expect(parseMobileClientEvent({ type: "session.select", sessionId: "native" })).toEqual({
    type: "session.select",
    sessionId: "native",
  });
});

test("Room pages bound view correlation, filter and opaque continuation fields", () => {
  const first = {
    type: "room.history",
    roomId: "room_abc_def",
    sinceSeq: 0,
    page: true,
    limit: 200,
    requestId: "viewer:1",
  };
  expect(parseMobileClientEvent(first)).toEqual(first);
  expect(parseMobileClientEvent({ ...first, sinceSeq: undefined, cursor: "opaque" })).toBeDefined();
  for (const patch of [
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { page: "yes" },
    { cursor: "x".repeat(2049), sinceSeq: undefined },
    { cursor: "opaque" },
    { cursor: "opaque", page: false, sinceSeq: undefined },
    { requestId: "x".repeat(513) },
  ])
    expect(parseMobileClientEvent({ ...first, ...patch })).toBeUndefined();
});

test("Panel source labels are bounded observation metadata on chat.send", () => {
  expect(
    parseMobileClientEvent({
      type: "chat.send",
      text: "hello",
      modelTraceSource: "panel:design-studio",
    }),
  ).toMatchObject({ modelTraceSource: "panel:design-studio" });
  for (const source of [
    "/foreign",
    "panel:",
    "panel:" + "a".repeat(65),
    42,
    { storageDir: "/foreign" },
  ])
    expect(
      parseMobileClientEvent({ type: "chat.send", text: "hello", modelTraceSource: source }),
    ).toBeUndefined();
});

test("legacy base pages require bounded identities and exactly one typed anchor or cursor", () => {
  const event = {
    type: "session.legacyBase",
    sessionId: "s".repeat(128),
    recoveryId: "r".repeat(128),
    requestId: "q".repeat(128),
    throughEventId: "t".repeat(512),
  };
  expect(parseMobileClientEvent(event)).toEqual(event);
  const next = { ...event, throughEventId: undefined, cursor: "c".repeat(2048) };
  expect(parseMobileClientEvent(next)).toEqual(next);
  for (const field of ["sessionId", "recoveryId", "requestId", "throughEventId", "cursor"]) {
    const base = field === "cursor" ? next : event;
    const limit = field === "cursor" ? 2048 : field === "throughEventId" ? 512 : 128;
    for (const value of ["", "x".repeat(limit + 1), null, 1, {}, []])
      expect(parseMobileClientEvent({ ...base, [field]: value })).toBeUndefined();
  }
  expect(parseMobileClientEvent({ ...event, cursor: "both" })).toBeUndefined();
  expect(parseMobileClientEvent({ ...event, throughEventId: undefined })).toBeUndefined();
});

test("external model selection is bounded and never admits native or malformed routing keys", () => {
  expect(parseMobileClientEvent({ type: "runtime.models" })).toEqual({ type: "runtime.models" });
  for (const modelKey of ["codex/fixture", "claude-code/sonnet", "codex/"]) {
    const input = { type: "chat.send", text: "task", modelKey };
    expect(parseMobileClientEvent(input)).toEqual(input);
  }
  for (const modelKey of [
    "openai/model",
    "codex",
    "CODEX/fixture",
    "",
    5,
    null,
    "codex/\nother",
    "codex/" + "a".repeat(512),
  ]) {
    expect(parseMobileClientEvent({ type: "chat.send", text: "task", modelKey })).toBeUndefined();
  }
});

test("output journal frame hint is optional, bounded and integral", () => {
  const event = { type: "session.outputJournal", sessionId: "s", recoveryId: "r", requestId: "p" };
  expect(parseMobileClientEvent(event)).toEqual(event);
  expect(parseMobileClientEvent({ ...event, frozenSnapshot: true })).toEqual({
    ...event,
    frozenSnapshot: true,
  });
  for (const frozenSnapshot of [false, 1, "true", null])
    expect(parseMobileClientEvent({ ...event, frozenSnapshot })).toBeUndefined();
  for (const maxFrames of [1, 512, 2048])
    expect(parseMobileClientEvent({ ...event, maxFrames })).toEqual({ ...event, maxFrames });
  for (const maxFrames of [0, -1, 2049, 1.5, "2048", null, Infinity])
    expect(parseMobileClientEvent({ ...event, maxFrames })).toBeUndefined();
});

test("native text connection intent is bounded and exclusive with external model routing", () => {
  const event = { type: "chat.send", text: "task", nativeConnectionId: "text-local-1" };
  expect(parseMobileClientEvent(event)).toEqual(event);
  expect(parseMobileClientEvent({ ...event, modelKey: "codex/fixture" })).toBeUndefined();
  for (const nativeConnectionId of ["", " ", "bad\nkey", "bad\0key", 5, null, "a".repeat(513)])
    expect(parseMobileClientEvent({ ...event, nativeConnectionId })).toBeUndefined();
});

test("history display requests carry only bounded selected-view references", () => {
  const view = { type: "session.historyView", sessionId: "s", recoveryId: "r", requestId: "p" };
  const detail = { ...view, type: "session.historyDetail", ref: "opaque" };
  expect(parseMobileClientEvent(view)).toEqual(view);
  expect(parseMobileClientEvent({ ...view, before: "older" })).toBeDefined();
  expect(parseMobileClientEvent(detail)).toEqual(detail);
  expect(parseMobileClientEvent({ ...detail, cursor: "part-2" })).toBeDefined();
  for (const request of [view, detail]) {
    for (const field of ["sessionId", "recoveryId", "requestId"])
      for (const value of ["", null, 42, "x".repeat(129)])
        expect(parseMobileClientEvent({ ...request, [field]: value })).toBeUndefined();
    for (const field of ["cwd", "root", "epoch", "outputCursor"])
      expect(parseMobileClientEvent({ ...request, [field]: "caller" })).toBeUndefined();
  }
  for (const value of ["", null, 42, "x".repeat(2049)]) {
    expect(parseMobileClientEvent({ ...view, before: value })).toBeUndefined();
    expect(parseMobileClientEvent({ ...detail, ref: value })).toBeUndefined();
    expect(parseMobileClientEvent({ ...detail, cursor: value })).toBeUndefined();
  }
});

test("phone native choice cannot supply the private Worker proof or a pool model", () => {
  const base = { type: "chat.send", text: "owned", nativeConnectionId: "text" };
  expect(
    parseMobileClientEvent({
      ...base,
      configuredModel: { id: "text", expectedFingerprint: "0".repeat(64) },
    }),
  ).toBeUndefined();
  expect(parseMobileClientEvent({ ...base, model: "pool-key" })).toBeUndefined();
});

test("queue intent on sends is an optional literal flag", () => {
  const chat = { type: "chat.send", text: "later", sessionId: "s", clientMessageId: "c" };
  const room = { type: "room.send", roomId: "r", text: "later", clientMessageId: "c" };
  for (const event of [chat, room]) {
    expect(parseMobileClientEvent(event)).toEqual(event);
    expect(parseMobileClientEvent({ ...event, queue: true })).toEqual({ ...event, queue: true });
    for (const queue of [false, "true", 1, null, {}])
      expect(parseMobileClientEvent({ ...event, queue })).toBeUndefined();
  }
});

test("queue controls name one exact conversation and carry no caller authority", () => {
  const session = { kind: "session", sessionId: "s-1" };
  const room = { kind: "room", roomId: "r-1" };
  for (const target of [session, room]) {
    for (const type of ["queue.sync", "queue.clear", "queue.resume"])
      expect(parseMobileClientEvent({ type, target })).toEqual({ type, target });
    for (const type of ["queue.cancel", "queue.retry"]) {
      expect(parseMobileClientEvent({ type, target, entryId: "e-1" })).toEqual({
        type,
        target,
        entryId: "e-1",
      });
      for (const entryId of ["", null, 7, "x".repeat(513)])
        expect(parseMobileClientEvent({ type, target, entryId })).toBeUndefined();
      expect(parseMobileClientEvent({ type, target })).toBeUndefined();
    }
    // Device/viewer/session authority comes from the authenticated socket only.
    for (const field of ["deviceId", "viewerId", "sessionId", "cwd"])
      expect(parseMobileClientEvent({ type: "queue.sync", target, [field]: "x" })).toBeUndefined();
  }
  for (const target of [
    undefined,
    null,
    "s-1",
    { kind: "session" },
    { kind: "session", sessionId: " " },
    { kind: "room", roomId: "" },
    { kind: "session", sessionId: "s", roomId: "r" },
    { kind: "room", roomId: "r", sessionId: "s" },
    { kind: "other", sessionId: "s" },
    { kind: "session", sessionId: "x".repeat(513) },
  ])
    expect(parseMobileClientEvent({ type: "queue.sync", target })).toBeUndefined();
});

describe("parseMobileClientEvent keep waiting", () => {
  test("keep-waiting requests carry only a question route", () => {
    const event = {
      type: "approval.keepWaiting",
      sessionId: "s1",
      approvalId: "a1",
      connectionId: "worker",
      generation: 2,
    };
    expect(parseMobileClientEvent(event)).toEqual(event);
    expect(parseMobileClientEvent({ type: "approval.keepWaiting" })).toBeUndefined();
    for (const generation of [-1, 1.5, "2"])
      expect(parseMobileClientEvent({ ...event, generation })).toBeUndefined();
  });
});

test("Goal controls validate request correlation and require both CAS fields", () => {
  const update = {
    type: "goal.update",
    sessionId: "session",
    requestId: "request",
    paused: false,
    expectedGoalId: "goal",
    expectedRevision: 7,
  };
  expect(parseMobileClientEvent(update)).toEqual(update);
  expect(
    parseMobileClientEvent({ type: "goal.get", sessionId: "session", requestId: "request" }),
  ).toBeDefined();
  for (const patch of [
    { requestId: "" },
    { expectedGoalId: undefined },
    { expectedRevision: undefined },
    { expectedRevision: 0 },
    { expectedRevision: 1.5 },
    { paused: true },
  ])
    expect(parseMobileClientEvent({ ...update, ...patch })).toBeUndefined();
  expect(
    parseMobileClientEvent({ type: "goal.clear", sessionId: "session", expectedGoalId: "goal" }),
  ).toBeUndefined();
  expect(
    parseMobileClientEvent({ type: "goal.clear", sessionId: "session", expectedRevision: 7 }),
  ).toBeUndefined();
});

test("CLI model changes require an exact room and correlation id with a bounded model key", () => {
  const event = {
    type: "ccRoom.openSession",
    roomId: "room_fixture_1",
    sessionId: "thread",
    cwd: "/fixture",
    kind: "codex",
    mode: "default",
    requestId: "change-1",
    modelKey: "codex/fixture",
  };
  expect(parseMobileClientEvent(event)).toEqual(event);
  expect(parseMobileClientEvent({ ...event, modelKey: null })).toBeDefined();
  for (const patch of [
    { roomId: undefined },
    { requestId: undefined },
    { modelKey: 42 },
    { modelKey: "codex/" },
    { modelKey: "native-model" },
    { modelKey: "codex/a\nb" },
    { modelKey: "codex/" + "a".repeat(512) },
  ])
    expect(parseMobileClientEvent({ ...event, ...patch })).toBeUndefined();
});

test("a CLI view open may subscribe in the same round trip but never change the model", () => {
  const event = {
    type: "ccRoom.openSession",
    sessionId: "thread",
    cwd: "/fixture",
    mode: "default",
    requestId: "open-1",
    view: true,
    transcriptLimit: 150,
  };
  expect(parseMobileClientEvent(event)).toEqual(event);
  for (const patch of [
    { view: false },
    { view: "yes" },
    { transcriptLimit: 0 },
    { transcriptLimit: 1.5 },
    { transcriptLimit: 1_000_000 },
    { roomId: "room_fixture_1", modelKey: "codex/fixture" },
  ])
    expect(parseMobileClientEvent({ ...event, ...patch })).toBeUndefined();
});

describe("terminal events", () => {
  const id = "term:project-1::s-1:terminal-2@4242";

  test("accept the shared-terminal vocabulary", () => {
    for (const event of [
      { type: "terminal.list" },
      { type: "terminal.open", requestId: "r1", cols: 80, rows: 24 },
      { type: "terminal.open", requestId: "r1", terminalId: id, cols: 80, rows: 24 },
      { type: "terminal.open", requestId: "r1", projectId: "p1", cols: 80, rows: 24 },
      { type: "terminal.input", terminalId: id, data: "claude\r" },
      { type: "terminal.input", terminalId: id, data: "\x1b[?1;2c", reply: true },
      { type: "terminal.resize", terminalId: id, cols: 120, rows: 40 },
      { type: "terminal.detach", terminalId: id },
      { type: "terminal.kill", terminalId: id },
    ])
      expect(parseMobileClientEvent(event)).toEqual(event as never);
  });

  test("reject ids, sizes and input the pty layer must never see", () => {
    for (const event of [
      { type: "terminal.list", extra: true },
      { type: "terminal.open", requestId: "r1", cols: 0, rows: 24 },
      { type: "terminal.open", requestId: "r1", cols: 80, rows: 1001 },
      { type: "terminal.open", requestId: "r1", cols: 80.5, rows: 24 },
      { type: "terminal.open", requestId: "r1", terminalId: "term:../x", cols: 80, rows: 24 },
      { type: "terminal.open", cols: 80, rows: 24 },
      { type: "terminal.input", terminalId: "shell", data: "ls" },
      { type: "terminal.input", terminalId: "term:a/b", data: "ls" },
      { type: "terminal.input", terminalId: id, data: "" },
      { type: "terminal.input", terminalId: id, data: "x".repeat(64 * 1024 + 1) },
      { type: "terminal.input", terminalId: id, data: 3 },
      { type: "terminal.input", terminalId: id, data: "x", reply: false },
      { type: "terminal.resize", terminalId: id, cols: -1, rows: 10 },
      { type: "terminal.kill" },
    ])
      expect(parseMobileClientEvent(event)).toBeUndefined();
  });
});

test("composer requests are scoped, structured commands cannot use legacy or room send", () => {
  const read = { type: "composer.read", requestId: "req", target: { kind: "work", id: "s" } };
  expect(parseMobileClientEvent(read)).toEqual(read);
  for (const target of [{ kind: "work" }, { kind: "other", id: "s" }, { ...read.target, cwd: "/" }])
    expect(parseMobileClientEvent({ ...read, target })).toBeUndefined();
  for (const type of ["room.send", "chat.send"])
    expect(
      parseMobileClientEvent({ type, roomId: "r", text: "/test", command: {} }),
    ).toBeUndefined();
});

test("mode proposals require the declared target and explicit high-risk confirmation", () => {
  const change = {
    type: "composer.setMode",
    target: { kind: "codex", id: "room", sessionId: "thread" },
    requestId: "proposal",
    revision: "a".repeat(64),
    mode: "bypassPermissions",
    confirmed: true,
  };
  expect(parseMobileClientEvent(change)).toEqual(change);
  for (const invalid of [
    { confirmed: false },
    { confirmed: undefined },
    { revision: "old" },
    { mode: "plan" },
    { target: { kind: "codex", id: "room" } },
    { deviceId: "forged" },
  ])
    expect(parseMobileClientEvent({ ...change, ...invalid })).toBeUndefined();
});

test("legacy and room senders refuse per-turn fields instead of silently dropping them", () => {
  for (const frame of [
    { type: "chat.send", text: "task" },
    { type: "room.send", text: "task", roomId: "r" },
  ]) {
    for (const field of [
      { turnModel: { id: "text", effort: "high", revision: "a".repeat(64) } },
      { effort: "high" },
      { reasoning_effort: "high" },
    ])
      expect(parseMobileClientEvent({ ...frame, ...field })).toBeUndefined();
  }
});

test("a Goal cannot ride the legacy chat or room path", () => {
  for (const target of [
    { type: "room.send", roomId: "room" },
    { type: "chat.send", sessionId: "work" },
  ]) {
    const frame = { ...target, text: "valid" };
    expect(parseMobileClientEvent(frame)).toBeDefined();
    for (const key of ["goal", "goalContinuation", "goalInput"])
      expect(parseMobileClientEvent({ ...frame, [key]: { action: "create" } })).toBeUndefined();
  }
});

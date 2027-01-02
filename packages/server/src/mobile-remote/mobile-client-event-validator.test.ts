import { describe, expect, test } from "bun:test";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { parseMobileClientEvent } from "./mobile-client-event-validator.js";
import { MAX_MOBILE_ATTACHMENTS, MAX_MOBILE_IMAGE_BYTES } from "./mobile-limits.js";

describe("parseMobileClientEvent", () => {
  test("correlated stop requires both a Session and a run", () => {
    const stop = { type: "run.stop", sessionId: "session", expectedRunId: "run", requestId: "op" };
    expect(parseMobileClientEvent(stop)).toEqual(stop);
    for (const patch of [{ sessionId: "" }, { expectedRunId: undefined }, { requestId: "x".repeat(129) }])
      expect(parseMobileClientEvent({ ...stop, ...patch })).toBeUndefined();
  });

  test("only known session methods and unmodified request envelopes reach the socket reader", () => {
    const frame = { type: "session.v2.read", requestId: "r", method: "initialize", params: {} };
    for (const method of Object.keys(sessionV3)) {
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

  test("old room detail frames are refused", () => {
    const read = {
      type: "room.itemDetail",
      roomId: "room-1",
      detailId: "00000000-0000-4000-8000-000000000001",
      toolId: "fc-1",
      part: "text",
      offset: 32768,
      requestId: "detail:1",
    };
    expect(parseMobileClientEvent(read)).toBeUndefined();
    expect(parseMobileClientEvent({ ...read, part: 3 })).toBeUndefined();
  });

  test("room approval catalog and scoped detail requests", () => {
    expect(
      parseMobileClientEvent({ type: "session-v2/rooms/list", includePendingApprovals: true }),
    ).toBeDefined();
    expect(
      parseMobileClientEvent({ type: "session-v2/rooms/list", includePendingApprovals: 1 }),
    ).toBeUndefined();
    const inspect = {
      type: "session-v2/rooms/cli/inspectApproval",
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

  test("separate child directory and transcript reads are retired", () => {
    expect(
      parseMobileClientEvent({ type: "session.subagents", requestId: "r1", sessionId: "s1" }),
    ).toBeUndefined();
    const detail = {
      type: "session.subagentTranscript",
      requestId: "t1",
      parentSessionId: "s1",
      sessionId: "c1",
    };
    expect(parseMobileClientEvent(detail)).toBeUndefined();
    expect(parseMobileClientEvent({ ...detail, parentSessionId: undefined })).toBeUndefined();
  });

  test("take-over remains available after retiring direct CLI reads", () => {
    const takeOver = {
      type: "session-v2/rooms/cli/takeOver",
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
    expect(parseMobileClientEvent(page)).toBeUndefined();
    for (const type of ["ccRoom.subscribeTranscript", "ccRoom.unsubscribeTranscript"])
      expect(parseMobileClientEvent({ ...page, type, roomId: "room_abc_def" })).toBeUndefined();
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
      parseMobileClientEvent({ type: "session-v2/rooms/cli/listSessions", cwd: "/repo", all: true }),
    ).toBeDefined();
    expect(
      parseMobileClientEvent({ type: "session-v2/rooms/cli/listSessions", cwd: "/repo", all: "yes" }),
    ).toBeUndefined();
    const request = {
      type: "session.list",
      requestId: "page-1",
      cursor: "v1:123:s1",
      cwds: ["/repo", "/extra"],
    };
    expect(parseMobileClientEvent(request)).toBeUndefined();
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
    expect(parseMobileClientEvent({ type: "ping" })?.type).toBe("ping");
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
        type: "session-v2/rooms/cli/respondApproval",
        roomId: "r1",
        requestId: "q1",
        decision: { behavior: "deny", message: "no" },
      })?.type,
    ).toBe("session-v2/rooms/cli/respondApproval");
    expect(
      parseMobileClientEvent({
        type: "session-v2/rooms/cli/respondApproval",
        roomId: "r1",
        requestId: "q2",
        decision: { behavior: "allow", answers: { "Lang?": "Go", "Tests?": "unit, e2e" } },
      })?.type,
    ).toBe("session-v2/rooms/cli/respondApproval");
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
        type: "session-v2/rooms/create",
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
    expect(parseMobileClientEvent({ type: "session-v2/rooms/create", cwd: "/repo\0escape" })).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "session-v2/rooms/create", cwd: "/repo", requestId: { id: "r1" } }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({ type: "session-v2/rooms/create", cwd: "/repo", requestId: "x".repeat(10_000) }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "session-v2/rooms/create",
        cwd: "/repo",
        kind: "codex",
        permissionMode: "acceptEdits",
        requestId: "cc-create-1",
      }),
    ).toEqual({
      type: "session-v2/rooms/create",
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
        type: "session-v2/rooms/cli/respondApproval",
        roomId: "r1",
        requestId: "q1",
        decision: { behavior: "allow", updatedInput: "not-an-object" },
      }),
    ).toBeUndefined();
    expect(
      parseMobileClientEvent({
        type: "session-v2/rooms/cli/respondApproval",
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
      { type: "session-v2/rooms/send", roomId: "r" },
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
  });
});

test("session creation accepts bounded optional client correlation without changing legacy requests", () => {
  const event = { type: "session.create", projectId: null, clientRequestId: "browser-create-1" };
  expect(parseMobileClientEvent(event)).toEqual(event);
  for (const invalid of ["", "x".repeat(513), 1, null])
    expect(parseMobileClientEvent({ ...event, clientRequestId: invalid })).toBeUndefined();
  expect(parseMobileClientEvent({ type: "session.create" })).toEqual({ type: "session.create" });
});

test("a replaced Session names its unanswered inputs by complete keys, up to a limit", () => {
  const event = { type: "session.create", projectId: null };
  const key = { hostId: "h", projectId: "p", sessionId: "s", operationId: "o", inputId: "i" };
  expect(parseMobileClientEvent({ ...event, unanswered: [key] })).toEqual({
    ...event,
    unanswered: [key],
  });
  const { inputId: _, ...incomplete } = key;
  for (const unanswered of [
    null,
    key,
    [null],
    [incomplete],
    [{ ...key, x: 1 }],
    Array(129).fill(key),
  ])
    expect(parseMobileClientEvent({ ...event, unanswered })).toBeUndefined();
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

test("the retired phone history protocol is refused before it reaches the Host", () => {
  const ids = { sessionId: "s", recoveryId: "r", requestId: "p" };
  for (const event of [
    { type: "session.history", sessionId: "s" },
    { type: "session.sync", sessionId: "s", sinceSeq: 1 },
    { type: "session.recovery.cancel" },
    { type: "session.outputJournal", ...ids },
    { type: "session.legacyBase", ...ids, throughEventId: "t" },
    { type: "session.historyView", ...ids },
    { type: "session.historyDetail", ...ids, ref: "opaque" },
    { type: "session.browserActivity", ...ids, ids: ["tool"] },
  ])
    expect(parseMobileClientEvent(event)).toBeUndefined();
  expect(parseMobileClientEvent({ type: "session.select", sessionId: "native" })).toEqual({
    type: "session.select",
    sessionId: "native",
  });
});

test("first and continuation requests to the old room reader are refused", () => {
  const first = {
    type: "room.history",
    roomId: "room_abc_def",
    sinceSeq: 0,
    page: true,
    limit: 200,
    requestId: "viewer:1",
  };
  expect(parseMobileClientEvent(first)).toBeUndefined();
  expect(
    parseMobileClientEvent({ ...first, sinceSeq: undefined, cursor: "opaque" }),
  ).toBeUndefined();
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

test("native text connection intent is bounded and exclusive with external model routing", () => {
  const event = { type: "chat.send", text: "task", nativeConnectionId: "text-local-1" };
  expect(parseMobileClientEvent(event)).toEqual(event);
  expect(parseMobileClientEvent({ ...event, modelKey: "codex/fixture" })).toBeUndefined();
  for (const nativeConnectionId of ["", " ", "bad\nkey", "bad\0key", 5, null, "a".repeat(513)])
    expect(parseMobileClientEvent({ ...event, nativeConnectionId })).toBeUndefined();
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
  const room = { type: "session-v2/rooms/send", roomId: "r", text: "later", clientMessageId: "c" };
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

test("a relay must name both Sessions and never grants remembered scope", () => {
  const relay = { hostId:"h", projectId:"p", sessionId:"lead", teamId:"team.a" };
  const route = { relay, sessionId:"member", approvalId:"id" };
  const approve = { ...route, type:"approval.respond", decision:"approve", scope:"once" };
  const keep = { ...route, type:"approval.keepWaiting" };
  expect(parseMobileClientEvent(approve)).toEqual(approve);
  expect(parseMobileClientEvent(keep)).toEqual(keep);
  for (const event of [approve,keep])
    for (const change of [{scope:"project"}, {pathScope:"dir"}, {sessionId:"lead"},
      {sessionId:undefined}, {relay:null}, {relay:{...relay,teamId:""}}, {relay:{...relay,extra:1}}])
      expect(parseMobileClientEvent({...event,...change})).toBeUndefined();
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
    type: "session-v2/rooms/cli/openSession",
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

test("a CLI view open cannot subscribe to legacy reads or change the model", () => {
  const event = {
    type: "session-v2/rooms/cli/openSession",
    sessionId: "thread",
    cwd: "/fixture",
    mode: "default",
    requestId: "open-1",
    view: true,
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
  const known = { ...read, optionsRevision: "a".repeat(64) };
  expect(parseMobileClientEvent(known)).toEqual(known);
  expect(parseMobileClientEvent({ ...known, optionsRevision: "invalid" })).toBeUndefined();
  expect(parseMobileClientEvent({ ...known, extra: true })).toBeUndefined();
  for (const target of [{ kind: "work" }, { kind: "other", id: "s" }, { ...read.target, cwd: "/" }])
    expect(parseMobileClientEvent({ ...read, target })).toBeUndefined();
  for (const type of ["session-v2/rooms/send", "chat.send"])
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
    { type: "session-v2/rooms/send", text: "task", roomId: "r" },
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
    { type: "session-v2/rooms/send", roomId: "room" },
    { type: "chat.send", sessionId: "work" },
  ]) {
    const frame = { ...target, text: "valid" };
    expect(parseMobileClientEvent(frame)).toBeDefined();
    for (const key of ["goal", "goalContinuation", "goalInput"])
      expect(parseMobileClientEvent({ ...frame, [key]: { action: "create" } })).toBeUndefined();
  }
});

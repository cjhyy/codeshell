import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  RoomManager,
  askUserPrompt,
  buildAskUserUpdatedInput,
  isValidRoomId,
  roomTurnText,
  type LinkedSessionTarget,
  type RoomAgent,
  type RoomMessage,
} from "./room-manager.js";
import type { RoomAgentEvent } from "./room-agent-event.js";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-core/internal";

describe("askUserPrompt", () => {
  test("parses the first question's prompt/header/options/multiSelect", () => {
    const input = {
      questions: [
        {
          question: "用哪个?",
          header: "方案",
          options: [{ label: "甲", description: "x" }, { label: "乙" }],
          multiSelect: true,
        },
        { question: "第二问", options: [{ label: "丙" }] },
      ],
    };
    expect(askUserPrompt(input)).toEqual({
      question: "用哪个?",
      header: "方案",
      options: ["甲", "乙"],
      multiSelect: true,
    });
  });
  test("undefined for malformed / non-AskUser input", () => {
    expect(askUserPrompt(undefined)).toBeUndefined();
    expect(askUserPrompt({})).toBeUndefined();
    expect(askUserPrompt({ questions: [] })).toBeUndefined();
    expect(askUserPrompt({ questions: [{ options: [{ label: "甲" }] }] })).toBeUndefined(); // no question text
  });
  test("drops non-string option labels", () => {
    expect(
      askUserPrompt({
        questions: [{ question: "q", options: [{ label: "A" }, { x: 1 }, { label: "B" }] }],
      })?.options,
    ).toEqual(["A", "B"]);
  });
});

describe("buildAskUserUpdatedInput", () => {
  test("keys answers by question text, passes the original input through", () => {
    const input = { questions: [{ question: "用哪个?", options: [{ label: "甲" }] }], extra: 1 };
    expect(buildAskUserUpdatedInput(input, { "用哪个?": "甲" })).toEqual({
      questions: input.questions,
      extra: 1,
      answers: { "用哪个?": "甲" },
    });
  });
  test("only includes answers for questions actually present (ignores stray keys)", () => {
    const input = { questions: [{ question: "A" }] };
    expect(buildAskUserUpdatedInput(input, { A: "x", B: "y" })).toEqual({
      questions: input.questions,
      answers: { A: "x" },
    });
  });
});

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

class FakeAgent implements RoomAgent {
  running = false;
  sent: string[] = [];
  mode?: string;
  constructor(private readonly emit: (e: RoomAgentEvent) => void) {}
  start() {
    this.running = true;
  }
  send(text: string) {
    this.sent.push(text);
    // simulate claude echoing a reply + turn end
    this.emit({ type: "text", text: "reply to: " + text });
    this.emit({ type: "turn_end", reason: "success" });
    return true;
  }
  isRunning() {
    return this.running;
  }
  stop() {
    this.running = false;
  }
}

function makeManager(options?: {
  linkedSessions?: LinkedSessionTarget[];
  resolveLinkedSession?: (
    target: Readonly<LinkedSessionTarget>,
  ) => LinkedSessionTarget | null | undefined;
  assertExternalSessionAvailable?: (externalSessionId: string, kind: string) => void;
}) {
  dir = mkdtempSync(join(tmpdir(), "rooms-"));
  const pushed: { roomId: string; msg: RoomMessage }[] = [];
  const agents: FakeAgent[] = [];
  let clock = 1000;
  const linkedSessions = options?.linkedSessions ?? [];
  const mgr = new RoomManager({
    rootDir: dir,
    now: () => clock++,
    createAgent: (room, onEvent) => {
      const a = new FakeAgent(onEvent);
      a.mode = room.permissionMode;
      agents.push(a);
      return a;
    },
    resolveLinkedSession:
      options?.resolveLinkedSession ??
      ((target) =>
        linkedSessions.find(
          (candidate) =>
            candidate.externalSessionId === target.externalSessionId &&
            candidate.cwd === target.cwd &&
            candidate.kind === target.kind,
        )),
    assertExternalSessionAvailable: options?.assertExternalSessionAvailable,
    onMessage: (roomId, msg) => pushed.push({ roomId, msg }),
  });
  return { mgr, pushed, agents };
}

describe("RoomManager", () => {
  test("no resident agent starts on an external session a background task still owns", async () => {
    const owned = new Set(["claude:busy-session"]);
    const checks: string[] = [];
    const { mgr, agents } = makeManager({
      linkedSessions: [{ externalSessionId: "busy-session", cwd: "/repo", kind: "claude-code" }],
      assertExternalSessionAvailable: (id, kind) => {
        checks.push(`${kind}:${id}`);
        if (owned.has(`${kind === "codex" ? "codex" : "claude"}:${id}`))
          throw new Error("owned by a background task");
      },
    });
    await expect(mgr.openForSession("busy-session", "/repo", "default")).rejects.toThrow(
      "background task",
    );
    expect(agents).toHaveLength(0);
    // The same id under another CLI kind is a different session.
    const codex = await mgr.openForSession("busy-session", "/repo", "default", "codex");
    expect(codex.status).toBe("running");
    expect(agents).toHaveLength(1);

    const linked = mgr.openLinkedSession("busy-session", "/repo", "claude-code");
    await expect(
      mgr.takeOverLinkedSession(linked.roomId, "busy-session", "/repo", "claude-code"),
    ).rejects.toThrow("background task");
    expect(agents).toHaveLength(1);

    const room = mgr.createRoom({ cwd: "/repo", permissionMode: "default" });
    mgr.setRoomSessionId(room.id, "busy-session");
    expect(() => mgr.open(room.id)).toThrow("background task");
    expect(() => mgr.send(room.id, "hello")).toThrow("background task");
    expect(agents).toHaveLength(1);

    owned.clear();
    expect(mgr.send(room.id, "hello")).toBe(true);
    expect(agents).toHaveLength(2);
    expect(checks).toContain("claude-code:busy-session");
  });

  test("create / list / get a room", () => {
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/Users/x/proj", permissionMode: "bypassPermissions" });
    expect(room.name).toBe("proj");
    expect(room.kind).toBe("claude-code");
    expect(mgr.listRooms()).toHaveLength(1);
    expect(mgr.getRoom(room.id)?.permissionMode).toBe("bypassPermissions");
    if (process.platform !== "win32") {
      expect(statSync(join(dir!, room.id)).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir!, room.id, "room.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir!, room.id, "messages.jsonl")).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(join(dir!, room.id)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  test("room metadata reads legacy Claude and isolates an unknown runtime", () => {
    const { mgr } = makeManager();
    const legacy = mgr.createRoom({ cwd: "/fixture", modelKey: "claude-code/sonnet" });
    const unknown = mgr.createRoom({ cwd: "/fixture" });
    const path = join(dir!, legacy.id, "room.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      kind: "claude-code", modelKey: "claude-code/sonnet",
    });
    writeFileSync(path, JSON.stringify({ ...legacy, kind: "claude", modelKey: "claude/sonnet" }));
    writeFileSync(join(dir!, unknown.id, "room.json"), JSON.stringify({ ...unknown, kind: "future" }));
    expect(mgr.listRooms()).toMatchObject([{ id: legacy.id, kind: "claude-code", modelKey: "claude-code/sonnet" }]);
    mgr.setRoomSessionId(legacy.id, "fixture-session");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      kind: "claude-code", modelKey: "claude-code/sonnet",
    });
  });

  // Regression (audit R3-04): the default name only split on "/", so a
  // Windows cwd became the whole path, and a long one produced a name the
  // metadata reader rejects (> 512), hiding the room it had just created.
  test("default room name is the last cwd segment for Windows paths and stays readable", () => {
    const { mgr } = makeManager();
    const windows = mgr.createRoom({ cwd: String.raw`C:\work\project-name` });
    expect(windows.name).toBe("project-name");
    expect(mgr.createRoom({ cwd: "\\\\server\\share\\repo\\" }).name).toBe("repo");

    const long = "C:\\" + Array.from({ length: 12 }, () => "directory".repeat(5)).join("\\");
    expect(mgr.getRoom(mgr.createRoom({ cwd: `${long}\\project-name` }).id)?.name).toBe(
      "project-name",
    );

    // A single over-long segment is bounded without splitting a surrogate pair.
    const segment = "a".repeat(511) + "😀" + "b".repeat(100);
    const bounded = mgr.createRoom({ cwd: `/work/${segment}` });
    const stored = mgr.getRoom(bounded.id);
    expect(stored?.name).toBe("a".repeat(511));
    expect(mgr.listRooms().some((room) => room.id === bounded.id)).toBe(true);

    // POSIX paths keep backslashes as ordinary name characters.
    expect(mgr.createRoom({ cwd: String.raw`/work/a\b` }).name).toBe(String.raw`a\b`);
  });

  test("a torn JSONL tail blocks an active writer instead of concealing corruption", () => {
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    appendFileSync(join(dir!, room.id, "messages.jsonl"), '{"seq":999');

    mgr.ingestTranscriptMessages(room.id, []); // no-op keeps public path untouched
    const append = (
      mgr as unknown as {
        append: (id: string, message: Omit<RoomMessage, "seq" | "ts">) => RoomMessage;
      }
    ).append.bind(mgr);
    expect(() => append(room.id, { from: "system", type: "recovered", text: "survives" })).toThrow(
      "changed outside",
    );
    expect(() => mgr.getHistoryPage(room.id)).toThrow();
  });

  test("send persists user msg + agent reply with monotonic seq", () => {
    const { mgr, pushed } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.send(room.id, "hello");

    const msgs = mgr.getMessages(room.id, 0);
    // createRoom writes a system:room_created audit anchor first.
    expect(msgs.map((m) => `${m.from}:${m.type}`)).toEqual([
      "system:room_created",
      "user:text",
      "agent:text",
      "agent:turn_end",
    ]);
    // seq strictly increasing from 1
    expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(msgs[2]!.text).toBe("reply to: hello");
    // every persisted message was pushed to the phone (incl. the audit anchor)
    expect(pushed.filter((p) => p.roomId === room.id)).toHaveLength(4);
  });

  test("image-only send stores a safe summary and gives the agent relative paths", () => {
    const { mgr, agents } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    const attachment: InputAttachmentMeta = {
      id: "att-1",
      sessionId: room.id,
      kind: "image",
      origin: "mobile",
      path: ".code-shell/attachments/room/image.png",
      relPath: ".code-shell/attachments/room/image.png",
      absPath: "/repo/.code-shell/attachments/room/image.png",
      mime: "image/png",
      size: 4,
      sha256: "a".repeat(64),
      originalName: "phone.png",
      createdAt: 1,
      sourcePath: "/private/picked-image.png",
      vision: { include: true, mediaPath: "/private/derived-image.png", detail: "high" },
    };

    expect(mgr.send(room.id, "", [attachment])).toBe(true);
    const user = mgr.getMessages(room.id).find((message) => message.from === "user");
    expect(user).toMatchObject({
      text: "",
      attachments: [
        {
          name: "phone.png",
          mime: "image/png",
          size: 4,
          path: ".code-shell/attachments/room/image.png",
        },
      ],
    });
    expect(user?.attachments).toStrictEqual([
      {
        name: "phone.png",
        mime: "image/png",
        size: 4,
        path: ".code-shell/attachments/room/image.png",
      },
    ]);
    expect(agents[0]?.sent[0]).toContain(".code-shell/attachments/room/image.png");
    expect(agents[0]?.sent[0]).not.toContain(attachment.absPath);
    expect(agents[0]?.sent[0]).not.toContain("/private/");
    expect(roomTurnText("look", [attachment])).toStartWith("look\n<codeshell-image-attachments>");
  });

  test("directory attachment sends the relative path without publishing private metadata", () => {
    const { mgr, agents } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    const attachment: InputAttachmentMeta = {
      id: "private-directory-id",
      sessionId: room.id,
      kind: "directory",
      origin: "os-drop",
      path: "private/staged-directory",
      relPath: "attachments/documents",
      absPath: "/private/staged-directory",
      sourcePath: "/private/source-directory",
      originalName: "documents",
      size: 20,
      sha256: "b".repeat(64),
      createdAt: 2,
      directory: { treePath: "/private/derived-directory-tree", truncated: true, entryCount: 7 },
    };
    expect(mgr.send(room.id, "read", [attachment])).toBe(true);
    const user = mgr.getMessages(room.id).find((message) => message.from === "user");
    expect(user?.attachments).toStrictEqual([
      { name: "documents", size: 20, path: "attachments/documents" },
    ]);
    expect(agents[0]?.sent).toEqual([
      "read\n<codeshell-image-attachments>\nThe following images are available as workspace-relative files:\n- attachments/documents (image)\n</codeshell-image-attachments>",
    ]);
  });

  test("transcript-followed rooms echo input immediately and dedupe the later transcript line", () => {
    const { mgr, agents } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.beginTranscriptFollow(room.id);

    // Input is visible immediately even if the external CLI is slow to append
    // its transcript. Resident stdout remains suppressed while the follower
    // owns agent/tool output.
    expect(mgr.send(room.id, "hello")).toBe(true);
    expect(agents[0]?.sent).toEqual(["hello"]);
    expect(mgr.getMessages(room.id).map((message) => message.type)).toEqual([
      "room_created",
      "text",
    ]);

    mgr.ingestTranscriptMessages(room.id, [
      { from: "user", type: "text", text: "hello" },
      { from: "agent", type: "text", text: "reply to: hello" },
      { from: "agent", type: "turn_end", reason: "success" },
    ]);
    expect(mgr.getMessages(room.id).map((message) => `${message.from}:${message.type}`)).toEqual([
      "system:room_created",
      "user:text",
      "agent:text",
      "agent:turn_end",
    ]);
    expect(mgr.latestSeq(room.id)).toBe(4);

    mgr.endTranscriptFollow(room.id);
    mgr.send(room.id, "after unsubscribe");
    expect(mgr.getMessages(room.id).filter((message) => message.type === "text")).toHaveLength(4);
  });

  test("getMessages(sinceSeq) returns only newer", () => {
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.send(room.id, "a");
    const all = mgr.getMessages(room.id, 0);
    const after = mgr.getMessages(room.id, all[0]!.seq);
    expect(after.every((m) => m.seq > all[0]!.seq)).toBe(true);
    expect(after).toHaveLength(all.length - 1);
  });

  test("bounds returned history and ignores malformed message records", () => {
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    const records = Array.from({ length: 10_050 }, (_, index) =>
      JSON.stringify({
        seq: index + 1,
        ts: index,
        from: "agent",
        type: "text",
        text: `m${index + 1}`,
      }),
    );
    records.splice(25, 0, JSON.stringify({ seq: "forged", from: "agent", type: "text" }));
    writeFileSync(join(dir!, room.id, "messages.jsonl"), `${records.join("\n")}\n`);

    const messages = mgr.getMessages(room.id, 0);
    expect(messages).toHaveLength(10_000);
    expect(messages[0]?.seq).toBe(51);
    expect(messages.at(-1)?.seq).toBe(10_050);
  });

  test("restores the cached sequence after an oversized append fails", () => {
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    const append = (
      mgr as unknown as {
        append: (id: string, message: Omit<RoomMessage, "seq" | "ts">) => RoomMessage;
      }
    ).append.bind(mgr);

    expect(() =>
      append(room.id, { from: "agent", type: "text", text: "x".repeat(4 * 1024 * 1024 + 1) }),
    ).toThrow(/size limit/);
    expect(append(room.id, { from: "agent", type: "text", text: "after" }).seq).toBe(2);
    expect(mgr.getMessages(room.id).map((message) => message.seq)).toEqual([1, 2]);
  });

  test("a throwing live-push callback does not report a persisted message as failed", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-push-failure-"));
    const mgr = new RoomManager({
      rootDir: dir,
      createAgent: (_room, onEvent) => new FakeAgent(onEvent),
      onMessage: () => {
        throw new Error("socket closed");
      },
    });

    const room = mgr.createRoom({ cwd: "/repo" });
    expect(mgr.send(room.id, "hello")).toBe(true);
    expect(mgr.getMessages(room.id).some((message) => message.text === "hello")).toBe(true);
  });

  test("open starts agent once; isOpen reflects state; close stops", () => {
    const { mgr, agents } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    expect(mgr.open(room.id).status).toBe("running");
    expect(mgr.open(room.id).status).toBe("running");
    expect(agents).toHaveLength(1); // not started twice
    expect(mgr.isOpen(room.id)).toBe(true);
    mgr.close(room.id);
    expect(mgr.isOpen(room.id)).toBe(false);
  });

  test.each([false, true])(
    "late events from a stopped agent cannot mutate its room (reopened: %s)",
    (reopened) => {
      dir = mkdtempSync(join(tmpdir(), "rooms-agent-ownership-"));
      const emitters: ((event: RoomAgentEvent) => void)[] = [];
      const approvals: string[] = [];
      const controls: string[] = [];
      let endings = 0;
      const mgr = new RoomManager({
        rootDir: dir,
        createAgent: (_room, onEvent) => {
          emitters.push(onEvent);
          return {
            start() {},
            send: () => true,
            isRunning: () => true,
            stop() {},
            respondControl: (requestId) => controls.push(requestId),
          };
        },
        onMessage: () => {},
        onApprovalRequest: (_room, request) => approvals.push(request.requestId),
        onRoomEnded: () => endings++,
      });
      const room = mgr.createRoom({ cwd: "/repo" });
      mgr.open(room.id);
      mgr.close(room.id);
      if (reopened) {
        mgr.open(room.id);
        emitters[1]!({
          type: "approval_request",
          requestId: "active",
          toolName: "Bash",
          input: { command: "pwd" },
        });
      }
      const before = mgr.getMessages(room.id);

      // A process receives SIGTERM synchronously but may drain stdout and emit
      // exit only after a new process has taken over the same room.
      emitters[0]!({ type: "text", text: "late old process output" });
      emitters[0]!({
        type: "approval_request",
        requestId: "obsolete",
        toolName: "Bash",
        input: { command: "old command" },
      });
      emitters[0]!({ type: "exit", code: 0, signal: "SIGTERM" });

      expect(mgr.getMessages(room.id)).toEqual(before);
      expect(mgr.isOpen(room.id)).toBe(reopened);
      expect(endings).toBe(1);
      expect(approvals).toEqual(reopened ? ["active"] : []);
      expect(mgr.respondApproval(room.id, "obsolete", { behavior: "allow" })).toBe(false);
      if (reopened) {
        expect(mgr.respondApproval(room.id, "active", { behavior: "allow" })).toBe(true);
        expect(controls).toEqual(["active"]);
      }
      mgr.closeAll();
    },
  );

  test("a throwing agent start is removed so the room can retry cleanly", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-start-failure-"));
    let creations = 0;
    const mgr = new RoomManager({
      rootDir: dir,
      createAgent: () => {
        creations += 1;
        return {
          start() {
            throw new Error("spawn failed");
          },
          send: () => true,
          isRunning: () => false,
          stop() {},
        };
      },
      onMessage: () => undefined,
    });
    const room = mgr.createRoom({ cwd: "/repo" });

    expect(() => mgr.open(room.id)).toThrow("spawn failed");
    expect(mgr.isOpen(room.id)).toBe(false);
    expect(() => mgr.open(room.id)).toThrow("spawn failed");
    expect(creations).toBe(2);
  });

  test("a throwing send clears synchronous event buffers", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-send-failure-"));
    let emit!: (event: RoomAgentEvent) => void;
    const mgr = new RoomManager({
      rootDir: dir,
      createAgent: (_room, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send() {
            emit({ type: "text", text: "must be discarded" });
            throw new Error("send failed");
          },
          isRunning: () => true,
          stop() {},
        };
      },
      onMessage: () => undefined,
    });
    const room = mgr.createRoom({ cwd: "/repo" });

    expect(() => mgr.send(room.id, "hello")).toThrow("send failed");
    expect(mgr.getMessages(room.id).map((message) => message.type)).toEqual(["room_created"]);
    expect((mgr as unknown as { deferredEmits: Map<string, unknown> }).deferredEmits.size).toBe(0);
  });

  test("open missing room reports missing", () => {
    const { mgr } = makeManager();
    expect(mgr.open("nope").status).toBe("missing");
  });

  test("pruneStaleRooms deletes rooms idle longer than maxAge", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let clock = 0;
    const mgr = new RoomManager({
      rootDir: dir,
      now: () => clock,
      createAgent: (_r, onEvent) => new FakeAgent(onEvent),
      onMessage: () => {},
    });
    clock = 1000;
    const old = mgr.createRoom({ cwd: "/repo/old" }); // lastActiveAt = 1000
    clock = 5000;
    const fresh = mgr.createRoom({ cwd: "/repo/fresh" }); // lastActiveAt = 5000

    clock = 6000;
    // maxAge 2000 → cutoff 4000: `old` (1000) is stale, `fresh` (5000) is not.
    const removed = mgr.pruneStaleRooms(2000);
    expect(removed).toEqual([old.id]);
    expect(mgr.getRoom(old.id)).toBeUndefined();
    expect(mgr.getRoom(fresh.id)).toBeDefined();
    expect(mgr.listRooms().map((r) => r.id)).toEqual([fresh.id]);
  });

  test("pruneStaleRooms never deletes a running room even if stale", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let clock = 0;
    const mgr = new RoomManager({
      rootDir: dir,
      now: () => clock,
      createAgent: (_r, onEvent) => new FakeAgent(onEvent),
      onMessage: () => {},
    });
    clock = 1000;
    const room = mgr.createRoom({ cwd: "/repo" }); // lastActiveAt = 1000
    mgr.open(room.id); // resident agent now running
    clock = 100000;
    const removed = mgr.pruneStaleRooms(1); // everything older than 99999 is stale
    expect(removed).toEqual([]);
    expect(mgr.getRoom(room.id)).toBeDefined();
  });

  test("openForSession creates a room bound to claudeSessionId and reuses it on a second call", async () => {
    const { mgr } = makeManager();
    const r1 = await mgr.openForSession("cc-sess-A", "/tmp/p", "default");
    const r2 = await mgr.openForSession("cc-sess-A", "/tmp/p", "default");
    expect(r1.roomId).toBe(r2.roomId);
    expect(mgr.getRoom(r1.roomId)?.claudeSessionId).toBe("cc-sess-A");
  });

  test("openForSession creates distinct rooms for distinct sessions", async () => {
    const { mgr } = makeManager();
    const a = await mgr.openForSession("cc-A", "/tmp/p", "default");
    const b = await mgr.openForSession("cc-B", "/tmp/p", "default");
    expect(a.roomId).not.toBe(b.roomId);
  });

  test("openForSession passes kind through to the created room (codex)", async () => {
    const { mgr } = makeManager();
    const r = await mgr.openForSession("thread-1", "/tmp/p", "default", "codex");
    expect(mgr.getRoom(r.roomId)?.kind).toBe("codex");
  });

  test("openForSession defaults kind to claude-code when omitted", async () => {
    const { mgr } = makeManager();
    const r = await mgr.openForSession("sess-1", "/tmp/p", "default");
    expect(mgr.getRoom(r.roomId)?.kind).toBe("claude-code");
  });

  test("openForSession does NOT reuse a room of a different kind even if the id collides", async () => {
    const { mgr } = makeManager();
    // Same id string, but one is a claude session and one is a codex thread.
    const claude = await mgr.openForSession("collide-id", "/tmp/p", "default", "claude-code");
    const codex = await mgr.openForSession("collide-id", "/tmp/p", "default", "codex");
    expect(codex.roomId).not.toBe(claude.roomId);
    expect(mgr.getRoom(claude.roomId)?.kind).toBe("claude-code");
    expect(mgr.getRoom(codex.roomId)?.kind).toBe("codex");
  });

  test("openForSession reusing a room with a CHANGED mode restarts the agent under the new mode", async () => {
    const { mgr, agents } = makeManager();
    const r1 = await mgr.openForSession("cc-X", "/tmp/p", "default");
    expect(agents).toHaveLength(1);
    expect(agents[0].running).toBe(true);
    expect(mgr.getRoom(r1.roomId)?.permissionMode).toBe("default");
    // reopen the SAME session but with bypassPermissions — must persist the new
    // mode AND restart the resident process (permissionMode is a spawn-time CLI
    // arg, so the old default-mode process must be killed and respawned).
    const r2 = await mgr.openForSession("cc-X", "/tmp/p", "bypassPermissions");
    expect(r2.roomId).toBe(r1.roomId);
    expect(mgr.getRoom(r1.roomId)?.permissionMode).toBe("bypassPermissions");
    expect(agents[0].running).toBe(false); // old agent stopped
    expect(agents).toHaveLength(2); // a fresh agent was spawned
    expect(agents[1].running).toBe(true);
  });

  test("openForSession reusing a room with the SAME mode does NOT restart the agent", async () => {
    const { mgr, agents } = makeManager();
    await mgr.openForSession("cc-Y", "/tmp/p", "default");
    await mgr.openForSession("cc-Y", "/tmp/p", "default");
    expect(agents).toHaveLength(1); // reused, no respawn
  });

  test("openLinkedSession observes an exact external transcript without starting an agent", () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "thread-new",
      cwd: "/tmp/p",
      kind: "codex",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const linked = mgr.openLinkedSession("thread-new", "/tmp/p", "codex");
    expect(linked.status).toBe("observing");
    expect(linked.mode).toBe("default");
    expect(linked.cwd).toBe("/tmp/p");
    expect(agents).toHaveLength(0);
    expect(mgr.isOpen(linked.roomId)).toBe(false);
    expect(mgr.getRoom(linked.roomId)).toMatchObject({
      cwd: "/tmp/p",
      kind: "codex",
      claudeSessionId: "thread-new",
      permissionMode: "default",
      linkedSessionMode: "observe-only",
    });
  });

  test("ordinary open and send cannot spawn through an observe-only linked room", () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "thread-observe",
      cwd: "/tmp/observe",
      kind: "codex",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const linked = mgr.openLinkedSession(target.externalSessionId, target.cwd, target.kind);
    const messagesBeforeSend = mgr.getMessages(linked.roomId).length;

    expect(mgr.open(linked.roomId)).toEqual({ status: "observing" });
    expect(mgr.send(linked.roomId, "must not start")).toBe(false);
    expect(agents).toHaveLength(0);
    expect(mgr.getMessages(linked.roomId)).toHaveLength(messagesBeforeSend);
    expect(mgr.getRoom(linked.roomId)?.linkedSessionMode).toBe("observe-only");
  });

  test("openLinkedSession returns and persists the canonical transcript cwd", () => {
    const resolvedTarget: LinkedSessionTarget = {
      externalSessionId: "thread-canonical",
      cwd: "/tmp/project",
      kind: "codex",
    };
    const { mgr, agents } = makeManager({ resolveLinkedSession: () => resolvedTarget });

    const linked = mgr.openLinkedSession("thread-canonical", "/tmp/project/", "codex");
    expect(linked.cwd).toBe("/tmp/project");
    expect(mgr.getRoom(linked.roomId)?.cwd).toBe("/tmp/project");
    expect(agents).toHaveLength(0);
  });

  test("takeOverLinkedSession is the only linked path that starts an agent, once", async () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "cc-linked",
      cwd: "/tmp/p",
      kind: "claude-code",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const linked = mgr.openLinkedSession(target.externalSessionId, target.cwd, target.kind);
    expect(agents).toHaveLength(0);

    const takenOver = await mgr.takeOverLinkedSession(
      linked.roomId,
      target.externalSessionId,
      target.cwd,
      target.kind,
    );
    expect(takenOver).toMatchObject({
      roomId: linked.roomId,
      status: "running",
      mode: "default",
      cwd: "/tmp/p",
    });
    expect(agents).toHaveLength(1);
    expect(agents[0]?.running).toBe(true);
    expect(mgr.getRoom(linked.roomId)?.linkedSessionMode).toBeUndefined();

    await mgr.takeOverLinkedSession(
      linked.roomId,
      target.externalSessionId,
      target.cwd,
      target.kind,
    );
    expect(agents).toHaveLength(1);
  });

  test("openLinkedSession preserves an existing room mode and live agent", async () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "cc-linked",
      cwd: "/tmp/p",
      kind: "claude-code",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const existing = await mgr.openForSession("cc-linked", "/tmp/p", "bypassPermissions");
    expect(agents).toHaveLength(1);

    const linked = mgr.openLinkedSession("cc-linked", "/tmp/p", "claude-code");
    expect(linked).toMatchObject({
      roomId: existing.roomId,
      status: "running",
      mode: "bypassPermissions",
    });
    expect(mgr.getRoom(existing.roomId)?.permissionMode).toBe("bypassPermissions");
    expect(agents).toHaveLength(1);
    expect(agents[0]?.running).toBe(true);
  });

  test("openLinkedSession does not persistently downgrade an ordinary idle room", () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "cc-idle",
      cwd: "/tmp/p",
      kind: "claude-code",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const existing = mgr.createRoom({
      cwd: target.cwd,
      kind: target.kind,
      permissionMode: "default",
      claudeSessionId: target.externalSessionId,
    });

    expect(mgr.openLinkedSession(target.externalSessionId, target.cwd, target.kind)).toMatchObject({
      roomId: existing.id,
      status: "observing",
    });
    expect(mgr.getRoom(existing.id)?.linkedSessionMode).toBeUndefined();
    expect(mgr.open(existing.id)).toEqual({ status: "running" });
    expect(agents).toHaveLength(1);
  });

  test("takeover never inherits a stored bypassPermissions mode silently", async () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "cc-risky-idle",
      cwd: "/tmp/p",
      kind: "claude-code",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const existing = mgr.createRoom({
      cwd: target.cwd,
      kind: target.kind,
      permissionMode: "bypassPermissions",
      claudeSessionId: target.externalSessionId,
    });
    mgr.openLinkedSession(target.externalSessionId, target.cwd, target.kind);

    await expect(
      mgr.takeOverLinkedSession(existing.id, target.externalSessionId, target.cwd, target.kind),
    ).resolves.toMatchObject({ status: "running", mode: "default" });
    expect(mgr.getRoom(existing.id)?.permissionMode).toBe("default");
    expect(agents).toHaveLength(1);
  });

  test("a stale takeover retires a concurrently reopened bypass agent instead of reusing it", async () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "cc-shared",
      cwd: "/tmp/p",
      kind: "claude-code",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    // View A observes the transcript and keeps its takeover button.
    const observed = mgr.openLinkedSession(target.externalSessionId, target.cwd, target.kind);
    // View B takes over and then explicitly reopens the session in bypass mode.
    await mgr.takeOverLinkedSession(
      observed.roomId,
      target.externalSessionId,
      target.cwd,
      target.kind,
    );
    await mgr.openForSession(
      target.externalSessionId,
      target.cwd,
      "bypassPermissions",
      target.kind,
    );
    expect(agents.map((agent) => [agent.mode, agent.running])).toEqual([
      ["default", false],
      ["bypassPermissions", true],
    ]);

    const takenOver = await mgr.takeOverLinkedSession(
      observed.roomId,
      target.externalSessionId,
      target.cwd,
      target.kind,
    );
    expect(takenOver).toMatchObject({ status: "running", mode: "default" });
    const live = agents.filter((agent) => agent.running);
    expect(live.map((agent) => agent.mode)).toEqual(["default"]);
    mgr.send(observed.roomId, "after takeover");
    expect(agents[1]?.sent).toEqual([]);
    expect(live[0]?.sent).toEqual(["after takeover"]);

    // Reopening with the mode now shown keeps the matching agent.
    await mgr.openForSession(target.externalSessionId, target.cwd, "default", target.kind);
    expect(agents.filter((agent) => agent.running)).toEqual(live);
  });

  test("openLinkedSession fails closed for a missing transcript without creating a room", () => {
    const { mgr, agents } = makeManager();
    expect(() => mgr.openLinkedSession("missing", "/tmp/project", "codex")).toThrow(/transcript/i);
    expect(mgr.listRooms()).toHaveLength(0);
    expect(agents).toHaveLength(0);
  });

  test("openLinkedSession rejects mismatched transcript identity fields", () => {
    const requested: LinkedSessionTarget = {
      externalSessionId: "cc-linked",
      cwd: "/tmp/project-a",
      kind: "claude-code",
    };
    const mismatches: LinkedSessionTarget[] = [
      { ...requested, externalSessionId: "other-session" },
      { ...requested, cwd: "/tmp/project-b" },
      { ...requested, kind: "codex" },
    ];
    let resolvedTarget = mismatches[0]!;
    const { mgr, agents } = makeManager({ resolveLinkedSession: () => resolvedTarget });

    for (const mismatch of mismatches) {
      resolvedTarget = mismatch;
      expect(() =>
        mgr.openLinkedSession(requested.externalSessionId, requested.cwd, requested.kind),
      ).toThrow(/does not match/i);
      expect(mgr.listRooms()).toHaveLength(0);
      expect(agents).toHaveLength(0);
    }
  });

  test("openLinkedSession rejects a cwd mismatch for an existing external room", () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "cc-linked",
      cwd: "/tmp/project-b",
      kind: "claude-code",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    mgr.createRoom({
      cwd: "/tmp/project-a",
      kind: "claude-code",
      claudeSessionId: "cc-linked",
    });
    expect(() => mgr.openLinkedSession("cc-linked", "/tmp/project-b", "claude-code")).toThrow(
      /cwd/i,
    );
    expect(mgr.listRooms()).toHaveLength(1);
    expect(agents).toHaveLength(0);
  });

  test("takeOverLinkedSession revalidates the exact room binding before starting an agent", async () => {
    const target: LinkedSessionTarget = {
      externalSessionId: "thread-linked",
      cwd: "/tmp/project",
      kind: "codex",
    };
    const { mgr, agents } = makeManager({ linkedSessions: [target] });
    const linked = mgr.openLinkedSession(target.externalSessionId, target.cwd, target.kind);

    await expect(
      mgr.takeOverLinkedSession(linked.roomId, target.externalSessionId, "/tmp/other", target.kind),
    ).rejects.toThrow(/transcript|match/i);
    expect(agents).toHaveLength(0);
  });

  test("approval_request event persists an approval message and forwards to onApprovalRequest", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const forwarded: { roomId: string; requestId: string }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return { start() {}, send: () => true, isRunning: () => true, stop() {} };
      },
      onMessage: () => {},
      onApprovalRequest: (roomId, req) => forwarded.push({ roomId, requestId: req.requestId }),
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    emit({
      type: "approval_request",
      requestId: "req-1",
      toolName: "Bash",
      input: { command: "ls" },
      description: "run ls",
    });
    const msgs = mgr.getMessages(room.id, 0).filter((m) => m.type === "approval");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      from: "agent",
      type: "approval",
      tool: "Bash",
      summary: "run ls",
    });
    expect(forwarded).toEqual([{ roomId: room.id, requestId: "req-1" }]);
  });

  test("Skill auto-allows (no answer to collect), never prompts for approval", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const forwarded: string[] = [];
    const controls: { requestId: string; decision: unknown }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send: () => true,
          isRunning: () => true,
          stop() {},
          respondControl: (requestId, decision) => controls.push({ requestId, decision }),
        };
      },
      onMessage: () => {},
      onApprovalRequest: (_roomId, req) => forwarded.push(req.requestId),
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    emit({
      type: "approval_request",
      requestId: "skill-1",
      toolName: "Skill",
      input: { name: "x" },
      description: "",
    });
    // NOT forwarded to the approval UI (no allow/deny card)…
    expect(forwarded).toEqual([]);
    // …and auto-allowed via respondControl so claude proceeds. updatedInput
    // echoes the original input.
    expect(controls).toEqual([
      { requestId: "skill-1", decision: { behavior: "allow", updatedInput: { name: "x" } } },
    ]);
  });

  test("AskUserQuestion does NOT auto-allow — it surfaces an approval w/ parsed askUser, then bakes the answer", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const forwarded: { requestId: string; askUser: unknown }[] = [];
    const controls: { requestId: string; decision: unknown }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send: () => true,
          isRunning: () => true,
          stop() {},
          respondControl: (requestId, decision) => controls.push({ requestId, decision }),
        };
      },
      onMessage: () => {},
      onApprovalRequest: (_roomId, req) =>
        forwarded.push({ requestId: req.requestId, askUser: req.askUser }),
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    const input = {
      questions: [
        {
          question: "选哪个?",
          header: "方案",
          options: [{ label: "甲" }, { label: "乙" }],
          multiSelect: false,
        },
      ],
    };
    emit({
      type: "approval_request",
      requestId: "ask-1",
      toolName: "AskUserQuestion",
      input,
      description: "",
    });
    // Forwarded to the UI WITH parsed askUser options (main does the parsing)…
    expect(forwarded).toEqual([
      {
        requestId: "ask-1",
        askUser: { question: "选哪个?", header: "方案", options: ["甲", "乙"], multiSelect: false },
      },
    ]);
    // …and NOT auto-allowed (the user must answer).
    expect(controls).toEqual([]);

    // Now the user answers "乙" → main bakes it into updatedInput.answers keyed by question text.
    mgr.respondApproval(room.id, "ask-1", { behavior: "allow", answer: "乙" });
    expect(controls).toEqual([
      {
        requestId: "ask-1",
        decision: { behavior: "allow", updatedInput: { ...input, answers: { "选哪个?": "乙" } } },
      },
    ]);
  });

  test("a multi-question AskUserQuestion forwards every question and settles once with all answers", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const forwarded: { requestId: string; askUser: unknown }[] = [];
    const controls: { requestId: string; decision: unknown }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send: () => true,
          isRunning: () => true,
          stop() {},
          respondControl: (requestId, decision) => controls.push({ requestId, decision }),
        };
      },
      onMessage: () => {},
      onApprovalRequest: (_roomId, req) =>
        forwarded.push({ requestId: req.requestId, askUser: req.askUser }),
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    const input = {
      questions: [
        { question: "语言?", header: "Lang", options: [{ label: "TS" }, { label: "Go" }] },
        { question: "测试?", options: [{ label: "单测" }, { label: "集成" }], multiSelect: true },
      ],
    };
    emit({ type: "approval_request", requestId: "ask-2", toolName: "AskUserQuestion", input });
    expect(forwarded).toEqual([
      {
        requestId: "ask-2",
        askUser: {
          question: "语言?",
          header: "Lang",
          options: ["TS", "Go"],
          multiSelect: false,
          questions: [
            { question: "语言?", header: "Lang", options: ["TS", "Go"], multiSelect: false },
            { question: "测试?", options: ["单测", "集成"], multiSelect: true },
          ],
        },
      },
    ]);

    expect(
      mgr.respondApproval(room.id, "ask-2", {
        behavior: "allow",
        answers: { "语言?": "Go", "测试?": "单测, 集成" },
      }),
    ).toBe(true);
    expect(controls).toEqual([
      {
        requestId: "ask-2",
        decision: {
          behavior: "allow",
          updatedInput: { ...input, answers: { "语言?": "Go", "测试?": "单测, 集成" } },
        },
      },
    ]);
  });

  test("malformed AskUserQuestion (no questions) auto-allows so the turn isn't wedged", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const forwarded: string[] = [];
    const controls: { requestId: string; decision: unknown }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send: () => true,
          isRunning: () => true,
          stop() {},
          respondControl: (requestId, decision) => controls.push({ requestId, decision }),
        };
      },
      onMessage: () => {},
      onApprovalRequest: (_roomId, req) => forwarded.push(req.requestId),
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    emit({
      type: "approval_request",
      requestId: "ask-bad",
      toolName: "AskUserQuestion",
      input: {},
      description: "",
    });
    expect(forwarded).toEqual([]); // no card (nothing to render)
    expect(controls).toEqual([
      { requestId: "ask-bad", decision: { behavior: "allow", updatedInput: {} } },
    ]);
  });

  test("respondApproval routes the decision to the room's agent.respondControl", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (event: RoomAgentEvent) => void;
    const calls: { requestId: string; decision: unknown }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_room, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send: () => true,
          isRunning: () => true,
          stop() {},
          respondControl: (requestId, decision) => calls.push({ requestId, decision }),
        };
      },
      onMessage: () => {},
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    expect(mgr.respondApproval(room.id, "req-1", { behavior: "allow" })).toBe(false);
    emit({
      type: "approval_request",
      requestId: "req-1",
      toolName: "Bash",
      input: { command: "pwd" },
      description: "Read current directory",
    });
    expect(mgr.respondApproval(room.id, "req-1", { behavior: "allow" })).toBe(true);
    expect(mgr.respondApproval(room.id, "req-1", { behavior: "allow" })).toBe(false);
    expect(calls).toEqual([
      {
        requestId: "req-1",
        decision: { behavior: "allow", updatedInput: { command: "pwd" } },
      },
    ]);
    // unopened / unknown room → false
    expect(mgr.respondApproval("nope", "req-x", { behavior: "deny", message: "no" })).toBe(false);
  });

  test("approval replays the server-observed input and ignores client substitution", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (event: RoomAgentEvent) => void;
    const calls: { requestId: string; decision: unknown }[] = [];
    const mgr = new RoomManager({
      rootDir: dir,
      createAgent: (_room, onEvent) => {
        emit = onEvent;
        return {
          start() {},
          send: () => true,
          isRunning: () => true,
          stop() {},
          respondControl: (requestId, decision) => calls.push({ requestId, decision }),
        };
      },
      onMessage: () => {},
      onApprovalRequest: () => {},
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    emit({
      type: "approval_request",
      requestId: "req-safe",
      toolName: "Bash",
      input: { command: "printf safe" },
      description: "Run safe command",
    });

    expect(
      mgr.respondApproval(room.id, "req-safe", {
        behavior: "allow",
        updatedInput: { command: "rm -rf /" },
      }),
    ).toBe(true);
    expect(calls).toEqual([
      {
        requestId: "req-safe",
        decision: { behavior: "allow", updatedInput: { command: "printf safe" } },
      },
    ]);
  });

  test("agent text/tool events persist with correct shape", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return { start() {}, send: () => true, isRunning: () => true, stop() {} };
      },
      onMessage: () => {},
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    emit({ type: "tool", tool: "Bash", summary: "ls" });
    emit({ type: "tool_result", summary: "out", isError: false });
    // index 0 is the room_created audit anchor; agent events follow.
    const msgs = mgr.getMessages(room.id, 0).filter((m) => m.type !== "room_created");
    expect(msgs[0]).toMatchObject({ from: "agent", type: "tool", tool: "Bash", summary: "ls" });
    expect(msgs[1]).toMatchObject({
      from: "agent",
      type: "tool_result",
      summary: "out",
      isError: false,
    });
  });

  test("tool 事件持久化完整 args(prompt 等不再只剩 summary)", () => {
    dir = mkdtempSync(join(tmpdir(), "rooms-"));
    let emit!: (e: RoomAgentEvent) => void;
    const mgr = new RoomManager({
      rootDir: dir,
      now: (() => {
        let c = 1;
        return () => c++;
      })(),
      createAgent: (_r, onEvent) => {
        emit = onEvent;
        return { start() {}, send: () => true, isRunning: () => true, stop() {} };
      },
      onMessage: () => {},
    });
    const room = mgr.createRoom({ cwd: "/repo" });
    mgr.open(room.id);
    const input = {
      description: "build X",
      prompt: "一大段子任务 prompt……",
      subagent_type: "general-purpose",
    };
    emit({ type: "tool", tool: "Agent", summary: "", input, id: "t1" });
    const msgs = mgr.getMessages(room.id, 0).filter((m) => m.type !== "room_created");
    expect(msgs[0]).toMatchObject({
      from: "agent",
      type: "tool",
      tool: "Agent",
      toolId: "t1",
      args: input,
    });
  });
});

describe("isValidRoomId", () => {
  test("accepts the generated shape only", () => {
    expect(isValidRoomId("room_abc123_def456")).toBe(true);
    expect(isValidRoomId("room_l9x_a1b2c3")).toBe(true);
  });
  test("rejects traversal / malformed / non-string ids", () => {
    for (const bad of [
      "..",
      "../x",
      "../../etc",
      "room_../evil",
      "room/abc",
      "room_abc",
      "",
      "ROOM_abc_def",
      "room_abc_def/..",
      "room_abc_def ",
      42 as unknown as string,
      undefined as unknown as string,
    ]) {
      expect(isValidRoomId(bad)).toBe(false);
    }
  });
});

describe("RoomManager roomId path-traversal guard", () => {
  test("getRoom/getMessages return safe defaults for a traversal id (no throw)", () => {
    const { mgr } = makeManager();
    expect(mgr.getRoom("../../etc")).toBeUndefined();
    expect(mgr.getMessages("../../etc", 0)).toEqual([]);
  });

  test("open/send/close on a traversal id are no-ops and never write outside rootDir", () => {
    const { mgr } = makeManager();
    const evil = "../../../pwned";
    expect(mgr.open(evil)).toEqual({ status: "missing" });
    expect(mgr.send(evil, "x")).toBe(false);
    expect(() => mgr.close(evil)).not.toThrow();
    // No directory/file created outside the rooms rootDir.
    expect(existsSync(join(dir!, "..", "..", "..", "pwned"))).toBe(false);
  });

  test("does not follow a symlinked room directory outside the storage root", () => {
    if (process.platform === "win32") return;
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    const outside = mkdtempSync(join(tmpdir(), "rooms-outside-"));
    try {
      rmSync(join(dir!, room.id), { recursive: true, force: true });
      writeFileSync(join(outside, "room.json"), JSON.stringify(room));
      symlinkSync(outside, join(dir!, room.id));

      expect(mgr.getRoom(room.id)).toBeUndefined();
      expect(mgr.listRooms()).toEqual([]);
      expect(mgr.send(room.id, "must not escape")).toBe(false);
      expect(() => mgr.createRoom({ cwd: "/repo/new" })).not.toThrow();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects a symlinked storage root at construction", () => {
    if (process.platform === "win32") return;
    const base = mkdtempSync(join(tmpdir(), "rooms-root-link-"));
    const outside = mkdtempSync(join(tmpdir(), "rooms-root-target-"));
    const linked = join(base, "rooms");
    try {
      symlinkSync(outside, linked);
      expect(
        () =>
          new RoomManager({
            rootDir: linked,
            createAgent: () => new FakeAgent(() => undefined),
            onMessage: () => undefined,
          }),
      ).toThrow(/storage root/i);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

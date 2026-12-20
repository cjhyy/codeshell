import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionV2Directory } from "./session-v2-directory.js";

test("a mobile first input stays out of the catalog until its original reservation is accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-mobile-first-"));
  const sessions = join(dir, "sessions");
  let directory = new SessionV2Directory(join(dir, "v2"), sessions);
  const projectId = "project-a";
  const sessionId = "mobile-fresh-fixture";
  const rootId = "root-a";
  const root = { rootId, identity: "mount-a" };
  const principal = "mobile:device-a";
  const key = { hostId: directory.hostId, projectId, sessionId, operationId: "op", inputId: "input" };
  const read = (owner = principal) =>
    directory.inputReservation(key, [rootId], owner, "digest", false, undefined, [root]);
  const submit = (useKey = key) =>
    directory.inputReservation(useKey, [rootId], principal, "digest", true, root, [root]);
  try {
    expect(read()).toBeNull();
    expect(directory.inputReservation(key, [rootId], principal, "digest", false, root, [root]))
      .toEqual({ kind: "missing" });
    const reserved = submit();
    expect(reserved?.kind).toBe("reserved");
    if (reserved?.kind !== "reserved") throw new Error("Expected a durable reservation");
    const initial = { permission: "acceptEdits", model: "native-connection", effort: "medium" };
    expect(directory.stageDraftSettings(sessionId, "wrong-token", initial)).toBe(false);
    expect(directory.stageDraftSettings(sessionId, reserved.token, initial)).toBe(true);
    expect(directory.registeredProject(sessionId)).toBeUndefined();
    expect(read("mobile:device-b")).toBeNull();
    expect(
      directory.inputReservation(key, [rootId], principal, "digest", false, undefined, [
        { ...root, identity: "remounted-root" },
      ]),
    ).toBeNull();
    expect(submit({ ...key, operationId: "another-op", inputId: "another-input" })).toEqual({
      kind: "conflict",
    });
    directory.close();
    directory = new SessionV2Directory(join(dir, "v2"), sessions);
    expect(read()).toEqual({
      kind: "existing", token: reserved.token, turnId: null, rejection: null,
    });
    expect(directory.rememberInput(key, "wrong-token", "wrong-turn")).toBeNull();

    const manager = new SessionManager(sessions);
    const session = manager.create(dir, "fixture", "openai", sessionId);
    manager.saveStateOrUpdateFields(session.state, {
      project: { projectId, mainRootId: rootId },
    });
    expect(directory.register({ sessionId, projectId, createdAt: session.state.startedAt })).toBe(false);
    expect(directory.rememberInput(key, reserved.token, "real-turn")).toBe("real-turn");
    expect(directory.registeredProject(sessionId)).toBe(projectId);
    expect(directory.sessionRecord(key, [rootId])).toMatchObject({
      source: { origin: "mobile", runtime: "native" }, directoryVersion: 1, settings: initial,
    });
    expect(read()).toEqual({
      kind: "existing", token: reserved.token, turnId: "real-turn", rejection: null,
    });
    expect(directory.stageDraftSettings(sessionId, reserved.token, {})).toBe(false);
    expect(read("mobile:device-b")).toEqual({ kind: "conflict" });
    expect(submit({ ...key, operationId: "later-op", inputId: "later-input" })?.kind).toBe("reserved");
  } finally {
    directory.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hub first input needs one complete user row from the original reservation and mount", () => {
  const cwd = mkdtempSync(join(tmpdir(), "codeshell-hub-first-"));
  const sessions = join(cwd, "sessions");
  const directory = new SessionV2Directory(join(cwd, "v2"), sessions);
  const key = {
    hostId: directory.hostId, projectId: "project", sessionId: "new-chat",
    operationId: "original-op", inputId: "original-input",
  };
  const root = { cwd, rootId: "root", identity: "mount" };
  const owner = "hub:synthetic-user";
  const recover = () => directory.recoverHubInput(key, root, owner);
  try {
    const reservation = directory.inputReservation(
      key, [root.rootId], owner, "synthetic-digest", true, root, [root], { allowFresh: true },
    );
    if (reservation?.kind !== "reserved") throw new Error("Expected first input reservation");
    expect(recover()).toBe("pending");
    const manager = new SessionManager(sessions);
    const chat = manager.create(cwd, "fixture", "openai", key.sessionId);
    manager.saveStateOrUpdateFields(chat.state, {
      project: { projectId: key.projectId, mainRootId: root.rootId },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(sessions, key.sessionId, "transcript.jsonl");
    const record = (fields?: object, id = "verified-turn") => JSON.stringify({
      id, type: "message",
      data: {
        role: "user", content: "identical body", clientMessageId: key.inputId,
        sessionInputToken: reservation.token, ...fields,
      },
    });
    for (const contents of [
      record(),
      record({ sessionInputToken: "wrong-token" }) + "\n",
      record({ clientMessageId: "different-input" }) + "\n",
      record({ injected: true }) + "\n",
      record() + "\n" + record({}, "duplicate-turn") + "\n",
    ]) {
      writeFileSync(transcript, contents);
      expect(recover()).toBe("pending");
      expect(directory.registeredProject(key.sessionId)).toBeUndefined();
    }
    writeFileSync(transcript, record() + "\n");
    expect(directory.recoverHubInput(key, root, "hub:another-user")).toBe("denied");
    expect(directory.recoverHubInput(key, { ...root, identity: "remounted" }, owner)).toBe("denied");
    expect(directory.recoverHubInput({ ...key, projectId: "other-project" }, root, owner)).toBe("denied");
    expect(directory.registeredProject(key.sessionId)).toBeUndefined();
    expect(recover()).toBe("registered");
    expect(directory.inputReservation(
      key, [root.rootId], owner, "synthetic-digest", false, undefined, [root], { allowFresh: false },
    )).toMatchObject({ kind: "existing", turnId: "verified-turn" });
    expect(directory.registeredProject(key.sessionId)).toBe(key.projectId);
    expect(directory.sessionRecord(key, [root.rootId])).toMatchObject({
      source: { origin: "hub", runtime: "native" }, directoryVersion: 1,
    });
  } finally {
    directory.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

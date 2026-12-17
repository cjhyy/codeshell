import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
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
    expect(directory.list({ hostId: key.hostId, projectId })?.sessions).toEqual([]);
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
    expect(directory.list({ hostId: key.hostId, projectId })?.sessions).toHaveLength(1);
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
    expect(directory.list(key)?.sessions).toHaveLength(1);
    expect(directory.sessionRecord(key, [root.rootId])).toMatchObject({
      source: { origin: "hub", runtime: "native" }, directoryVersion: 1,
    });
  } finally {
    directory.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Hub no-journal recovery exposes only receipt-backed input from the authorized transcript", () => {
  const cwd = mkdtempSync(join(tmpdir(), "codeshell-hub-recovery-"));
  const sessions = join(cwd, "sessions");
  const directory = new SessionV2Directory(join(cwd, "v2"), sessions);
  const scope = { hostId: directory.hostId, projectId: "project", sessionId: "quiet-recovery" };
  const rootId = "workspace-root";
  const owner = "hub:synthetic";
  const history = (principal = owner) => {
    const page = directory.workbenchOutputPage({ ...scope, history: {} }, [rootId], cwd, principal);
    expect(page?.projection.journal).toEqual({ status: "unavailable" });
    expect(page?.projection.items).toEqual([]);
    expect(page?.page.next).toBeUndefined();
    return page && "inputRecovery" in page ? page.inputRecovery : undefined;
  };
  try {
    const manager = new SessionManager(sessions);
    const chat = manager.create(cwd, "fixture", "openai", scope.sessionId);
    manager.saveStateOrUpdateFields(chat.state, {
      project: { projectId: scope.projectId, mainRootId: rootId },
    });
    expect(directory.register({ ...scope, createdAt: chat.state.startedAt })).toBe(true);
    expect(history()).toEqual({ kind: "empty" });

    const denied = { ...scope, inputId: "rejected", operationId: "reject-op" };
    const reservation = (key: typeof denied) =>
      directory.inputReservation(key, [rootId], owner, "digest", true);
    const reject = reservation(denied);
    if (reject?.kind !== "reserved") throw new Error("Expected rejection fixture reservation");
    expect(history()).toEqual({ kind: "pending" });
    directory.rejectInput(denied, reject.token, "synthetic rejection");
    expect(history()).toEqual({ kind: "rejected" });

    const key = { ...scope, inputId: "matched", operationId: "accept-op" };
    const accepted = reservation(key);
    if (accepted?.kind !== "reserved") throw new Error("Expected accepted fixture reservation");
    const turnId = "original-turn";
    const sha256 = "a".repeat(64);
    const transcript = join(sessions, scope.sessionId, "transcript.jsonl");
    const data = {
      role: "user", displayText: "visible original", content: "same wording", clientMessageId: key.inputId,
      sessionInputToken: accepted.token,
      historyAttachments: { text: "visible original", files: [{
        attachmentId: `att_${sha256.slice(0, 16)}_${"b".repeat(36)}`,
        leaf: `${sha256.slice(0, 16)}-sample.png`, name: "sample.png", mime: "image/png", size: 68, sha256,
      }] },
    };
    const line = (override: object = {}, id = turnId) =>
      JSON.stringify({ id, type: "message", data: { ...data, ...override } }) + "\n";
    writeFileSync(transcript, line());
    expect(directory.confirmInputFromTranscript(key, accepted.token, cwd)).toBe(turnId);
    const recovered = history();
    expect(recovered).toMatchObject({ kind: "inputs", items: [{
      turnId, inputId: key.inputId, text: "visible original", attachments: [{
        name: "sample.png", mime: "image/png", size: 68,
        path: `.code-shell/attachments/${scope.sessionId}/${sha256.slice(0, 16)}-sample.png`,
      }],
    }] });
    expect(JSON.stringify(recovered)).not.toContain(accepted.token);
    expect(history("hub:other-principal")).toEqual({ kind: "unavailable" });
    expect(directory.workbenchOutputPage(scope, ["other-root"], cwd, owner)).toBeNull();
    expect(directory.workbenchOutputPage({ ...scope, hostId: "other-host" }, [rootId], cwd, owner)).toBeNull();
    expect(directory.workbenchOutputPage({ ...scope, projectId: "other-project" }, [rootId], cwd, owner)).toBeNull();
    for (const content of [
      line({ clientMessageId: "rejected", sessionInputToken: reject.token }),
      line({ sessionInputToken: "wrong-token" }),
      line({}, "other-turn"),
      line({ injected: true }),
      line() + line(),
      line().trimEnd(),
    ]) {
      writeFileSync(transcript, content);
      expect(history()).toEqual({ kind: "unavailable" });
    }
  } finally {
    directory.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Hub returns a bounded authorized transcript prefix beside the first journal page", () => {
  const cwd = mkdtempSync(join(tmpdir(), "codeshell-hub-prefix-"));
  const sessions = join(cwd, "sessions");
  const directory = new SessionV2Directory(join(cwd, "v2"), sessions);
  const scope = { hostId: directory.hostId, projectId: "project", sessionId: "frozen-prefix" };
  const rootId = "workspace-root";
  const principal = "hub:synthetic";
  const transcript = join(sessions, scope.sessionId, "transcript.jsonl");
  const query = (owner = principal) =>
    directory.workbenchOutputPage({ ...scope, history: {} }, [rootId], cwd, owner);
  try {
    const manager = new SessionManager(sessions);
    const chat = manager.create(cwd, "fixture", "openai", scope.sessionId);
    manager.saveStateOrUpdateFields(chat.state, {
      project: { projectId: scope.projectId, mainRootId: rootId },
    });
    expect(directory.register({ ...scope, createdAt: chat.state.startedAt })).toBe(true);
    function accept(inputId: string, owner: string) {
      const key = { ...scope, inputId, operationId: `op-${inputId}` };
      const result = directory.inputReservation(key, [rootId], owner, "digest", true);
      if (result?.kind !== "reserved") throw new Error("Expected a durable reservation");
      const turnId = `turn-${inputId}`;
      appendFileSync(transcript, JSON.stringify({ id: turnId, type: "message", data: {
        role: "user", content: "same wording", clientMessageId: inputId, sessionInputToken: result.token,
      } }) + "\n");
      expect(directory.confirmInputFromTranscript(key, result.token, cwd)).toBe(turnId);
      return turnId;
    }
    const first = accept("prefix-input", principal);
    const foreign = accept("other-input", "hub:other");
    const next = accept("journal-input", principal);
    const state = manager.readSessionState(scope.sessionId)!;
    manager.startSessionRun(state, next);
    const journal = new SessionOutputJournal(sessions, scope.sessionId, next, foreign);
    journal.append({ type: "session_user_message", sessionId: scope.sessionId,
      clientMessageId: "journal-input", text: "same wording" });
    const result = query();
    expect(result?.page.frames).toHaveLength(1);
    expect(result).toHaveProperty("historyPrefix", { anchor: foreign, complete: false, items: [
      { inputId: "prefix-input", turnId: first, text: "same wording", attachments: [] },
    ] });
    expect(query("hub:other")).toHaveProperty("historyPrefix", { anchor: foreign, complete: false, items: [
      { inputId: "other-input", turnId: foreign, text: "same wording", attachments: [] },
    ] });
    expect(directory.workbenchOutputPage({ ...scope, after: result?.page.next }, [rootId], cwd, principal))
      .not.toHaveProperty("historyPrefix");
    expect(directory.workbenchOutputPage(scope, ["other-root"], cwd, principal)).toBeNull();
    const original = readFileSync(transcript, "utf8");
    writeFileSync(transcript, original.replace("same wording", "modified cut"));
    expect(query()).toHaveProperty("historyPrefix", { anchor: foreign, complete: false, items: [] });
    writeFileSync(transcript, original);
    appendFileSync(transcript, Buffer.alloc(16 * 1024 * 1024, 0x20));
    expect(query()).toHaveProperty("historyPrefix", { anchor: foreign, complete: false, items: [
      { inputId: "prefix-input", turnId: first, text: "same wording", attachments: [] },
    ] });
  } finally {
    directory.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const runtime of ["codex", "claude-code"] as const) {
  test(`mobile ${runtime} publishes only its own accepted draft, including after a power cut`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "codeshell-draft-crash-"));
    const sessions = join(cwd, "sessions");
    const v2 = join(cwd, "v2");
    let directory = new SessionV2Directory(v2, sessions);
    try {
      const key = {
        hostId: directory.hostId,
        projectId: "p",
        sessionId: "plain-id",
        operationId: "op",
        inputId: "message",
      };
      const root = {
        rootId: "root",
        identity: "mount",
        cwd,
        settings: { model: runtime + "-fixture", permission: "default" as const },
      };
      const owner = "mobile:owner";
      const reserve = (k = key) =>
        directory.inputReservation(k, [root.rootId], owner, "digest", true, root, [root]);
      const previous = { ...key, operationId: "before", inputId: "before" };
      const rejected = reserve(previous);
      if (rejected?.kind !== "reserved") throw Error("missing first reservation");
      directory.rejectInput(previous, rejected.token, "failed before delivery");
      const accepted = reserve();
      if (accepted?.kind !== "reserved") throw Error("missing second reservation");
      const manager = new SessionManager(sessions);
      const { state } = manager.create(cwd, "fixture", runtime, key.sessionId);
      manager.updateSessionState(key.sessionId, {
        project: { projectId: key.projectId, mainRootId: "wrong" },
      });
      expect(directory.rememberInput(key, accepted.token, "wrong-turn")).toBeNull();
      expect(reserve()).toMatchObject({ kind: "existing", turnId: null, token: accepted.token });
      manager.updateSessionState(key.sessionId, {
        project: { projectId: key.projectId, mainRootId: root.rootId },
      });
      expect(directory.mobileDraftKey(key.sessionId, key.inputId, rejected.token)).toBeUndefined();
      expect(directory.mobileDraftKey(key.sessionId, key.inputId, accepted.token)).toEqual(key);
      expect(directory.rememberInput(previous, rejected.token, "late-turn")).toBeNull();
      expect(directory.register({ ...key, createdAt: state.startedAt })).toBe(false);
      expect(directory.sessionRecord(key, [root.rootId])).toBeNull();
      directory.close();

      // Kill the writer after all four inserts but before SQLite can commit.
      const script = `
        import { SessionV2Directory } from ${JSON.stringify(new URL("./session-v2-directory.ts", import.meta.url).href)};
        const d = new SessionV2Directory(${JSON.stringify(v2)}, ${JSON.stringify(sessions)});
        const insert = d.insert.bind(d);
        d.insert = (...args) => {
          insert(...args);
          process.kill(process.pid, "SIGKILL");
        };
        d.rememberInput(${JSON.stringify(key)}, ${JSON.stringify(accepted.token)}, "accepted-turn");
      `;
      const child = Bun.spawn([process.execPath, "-e", script], {
        stderr: "pipe",
        timeout: 15_000,
      });
      await child.exited;
      directory = new SessionV2Directory(v2, sessions);
      expect(await new Response(child.stderr).text()).toBe("");
      expect(child.signalCode).toBe("SIGKILL");
      expect(directory.sessionRecord(key, [root.rootId])).toBeNull();
      expect(reserve()).toMatchObject({ kind: "existing", turnId: null, token: accepted.token });
      expect(directory.rememberInput(key, accepted.token, "accepted-turn")).toBe("accepted-turn");
      expect(directory.rememberInput(key, accepted.token, "late-turn")).toBe("accepted-turn");
      expect(directory.sessionRecord(key, [root.rootId])).toMatchObject({
        projectId: key.projectId,
        source: { origin: "mobile", runtime },
        settings: root.settings,
        directoryVersion: 1,
      });
    } finally {
      directory.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

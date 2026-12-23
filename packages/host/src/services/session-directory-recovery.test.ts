import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  OutputHistoryRecovery,
  SessionOutputCoverageStore,
  SessionOutputJournal,
  outputUserMessage,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { SessionV2Directory } from "./session-v2-directory.js";

// Synthetic Sessions in a private temporary directory only. Core's real
// explicit checkpoint replaces the journal binding of a registered Session.
const projectId = "project-a";
const rootId = "root-a";
const principal = "desktop:port-1";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-directory-recovery-")));
  const sessions = join(dir, "sessions");
  const cwd = join(dir, "workspace");
  const v2 = join(dir, "v2");
  mkdirSync(sessions);
  mkdirSync(cwd);
  const opened: SessionV2Directory[] = [];
  const open = () => {
    const directory = new SessionV2Directory(v2, sessions, undefined, () => 1_000);
    opened.push(directory);
    return directory;
  };
  cleanups.push(() => {
    for (const directory of opened) directory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const manager = new SessionManager(sessions);
  const raw = <T>(
    work: (db: NonNullable<ReturnType<ReturnType<typeof sqliteDriver> & {}>>) => T,
  ) => {
    const db = sqliteDriver()!(join(v2, "directory.sqlite"));
    try {
      return work(db);
    } finally {
      db.close();
    }
  };

  /** A registered Session whose durable output lost its pairing proof. */
  function unpaired(sessionId = "recovering", directory = opened[0] ?? open()) {
    const bundle = manager.create(cwd, "fixture", "codex", sessionId, null, "desktop");
    manager.saveStateOrUpdateFields(bundle.state, { project: { projectId, mainRootId: rootId } });
    expect(
      directory.register({
        sessionId,
        projectId,
        createdAt: bundle.state.startedAt,
        source: { origin: "desktop", runtime: "codex" },
        settings: { permission: "plan" },
      }),
    ).toBe(true);
    const base = bundle.transcript.getEvents()[0]!.id;
    const user = bundle.transcript.appendMessage("user", "SYNTHETIC QUESTION", {
      clientMessageId: "synthetic-input",
    });
    manager.startSessionRun(manager.readSessionState(sessionId)!, user.id);
    const writer = new SessionOutputJournal(sessions, sessionId, user.id, base);
    writer.append(outputUserMessage(user.data, sessionId, cwd));
    writer.append({ type: "session_started", sessionId, promptTokens: 0 } as never);
    writer.append({ type: "stream_request_start", turnNumber: 1, messageId: "answer" } as never);
    writer.append({ type: "text_delta", text: "SYNTHETIC ANSWER\n" } as never);
    bundle.transcript.appendMessage("assistant", "SYNTHETIC ANSWER\n");
    bundle.transcript.appendTurnBoundary();
    bundle.transcript.sync();
    const oldCursor = writer.append({ type: "turn_complete", reason: "completed" } as never);
    manager.updateSessionState(sessionId, { status: "completed" });
    new SessionOutputCoverageStore(() => sessions).record(sessionId, {
      unpaired: true,
      inputIds: [],
    });
    return { sessionId, oldCursor, createdAt: bundle.state.startedAt };
  }

  /** The user's explicit acceptance, through Core's real checkpoint. */
  function accept(sessionId: string) {
    const recovery = new OutputHistoryRecovery(() => sessions);
    const authority = { key: "synthetic-owner", assertCurrent() {} };
    const plan = recovery.plan(sessionId, authority);
    if (plan.status !== "ready") throw Error(`plan ${JSON.stringify(plan)}`);
    const input = { planId: plan.planId, acceptHistoricalGap: true as const };
    return {
      planId: plan.planId,
      commit: () => expect(recovery.apply(sessionId, input, authority).status).toBe("applied"),
    };
  }

  const directory = open();
  const scope = (sessionId: string) => ({ hostId: directory.hostId, projectId, sessionId });
  const identity = (sessionId: string, store = directory) =>
    store.historyIdentity(scope(sessionId), [rootId], cwd);
  const evidence = (sessionId: string) => {
    const record = manager.readSessionState(sessionId)!.outputHistoryRecovery!;
    return join(sessions, sessionId, ".output-history-recovery", record.recoveryId);
  };
  const version = () =>
    raw((db) => db.get<{ version: number }>("SELECT version FROM project_versions")!.version);
  return {
    dir,
    sessions,
    cwd,
    open,
    manager,
    raw,
    unpaired,
    accept,
    directory,
    identity,
    evidence,
    scope,
    version,
  };
}

test("Core 显式检查点之后，已登记会话仅凭同一份回执重开，旧身份失效", () => {
  const f = fixture();
  const { sessionId } = f.unpaired();
  const before = f.identity(sessionId);
  expect(before).toEqual(expect.any(String));
  const key = { ...f.scope(sessionId), inputId: "input-1", operationId: "send-1" };
  const reserved = f.directory.inputReservation(key, [rootId], principal, "digest");
  expect(reserved).toMatchObject({ kind: "reserved", token: expect.any(String) });
  f.directory.updateMeta(
    { hostId: f.directory.hostId, sessionId, operationId: "rename" },
    { customTitle: "kept title" },
    { principal, rootIds: [rootId] },
  );
  const recordBefore = f.directory.sessionRecord(f.scope(sessionId), [rootId], f.cwd)!;

  const { planId, commit } = f.accept(sessionId);
  expect(f.directory.prepareRecoveryRebind(sessionId, projectId, planId)).toBe("prepared");
  commit();
  // The reported failure: the new binding no longer matches the old row.
  expect(f.identity(sessionId)).toBeNull();
  expect(f.directory.recoveryRebindPending(sessionId)).toBe(true);
  const versionBefore = f.version();

  expect(f.directory.settleRecoveryRebind(sessionId, projectId)).toBe("rebound");
  const after = f.identity(sessionId)!;
  expect(after).toEqual(expect.any(String));
  expect(after).not.toBe(before);
  expect(f.manager.readSessionState(sessionId)!.outputCoverageIdentity).toBe(after);
  expect(f.version()).toBe(versionBefore + 1);
  expect(f.directory.recoveryRebindPending(sessionId)).toBe(false);
  const recordAfter = f.directory.sessionRecord(f.scope(sessionId), [rootId], f.cwd)!;
  expect(recordAfter).toEqual({
    ...recordBefore,
    directoryVersion: recordAfter.directoryVersion,
    revision: recordAfter.revision,
  });
  // A turn prepared before the recovery does not carry over it.
  expect(recordAfter.revision).not.toBe(recordBefore.revision);
  expect(recordAfter.meta.customTitle).toBe("kept title");
  expect(recordAfter.source).toEqual({ origin: "desktop", runtime: "codex" });
  // The same input operation still settles against its original receipt.
  expect(f.directory.inputReservation(key, [rootId], principal, "digest")).toEqual({
    kind: "existing",
    token: (reserved as { token: string }).token,
    turnId: null,
    rejection: null,
  });
  expect(f.directory.inputReservation(key, [rootId], principal, "other digest")).toMatchObject({
    kind: "conflict",
  });
  expect(
    f
      .raw((db) =>
        db.all<{ incarnation: string }>(
          `SELECT incarnation FROM registered_sessions WHERE sessionId=?
         UNION ALL SELECT incarnation FROM session_inputs WHERE sessionId=?
         UNION ALL SELECT incarnation FROM session_sources WHERE sessionId=?
         UNION ALL SELECT incarnation FROM directory_writes WHERE sessionId=?`,
          [sessionId, sessionId, sessionId, sessionId],
        ),
      )
      .map((row) => row.incarnation),
  ).toEqual([after, after, after, after]);

  // Repeated confirmation and a restarted directory change nothing further.
  expect(f.directory.settleRecoveryRebind(sessionId, projectId)).toBe("rebound");
  const reopened = f.open();
  expect(reopened.settleRecoveryRebind(sessionId, projectId)).toBe("rebound");
  expect(f.identity(sessionId, reopened)).toBe(after);
  expect(f.version()).toBe(versionBefore + 1);
});

test("普通读取不补写；没有同一恢复事务的预备记录时一律拒绝", () => {
  const f = fixture();
  const { sessionId } = f.unpaired();
  const before = f.identity(sessionId);
  const { commit } = f.accept(sessionId);
  commit();
  for (let read = 0; read < 3; read++) expect(f.identity(sessionId)).toBeNull();
  expect(f.directory.sessionRecord(f.scope(sessionId), [rootId], f.cwd)).toBeNull();
  expect(f.directory.settleRecoveryRebind(sessionId, projectId)).toBe("refused");
  // The registration was not current any more, so it cannot be prepared now.
  expect(f.directory.prepareRecoveryRebind(sessionId, projectId, crypto.randomUUID())).toBe(
    "refused",
  );
  expect(
    f.raw((db) => db.get<{ incarnation: string }>("SELECT incarnation FROM registered_sessions"))!
      .incarnation,
  ).toBe(before!);
});

test("预备后 Core 未发布检查点：登记不变，预备记录作废", () => {
  const f = fixture();
  const { sessionId } = f.unpaired();
  const before = f.identity(sessionId);
  const { planId } = f.accept(sessionId);
  expect(f.directory.prepareRecoveryRebind(sessionId, projectId, planId)).toBe("prepared");
  const versionBefore = f.version();
  expect(f.directory.settleRecoveryRebind(sessionId, projectId)).toBe("unchanged");
  expect(f.directory.recoveryRebindPending(sessionId)).toBe(false);
  expect(f.identity(sessionId)).toBe(before);
  expect(f.version()).toBe(versionBefore);
});

test("未登记、其他项目、移动草稿和工作区不一致都不能预备或切换", () => {
  const f = fixture();
  const { sessionId } = f.unpaired();
  const { planId } = f.accept(sessionId);
  expect(f.directory.prepareRecoveryRebind("never-registered", projectId, planId)).toBe(
    "unregistered",
  );
  expect(f.directory.settleRecoveryRebind("never-registered", projectId)).toBe("unregistered");
  expect(f.directory.prepareRecoveryRebind(sessionId, "project-b", planId)).toBe("refused");
  expect(f.directory.prepareRecoveryRebind("../escape", projectId, planId)).toBe("refused");
  expect(f.directory.recoveryRebindPending(sessionId)).toBe(false);
  expect(f.directory.prepareRecoveryRebind(sessionId, projectId, planId)).toBe("prepared");
  expect(f.directory.settleRecoveryRebind(sessionId, "project-b")).toBe("refused");
  expect(f.directory.recoveryRebindPending(sessionId)).toBe(true);
});

test.each(["receipt", "previous state", "published plan", "replaced directory"] as const)(
  "篡改%s时拒绝切换，登记保持原身份",
  (fault) => {
    const f = fixture();
    const { sessionId } = f.unpaired();
    const { planId, commit } = f.accept(sessionId);
    expect(f.directory.prepareRecoveryRebind(sessionId, projectId, planId)).toBe("prepared");
    commit();
    const registered = () =>
      f.raw((db) => db.get<{ incarnation: string }>("SELECT incarnation FROM registered_sessions"))!
        .incarnation;
    const before = registered();
    const statePath = join(f.sessions, sessionId, "state.json");
    if (fault === "receipt") {
      const path = join(f.evidence(sessionId), "receipt.json");
      writeFileSync(
        path,
        readFileSync(path, "utf8").replace('"historicalGap": true', '"historicalGap": true '),
      );
    } else if (fault === "previous state") {
      const path = join(f.evidence(sessionId), "state.json");
      const state = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(
        path,
        JSON.stringify({ ...state, startedAt: state.startedAt + 1 }, null, 2) + "\n",
      );
    } else if (fault === "published plan") {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      state.outputHistoryRecovery.planId = crypto.randomUUID();
      writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
    } else {
      // Same name, same bytes, another physical directory.
      const live = join(f.sessions, sessionId);
      cpSync(live, live + ".copy", { recursive: true });
      renameSync(live, live + ".old");
      renameSync(live + ".copy", live);
    }
    expect(f.directory.settleRecoveryRebind(sessionId, projectId)).toBe("refused");
    expect(registered()).toBe(before);
    expect(f.identity(sessionId)).toBeNull();
    expect(f.directory.recoveryRebindPending(sessionId)).toBe(true);
  },
);

test("另一会话的检查点回执不能切换本会话的登记", () => {
  const f = fixture();
  const first = f.unpaired("first");
  const second = f.unpaired("second");
  const a = f.accept(first.sessionId);
  const b = f.accept(second.sessionId);
  expect(f.directory.prepareRecoveryRebind(first.sessionId, projectId, a.planId)).toBe("prepared");
  // The pending plan of `second` is not the plan prepared for `first`.
  expect(f.directory.prepareRecoveryRebind(second.sessionId, projectId, a.planId)).toBe("prepared");
  a.commit();
  b.commit();
  expect(f.directory.settleRecoveryRebind(second.sessionId, projectId)).toBe("refused");
  expect(f.identity(second.sessionId)).toBeNull();
  expect(f.directory.settleRecoveryRebind(first.sessionId, projectId)).toBe("rebound");
  expect(f.identity(first.sessionId)).toEqual(expect.any(String));
});

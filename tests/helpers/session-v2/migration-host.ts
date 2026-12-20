import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  createSessionHistoryWorker,
  openSessionHistory,
  SessionDirectoryService,
  SessionLiveDecisions,
  SessionV2Directory,
  type DirectoryAuthority,
} from "@cjhyy/code-shell-host/session-v2";

export function publish(
  root: string,
  sessionId: string,
  runId: string,
  clientMessageId: string,
  text: string,
) {
  const output = new SessionOutputJournal(root, sessionId, runId);
  for (const event of [
    { type: "session_started", sessionId, promptTokens: 0 },
    { type: "session_user_message", sessionId, clientMessageId, text },
    { type: "text_delta", text: "synthetic reply" },
    { type: "turn_complete", reason: "completed", text: "synthetic reply" },
  ])
    output.append({ ...event, runId } as StreamEvent);
}

// Real directory, history worker and input receipts. The test grants exactly
// one fixture mount and supplies the reply locally, without invoking a model.
export function migrationHost(home: string, projectId: string, rootId: string, cwd: string) {
  const root = join(home, "sessions");
  const store = join(home, "session-v2");
  const directory = new SessionV2Directory(store, root, join(home, "no-repo"));
  const worker = createSessionHistoryWorker(store, root);
  const { hostId } = directory;
  const service = new SessionDirectoryService({
    hostId: async () => hostId,
    project: async (id) => directory.registeredProject(id) ?? null,
    request: async (command) => directory.directory.run(command),
    repair: async (ids) => {
      for (const id of ids) worker.project(id);
    },
  });
  const authority: DirectoryAuthority = {
    principal: "fixture",
    assertCurrent() {},
    projects: async () => ({ ids: [projectId], scope: "fixture" }),
    async authorize(row) {
      if (row.projectId !== projectId || row.rootId !== rootId || row.mainRoot !== cwd) return;
      return {
        view: { ...row, defaults: { user: {} }, pendingApprovals: 0, pendingQuestions: 0 },
        assertCurrent() {},
      };
    },
    async release() {
      throw Error("unexpected release");
    },
  };
  const decisions = new SessionLiveDecisions({ publish: () => false });
  return {
    hostId,
    close() {
      worker.close();
      directory.close();
    },
    async open(sessionId: string) {
      const expectedCoverageIdentity = directory.historyIdentity(
        { hostId, projectId, sessionId },
        [rootId],
        cwd,
      );
      if (!expectedCoverageIdentity) throw Error("No registration");
      const reply = await openSessionHistory({
        service,
        authority,
        decisions,
        context: { hostId, sessionId, expectedCoverageIdentity, access: "fixture" },
        params: { hostId, sessionId, initialTurnsPage: { itemsView: "full", limit: 2 } },
        read: async (cmd) => worker.read(cmd),
      });
      reply.assertCurrent();
      if ("error" in reply.answer) throw Error(reply.answer.error.message);
      return reply.answer.result;
    },
    send(sessionId: string) {
      const inputId = "fixture-next";
      const key = { hostId, projectId, sessionId, inputId, operationId: "fixture-submit" };
      const receipt = directory.inputReservation(key, [rootId], "mobile:fixture", "fixture-digest");
      if (receipt?.kind === "existing") return receipt.turnId;
      if (receipt?.kind !== "reserved") throw Error("Input refused");
      const manager = new SessionManager(root);
      const { state, transcript } = manager.resumeForRun(sessionId);
      const event = transcript.prepareMessage("user", "continue", {
        clientMessageId: inputId,
        sessionInputToken: receipt.token,
      });
      manager.startSessionRun(
        state,
        event.id,
        inputId,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          transcript,
          event,
          replay: { refresh() {} },
        },
      );
      publish(root, sessionId, event.id, inputId, "continue");
      return directory.confirmInputFromTranscript(key, receipt.token, cwd);
    },
  };
}

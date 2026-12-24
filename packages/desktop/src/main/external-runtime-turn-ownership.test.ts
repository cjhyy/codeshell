import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { sessionsRoot, type StreamEvent } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
  parseFoldState,
  serializeFoldState,
  type SessionTurn,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryIndex } from "../../../host/src/services/session-history-index.js";
import { SessionHistoryPages } from "../../../host/src/services/session-history-pages.js";
import { openPage } from "../../../host/src/services/session-history-pages.fixture.js";
import { ExternalRuntimeSessionRecorder } from "./external-runtime-state.js";
import { ExternalRunEnvelope } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

function contents(turns: Pick<SessionTurn, "turnId" | "items" | "status">[]) {
  return turns.map(({ turnId, items, status }) => ({
    turnId,
    status,
    messages: items?.flatMap((item) => {
      if (item.type === "userMessage") return [[item.clientMessageId, item.text.text]];
      if (item.type === "agentMessage") return [["reply", item.text.text]];
      return [];
    }),
  }));
}

for (const provider of ["codex", "claude-code"] as const) {
  test(provider + " assigns the input before start and keeps internal requests in one turn", () => {
    const previous = process.env.CODE_SHELL_HOME;
    const home = mkdtempSync(join(tmpdir(), "external-turns-"));
    process.env.CODE_SHELL_HOME = home;
    try {
      const sessionId = "external-turns";
      const recorder = new ExternalRuntimeSessionRecorder(sessionId, home, "fixture", provider);
      recorder.envelope = new ExternalRunEnvelope(() => false);
      const live: StreamEvent[] = [];
      const send = (event?: StreamEvent) => {
        if (event) live.push(event);
      };
      recorder.setLiveOutput({
        publish: send,
        failed(error) {
          throw error;
        },
      });
      const open = (name = "incremental") => {
        const index = new SessionHistoryIndex(join(home, name), sessionsRoot(), { batchEvents: 1 });
        try {
          const page = openPage(new SessionHistoryPages(index), sessionId, {
            itemsView: "full",
            limit: 10,
          });
          expect(page.backwardsCursor).toBeUndefined();
          return contents(page.turns.reverse());
        } finally {
          index.close();
        }
      };
      const request = (text: string, turnNumber: number) => {
        send(recorder.onEvent({ type: "stream_request_start", turnNumber }));
        send(recorder.onEvent({ type: "text_delta", text }));
        recorder.onEvent({ type: "turn_complete", reason: "completed" }, true);
      };
      const expected: ReturnType<typeof contents> = [];
      for (const n of [1, 2]) {
        const clientMessageId = "input-" + n;
        const displayText = "visible-" + n;
        const user = recorder.beginTurn(
          { text: "prompt-" + n, displayText, clientMessageId },
          false,
          "user",
        );
        const turnId = recorder.outputRunId!;
        send(user);
        const messages = [[clientMessageId, displayText]];
        expect(open()).toEqual([...expected, { turnId, status: "inProgress", messages }]);
        expect(user).toMatchObject({
          type: "session_user_message",
          runId: turnId,
          clientMessageId,
        });
        const start = recorder.startEvent();
        send(start);
        request("answer-" + n, 1);
        if (n === 1) {
          recorder.beginTurn({ text: "continue", injected: true }, true);
          request("-continued", 2);
        }
        send(recorder.completeRun("completed"));
        const page = readOutputJournal(sessionsRoot(), sessionId);
        expect(page.complete).toBe(true);
        const i = page.frames.findIndex((frame) => frame.cursor === user.outputCursor);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(page.frames[i]).toMatchObject({
          runId: turnId,
          event: { runId: turnId, clientMessageId },
        });
        expect(page.frames[i + 1]?.cursor).toBe(start.outputCursor);
        messages.push(["reply", "answer-" + n]);
        if (n === 1) messages.push(["reply", "-continued"]);
        expected.push({ turnId, status: "completed", messages });
        expect(open()).toEqual(expected);
        expect(() => recorder.beginTurn({ text: displayText, clientMessageId })).toThrow(
          /already recorded/,
        );
      }
      const replay = (events: StreamEvent[], checkpoint: boolean) => {
        const snapshot = createFoldSnapshot();
        let state = createFoldState(sessionId);
        for (const [i, event] of events.entries()) {
          applyFoldOps(snapshot, foldEvent(state, { ordinal: i + 1, event }));
          if (checkpoint) state = parseFoldState(serializeFoldState(state), sessionId);
        }
        return contents(listTurns(snapshot));
      };
      expect(replay(live, false)).toEqual(expected);
      const frames = readOutputJournal(sessionsRoot(), sessionId).frames;
      expect(
        replay(
          frames.flatMap((f) => (f.event ? [f.event] : [])),
          true,
        ),
      ).toEqual(expected);
      expect(open("rebuilt")).toEqual(expected);
    } finally {
      if (previous === undefined) delete process.env.CODE_SHELL_HOME;
      else process.env.CODE_SHELL_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
}

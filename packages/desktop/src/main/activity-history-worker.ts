import { searchSessionTranscripts } from "@cjhyy/code-shell-pet/disclosure";
import { MimiChatLog } from "./pet/mimi-chat-log.js";
import { mimiTranscriptHasConversation, readMimiTurnProgress } from "./pet/mimi-turn-progress.js";
import { MIMI_CHAT_HISTORY_NOTE } from "./pet/mimi-chat-turn-rows.js";
import type { MimiChatWorkerOperations } from "../shared/mimi-chat.js";
import { enrichPetChatReplyWithHostActions } from "./pet/host-action-reply.js";
import type { MimiReplyOperations } from "../shared/mimi-gateway-turn.js";
import { readPetSummaryInput } from "./pet/pet-summary-input.js";
import type { RoomHistoryOperations } from "../shared/room-history.js";
import { isProfileWorkerRead, type ProfileWorkerReads } from "../shared/profile-library.js";
import { readAgentDefinitions } from "./hosted-agent-definitions.js";
import type { AgentDefinitionReads } from "../shared/agent-definitions.js";
import { readProfileLibrary } from "./hosted-profile-library.js";
import { assertSafeSessionId } from "@cjhyy/code-shell-server/storage";
import { RoomHistoryReader } from "@cjhyy/code-shell-host/external-rooms/history";
import {
  petSegmentTranscript,
  type SegmentClosureInput,
} from "./pet/pet-segment-closure-service.js";
import { createMimiExternalActivity } from "../host/composition/mimi-external-activity.js";
import { externalHistory, externalSessions } from "../host/composition/cc-room-history.js";
import { redoTurn, turnUndoState, undoTurn } from "./file-history-service.js";
import type { ShellBusinessOperations } from "../shared/shell-business-contracts.js";
import { claimBusinessCommit } from "../host/composition/business-calls.js";
import type { ActivityReads } from "../shared/activity-history-contracts.js";
import { listTitles, setTitle } from "./session-titles-store.js";
import { tailLog } from "./logs-service.js";
import { listRunsForUi, getRunHistory } from "./run-history-service.js";
import { parentPort, workerData } from "node:worker_threads";
import { dirname, join } from "node:path";
import { PromptComposer, SettingsManager } from "@cjhyy/code-shell-core";
import type { ExternalMemoryIndexInput } from "./external-runtime-service-deps.js";
import { ModelTraceStore } from "@cjhyy/code-shell-core/internal";
import { createTraceHistoryService } from "./trace-history-service.js";
import { readUsageHistory } from "./usage-history-service.js";
import type {
  ActivityHistoryWorkerOptions,
  ActivityHistoryWorkerReply,
  ActivityHistoryWorkerRequest,
} from "./activity-history-worker-client.js";

const port = parentPort;
if (!port) throw new Error("activity history requires a worker thread");
const options = workerData as ActivityHistoryWorkerOptions;
const store = new ModelTraceStore({ storageDir: join(options.sessionsDir, ".model-traces") });
const history = createTraceHistoryService({ storageDir: store.storageDir, store });
const externalActivity = createMimiExternalActivity({ recentOptions: options.mimiHistoryHomes });
let rooms: RoomHistoryReader | undefined;
let chat: MimiChatLog | undefined;
let tail = Promise.resolve();

function mimiSession(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("pet-")) throw Error("Invalid Mimi Session");
  assertSafeSessionId(value);
  return value;
}

const CHAT_METHODS = new Set<string>([
  "mimi/chat.append",
  "mimi/chat.update",
  "mimi/chat.delivery",
  "mimi/chat.read",
  "mimi/chat.turnProgress",
] satisfies (keyof MimiChatWorkerOperations)[]);

/**
 * Mimi's chat has its own queue (inside MimiChatLog): a bubble must never wait
 * behind a transcript search on this worker's FIFO.
 */
async function runChat(method: string, input: unknown, permit?: Int32Array): Promise<unknown> {
  chat ??= new MimiChatLog({
    sessionsRootDir: options.sessionsDir,
    // Older bubbles are not migrated: a chat that starts after Mimi already
    // talked with the owner opens with a note saying so.
    firstRows: async (petSessionId) =>
      (await mimiTranscriptHasConversation(
        join(options.sessionsDir, petSessionId, "transcript.jsonl"),
      ))
        ? [MIMI_CHAT_HISTORY_NOTE]
        : [],
  });
  const commit = permit ? () => claimBusinessCommit(permit) : undefined;
  const args = (input ?? {}) as Record<string, unknown>;
  const petSessionId = mimiSession(args.petSessionId);
  if (method === "mimi/chat.append") {
    const entries = Array.isArray(args.entries) ? args.entries : [];
    return { lines: await chat.append(petSessionId, entries, commit) };
  }
  if (method === "mimi/chat.update") {
    if (typeof args.id !== "string") throw Error("Invalid Mimi chat row");
    return { lines: await chat.update(petSessionId, args.id, args.patch, commit) };
  }
  if (method === "mimi/chat.delivery") {
    const { key, update } = args as Partial<
      MimiChatWorkerOperations["mimi/chat.delivery"]["input"]
    >;
    if (typeof key !== "string" || !update || typeof update !== "object")
      throw Error("Invalid Mimi chat delivery");
    return { lines: await chat.delivery(petSessionId, key, update, commit) };
  }
  if (method === "mimi/chat.read") {
    const { beforeSeq, limit } = args as Partial<
      MimiChatWorkerOperations["mimi/chat.read"]["input"]
    >;
    return chat.read(petSessionId, {
      ...(typeof beforeSeq === "number" && { beforeSeq }),
      ...(typeof limit === "number" && { limit }),
    });
  }
  if (typeof args.clientMessageId !== "string") throw Error("Invalid Mimi turn");
  // The run's result can reach the Host a moment before its transcript lines.
  const transcript = join(options.sessionsDir, petSessionId, "transcript.jsonl");
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const found = await readMimiTurnProgress(transcript, args.clientMessageId);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

port.on("message", ({ id, method, input, permit }: ActivityHistoryWorkerRequest) => {
  if (CHAT_METHODS.has(method)) {
    void runChat(method, input, permit).then(
      (value) => port.postMessage({ id, value } satisfies ActivityHistoryWorkerReply),
      (error: unknown) =>
        port.postMessage({
          id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies ActivityHistoryWorkerReply),
    );
    return;
  }
  if (method === "mimiRecentSessions" || method === "mimiSessionsDirectory") {
    // A read-only scan of other tools' files: it needs no ordering with this
    // worker's writes, and the workbench's status wait must not hold the queue.
    const read =
      method === "mimiRecentSessions"
        ? externalActivity.recent(input as Parameters<typeof externalActivity.recent>[0])
        : externalActivity.directory(
            input as Parameters<typeof externalActivity.directory>[0],
            options.sessionsDir,
          );
    void read.then(
      (value) => port.postMessage({ id, value } satisfies ActivityHistoryWorkerReply),
      (error: unknown) =>
        port.postMessage({
          id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies ActivityHistoryWorkerReply),
    );
    return;
  }
  if (method === "focusDigests") {
    // The same kind of read-only scan, over more files: it must not hold the queue either.
    void externalActivity
      .digests(input as Parameters<typeof externalActivity.digests>[0], options.sessionsDir)
      .then(
        (value) => port.postMessage({ id, value } satisfies ActivityHistoryWorkerReply),
        (error: unknown) =>
          port.postMessage({
            id,
            error: error instanceof Error ? error.message : String(error),
          } satisfies ActivityHistoryWorkerReply),
      );
    return;
  }
  // FIFO includes configuration writes and the shutdown maintenance barrier.
  tail = tail.then(async () => {
    try {
      let value: unknown;
      if (method === "externalSessionPage") value = externalActivity.page(input as Parameters<typeof externalActivity.page>[0]);
      else if (method === "externalMemoryIndex") {
        const {projectDir, profileDir} = input as ExternalMemoryIndexInput;
        const maxAgeDays = new SettingsManager(projectDir, "full", true).get().memories?.maxAge;
        value = PromptComposer.memoryIndexSnapshot({baseDir: dirname(options.sessionsDir), projectDir, profileDir, maxAgeDays});
      } else if (method === "agents/list" || method === "agents/body")
        value = await readAgentDefinitions(method, input as AgentDefinitionReads[typeof method]["params"]);
      else if (isProfileWorkerRead(method)) value = await readProfileLibrary(method, input as ProfileWorkerReads[typeof method]["params"]);
      else if (method === "activity/searchTranscripts") {
        const { query } = input as ActivityReads["activity/searchTranscripts"]["params"];
        value = await searchSessionTranscripts(options.sessionsDir, query, { budgetMs: 5000 });
      }
      else if (method === "activity/titles") value = await listTitles();
      else if (method === "activity/logTail") {
        const { bucket, lines } = input as ActivityReads["activity/logTail"]["params"];
        value = await tailLog(bucket, lines);
      } else if (method === "activity/usage")
        value = readUsageHistory(
          (input as ActivityReads["activity/usage"]["params"]).query,
          options.sessionsDir,
        );
      else if (method === "mimi/renderReply") {
        if (!options.petDir) throw Error("Mimi reply storage unavailable");
        if (permit) claimBusinessCommit(permit);
        const row = input as MimiReplyOperations[typeof method]["input"];
        value = await enrichPetChatReplyWithHostActions(row.baseText, row.executions, {
          ...row.options,
          qrDir: join(options.petDir, "qr"),
        });
      } else if (method === "mimiSummaryInput") {
        if (typeof input !== "string") throw Error("Invalid summary Session");
        assertSafeSessionId(input);
        value = await readPetSummaryInput(join(options.sessionsDir, input));
      } else if (method === "mimiSegmentWindow" || method === "mimiSegmentMessages") {
        const request = input as {
          petSessionId: string;
          input: SegmentClosureInput;
          range: { start: number; end: number };
        };
        assertSafeSessionId(request.petSessionId);
        if (!request.petSessionId.startsWith("pet-")) throw Error("Invalid Mimi session");
        const transcript = petSegmentTranscript(
          join(options.sessionsDir, request.petSessionId, "transcript.jsonl"),
        );
        value =
          method === "mimiSegmentWindow"
            ? await transcript.prepare(request.input)
            : await transcript.read(request.range);
      } else if (method === "mimiExternalActivity")
        value = await externalActivity.snapshot(
          input as Parameters<typeof externalActivity.snapshot>[0],
        );

      else if (method === "rooms/messages" || method === "rooms/historyPage") {
        if (!options.roomsDir) throw new Error("Room history is unavailable");
        rooms ??= new RoomHistoryReader(options.roomsDir);
        const args = input as RoomHistoryOperations[typeof method]["input"];
        if (rooms.rootIdentity !== args.rootIdentity) throw new Error("Room storage root changed");
        if (method === "rooms/messages") {
          const { roomId, sinceSeq } = args as RoomHistoryOperations["rooms/messages"]["input"];
          value = rooms.getMessages(roomId, sinceSeq);
        } else {
          const { roomId, request } = args as RoomHistoryOperations["rooms/historyPage"]["input"];
          value = rooms.getHistoryPage(roomId, request);
        }
      } else if (method === "externalSessions")
        value = await externalSessions(input as Parameters<typeof externalSessions>[0]);
      else if (method === "externalHistory")
        value = externalHistory(input as Parameters<typeof externalHistory>[0]);
      else if (method === "activity/runs")
        value = await listRunsForUi(input as ActivityReads["activity/runs"]["params"]);
      else if (method === "activity/run")
        value = await getRunHistory((input as { runId: string }).runId);
      else if (method === "files/turnHistory") {
        const { sessionId, action } = input as ShellBusinessOperations["files/turnHistory"]["input"];
        assertSafeSessionId(sessionId);
        if (action === "state") value = turnUndoState(sessionId, options.sessionsDir);
        else if (action === "undo" || action === "redo") {
          if (!permit) throw Error("File history requires a document permit");
          value = (action === "undo" ? undoTurn : redoTurn)(sessionId, () => claimBusinessCommit(permit), options.sessionsDir);
        } else throw Error("Invalid file history action");
      }
      else if (method === "activity/setTitle") {
        const { id, title } = input as { id: string; title: string };
        await setTitle(id, title, () => claimBusinessCommit(permit!));
      } else if (method === "list") value = history.list(input);
      else if (method === "sessions") value = history.sessions(input);
      else if (method === "executionEvents") value = await history.executionEvents(input);
      else if (method === "get") value = history.get(input);
      else if (method === "getConfig") value = history.getConfig();
      else if (method === "setConfig")
        value = history.setConfig(input, permit && (() => claimBusinessCommit(permit)));
      else if (method === "flush") {
        externalActivity.close();
        await chat?.flush();
        await store.flushMaintenance();
      } else throw new Error("Unknown activity history operation");
      port.postMessage({ id, value } satisfies ActivityHistoryWorkerReply);
    } catch (error) {
      port.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies ActivityHistoryWorkerReply);
    }
  });
});
port.postMessage({ type: "ready" });

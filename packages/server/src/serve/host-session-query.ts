import { resolve } from "node:path";
import type { SessionManager } from "@cjhyy/code-shell-core";
import {
  readOutputJournal,
  readOutputJournalLegacyBase,
  withoutContextEvents,
  withoutLocalContextState,
  type OutputJournalOptions,
  type OutputJournalPage,
} from "@cjhyy/code-shell-core/internal";
import type { listHubSessionEntries } from "../hub/indexed-session-list.js";
import { hubSessionPreview, readHubTranscript } from "../hub/session-management.js";
import type { HubStreamCoverage } from "../hub/stream-coverage.js";
import { hostQueryError, readOptionalHubSessionState } from "./worker-request-policy.js";

type SessionRows = Awaited<ReturnType<typeof listHubSessionEntries>>;
type SessionState = NonNullable<ReturnType<typeof readOptionalHubSessionState>>;

/** Durable Session storage, the only source a host session query answers from. */
export interface HostSessionStorage {
  /** Undefined only for a Session that does not exist; malformed storage throws. */
  readState(sessionId: string): SessionState | undefined;
  readTranscript(sessionId: string): unknown[];
  readJournal(sessionId: string, options?: OutputJournalOptions): OutputJournalPage;
  readLegacyBase(
    sessionId: string,
    throughEventId: string | undefined,
  ): { complete: boolean; events: unknown[] };
}

export function hostSessionStorage(sessionManager: SessionManager): HostSessionStorage {
  const root = () => sessionManager.getStorageDir();
  return {
    readState: (sessionId) => readOptionalHubSessionState(sessionManager, sessionId),
    readTranscript: (sessionId) => readHubTranscript(root(), sessionId).events,
    readJournal: (sessionId, options) => readOutputJournal(root(), sessionId, options),
    readLegacyBase: (sessionId, through) => readOutputJournalLegacyBase(root(), sessionId, through),
  };
}

export interface HostSessionQueryContext {
  storage: HostSessionStorage;
  workspaceCwd: string;
  isRunning?: (sessionId: string) => boolean;
  /** The only input protocol a Session accepts when it is not agent/run. */
  inputProtocol?: (sessionId: string) => "session-v2" | undefined;
  coverage: HubStreamCoverage | undefined;
  list: () => SessionRows | Promise<SessionRows>;
}

/**
 * The browser's legacy CORE-protocol read surface (session list, detail,
 * output journal and coverage). Every answer comes from durable storage plus
 * the Hub's coverage proof and stream cursor; no Hub-held event copy exists.
 */
export function replyToHostSessionQuery(
  message: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  },
  {
    storage,
    workspaceCwd,
    isRunning = () => false,
    inputProtocol = () => undefined,
    coverage,
    list,
  }: HostSessionQueryContext,
): string | Promise<string> | undefined {
  if (message.method !== "agent/query" || message.id === undefined) return undefined;
  const queryType = message.params?.type;
  if (queryType === "sessions") {
    return Promise.resolve(list()).then((rows) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          type: "sessions",
          data: rows.map((session) => ({
            sessionId: session.sessionId,
            cwd: session.cwd,
            startedAt: session.startedAt,
            model: session.model,
            status: session.status,
            turnCount: session.turnCount,
            lastActiveAt: session.lastActiveAt,
            ...(session.title ? { title: session.title } : {}),
            ...(session.preview ? { preview: hubSessionPreview(session.preview) } : {}),
          })),
        },
      }),
    );
  }
  if (
    queryType !== "session_detail" &&
    queryType !== "output_journal" &&
    queryType !== "output_coverage"
  )
    return undefined;

  const sessionId = message.params?.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return hostQueryError(message.id, -32602, "sessionId required for session_detail");
  }
  let missingSession = false;
  try {
    const state = storage.readState(sessionId);
    missingSession = !state;
    if (!state) throw new Error("Session not found in this workspace");
    if (resolve(state.cwd) !== workspaceCwd) {
      return hostQueryError(message.id, -32001, "Session not found in this workspace");
    }
    if (queryType === "output_coverage") {
      // Completed RAM entries can be retired once their proof belongs to disk.
      // Freeze the real current journal head, so a lost live notification or
      // run finish during pagination cannot hide a later durable prefix.
      const head = storage.readJournal(sessionId, { maxFrames: 1 });
      const proof = coverage?.outputCoverage(sessionId);
      return JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          type: "output_coverage",
          data: {
            ...proof,
            unpaired:
              !!proof?.unpaired ||
              (head.status !== "ok" && (head.status !== "unavailable" || !!proof?.journalIdentity)),
            ...(head.through ? { outputCursor: head.through } : {}),
          },
        },
      });
    }
    if (queryType === "output_journal") {
      const data = storage.readJournal(sessionId, {
        after: message.params?.after as string | undefined,
        through: message.params?.through as string | undefined,
        maxBytes: message.params?.maxBytes as number | undefined,
        maxFrames: message.params?.maxFrames as number | undefined,
      });
      return JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { type: "output_journal", data },
      });
    }
    const journal =
      message.params?.outputRecovery === true ? storage.readJournal(sessionId) : undefined;
    const legacy =
      journal && journal.status !== "unavailable"
        ? storage.readLegacyBase(sessionId, journal.legacyBaseThroughEventId)
        : undefined;
    const transcript = legacy ? legacy.events : storage.readTranscript(sessionId);
    const snapshot = coverage ? coverage.snapshot(sessionId, transcript) : { transcript };
    const running = isRunning(sessionId);
    const prefixProven =
      running &&
      "liveStream" in snapshot &&
      provenDurablePrefix(
        snapshot.outputCoverage,
        journal ?? storage.readJournal(sessionId, { maxFrames: 1 }),
      );
    return JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        type: "session_detail",
        data: {
          state: withoutLocalContextState(state),
          ...(legacy ? { outputJournal: journal, legacyBaseComplete: legacy.complete } : {}),
          ...snapshot,
          // Engine context is local-only: it never leaves the machine.
          transcript: withoutContextEvents<unknown>(snapshot.transcript),
          running,
          ...(prefixProven ? { liveTailPending: true } : {}),
          ...(inputProtocol(sessionId) ? { inputProtocol: inputProtocol(sessionId) } : {}),
        },
      },
    });
  } catch (error) {
    if (
      coverage?.hasEmptyBaseline(sessionId) &&
      isRunning(sessionId) &&
      (missingSession || (error as { status?: number }).status === 404)
    ) {
      // A new Session's first state transaction is still in flight. Nothing is
      // durable yet; answer an explicit running placeholder, never a replay.
      return JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          type: "session_detail",
          data: {
            state: { sessionId, cwd: workspaceCwd, status: "active", turnCount: 0 },
            ...coverage.snapshot(sessionId, []),
            running: true,
          },
        },
      });
    }
    return hostQueryError(
      message.id,
      -32001,
      error instanceof Error ? error.message : "Session not found",
    );
  }
}

/**
 * `liveTailPending` is a read-only, backward-compatible hint: an older client
 * ignores it and keeps treating the truncated snapshot as incomplete. It is
 * published only when the Hub can prove the durable transcript is the whole
 * record so far and only the tracked run's uncursored live tail is missing:
 * the Session has no output journal (head unavailable, no committed identity
 * or cursor) and the coverage proof holds neither unpaired visible output nor
 * an accepted input that still lacks its durable anchor.
 */
function provenDurablePrefix(
  proof: ReturnType<HubStreamCoverage["outputCoverage"]>,
  head: OutputJournalPage,
): boolean {
  return (
    head.status === "unavailable" &&
    !head.through &&
    !proof.unpaired &&
    proof.inputIds.length === 0 &&
    !proof.journalIdentity &&
    !proof.outputCursor
  );
}

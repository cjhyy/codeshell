import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useReducer, useRef, useState } from "react";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { FoldItem, SessionSnapshot, SessionTranscriptPage } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { bucketKey, loadTranscript, saveTranscript, type SessionIndex } from "../transcripts";
import { applyStreamEvent, appendUserMessage, INITIAL_STATE } from "../types";
import { transcriptsReducer, type TranscriptsMap } from "../transcriptsReducer";
import { foldTranscript } from "../automation/foldTranscript";
import { flushSessionPersistence } from "../sessionPersistence";
import { INITIAL_CHAT_HISTORY_BYTES, useTranscriptBuckets } from "./useTranscriptBuckets";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "../../../../core/src/session/session-manager.js";
import {
  SessionOutputJournal,
  readOutputJournal,
  readOutputJournalLegacyBase,
} from "../../../../core/src/session/output-journal.js";
import { SessionSnapshotStore } from "../../main/SessionSnapshotStore.js";
import { SessionOutputCoverageStore } from "../../../../core/src/session/output-coverage-state.js";
import { transcriptToFoldItems } from "../../main/transcript-reader.js";
import {
  outputUserInputFixture,
  outputForwardedInputFixture,
} from "../../../../../tests/fixtures/output-journal-user-input.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const bucket = bucketKey("project", "saved");
const oldHistory: FoldItem[] = [{ kind: "user", text: "Previous conversation", timestamp: 1 }];
const emptySnapshot: SessionSnapshot = { events: [], nextSeq: 1, topLevelRunning: false };
const olderToolHistory: FoldItem[] = [
  {
    kind: "stream",
    event: { type: "session_started", sessionId: "saved", promptTokens: 0 },
    timestamp: 0,
  },
  { kind: "user", text: "Earlier tool request", clientMessageId: "earlier", timestamp: 0 },
  {
    kind: "stream",
    event: {
      type: "tool_use_start",
      toolCall: { id: "earlier-tool", toolName: "Bash", args: { command: "check" } },
    },
    timestamp: 1,
  },
  {
    kind: "stream",
    event: {
      type: "tool_result",
      result: { id: "earlier-tool", toolName: "Bash", result: "Earlier saved result" },
    },
    timestamp: 2,
  },
  { kind: "stream", event: { type: "turn_complete", reason: "completed" }, timestamp: 2 },
  ...oldHistory,
];

describe("transcript history hydration after a background resume", () => {
  let hook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHarness>>>> | undefined;
  let savedStorage: PropertyDescriptor | undefined;
  let savedBridge: PropertyDescriptor | undefined;
  let initial: TranscriptsMap;
  let diskReads: number;
  let readDisk: () => Promise<FoldItem[]>;
  let readSnapshot: () => Promise<SessionSnapshot>;
  let readGoal: () => Promise<Record<string, unknown>>;
  let bindEngine: boolean;
  let retryDelays: readonly number[];

  function installSnapshotReader(
    readTranscript: NonNullable<typeof window.codeshell.sessionCatalog>["readTranscript"],
  ) {
    const snapshot = { revision: 0, indices: {} };
    window.codeshell.sessionCatalog = {
      load: async () => snapshot,
      importLegacy: async () => snapshot,
      apply: async () => snapshot,
      onChanged: () => () => undefined,
      writeTranscript: async () => undefined,
      readTranscript,
      deleteTranscript: async () => undefined,
    };
  }

  function installUnpairedOutput() {
    window.codeshell.getSessionOutputJournal = async () => ({
      version: 1,
      status: "unavailable",
      frames: [],
      complete: false,
    });
    readSnapshot = async () => ({ ...emptySnapshot, outputUnpaired: true });
  }

  function useHarness() {
    const [transcripts, dispatch] = useReducer(transcriptsReducer, initial);
    const [active, setActive] = useState("saved");
    const [busyKeys, setBusyKeys] = useState(new Set<string>());
    const runningBucketRef = useRef<string | null>(null);
    const busySinceRef = useRef(new Map<string, number>());
    const sessionIndices: Record<string, SessionIndex> = {
      project: {
        sessions: ["saved", "other"].map((id) => ({
          id,
          engineSessionId: bindEngine ? id : undefined,
          title: id,
          createdAt: 1,
          updatedAt: 1,
        })),
        activeSessionId: active,
      },
    };
    const result = useTranscriptBuckets({
      activeProjectId: "project",
      activeSessionId: active,
      activeBucket: bucketKey("project", active),
      activeProjectBucketSegment: "project",
      sessionIndices,
      transcripts,
      dispatch,
      runningBucketRef,
      busySinceRef,
      setBusyKeys,
      hydrationRetryDelaysMs: retryDelays,
    });
    return { ...result, transcripts, dispatch, setActive, busyKeys };
  }

  // act() applies a timer's state update only when its callback returns, so
  // wait in short steps to let each automatic retry start the next load.
  async function waitInSteps(ms: number) {
    for (let waited = 0; waited < ms; waited += 30) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        await flushMicrotasks();
      });
    }
  }

  beforeEach(() => {
    ensureMiniDom();
    savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    savedBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    initial = transcriptsReducer(
      {},
      {
        type: "stream_batch",
        bucket,
        maxSeq: 1,
        events: [{ type: "session_started", sessionId: "saved" } as StreamEvent],
      },
    );
    diskReads = 0;
    bindEngine = true;
    // As in the app, a journal that is not ready yet is retried (here quickly).
    retryDelays = [5, 5];
    readDisk = async () => oldHistory;
    readSnapshot = async () => emptySnapshot;
    readGoal = async () => ({ ok: true });
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        log: () => {},
        getSessionTranscript: () => {
          diskReads += 1;
          return readDisk();
        },
        subscribeSession: () => readSnapshot(),
        goalGet: () => readGoal(),
      },
    });
  });

  afterEach(async () => {
    await hook?.unmount();
    hook = undefined;
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (savedBridge) Object.defineProperty(window, "codeshell", savedBridge);
    else Reflect.deleteProperty(window, "codeshell");
  });

  test("explicit recovery ignores old cache and cursors, keeps failure locked, and joins every new page", async () => {
    const roots = [0, 1].map(() => mkdtempSync(join(tmpdir(), "codeshell-explicit-hydrate-")));
    const sources = roots.map((root, index) => {
      const manager = new SessionManager(root);
      const session = manager.create(root, "fixture", "fixture", "saved");
      manager.startSessionRun(session.state, "run");
      const writer = new SessionOutputJournal(
        root,
        "saved",
        "run",
        session.transcript.getEvents()[0].id,
      );
      const snapshots = new SessionSnapshotStore({
        coverage: new SessionOutputCoverageStore(() => root),
      });
      for (const event of [
        {
          type: "session_user_message",
          text: `source-${index}`,
          clientMessageId: `client-${index}`,
        },
        { type: "session_started", sessionId: "saved", runId: "run", promptTokens: 0 },
        { type: "stream_request_start", turnNumber: 1, messageId: `reply-${index}` },
        { type: "text_delta", text: `complete-${index}` },
        { type: "turn_complete", reason: "stop" },
      ] as StreamEvent[])
        snapshots.append("saved", { ...event, outputCursor: writer.append(event) });
      return { root, snapshot: snapshots.get("saved") as SessionSnapshot };
    });
    let source = sources[0]!;
    let invalid = true;
    let readPages = 0;
    const joinGate = deferred<SessionSnapshot>();
    try {
      saveTranscript("project", "saved", appendUserMessage(INITIAL_STATE, "stale cache intent", 1));
      readDisk = async () => oldHistory;
      readSnapshot = async () => ({
        ...source.snapshot,
        outputUnpaired: invalid,
        historicalGap: source === sources[1],
      });
      window.codeshell.getSessionOutputJournal = async (_id, options) => {
        readPages++;
        return {
          ...readOutputJournal(source.root, "saved", { ...options, maxFrames: 1 }),
          legacyBaseComplete: true,
          legacyBaseItems: [],
        };
      };
      hook = await renderHook(useHarness);
      await act(flushMicrotasks);
      expect(hook.result.current.historyFailed).toBe(true);
      await act(async () => {
        hook!.result.current.beginOutputHistoryRecovery();
        hook!.result.current.dispatch({
          type: "stream",
          bucket,
          event: { type: "text_delta", text: "retired delivery" } as StreamEvent,
        });
      });
      expect(hook.result.current.outputRecoveryPending).toBe(true);
      expect(hook.result.current.state.messages).toEqual([]);
      expect(hook.result.current.appliedSeqRef.current.has(bucket)).toBe(false);
      source = sources[1]!;
      readSnapshot = () => joinGate.promise;
      readPages = 0;
      await act(async () => {
        hook!.result.current.reloadOutputHistory();
        await flushMicrotasks();
      });
      expect(readPages).toBeGreaterThan(1);
      expect(hook.result.current.outputRecoveryPending).toBe(true);
      expect(hook.result.current.historyLoading).toBe(true);
      await act(async () => {
        joinGate.resolve({ ...source.snapshot, outputUnpaired: true, historicalGap: true });
        await flushMicrotasks();
      });
      expect(hook.result.current.historyFailed).toBe(true);
      expect(hook.result.current.outputRecoveryPending).toBe(true);
      invalid = false;
      readSnapshot = async () => ({ ...source.snapshot, historicalGap: true });
      await act(async () => {
        await hook!.result.current.loadEarlierHistory();
        await flushMicrotasks();
      });
      expect(hook.result.current.historyFailed).toBe(false);
      expect(hook.result.current.outputRecoveryPending).toBe(false);
      expect(hook.result.current.historicalGap).toBe(true);
      expect(hook.result.current.historyHasMore).toBe(false);
      expect(
        hook.result.current.state.messages.some(
          (message) => message.kind === "assistant" && message.text === "complete-1",
        ),
      ).toBe(true);
      expect(JSON.stringify(hook.result.current.state)).not.toContain("stale cache intent");
      const restored = hook.result.current.state;
      await act(async () => {
        hook!.result.current.dispatch({
          type: "stream_batch",
          bucket,
          epoch: source.snapshot.epoch,
          events: [{ type: "text_delta", text: "OLD" } as StreamEvent],
          raw: [
            {
              seq: 9999,
              epoch: source.snapshot.epoch,
              event: {
                type: "text_delta",
                text: "OLD",
                outputCursor: sources[0]!.snapshot.outputCursor,
              } as StreamEvent,
            },
          ],
        });
      });
      expect(hook.result.current.state.messages).toEqual(restored.messages);
      await act(async () => {
        hook!.result.current.setActive("other");
        await flushMicrotasks();
      });
      await act(async () => {
        hook!.result.current.setActive("saved");
        await flushMicrotasks();
      });
      expect(hook.result.current.historicalGap).toBe(true);
      expect(hook.result.current.outputRecoveryPending).toBe(false);
    } finally {
      await hook?.unmount();
      hook = undefined;
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  });

  for (const background of [false, true])
    test(`another window's checkpoint retires ${background ? "inactive" : "active"} cursors and preserves local pending input`, async () => {
      const roots = [0, 1].map(() => mkdtempSync(join(tmpdir(), "other-window-checkpoint-")));
      const sources = roots.map((root, index) => {
        const manager = new SessionManager(root);
        const session = manager.create(root, "fixture", "fixture", "saved");
        manager.startSessionRun(session.state, "run");
        const writer = new SessionOutputJournal(root, "saved", "run");
        const snapshots = new SessionSnapshotStore({
          coverage: new SessionOutputCoverageStore(() => root),
        });
        for (const event of [
          { type: "session_started", sessionId: "saved", promptTokens: 0 },
          { type: "stream_request_start", turnNumber: 1, messageId: `reply-${index}` },
          { type: "text_delta", text: `answer-${index}` },
          { type: "turn_complete", reason: "completed" },
        ] as StreamEvent[])
          snapshots.append("saved", { ...event, outputCursor: writer.append(event) });
        return { root, snapshot: snapshots.get("saved") as SessionSnapshot };
      });
      let source = sources[0]!;
      let notify!: (sessionId: string) => void;
      window.codeshell.onSessionOutputHistoryReset = (listener) => {
        notify = listener;
        return () => {};
      };
      readSnapshot = async () => source.snapshot;
      window.codeshell.getSessionOutputJournal = async (_id, options) => ({
        ...readOutputJournal(source.root, "saved", options),
        legacyBaseComplete: true,
        legacyBaseItems: [],
      });
      try {
        hook = await renderHook(useHarness);
        await act(flushMicrotasks);
        expect(hook.result.current.state.outputCursor).toBe(sources[0]!.snapshot.outputCursor);
        await act(async () => {
          hook!.result.current.dispatch({
            type: "user_message",
            bucket,
            text: "this window's queued input",
            pending: true,
            clientMessageId: "local-pending",
          });
          if (background) hook!.result.current.setActive("other");
          await flushMicrotasks();
        });
        source = sources[1]!;
        await act(async () => {
          notify("saved");
          await flushMicrotasks();
        });
        if (background)
          await act(async () => {
            hook!.result.current.setActive("saved");
            await flushMicrotasks();
          });
        expect(hook.result.current.state.outputCursor).toBe(source.snapshot.outputCursor);
        expect(hook.result.current.state.messages).toContainEqual(
          expect.objectContaining({ kind: "assistant", text: "answer-1" }),
        );
        expect(hook.result.current.state.messages).toContainEqual(
          expect.objectContaining({
            kind: "user",
            clientMessageId: "local-pending",
            pending: true,
          }),
        );
        expect(hook.result.current.historyFailed).toBe(false);
      } finally {
        await hook?.unmount();
        hook = undefined;
        for (const root of roots) rmSync(root, { recursive: true, force: true });
      }
    });

  test("existing hydration recovers a long prefix and reconnects through the v2 journal without duplicating output", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-hydrate-journal-"));
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "saved");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(
      root,
      "saved",
      "run",
      session.transcript.getEvents()[0].id,
    );
    const snapshots = new SessionSnapshotStore({
      maxPerSession: 3,
      coverage: new SessionOutputCoverageStore(() => root),
    });
    const publish = (event: StreamEvent) =>
      snapshots.append("saved", { ...event, outputCursor: writer.append(event) });
    try {
      let status!: (status: "ready" | "reconnecting") => void;
      window.codeshell.onDesktopHostStatus = (cb) => {
        status = cb;
        cb("ready");
        return () => {};
      };
      let resync!: (sessionIds: string[]) => void;
      window.codeshell.onStreamResync = (cb) => {
        resync = cb;
        return () => {};
      };
      initial = {};
      readDisk = async () => [];
      const persisted = deferred<{ value: string | null; hasEarlier: boolean }>();
      installSnapshotReader(() => persisted.promise);
      let journalReads = 0;
      let snapshotReads = 0;
      publish({ type: "session_user_message", text: "question", clientMessageId: "client" });
      publish({ type: "session_started", sessionId: "saved", runId: "run", promptTokens: 0 });
      const provenance = {
        schemaVersion: 1,
        cli: "codex",
        observedAt: 123,
        capture: "completion",
        files: [
          {
            path: "gone.ts",
            absolutePath: "/removed-worktree/gone.ts",
            presence: "present",
            versionStatus: "recorded",
            contentRef: {
              kind: "git-blob",
              commit: "a".repeat(40),
              blob: "b".repeat(40),
              repoPath: "gone.ts",
              worktreePath: "/removed-worktree",
              linkedWorktree: true,
              branch: "fixture",
              repositoryId: "c".repeat(64),
            },
          },
        ],
      } as const;
      publish({
        type: "background_agent_completed",
        agentId: "external",
        description: "external files",
        status: "completed",
        workKind: "cc",
        cwd: "/removed-worktree",
        changedFiles: ["gone.ts"],
        changedFilesProvenance: provenance as any,
        enqueuedAt: 123,
        originClientMessageId: "client",
      });
      publish({ type: "stream_request_start", turnNumber: 1, messageId: "durable-reply" });
      const parts = Array.from({ length: 12 }, (_, index) => `${index}汉🙂`);
      for (const text of parts) publish({ type: "text_delta", text });
      readSnapshot = async () => {
        snapshotReads++;
        return snapshots.get("saved") as SessionSnapshot;
      };
      window.codeshell.getSessionOutputJournal = async (_id, options) => {
        journalReads++;
        return {
          ...readOutputJournal(root, "saved", { ...options, maxFrames: 128 }),
          legacyBaseComplete: true,
          legacyBaseItems: [],
        };
      };
      hook = await renderHook(useHarness);
      // A slow cache no longer holds up journal replay. The live snapshot is
      // still joined after the cache resolves so its cursor stays current.
      expect(journalReads).toBeGreaterThan(0);
      expect(snapshotReads).toBe(0);
      await act(async () => {
        persisted.resolve({ value: null, hasEarlier: false });
        await flushMicrotasks();
      });
      expect(diskReads).toBe(0);
      expect(hook.result.current.state.messages).toContainEqual(
        expect.objectContaining({
          id: "durable-reply",
          text: parts.join(""),
          done: false,
        }),
      );
      const marker = hook.result.current.state.messages.find(
        (message) => message.kind === "system" && message.externalFileChanges,
      );
      expect(marker).toMatchObject({ externalFileChanges: { provenance } });
      const card = hook.result.current.state.messages.find(
        (message) => message.kind === "files_changed",
      );
      expect(card).toMatchObject({
        files: [
          {
            path: "/removed-worktree/gone.ts",
            origin: { sourceId: "external", ref: provenance.files[0] },
          },
        ],
      });
      expect(hook.result.current.awaitingHydration).toBe(false);
      expect(hook.result.current.state.outputCursor).toBe(snapshots.get("saved").outputCursor);
      expect(hook.result.current.busyKeys.has(bucket)).toBe(true);
      expect(
        hook.result.current.state.messages.filter((message) => message.kind === "turn_end"),
      ).toEqual([]);
      await act(async () => {
        status("reconnecting");
        for (const text of [" A", " B", " C", " D"]) publish({ type: "text_delta", text });
        publish({ type: "turn_complete", reason: "completed" });
        status("ready");
        await flushMicrotasks();
      });
      const replies = hook.result.current.state.messages.filter(
        (message) => message.id === "durable-reply",
      );
      expect(replies).toEqual([
        expect.objectContaining({ text: parts.join("") + " A B C D", done: true }),
      ]);
      expect(hook.result.current.state.outputCursor).toBe(snapshots.get("saved").outputCursor);
      expect(hook.result.current.state.turnEpoch).toBe(1);
      // Output the Host withheld from a lagging window comes back by resync;
      // a resync naming other sessions leaves this one alone.
      const readsBefore = journalReads;
      await act(async () => {
        resync(["other"]);
        await flushMicrotasks();
      });
      expect(journalReads).toBe(readsBefore);
      await act(async () => {
        publish({ type: "session_user_message", text: "again", clientMessageId: "client-2" });
        publish({ type: "stream_request_start", turnNumber: 2, messageId: "missed-reply" });
        publish({ type: "text_delta", text: "withheld" });
        resync(["saved"]);
        await flushMicrotasks();
      });
      expect(journalReads).toBeGreaterThan(readsBefore);
      expect(hook.result.current.state.messages).toContainEqual(
        expect.objectContaining({ id: "missed-reply", text: "withheld" }),
      );
      expect(
        hook.result.current.state.messages.filter((message) => message.id === "durable-reply"),
      ).toHaveLength(1);
    } finally {
      await hook?.unmount();
      hook = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["early", "late", "after-join"] as const)(
    "joins independent live output exactly once (recent page timing: %s)",
    async (when) => {
      const root = mkdtempSync(join(tmpdir(), "codeshell-hydrate-preview-"));
      const manager = new SessionManager(root);
      const session = manager.create(root, "fixture", "fixture", "saved");
      manager.startSessionRun(session.state, "run");
      const writer = new SessionOutputJournal(
        root,
        "saved",
        "run",
        session.transcript.getEvents()[0].id,
      );
      const snapshots = new SessionSnapshotStore({
        coverage: new SessionOutputCoverageStore(() => root),
      });
      const publish = (event: StreamEvent) => {
        const durable = { ...event, outputCursor: writer.append(event) };
        const { seq } = snapshots.append("saved", durable);
        return { event: durable, seq };
      };
      try {
        initial = {};
        const journal = deferred<void>();
        const journalStarted = deferred<void>();
        const recent = deferred<SessionTranscriptPage>();
        const writes: unknown[] = [];
        installSnapshotReader(async () => ({ value: null, hasEarlier: false }));
        window.codeshell.sessionCatalog!.writeTranscript = async (request) => {
          writes.push(request);
        };
        const reads: number[] = [];
        const recentPage: SessionTranscriptPage = {
          items: [
            { kind: "user", text: "Recent saved request", clientMessageId: "recent", timestamp: 2 },
          ],
          loadedBytes: INITIAL_CHAT_HISTORY_BYTES,
          hasMore: true,
        };
        window.codeshell.getSessionTranscriptPage = async (_id, options) => {
          reads.push(options!.maxBytes!);
          return when === "early" ? recentPage : recent.promise;
        };
        publish({
          type: "session_user_message",
          text: "Older durable request",
          clientMessageId: "old",
        });
        publish({
          type: "session_user_message",
          text: "Recent saved request",
          clientMessageId: "recent",
        });
        readSnapshot = async () => snapshots.get("saved") as SessionSnapshot;
        window.codeshell.getSessionOutputJournal = async (_id, options) => {
          journalStarted.resolve();
          await journal.promise;
          return {
            ...readOutputJournal(root, "saved", options),
            legacyBaseComplete: true,
            legacyBaseItems: [],
          };
        };
        hook = await renderHook(useHarness);
        expect(reads).toEqual([INITIAL_CHAT_HISTORY_BYTES]);
        if (when !== "early") {
          expect(hook.result.current.displayMessages).toBeUndefined();
          await act(async () => {
            // The read hasn't resolved, but expiration still lets recovery start.
            await journalStarted.promise;
            if (when === "late") recent.resolve(recentPage);
            await flushMicrotasks();
          });
        }
        if (when !== "after-join") {
          expect(hook.result.current.displayMessages).toMatchObject([
            { text: "Recent saved request" },
          ]);
          expect(hook.result.current.awaitingHydration).toBe(false);
          expect(hook.result.current.historyHasMore).toBe(true);
        }
        expect(hook.result.current.state.messages).toEqual([]);
        expect(hook.result.current.state.outputCursor).toBeUndefined();
        const raw = [
          publish({ type: "session_user_message", text: "Live request", clientMessageId: "live" }),
          publish({ type: "session_started", sessionId: "saved", runId: "run", promptTokens: 0 }),
          publish({ type: "stream_request_start", turnNumber: 1, messageId: "live-answer" }),
          publish({ type: "text_delta", text: "Live answer while opening" }),
        ];
        await act(async () => {
          hook!.result.current.dispatch({
            type: "stream_batch",
            bucket,
            events: raw.map(({ event }) => event),
            maxSeq: raw.at(-1)!.seq,
            epoch: snapshots.get("saved").epoch,
            raw,
          });
          await flushMicrotasks();
          await flushSessionPersistence();
        });
        expect(
          hook.result.current.displayMessages ?? hook.result.current.state.messages,
        ).toMatchObject([
          ...(when === "after-join" ? [] : [{ text: "Recent saved request" }]),
          { text: "Live request" },
          { id: "live-answer", text: "Live answer while opening" },
        ]);
        expect(hook.result.current.appliedSeqRef.current.has(bucket)).toBe(false);
        expect(writes).toEqual([]);
        await act(async () => {
          journal.resolve();
          await flushMicrotasks();
        });
        expect(hook.result.current.displayMessages).toBeUndefined();
        expect(hook.result.current.state.messages).toMatchObject([
          { text: "Older durable request" },
          { text: "Recent saved request" },
          { text: "Live request" },
          { id: "live-answer", text: "Live answer while opening" },
        ]);
        expect(hook.result.current.state.outputCursor).toBe(snapshots.get("saved").outputCursor);
        expect(reads).toEqual([INITIAL_CHAT_HISTORY_BYTES]);
        if (when === "after-join") {
          await act(async () => {
            recent.resolve(recentPage);
            await flushMicrotasks();
          });
          expect(hook.result.current.displayMessages).toBeUndefined();
          expect(hook.result.current.historyHasMore).toBe(false);
        }
      } finally {
        await hook?.unmount();
        hook = undefined;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  for (const mode of [
    "normal",
    "attachment-only",
    "injected",
    "agent",
    "steer",
    "steer-text",
  ] as const) {
    test(`existing hydration preserves actual Engine ${mode} input display after RAM eviction`, async () => {
      const fixture = await outputUserInputFixture(mode);
      const steering = mode === "steer" || mode === "steer-text";
      const snapshots = new SessionSnapshotStore({
        maxPerSession: 3,
        coverage: new SessionOutputCoverageStore(() => fixture.sessionRoot),
      });
      for (const event of fixture.events) snapshots.append("saved", event);
      try {
        initial = {};
        readDisk = async () => [];
        readSnapshot = async () => snapshots.get("saved") as SessionSnapshot;
        window.codeshell.getSessionOutputJournal = async (_id, options) => {
          const page = readOutputJournal(fixture.sessionRoot, "saved", {
            ...options,
            maxFrames: 2,
          });
          const base = readOutputJournalLegacyBase(
            fixture.sessionRoot,
            "saved",
            page.legacyBaseThroughEventId,
          );
          return {
            ...page,
            legacyBaseComplete: base.complete,
            legacyBaseItems: transcriptToFoldItems(
              base.events.map((event) => JSON.stringify(event)).join("\n"),
            ),
          };
        };
        hook = await renderHook(useHarness);
        await act(async () => {
          await flushMicrotasks();
        });
        expect(hook.result.current.awaitingHydration).toBe(false);
        const users = hook.result.current.state.messages.filter(
          (message) => message.kind === "user",
        );
        if (mode === "injected" || mode === "agent") {
          expect(users).toEqual([
            expect.objectContaining({ text: "", injected: true, clientMessageId: "fixture-input" }),
          ]);
          expect(JSON.stringify(hook.result.current.state)).not.toContain("PRIVATE_MACHINE_INPUT");
        } else {
          expect(users).toHaveLength(steering ? 2 : 1);
          expect(users.at(-1)).toMatchObject({
            text: fixture.prompt,
            clientMessageId: steering ? "fixture-steer-client" : "fixture-input",
            ...(steering ? { steerId: "fixture-steer", injected: true, pending: false } : {}),
            ...(mode === "steer-text"
              ? {}
              : {
                  attachments: fixture.attachments.map((attachment) => ({
                    kind: attachment.kind,
                    path: attachment.path,
                    absPath: attachment.absPath,
                    sessionId: "saved",
                    originalName: attachment.originalName,
                    size: attachment.size,
                    mime: attachment.mime,
                  })),
                }),
          });
        }
        if (steering) {
          const live = fixture.events.reduce(
            (state, event) => applyStreamEvent(state, event),
            INITIAL_STATE,
          );
          const display = (messages: typeof live.messages) =>
            messages
              .filter((message) => message.kind === "user" && message.steerId === "fixture-steer")
              .map(({ id: _id, createdAt: _createdAt, ...message }) => message);
          expect(display(live.messages)).toEqual(display(hook.result.current.state.messages));
        }
        expect(hook.result.current.state.outputCursor).toBe(snapshots.get("saved").outputCursor);
      } finally {
        await hook?.unmount();
        hook = undefined;
        fixture.cleanup();
      }
    });
  }

  test("real child forwarding preserves input origin without changing the parent user feed", () => {
    const parent = appendUserMessage(
      { ...INITIAL_STATE, sessionId: "saved" },
      "parent question",
      1,
      false,
      false,
      undefined,
      false,
      "parent-submit",
    );
    const events = outputForwardedInputFixture();
    expect(events[0]).toMatchObject({
      agentId: "child-agent",
      sessionId: "child-session",
      id: "child-queue",
      clientMessageId: "parent-submit",
    });
    expect(events[2]).toMatchObject({
      type: "session_user_message",
      agentId: "child-agent",
      sessionId: "child-session",
      clientMessageId: "child-submit",
    });
    expect(events[1]).toMatchObject({
      type: "session_user_message",
      agentId: "child-agent",
      sessionId: "child-session",
      clientMessageId: "parent-submit",
    });
    expect(
      applyStreamEvent(INITIAL_STATE, { ...events[1], agentId: undefined } as StreamEvent).messages,
    ).toHaveLength(1);
    expect(events.reduce((state, event) => applyStreamEvent(state, event), parent)).toBe(parent);
  });

  test("replays an older cache prefix before merging a completed steer reply from disk", async () => {
    const epoch = "main";
    const identity = { runId: "run", clientMessageId: "first-client" };
    const events = [
      { type: "session_started", sessionId: "saved" },
      { type: "stream_request_start", turnNumber: 1, messageId: "first-reply" },
      { type: "text_delta", text: "first reply" },
      { type: "steer_injected", id: "second-steer", text: "continue" },
      { type: "stream_request_start", turnNumber: 2, messageId: "second-reply" },
      { type: "text_delta", text: "final " },
      { type: "text_delta", text: "reply" },
      { type: "turn_complete", reason: "completed" },
    ].map((event) => ({ ...event, ...identity }) as StreamEvent);
    const first: FoldItem = { kind: "user", text: "continue", clientMessageId: "first-client" };
    const second: FoldItem = {
      kind: "user",
      text: "continue",
      clientMessageId: "second-client",
      steerId: "second-steer",
    };
    let saved = foldTranscript([first]);
    for (const [index, event] of events.slice(0, 6).entries())
      saved = transcriptsReducer(
        { [bucket]: saved },
        {
          type: "stream_batch",
          bucket,
          events: [event],
          epoch,
          maxSeq: index + 1,
        },
      )[bucket]!;
    const serialized = JSON.stringify(saved);
    initial = {};
    installSnapshotReader(async () => ({ value: serialized, hasEarlier: false }));
    readDisk = async () => [
      first,
      { kind: "stream", event: { type: "stream_request_start", turnNumber: 1 } },
      { kind: "stream", event: { type: "text_delta", text: "first reply" } },
      { kind: "stream", event: { type: "turn_complete", reason: "completed" } },
      second,
      { kind: "stream", event: { type: "stream_request_start", turnNumber: 2 } },
      { kind: "stream", event: { type: "text_delta", text: "final reply" } },
      { kind: "stream", event: { type: "turn_complete", reason: "completed" } },
    ];
    readSnapshot = async () => ({
      epoch,
      nextSeq: events.length + 1,
      topLevelRunning: false,
      events: events.map((event, index) => ({ event, seq: index + 1 })),
    });
    hook = await renderHook(useHarness);
    const state = hook.result.current.state;
    expect(state.messages.filter((m) => m.kind === "user").map((m) => m.clientMessageId)).toEqual([
      "first-client",
      "second-client",
    ]);
    expect(state.messages.filter((m) => m.kind === "assistant").map((m) => m.text)).toEqual([
      "first reply",
      "final reply",
    ]);
    expect(state.snapshotSeq).toBe(events.length);
    expect(state.streamingAssistantId).toBeNull();
    expect(JSON.stringify(saved)).toBe(serialized);
  });

  test("loads history even when a background session_started already created an empty bucket", async () => {
    hook = await renderHook(useHarness);
    expect(hook.result.current.state.messages).toMatchObject([
      { kind: "user", text: "Previous conversation" },
    ]);
    expect(diskReads).toBe(1);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 2,
        events: [{ type: "usage_update", promptTokens: 8 } as StreamEvent],
      });
      await flushMicrotasks();
    });
    await hook.rerender();
    expect(diskReads).toBe(1);
    await act(async () => {
      hook!.result.current.setActive("other");
      await flushMicrotasks();
    });
    await act(async () => {
      hook!.result.current.setActive("saved");
      await flushMicrotasks();
    });
    expect(diskReads).toBe(2);
  });

  test("preserves live batches during disk, snapshot, and goal reads without replaying the live turn", async () => {
    const disk = deferred<FoldItem[]>();
    const snapshot = deferred<SessionSnapshot>();
    const goal = deferred<Record<string, unknown>>();
    readDisk = () => disk.promise;
    readSnapshot = () => snapshot.promise;
    readGoal = () => goal.promise;
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 3,
        raw: [
          {
            seq: 2,
            event: {
              type: "stream_request_start",
              turnNumber: 1,
              messageId: "live",
            } as StreamEvent,
          },
          { seq: 3, event: { type: "text_delta", text: "first" } as StreamEvent },
        ],
        events: [
          { type: "stream_request_start", turnNumber: 1, messageId: "live" } as StreamEvent,
          { type: "text_delta", text: "first" } as StreamEvent,
        ],
      });
      disk.resolve(oldHistory);
      await flushMicrotasks();
    });
    expect(diskReads).toBe(1);
    await act(async () => {
      snapshot.resolve({
        nextSeq: 4,
        topLevelRunning: true,
        events: [
          { seq: 2, event: { type: "stream_request_start", turnNumber: 1, messageId: "live" } },
          { seq: 3, event: { type: "text_delta", text: "first" } },
        ],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 4,
        events: [{ type: "text_delta", text: " second" } as StreamEvent],
      });
      goal.resolve({ ok: true, goal: "Saved objective", goalId: "goal", revision: 1 });
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toMatchObject([
      { kind: "user", text: "Previous conversation" },
      { kind: "assistant", id: "live", text: "first second" },
    ]);
    expect(hook.result.current.state.streamingAssistantId).toBe("live");
    expect(hook.result.current.state.activeGoal?.objective).toBe("Saved objective");
    expect(diskReads).toBe(1);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 5,
        events: [{ type: "text_delta", text: " third" } as StreamEvent],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages[1]).toMatchObject({ text: "first second third" });
  });

  test("does not overwrite cached history before the disk read finishes", async () => {
    saveTranscript("project", "saved", foldTranscript(oldHistory));
    const disk = deferred<FoldItem[]>();
    readDisk = () => disk.promise;
    hook = await renderHook(useHarness);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 650));
    });
    expect(loadTranscript("project", "saved").messages).toMatchObject([
      { text: "Previous conversation" },
    ]);
    await act(async () => {
      disk.resolve(oldHistory);
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toHaveLength(1);
  });

  test("quit flush persists the latest input before the debounced snapshot save", async () => {
    installSnapshotReader(async () => ({ value: null, hasEarlier: false }));
    const writes: string[] = [];
    window.codeshell.sessionCatalog!.writeTranscript = async ({ value }) => {
      writes.push(value);
    };
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "user_message",
        bucket,
        text: "Do not lose the last input",
        clientMessageId: "last-input",
      });
      await flushMicrotasks();
    });
    expect(writes).toHaveLength(0);
    await flushSessionPersistence();
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!).messages.at(-1)).toMatchObject({
      text: "Do not lose the last input",
      clientMessageId: "last-input",
    });
  });

  test("quit flush includes a conversation switched away from before its save timer fired", async () => {
    installSnapshotReader(async () => ({ value: null, hasEarlier: false }));
    const writes = new Map<string, string>();
    window.codeshell.sessionCatalog!.writeTranscript = async ({ sessionId, value }) => {
      writes.set(sessionId, value);
    };
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "user_message",
        bucket,
        text: "Background input",
        clientMessageId: "background-input",
      });
      hook!.result.current.setActive("other");
      await flushMicrotasks();
    });
    await flushSessionPersistence();
    expect(writes.has("saved")).toBe(true);
    expect(JSON.parse(writes.get("saved")!).messages.at(-1)).toMatchObject({
      text: "Background input",
      clientMessageId: "background-input",
    });
  });

  test("commits snapshot state and its replay cursor together without waiting for goal metadata", async () => {
    initial = {};
    const goal = deferred<Record<string, unknown>>();
    readGoal = () => goal.promise;
    readSnapshot = async () => ({
      nextSeq: 11,
      topLevelRunning: false,
      events: [{ seq: 10, event: { type: "usage_update", promptTokens: 12 } }],
    });
    hook = await renderHook(useHarness);
    expect(hook.result.current.appliedSeqRef.current.get(bucket)).toBe(10);
    expect(hook.result.current.state.snapshotSeq).toBe(10);
    await act(async () => {
      goal.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(hook.result.current.appliedSeqRef.current.get(bucket)).toBe(10);
    expect(hook.result.current.state.snapshotSeq).toBe(10);
  });

  test("retains the snapshot prefix and a first live delta while goal metadata is pending", async () => {
    initial = {};
    const goal = deferred<Record<string, unknown>>();
    readGoal = () => goal.promise;
    readSnapshot = async () => ({
      nextSeq: 11,
      topLevelRunning: true,
      events: [
        { seq: 9, event: { type: "stream_request_start", turnNumber: 1, messageId: "recovered" } },
        { seq: 10, event: { type: "text_delta", text: "Snapshot prefix" } },
      ],
    });
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 11,
        events: [{ type: "text_delta", text: " and live tail" } as StreamEvent],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      goal.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ id: "recovered", text: "Snapshot prefix and live tail" }),
    );
    expect(hook.result.current.state.snapshotSeq).toBe(11);
  });

  test("recovers a missing stream prefix when a live delta arrives before the subscription snapshot", async () => {
    initial = {};
    const snapshot = deferred<SessionSnapshot>();
    readSnapshot = () => snapshot.promise;
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 11,
        events: [{ type: "text_delta", text: " and live tail" } as StreamEvent],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      snapshot.resolve({
        nextSeq: 11,
        topLevelRunning: true,
        events: [
          {
            seq: 9,
            event: { type: "stream_request_start", turnNumber: 1, messageId: "recovered" },
          },
          { seq: 10, event: { type: "text_delta", text: "Snapshot prefix" } },
        ],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ id: "recovered", text: "Snapshot prefix and live tail" }),
    );
    expect(hook.result.current.state.snapshotSeq).toBe(11);
  });

  test("a cancelled hydration cannot advance the replay cursor after a session switch", async () => {
    initial = {};
    const oldSnapshot = deferred<SessionSnapshot>();
    let subscriptions = 0;
    readSnapshot = () =>
      ++subscriptions === 1 ? oldSnapshot.promise : Promise.resolve(emptySnapshot);
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.setActive("other");
      await flushMicrotasks();
    });
    await act(async () => {
      oldSnapshot.resolve({
        nextSeq: 101,
        topLevelRunning: false,
        events: [{ seq: 100, event: { type: "usage_update", promptTokens: 12 } }],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.appliedSeqRef.current.has(bucket)).toBe(false);
    expect(hook.result.current.transcripts[bucket]).toBeUndefined();
  });

  test("a cancelled output recovery does not read the old session's fallback window", async () => {
    initial = {};
    const snapshot = deferred<SessionSnapshot>();
    installUnpairedOutput();
    let savedSnapshotRequested = false;
    window.codeshell.subscribeSession = async (id) => {
      if (id !== "saved") return emptySnapshot;
      savedSnapshotRequested = true;
      return snapshot.promise;
    };
    const savedReads: number[] = [];
    window.codeshell.getSessionTranscriptPage = async (id, options) => {
      if (id === "saved") savedReads.push(options!.maxBytes!);
      return {
        items: oldHistory,
        loadedBytes: INITIAL_CHAT_HISTORY_BYTES,
        hasMore: id === "saved",
      };
    };
    hook = await renderHook(useHarness);
    expect(savedSnapshotRequested).toBe(true);
    await act(async () => {
      hook!.result.current.setActive("other");
      await flushMicrotasks();
    });
    await act(async () => {
      snapshot.resolve({ ...emptySnapshot, outputUnpaired: true });
      await flushMicrotasks();
    });
    expect(savedReads).toEqual([INITIAL_CHAT_HISTORY_BYTES]);
    expect(hook.result.current.transcripts[bucket]).toBeUndefined();
  });

  test("a failed subscription leaves the raw live tail available to a manual retry", async () => {
    initial = {};
    let reads = 0;
    readSnapshot = async () => {
      if (++reads === 1) throw new Error("worker connection unavailable");
      return {
        nextSeq: 11,
        topLevelRunning: true,
        events: [
          {
            seq: 9,
            event: { type: "stream_request_start", turnNumber: 1, messageId: "recovered" },
          },
          { seq: 10, event: { type: "text_delta", text: "Snapshot prefix" } },
        ],
      };
    };
    hook = await renderHook(useHarness);
    expect(hook.result.current.historyFailed).toBe(true);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 11,
        events: [{ type: "text_delta", text: " and live tail" } as StreamEvent],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(hook.result.current.historyFailed).toBe(false);
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ id: "recovered", text: "Snapshot prefix and live tail" }),
    );
  });

  test("a read the Host withdrew while a new session gained its window is retried, not failed", async () => {
    initial = {};
    let reads = 0;
    readSnapshot = async () => {
      // A first send claims the unowned session while hydration reads it.
      if (++reads === 1) throw new Error("Desktop Host authority was revoked (-32010)");
      return {
        nextSeq: 2,
        topLevelRunning: false,
        events: [
          {
            seq: 1,
            event: { type: "stream_request_start", turnNumber: 1, messageId: "claimed" },
          },
        ],
      };
    };
    hook = await renderHook(useHarness);
    expect(hook.result.current.historyFailed).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await flushMicrotasks();
    });
    expect(reads).toBe(2);
    expect(hook.result.current.historyFailed).toBe(false);
    expect(hook.result.current.historyLoading).toBe(false);
  });

  test("a non-revocation snapshot failure is not retried", async () => {
    initial = {};
    // Retries are on: only a journal that is not ready yet is retried.
    retryDelays = [5, 5];
    let reads = 0;
    readSnapshot = async () => {
      reads++;
      throw new Error("worker connection unavailable");
    };
    hook = await renderHook(useHarness);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await flushMicrotasks();
    });
    expect(reads).toBe(1);
    expect(hook.result.current.historyFailed).toBe(true);
  });

  // A new Session can commit its journal identity before the journal can be
  // read back, and before Main has seen any of its output.
  function journalNotReadyAtFirst(root: string, notReadyReads: number) {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "saved");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "saved", "run");
    const snapshots = new SessionSnapshotStore({
      coverage: new SessionOutputCoverageStore(() => root),
    });
    for (const event of [
      { type: "session_started", sessionId: "saved", promptTokens: 0 },
      { type: "stream_request_start", turnNumber: 1, messageId: "first-reply" },
      { type: "text_delta", text: "first answer" },
    ] as StreamEvent[])
      snapshots.append("saved", { ...event, outputCursor: writer.append(event) });
    const ready = snapshots.get("saved") as SessionSnapshot;
    let journalReads = 0;
    window.codeshell.getSessionOutputJournal = async (_id, options) =>
      ++journalReads <= notReadyReads
        ? { version: 1, status: "unavailable", frames: [], complete: false }
        : {
            ...readOutputJournal(root, "saved", options),
            legacyBaseComplete: true,
            legacyBaseItems: [],
          };
    readSnapshot = async () =>
      journalReads <= notReadyReads
        ? {
            epoch: ready.epoch,
            events: [],
            nextSeq: 1,
            topLevelRunning: false,
            outputJournalIdentity: ready.outputJournalIdentity,
            outputCoverageIdentity: ready.outputCoverageIdentity,
          }
        : ready;
    return { journalReads: () => journalReads };
  }

  test("a journal that is not ready yet is loaded again quietly instead of shown as failed", async () => {
    const root = mkdtempSync(join(tmpdir(), "journal-not-ready-"));
    try {
      initial = {};
      retryDelays = [20, 20];
      // The first load reads twice before giving up; the retry finds the journal.
      const journal = journalNotReadyAtFirst(root, 2);
      hook = await renderHook(useHarness);
      expect(hook.result.current.historyFailed).toBe(false);
      expect(hook.result.current.historyLoading).toBe(true);
      await waitInSteps(150);
      expect(journal.journalReads()).toBeGreaterThan(2);
      expect(hook.result.current.historyFailed).toBe(false);
      expect(hook.result.current.historyLoading).toBe(false);
      expect(hook.result.current.state.messages).toContainEqual(
        expect.objectContaining({ kind: "assistant", text: "first answer" }),
      );
    } finally {
      await hook?.unmount();
      hook = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a journal that never becomes readable is reported only once its retries run out", async () => {
    const root = mkdtempSync(join(tmpdir(), "journal-never-ready-"));
    try {
      initial = {};
      retryDelays = [20, 20];
      const journal = journalNotReadyAtFirst(root, Number.POSITIVE_INFINITY);
      hook = await renderHook(useHarness);
      expect(hook.result.current.historyFailed).toBe(false);
      await waitInSteps(300);
      // Two reads per load: the first load and its two retries.
      expect(journal.journalReads()).toBe(6);
      expect(hook.result.current.historyFailed).toBe(true);
      expect(hook.result.current.historyLoading).toBe(false);
    } finally {
      await hook?.unmount();
      hook = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a switched-away recovery completes only its retained raw tail in the background", async () => {
    initial = {};
    const snapshot = deferred<SessionSnapshot>();
    let reads = 0;
    readSnapshot = () => (++reads === 1 ? snapshot.promise : Promise.resolve(emptySnapshot));
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 11,
        events: [{ type: "text_delta", text: " and tail" } as StreamEvent],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook!.result.current.setActive("other");
      await flushMicrotasks();
    });
    await act(async () => {
      snapshot.resolve({
        nextSeq: 11,
        topLevelRunning: false,
        events: [
          {
            seq: 9,
            event: { type: "stream_request_start", turnNumber: 1, messageId: "recovered" },
          },
          { seq: 10, event: { type: "text_delta", text: "prefix" } },
        ],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.transcripts[bucket]?.messages).toContainEqual(
      expect.objectContaining({ id: "recovered", text: "prefix and tail" }),
    );
    expect(hook.result.current.state.messages).not.toContainEqual(
      expect.objectContaining({ id: "recovered" }),
    );
  });

  test("does not restore stale running status after a live completion during goal lookup", async () => {
    const goal = deferred<Record<string, unknown>>();
    readSnapshot = async () => ({ events: [], nextSeq: 2, topLevelRunning: true });
    readGoal = () => goal.promise;
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 2,
        events: [{ type: "turn_complete" } as StreamEvent],
      });
      hook!.result.current.setBusyForKey(bucket, false);
      goal.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(hook.result.current.busyKeys.has(bucket)).toBe(false);
  });

  test("keeps the cache and avoids a retry loop when the authoritative history read fails", async () => {
    const cached = foldTranscript(oldHistory);
    saveTranscript("project", "saved", cached);
    readDisk = async () => {
      throw new Error("temporarily unavailable");
    };
    hook = await renderHook(useHarness);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 2,
        events: [{ type: "usage_update", promptTokens: 8 } as StreamEvent],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 650));
    });
    expect(diskReads).toBe(1);
    expect(loadTranscript("project", "saved")).toEqual(cached);
  });

  test("shows older saved tools after a coverage failure without authenticating or overwriting the cache", async () => {
    initial = {};
    const cached = {
      ...foldTranscript([
        ...oldHistory,
        {
          kind: "user",
          text: "Cached request awaiting disk",
          clientMessageId: "cached-request",
          timestamp: 3,
        },
      ]),
      sessionId: "saved",
      turnEpoch: 1,
    };
    const original = JSON.stringify(cached);
    const cachedReads: number[] = [];
    installSnapshotReader(async ({ maxBytes }) => {
      cachedReads.push(maxBytes!);
      return { value: original, hasEarlier: maxBytes === INITIAL_CHAT_HISTORY_BYTES };
    });
    const writes: unknown[] = [];
    window.codeshell.sessionCatalog!.writeTranscript = async (request) => {
      writes.push(request);
    };
    const reads: number[] = [];
    const fallbackBytes = 128 * 1024 * 1024;
    window.codeshell.getSessionTranscriptPage = async (_id, options) => {
      const maxBytes = options!.maxBytes!;
      reads.push(maxBytes);
      return {
        items: maxBytes === fallbackBytes ? olderToolHistory : oldHistory,
        loadedBytes: maxBytes,
        hasMore: maxBytes !== fallbackBytes,
      };
    };
    installUnpairedOutput();
    hook = await renderHook(useHarness);
    expect(reads).toEqual([INITIAL_CHAT_HISTORY_BYTES, fallbackBytes]);
    expect(cachedReads).toEqual(reads);
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        id: "earlier-tool",
        result: "Earlier saved result",
        status: "succeeded",
      }),
    );
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ clientMessageId: "cached-request" }),
    );
    expect(hook.result.current.historyFailed).toBe(true);
    expect(hook.result.current.historyHasMore).toBe(false);
    expect(hook.result.current.state.outputCursor).toBeUndefined();
    await act(async () => {
      await flushSessionPersistence();
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(reads).toEqual([
      INITIAL_CHAT_HISTORY_BYTES,
      fallbackBytes,
      INITIAL_CHAT_HISTORY_BYTES,
      fallbackBytes,
    ]);
    expect(hook.result.current.historyFailed).toBe(true);
    expect(
      hook.result.current.state.messages.filter((message) => message.id === "earlier-tool"),
    ).toHaveLength(1);
    expect(hook.result.current.state.sessionId).toBe("saved");
    expect(hook.result.current.state.turnEpoch).toBeGreaterThan(0);
    await act(async () => {
      hook!.result.current.setActive("other");
      await flushMicrotasks();
      await flushSessionPersistence();
    });
    expect(writes).toEqual([]);
    expect(JSON.stringify(cached)).toBe(original);
  });

  test("recovers older tool activity without a renderer cache and keeps the fallback bound visible", async () => {
    initial = {};
    const reads: number[] = [];
    window.codeshell.getSessionTranscriptPage = async (_id, options) => {
      const maxBytes = options!.maxBytes!;
      reads.push(maxBytes);
      return {
        items: reads.length === 1 ? oldHistory : olderToolHistory,
        loadedBytes: maxBytes,
        hasMore: true,
      };
    };
    installUnpairedOutput();
    hook = await renderHook(useHarness);
    expect(reads).toEqual([INITIAL_CHAT_HISTORY_BYTES, 128 * 1024 * 1024]);
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ kind: "tool", id: "earlier-tool", status: "succeeded" }),
    );
    expect(hook.result.current.historyFailed).toBe(true);
    expect(hook.result.current.historyLimitReached).toBe(true);
    expect(hook.result.current.state.outputCursor).toBeUndefined();
  });

  test("retains new live messages while the larger coverage-failure fallback is pending", async () => {
    initial = {};
    const fallback = deferred<SessionTranscriptPage>();
    let reads = 0;
    window.codeshell.getSessionTranscriptPage = async () => {
      if (++reads === 2) return fallback.promise;
      return { items: oldHistory, loadedBytes: INITIAL_CHAT_HISTORY_BYTES, hasMore: true };
    };
    installUnpairedOutput();
    hook = await renderHook(useHarness);
    expect(reads).toBe(2);
    await act(async () => {
      hook!.result.current.dispatch({
        type: "user_message",
        bucket,
        text: "New request during fallback",
        clientMessageId: "live-request",
      });
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 3,
        events: [
          { type: "stream_request_start", turnNumber: 2, messageId: "live-fallback" },
          { type: "text_delta", text: "New live answer" },
        ] as StreamEvent[],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      fallback.resolve({
        items: olderToolHistory,
        loadedBytes: 128 * 1024 * 1024,
        hasMore: false,
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ kind: "tool", id: "earlier-tool" }),
    );
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ kind: "user", clientMessageId: "live-request" }),
    );
    expect(hook.result.current.state.messages).toContainEqual(
      expect.objectContaining({ id: "live-fallback", text: "New live answer" }),
    );
    expect(hook.result.current.state.streamingAssistantId).toBe("live-fallback");
    expect(hook.result.current.historyFailed).toBe(true);
  });

  test("uses a successful fallback history read when the first read failed", async () => {
    readDisk = async () => {
      if (diskReads === 1) throw new Error("temporarily unavailable");
      return oldHistory;
    };
    hook = await renderHook(useHarness);
    expect(diskReads).toBe(2);
    expect(hook.result.current.state.messages).toMatchObject([
      { kind: "user", text: "Previous conversation" },
    ]);
  });

  test("reads only a bounded recent page, then expands history on demand without duplicates", async () => {
    const reads: number[] = [];
    window.codeshell.getSessionTranscriptPage = async (_id, options) => {
      reads.push(options!.maxBytes!);
      return {
        items:
          reads.length === 1
            ? oldHistory
            : [{ kind: "user", text: "Earlier conversation", timestamp: 0 }, ...oldHistory],
        loadedBytes: options!.maxBytes!,
        hasMore: reads.length === 1,
      };
    };
    hook = await renderHook(useHarness);
    expect(reads).toEqual([INITIAL_CHAT_HISTORY_BYTES]);
    expect(diskReads).toBe(0);
    expect(hook.result.current.historyHasMore).toBe(true);
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(reads).toEqual([INITIAL_CHAT_HISTORY_BYTES, INITIAL_CHAT_HISTORY_BYTES * 2]);
    expect(hook.result.current.state.messages).toMatchObject([
      { text: "Earlier conversation" },
      { text: "Previous conversation" },
    ]);
    expect(hook.result.current.historyHasMore).toBe(false);
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
    });
    expect(reads).toHaveLength(2);
  });

  test("keeps a live user and assistant while an earlier-page read is pending", async () => {
    const earlierPage = deferred<SessionTranscriptPage>();
    let reads = 0;
    window.codeshell.getSessionTranscriptPage = async () => {
      if (++reads > 1) return earlierPage.promise;
      return { items: oldHistory, loadedBytes: INITIAL_CHAT_HISTORY_BYTES, hasMore: true };
    };
    hook = await renderHook(useHarness);
    let loading!: Promise<void>;
    await act(async () => {
      loading = hook!.result.current.loadEarlierHistory();
      // A double click during the same render must not launch another read.
      void hook!.result.current.loadEarlierHistory();
      hook!.result.current.dispatch({
        type: "user_message",
        bucket,
        text: "New request",
        clientMessageId: "new",
      });
      hook!.result.current.dispatch({
        type: "stream_batch",
        bucket,
        maxSeq: 3,
        events: [
          { type: "stream_request_start", turnNumber: 2, messageId: "live" } as StreamEvent,
          { type: "text_delta", text: "Working" } as StreamEvent,
        ],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.historyLoading).toBe(true);
    await act(async () => {
      earlierPage.resolve({
        items: [{ kind: "user", text: "Earlier conversation", timestamp: 0 }, ...oldHistory],
        loadedBytes: INITIAL_CHAT_HISTORY_BYTES * 2,
        hasMore: false,
      });
      await loading;
      await flushMicrotasks();
    });
    expect(reads).toBe(2);
    expect(hook.result.current.state.messages).toMatchObject([
      { text: "Earlier conversation" },
      { text: "Previous conversation" },
      { text: "New request", clientMessageId: "new" },
      { id: "live", text: "Working" },
    ]);
    expect(hook.result.current.state.streamingAssistantId).toBe("live");
  });

  test("allows retrying a failed initial page without a session switch or an automatic loop", async () => {
    let fail = true;
    let reads = 0;
    window.codeshell.getSessionTranscriptPage = async () => {
      reads++;
      if (fail) throw new Error("Unavailable");
      return { items: oldHistory, loadedBytes: INITIAL_CHAT_HISTORY_BYTES, hasMore: true };
    };
    hook = await renderHook(useHarness);
    expect(hook.result.current.historyFailed).toBe(true);
    expect(hook.result.current.awaitingHydration).toBe(false);
    expect(reads).toBe(2);
    await hook.rerender();
    expect(reads).toBe(2);
    fail = false;
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(reads).toBe(3);
    expect(hook.result.current.historyFailed).toBe(false);
    expect(hook.result.current.state.messages).toMatchObject([{ text: "Previous conversation" }]);
    expect(diskReads).toBe(0);
  });

  test("a failed earlier page preserves the loaded window and can be retried", async () => {
    let reads = 0;
    const requestedBytes: number[] = [];
    window.codeshell.getSessionTranscriptPage = async (_id, options) => {
      reads++;
      requestedBytes.push(options!.maxBytes!);
      if (reads === 2) throw new Error("Unavailable");
      return { items: oldHistory, loadedBytes: options!.maxBytes!, hasMore: reads < 3 };
    };
    hook = await renderHook(useHarness);
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(hook.result.current.historyFailed).toBe(true);
    expect(hook.result.current.historyHasMore).toBe(true);
    expect(hook.result.current.state.messages).toMatchObject([{ text: "Previous conversation" }]);
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(requestedBytes).toEqual([
      INITIAL_CHAT_HISTORY_BYTES,
      INITIAL_CHAT_HISTORY_BYTES * 2,
      INITIAL_CHAT_HISTORY_BYTES * 2,
    ]);
    expect(hook.result.current.historyFailed).toBe(false);
    expect(hook.result.current.state.messages).toHaveLength(1);
  });

  test("an older-page result stays in its own bucket after switching conversations", async () => {
    const earlierPage = deferred<SessionTranscriptPage>();
    let savedReads = 0;
    window.codeshell.getSessionTranscriptPage = async (id) => {
      if (id === "other")
        return {
          items: [{ kind: "user", text: "Other session", timestamp: 1 }],
          loadedBytes: 100,
          hasMore: false,
        };
      if (++savedReads > 1) return earlierPage.promise;
      return { items: oldHistory, loadedBytes: INITIAL_CHAT_HISTORY_BYTES, hasMore: true };
    };
    hook = await renderHook(useHarness);
    let loading!: Promise<void>;
    await act(async () => {
      loading = hook!.result.current.loadEarlierHistory();
      hook!.result.current.setActive("other");
      await flushMicrotasks();
    });
    await act(async () => {
      earlierPage.resolve({
        items: [{ kind: "user", text: "Earlier conversation", timestamp: 0 }, ...oldHistory],
        loadedBytes: INITIAL_CHAT_HISTORY_BYTES * 2,
        hasMore: false,
      });
      await loading;
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toMatchObject([{ text: "Other session" }]);
    expect(hook.result.current.historyLoading).toBe(false);
    await act(async () => {
      hook!.result.current.setActive("saved");
      await flushMicrotasks();
    });
    expect(savedReads).toBe(2);
    expect(hook.result.current.state.messages).toMatchObject([
      { text: "Earlier conversation" },
      { text: "Previous conversation" },
    ]);
  });

  test("pages a legacy snapshot that has no engine session binding", async () => {
    bindEngine = false;
    initial = {};
    const requestedBytes: number[] = [];
    installSnapshotReader(async ({ maxBytes }) => {
      requestedBytes.push(maxBytes!);
      const items: FoldItem[] =
        requestedBytes.length === 1
          ? oldHistory
          : [{ kind: "user", text: "Legacy earlier conversation", timestamp: 0 }, ...oldHistory];
      return {
        value: JSON.stringify(foldTranscript(items)),
        hasEarlier: requestedBytes.length === 1,
      };
    });
    hook = await renderHook(useHarness);
    expect(hook.result.current.state.messages).toMatchObject([{ text: "Previous conversation" }]);
    expect(hook.result.current.historyHasMore).toBe(true);
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(requestedBytes).toEqual([INITIAL_CHAT_HISTORY_BYTES, INITIAL_CHAT_HISTORY_BYTES * 2]);
    expect(hook.result.current.state.messages).toMatchObject([
      { text: "Legacy earlier conversation" },
      { text: "Previous conversation" },
    ]);
    expect(hook.result.current.historyHasMore).toBe(false);
    expect(diskReads).toBe(0);
  });

  test("starts the snapshot and canonical page reads together and retains the saved user tail", async () => {
    const persisted = deferred<{ value: string | null; hasEarlier: boolean }>();
    const canonical = deferred<SessionTranscriptPage>();
    let snapshotReads = 0;
    let canonicalReads = 0;
    installSnapshotReader(() => {
      snapshotReads++;
      return persisted.promise;
    });
    window.codeshell.getSessionTranscriptPage = () => {
      canonicalReads++;
      return canonical.promise;
    };
    hook = await renderHook(useHarness);
    expect(snapshotReads).toBe(1);
    expect(canonicalReads).toBe(1);
    await act(async () => {
      persisted.resolve({
        value: JSON.stringify(
          foldTranscript([
            ...oldHistory,
            {
              kind: "user",
              text: "Saved input waiting for disk",
              clientMessageId: "saved-input",
              timestamp: 2,
            },
          ]),
        ),
        hasEarlier: false,
      });
      canonical.resolve({ items: oldHistory, loadedBytes: 100, hasMore: false });
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toMatchObject([
      { text: "Previous conversation" },
      { text: "Saved input waiting for disk", clientMessageId: "saved-input" },
    ]);
    expect(diskReads).toBe(0);
  });

  test("loads earlier legacy-only snapshot messages when canonical history is already complete", async () => {
    let snapshotReads = 0;
    installSnapshotReader(async () => {
      snapshotReads++;
      return {
        value: JSON.stringify(
          foldTranscript(
            snapshotReads === 1
              ? oldHistory
              : [
                  { kind: "user", text: "Legacy-only earlier message", timestamp: 0 },
                  ...oldHistory,
                ],
          ),
        ),
        hasEarlier: snapshotReads === 1,
      };
    });
    window.codeshell.getSessionTranscriptPage = async () => ({
      items: oldHistory,
      loadedBytes: 100,
      hasMore: false,
    });
    hook = await renderHook(useHarness);
    expect(hook.result.current.historyHasMore).toBe(true);
    await act(async () => {
      await hook!.result.current.loadEarlierHistory();
      await flushMicrotasks();
    });
    expect(hook.result.current.state.messages).toMatchObject([
      { text: "Legacy-only earlier message" },
      { text: "Previous conversation" },
    ]);
    expect(hook.result.current.historyHasMore).toBe(false);
  });
});

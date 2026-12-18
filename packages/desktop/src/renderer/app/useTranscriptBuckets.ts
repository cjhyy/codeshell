import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { SessionTranscriptPage } from "../../preload/types";

import { mergeHistoryWindows } from "./mergeHistoryWindows";
import { useIdleTranscriptEviction } from "./useIdleTranscriptEviction";
import { foldTranscript } from "../automation/foldTranscript";
import { mergeHistoryIntoLive } from "../automation/hydrateOrder";
import { selectReplayEvents, snapshotHasUnfinishedTopLevelTurn } from "../snapshotReplay";
import {
  bucketKey,
  loadPersistedTranscript,
  loadTranscript,
  NO_REPO_KEY,
  saveTranscript,
  type SessionIndex,
} from "../transcripts";
import { subscribeSessionPersistenceFlush } from "../sessionPersistence";
import { retryHostRevoked } from "./retryHostRevoked";
import type { TranscriptsAction, TranscriptsMap } from "../transcriptsReducer";
import { applyStreamEvent, INITIAL_STATE, type Message, type MessagesReducerState } from "../types";
import {
  adoptPersistedGoalPause,
  adoptPersistedGoalProgress,
  adoptPersistedGoalQuestion,
} from "../goalClock";
import {
  hasTranscriptRecovery,
  hasBufferedTranscriptRecovery,
  transcriptRecoveryFailed,
  latestRecoveryOutputCursor,
} from "../transcriptHydration";
import {
  OutputJournalUnavailableError,
  recoverDesktopOutputJournal,
} from "./outputJournalRecovery";
import type { SequencedStreamEvent } from "../streamCoalescer";

export const INITIAL_CHAT_HISTORY_BYTES = 512 * 1024;
const MAX_CHAT_HISTORY_BYTES = 128 * 1024 * 1024;
const HISTORY_PREVIEW_WAIT_MS = 400;
const NO_PROTECTED_BUCKETS = new Set<string>();
/**
 * A load whose journal is known to exist but cannot be read back yet (a new
 * Session still starting) is tried again after each of these waits, and keeps
 * showing as loading meanwhile; it shows as failed only if the last one fails
 * too. Every other failure keeps its own handling: coverage and integrity
 * failures are reported at once, and a Host that comes back reloads by itself.
 */
export const HYDRATION_RETRY_DELAYS_MS: readonly number[] = [300, 1_000, 2_000];

function withRetrying(
  previous: Record<string, true>,
  bucket: string,
  retrying: boolean,
): Record<string, true> {
  if (retrying === (previous[bucket] === true)) return previous;
  const next = { ...previous };
  if (retrying) next[bucket] = true;
  else delete next[bucket];
  return next;
}

interface HistoryPageState {
  engineId: string | undefined;
  loadedBytes: number;
  hasMore: boolean;
  loading: boolean;
  failed: boolean;
}

interface HistoryPreview {
  bucket: string;
  engineId: string;
  token: number;
  state: MessagesReducerState;
  hasMore: boolean;
}

async function readHistoryPage(engineId: string, maxBytes: number): Promise<SessionTranscriptPage> {
  if (window.codeshell.getSessionTranscriptPage) {
    return window.codeshell.getSessionTranscriptPage(engineId, { maxBytes });
  }
  // Compatibility with older bridges; current Desktop always exposes paging.
  return {
    items: await window.codeshell.getSessionTranscript(engineId),
    loadedBytes: 0,
    hasMore: false,
  };
}

function readInitialHistory(engineId: string) {
  const startedAt = performance.now();
  return Promise.allSettled([
    readHistoryPage(engineId, INITIAL_CHAT_HISTORY_BYTES).then((page) => ({
      page,
      state: foldTranscript(page.items),
    })),
  ]).then(([result]) => ({ result, durationMs: Math.round(performance.now() - startedAt) }));
}

function waitForHistoryPreview(read: ReturnType<typeof readInitialHistory>) {
  return new Promise<Awaited<typeof read> | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), HISTORY_PREVIEW_WAIT_MS);
    void read.then((result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

function allowHistoryPreviewPaint(): Promise<void> | undefined {
  if (typeof window.requestAnimationFrame !== "function") return;
  return new Promise((resolve) => {
    // A hidden/occluded window may stop running animation frames. Never hold
    // the authoritative live join indefinitely on the presentation yield.
    let secondFrame: number | undefined;
    const done = () => {
      clearTimeout(timer);
      window.cancelAnimationFrame?.(firstFrame);
      if (secondFrame !== undefined) window.cancelAnimationFrame?.(secondFrame);
      resolve();
    };
    const timer = setTimeout(done, 80);
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(done);
    });
  });
}

export interface TranscriptBucketsParams {
  activeProjectId: string | null;
  activeSessionId: string | null;
  activeBucket: string;
  activeProjectBucketSegment: string;
  sessionIndices: Record<string, SessionIndex>;
  transcripts: TranscriptsMap;
  dispatch: Dispatch<TranscriptsAction>;
  runningBucketRef: MutableRefObject<string | null>;
  busySinceRef: MutableRefObject<Map<string, number>>;
  setBusyKeys: Dispatch<SetStateAction<Set<string>>>;
  protectedBuckets?: ReadonlySet<string>;
  /** Waits before each automatic retry of a failed history load. */
  hydrationRetryDelaysMs?: readonly number[];
}

/** Owns transcript hydration/persistence and the retained snapshot cursor. */
export function useTranscriptBuckets({
  activeProjectId,
  activeSessionId,
  activeBucket,
  activeProjectBucketSegment,
  sessionIndices,
  transcripts,
  dispatch,
  runningBucketRef,
  busySinceRef,
  setBusyKeys,
  protectedBuckets = NO_PROTECTED_BUCKETS,
  hydrationRetryDelaysMs = HYDRATION_RETRY_DELAYS_MS,
}: TranscriptBucketsParams): {
  state: MessagesReducerState;
  /** An unverified recent page for the chat view while the live join runs. */
  displayMessages: Message[] | undefined;
  awaitingHydration: boolean;
  historyHasMore: boolean;
  historyLoading: boolean;
  historyFailed: boolean;
  historyLimitReached: boolean;
  loadEarlierHistory: () => Promise<void>;
  beginOutputHistoryRecovery: () => void;
  reloadOutputHistory: () => void;
  outputRecoveryPending: boolean;
  historicalGap: boolean;
  recoveryDrafts?: import("../types").UserMessage[];
  appliedSeqRef: MutableRefObject<Map<string, number>>;
  setBusyForKey: (key: string, val: boolean) => void;
} {
  const items = Boolean(window.codeshell.sessionV3);
  const appliedSeqRef = useRef<Map<string, number>>(new Map());
  const hydratedBucketsRef = useRef(new Map<string, string | undefined>());
  const [historyPages, setHistoryPages] = useState<Record<string, HistoryPageState>>({});
  const [historyPreview, setHistoryPreview] = useState<HistoryPreview>();
  const historyPagesRef = useRef(historyPages);
  historyPagesRef.current = historyPages;
  const pagingRequestsRef = useRef(new Set<string>());
  const hydrationGenerationsRef = useRef(new Map<string, number>());
  const engineId = sessionIndices[activeProjectBucketSegment]?.sessions.find(
    (session) => session.id === activeSessionId,
  )?.engineSessionId;
  const [retryEpoch, setRetryEpoch] = useState(0);
  // Automatic retries of a failed history load per bucket: the attempts made
  // and the pending wait. A bucket that is retrying shows as loading, not failed.
  const hydrationRetriesRef = useRef(
    new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>(),
  );
  const [retryingBuckets, setRetryingBuckets] = useState<Record<string, true>>({});
  const retryDelaysRef = useRef(hydrationRetryDelaysMs);
  retryDelaysRef.current = hydrationRetryDelaysMs;
  const activeBucketRef = useRef(activeBucket);
  activeBucketRef.current = activeBucket;
  const cancelHydrationRetry = useCallback((bucket: string) => {
    clearTimeout(hydrationRetriesRef.current.get(bucket)?.timer);
    hydrationRetriesRef.current.delete(bucket);
    setRetryingBuckets((previous) => withRetrying(previous, bucket, false));
  }, []);
  useEffect(
    () => () => {
      for (const retry of hydrationRetriesRef.current.values()) clearTimeout(retry.timer);
    },
    [],
  );
  useEffect(() => {
    let previous: string | undefined;
    return window.codeshell.onDesktopHostStatus?.((status) => {
      if (status === "ready" && previous && previous !== "ready") {
        // Old in-flight pages belong to the old Host. The active bucket rejoins
        // its durable journal now; background buckets rejoin when selected.
        for (const [bucket, generation] of hydrationGenerationsRef.current)
          hydrationGenerationsRef.current.set(bucket, generation + 1);
        hydratedBucketsRef.current.clear();
        setRetryEpoch((epoch) => epoch + 1);
      }
      previous = status;
    });
  }, []);
  useEffect(
    () =>
      // The Host withheld output while this window lagged. Only the buckets of
      // those sessions rejoin their journal; background ones when selected.
      window.codeshell.onStreamResync?.((sessionIds) => {
        const affected = new Set(sessionIds);
        let changed = false;
        for (const [bucket, sessionId] of hydratedBucketsRef.current) {
          if (!sessionId || !affected.has(sessionId)) continue;
          hydrationGenerationsRef.current.set(
            bucket,
            (hydrationGenerationsRef.current.get(bucket) ?? 0) + 1,
          );
          hydratedBucketsRef.current.delete(bucket);
          changed = true;
        }
        if (changed) setRetryEpoch((epoch) => epoch + 1);
      }),
    [],
  );
  const freshJournalBucketsRef = useRef(new Set<string>());
  const [outputRecoveries, setOutputRecoveries] = useState<
    Record<string, "held" | "loading" | "joining" | "failed">
  >({});
  const outputRecoveriesRef = useRef(outputRecoveries);
  outputRecoveriesRef.current = outputRecoveries;
  const [historicalGaps, setHistoricalGaps] = useState<Record<string, boolean>>({});
  const beginOutputHistoryRecovery = useCallback(() => {
    if (!engineId) return;
    // An explicit recovery replaces any automatic retry of the plain load.
    cancelHydrationRetry(activeBucket);
    const token = (hydrationGenerationsRef.current.get(activeBucket) ?? 0) + 1;
    hydrationGenerationsRef.current.set(activeBucket, token);
    hydratedBucketsRef.current.delete(activeBucket);
    appliedSeqRef.current.delete(activeBucket);
    setHistoryPages((previous) => ({
      ...previous,
      [activeBucket]: {
        engineId,
        loadedBytes: 0,
        hasMore: false,
        loading: false,
        failed: true,
      },
    }));
    dispatch({
      type: "hydrate_begin",
      bucket: activeBucket,
      token,
      sessionId: engineId,
      reset: true,
      suspended: true,
    });
    setOutputRecoveries((previous) => ({ ...previous, [activeBucket]: "held" }));
  }, [activeBucket, engineId, dispatch, cancelHydrationRetry]);
  const reloadOutputHistory = useCallback(() => {
    cancelHydrationRetry(activeBucket);
    freshJournalBucketsRef.current.add(activeBucket);
    hydratedBucketsRef.current.delete(activeBucket);
    setOutputRecoveries((previous) => ({ ...previous, [activeBucket]: "loading" }));
    setRetryEpoch((epoch) => epoch + 1);
  }, [activeBucket, cancelHydrationRetry]);
  const transcriptsRef = useRef(transcripts);
  transcriptsRef.current = transcripts;
  const sessionIndicesRef = useRef(sessionIndices);
  sessionIndicesRef.current = sessionIndices;
  useEffect(
    () =>
      window.codeshell.onSessionOutputHistoryReset?.((sessionId) => {
        const buckets: string[] = [];
        if (items) return;
        for (const [projectKey, index] of Object.entries(sessionIndicesRef.current)) {
          const projectId = projectKey === NO_REPO_KEY ? null : projectKey;
          for (const session of index.sessions) {
            if (session.engineSessionId !== sessionId) continue;
            const bucket = bucketKey(projectId, session.id);
            buckets.push(bucket);
            const token = (hydrationGenerationsRef.current.get(bucket) ?? 0) + 1;
            hydrationGenerationsRef.current.set(bucket, token);
            hydratedBucketsRef.current.delete(bucket);
            appliedSeqRef.current.delete(bucket);
            freshJournalBucketsRef.current.add(bucket);
            dispatch({ type: "hydrate_begin", bucket, token, sessionId, reset: true });
          }
        }
        if (!buckets.length) return;
        setHistoryPages((previous) => {
          const next = { ...previous };
          for (const bucket of buckets) delete next[bucket];
          return next;
        });
        setOutputRecoveries((previous) => {
          const next = { ...previous };
          for (const bucket of buckets) next[bucket] = "loading";
          return next;
        });
        if (buckets.includes(activeBucket)) setRetryEpoch((epoch) => epoch + 1);
      }),
    [activeBucket, dispatch],
  );
  useIdleTranscriptEviction({
    activeBucket,
    transcripts,
    sessionIndices,
    protectedBuckets,
    hydratedBucketsRef,
    dispatch,
  });
  useEffect(
    () =>
      subscribeSessionPersistenceFlush((scope) => {
        if (items) return;
        for (const [projectKey, index] of Object.entries(sessionIndicesRef.current)) {
          const projectId = projectKey === NO_REPO_KEY ? null : projectKey;
          for (const session of index.sessions) {
            const bucket = bucketKey(projectId, session.id);
            // A send persists only its own conversation.
            if (scope && bucket !== scope.bucket) continue;
            const state = transcriptsRef.current[bucket];
            // Never flush a partial hydration over the durable snapshot. The
            // live-run case covers background buckets created by host events.
            const hydrated =
              hydratedBucketsRef.current.has(bucket) &&
              hydratedBucketsRef.current.get(bucket) === session.engineSessionId;
            const liveRun =
              session.engineSessionId &&
              state?.sessionId === session.engineSessionId &&
              state.turnEpoch > 0;
            if (
              state &&
              (hydrated || liveRun) &&
              !hasTranscriptRecovery(transcriptsRef.current, bucket)
            )
              saveTranscript(projectId, session.id, state);
          }
        }
      }),
    [],
  );
  const setBusyForKey = useCallback(
    (key: string, val: boolean): void => {
      if (val) {
        if (!busySinceRef.current.has(key)) busySinceRef.current.set(key, Date.now());
      } else {
        busySinceRef.current.delete(key);
      }
      setBusyKeys((prev) => {
        const had = prev.has(key);
        if (val === had) return prev;
        const next = new Set(prev);
        if (val) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    [busySinceRef, setBusyKeys],
  );
  useEffect(() => {
    for (const [bucket, state] of Object.entries(transcripts)) {
      if (hasTranscriptRecovery(transcripts, bucket)) continue;
      appliedSeqRef.current.set(bucket, state.snapshotSeq);
    }
    if (transcriptRecoveryFailed(transcripts, activeBucket)) {
      hydratedBucketsRef.current.delete(activeBucket);
      setHistoryPages((pages) => {
        const page = pages[activeBucket];
        return page && (!page.failed || page.loading)
          ? { ...pages, [activeBucket]: { ...page, loading: false, failed: true } }
          : pages;
      });
    }
  }, [transcripts, activeBucket]);

  useEffect(() => {
    if (items) return;
    if (!activeSessionId || outputRecoveriesRef.current[activeBucket] === "held") return;
    if (
      hydratedBucketsRef.current.has(activeBucket) &&
      hydratedBucketsRef.current.get(activeBucket) === engineId &&
      transcriptsRef.current[activeBucket]
    )
      return;
    const freshJournal = freshJournalBucketsRef.current.has(activeBucket);
    let local = freshJournal ? INITIAL_STATE : loadTranscript(activeProjectId, activeSessionId);
    const bucket = activeBucket;
    // This load is the retry a pending wait was for.
    const pendingRetry = hydrationRetriesRef.current.get(bucket);
    if (pendingRetry?.timer) {
      clearTimeout(pendingRetry.timer);
      pendingRetry.timer = undefined;
    }
    hydrationGenerationsRef.current.set(
      bucket,
      (hydrationGenerationsRef.current.get(bucket) ?? 0) + 1,
    );
    const token = hydrationGenerationsRef.current.get(bucket)!;
    dispatch({ type: "hydrate_begin", bucket, token, sessionId: engineId, reset: freshJournal });
    const goalAtStart = transcriptsRef.current[bucket]
      ? transcriptsRef.current[bucket].activeGoal
      : local.activeGoal;
    let cancelled = false;
    let previewClosed = false;
    const canCommit = () =>
      hydrationGenerationsRef.current.get(bucket) === token &&
      (!cancelled || hasBufferedTranscriptRecovery(transcriptsRef.current, bucket, token));
    const clearPreview = () => {
      previewClosed = true;
      setHistoryPreview((preview) =>
        preview?.bucket === bucket && preview.token === token ? undefined : preview,
      );
    };
    setHistoryPages((previous) => ({
      ...previous,
      [bucket]: { engineId, loadedBytes: 0, hasMore: false, loading: true, failed: false },
    }));
    const startedAt = performance.now();
    window.codeshell.log("session.hydrate.begin", {
      bucket,
      uiSessionId: activeSessionId,
      engineSessionId: engineId ?? null,
    });

    void (async () => {
      let snapshotShowsRunning = false;
      let base: MessagesReducerState;
      let canonicalHistory: MessagesReducerState | undefined;
      let historyLoaded = false;
      let persistedLoaded = false;
      let persistedHasEarlier = false;
      let replaySnapshot: SequencedStreamEvent[] = [];
      let snapshotEpoch: string | undefined;
      let snapshotLoaded = !engineId;
      let snapshotFailed = false;
      let journalNotReady = false;
      let page: SessionTranscriptPage | undefined;
      let loadedBytes = INITIAL_CHAT_HISTORY_BYTES;
      let outputCursor: string | undefined;
      // A current bridge can provide a bounded, display-only history page.
      // A compatibility bridge's unbounded legacy read is a fallback only.
      // Queue the first visible page before the cache read, but overlap both.
      const recentRead =
        engineId &&
        !freshJournal &&
        (!window.codeshell.getSessionOutputJournal || window.codeshell.getSessionTranscriptPage)
          ? readInitialHistory(engineId)
          : undefined;
      const persistedRead = Promise.allSettled([
        freshJournal
          ? Promise.resolve({ state: INITIAL_STATE, hasEarlier: false })
          : loadPersistedTranscript(activeProjectId, activeSessionId, INITIAL_CHAT_HISTORY_BYTES),
      ]);
      let journalResult:
        | PromiseSettledResult<Awaited<ReturnType<typeof recoverDesktopOutputJournal>>>
        | undefined;
      let journalMs: number | undefined;
      if (engineId && window.codeshell.getSessionOutputJournal) {
        const publishPreview = (
          recent: Awaited<ReturnType<typeof readInitialHistory>>,
          late = false,
        ) => {
          if (previewClosed || cancelled || !canCommit() || recent.result.status !== "fulfilled")
            return false;
          const { page, state: recentState } = recent.result.value;
          if (!recentState.messages.length) return false;
          setHistoryPreview({ bucket, engineId, token, state: recentState, hasMore: page.hasMore });
          window.codeshell.log("session.hydrate.preview", {
            bucket,
            messageCount: recentState.messages.length,
            readMs: recent.durationMs,
            late,
          });
          return true;
        };
        const recent = recentRead ? await waitForHistoryPreview(recentRead) : undefined;
        if (!canCommit()) return;
        if (!recent && recentRead) {
          // The read outlived the preview budget. It can still become visible
          // during the journal join; don't hold that join for it again.
          void recentRead.then((result) => publishPreview(result, true));
        } else if (recent && publishPreview(recent)) {
          const paint = allowHistoryPreviewPaint();
          if (paint) await paint;
          if (!canCommit()) return;
        }
        const journalStartedAt = performance.now();
        [journalResult] = await Promise.allSettled([
          recoverDesktopOutputJournal({
            read: (options) => window.codeshell.getSessionOutputJournal!(engineId, options),
            snapshot: async () => {
              // Cache metadata is needed for goal reconciliation. Overlap the
              // read with journal replay, then join the live cursor last.
              await persistedRead;
              if (!canCommit()) throw new Error("Output recovery stopped");
              return retryHostRevoked(
                () => window.codeshell.subscribeSession(engineId, 0),
                canCommit,
              );
            },
            canContinue: canCommit,
            latestObservedCursor: () =>
              latestRecoveryOutputCursor(transcriptsRef.current, bucket, token),
          }),
        ]);
        journalMs = Math.round(performance.now() - journalStartedAt);
      }
      if (!canCommit()) return;
      const durable = journalResult?.status === "fulfilled" ? journalResult.value : null;
      // A verified journal already includes its exact legacy base. Use the
      // same recent read for a fallback, never to establish verified coverage.
      const readCanonical = engineId && !freshJournal && !durable;
      const [[persistedResult], canonical] = await Promise.all([
        persistedRead,
        readCanonical ? (recentRead ?? readInitialHistory(engineId)) : undefined,
      ]);
      if (!canCommit()) return;
      const canonicalResult = canonical?.result;
      if (persistedResult.status === "fulfilled") {
        local = persistedResult.value.state;
        persistedHasEarlier = persistedResult.value.hasEarlier;
        persistedLoaded = true;
      } else {
        window.codeshell.log("session.hydrate.fail", {
          bucket,
          stage: "persisted_snapshot",
          error: String(persistedResult.reason),
        });
      }
      if (canonicalResult?.status === "rejected") {
        base = local;
        window.codeshell.log("session.hydrate.fail", {
          bucket,
          stage: "transcript",
          error: String(canonicalResult.reason),
        });
      } else {
        page = canonicalResult?.value.page;
        canonicalHistory = canonicalResult?.value.state;
        base = canonicalHistory ? mergeHistoryWindows(canonicalHistory, local) : local;
        historyLoaded = persistedLoaded;
      }

      let state = base;
      if (engineId) {
        try {
          if (journalResult?.status === "rejected") throw journalResult.reason;
          if (freshJournal && !durable)
            throw new Error("Recovered history requires the complete output journal");
          if (durable) {
            historyLoaded = true;
            persistedHasEarlier = false;
            page = undefined;
            setHistoricalGaps((previous) => ({
              ...previous,
              [bucket]: durable.snapshot.historicalGap === true,
            }));
            state = base = canonicalHistory = durable.state;
            outputCursor = durable.outputCursor;
            snapshotEpoch = durable.snapshot.epoch;
            snapshotLoaded = true;
            snapshotShowsRunning = snapshotHasUnfinishedTopLevelTurn(durable.snapshot);
          } else {
            const snapshot = await retryHostRevoked(
              () => window.codeshell.subscribeSession(engineId, 0),
              canCommit,
            );
            if (!canCommit()) return;
            setHistoricalGaps((previous) => ({
              ...previous,
              [bucket]: snapshot.historicalGap === true,
            }));
            snapshotEpoch = snapshot.epoch;
            snapshotLoaded = true;
            if (
              (snapshotEpoch && base.snapshotEpoch !== snapshotEpoch) ||
              (base.sessionId && base.sessionId !== engineId)
            ) {
              base = state = {
                ...base,
                snapshotEpoch,
                snapshotSeq: 0,
                sessionId: engineId,
                streamingAssistantId: null,
                streamingThinkingId: null,
                agentMessageIndex: {},
                activeAgents: {},
              };
            }
            const sinceSeq = base.snapshotSeq ?? 0;
            replaySnapshot = snapshot.events.map((entry) => ({
              ...entry,
              event: entry.event as StreamEvent,
              epoch: snapshotEpoch,
            }));
            snapshotShowsRunning = snapshotHasUnfinishedTopLevelTurn(snapshot);
            // A live bucket already receives this stream through the host
            // coalescer. Replaying it here would duplicate its current turn.
            const { events, cursor } = selectReplayEvents(snapshot, sinceSeq);
            if (events.length > 0) {
              let acc = base;
              for (const event of events) acc = applyStreamEvent(acc, event as StreamEvent);
              state = { ...acc, snapshotSeq: Math.max(acc.snapshotSeq, cursor) };
            }
          }
        } catch (error) {
          if (!canCommit()) return;
          snapshotFailed = true;
          snapshotLoaded = false;
          historyLoaded = false;
          journalNotReady = error instanceof OutputJournalUnavailableError;
          window.codeshell.log("session.hydrate.fail", {
            bucket,
            stage: "snapshot",
            error: error instanceof Error ? error.message : String(error),
          });
          if (page?.hasMore || persistedHasEarlier || !canonicalHistory) {
            // A coverage failure must keep the recovery barrier and the saved
            // cache intact. It need not hide older durable tool activity just
            // because the initial display window was only 512 KiB. Expand the
            // existing transcript/cache readers within their normal hard bound;
            // this is a best-effort display, never a complete output prefix.
            const [persistedFallback, canonicalFallback] = await Promise.allSettled([
              loadPersistedTranscript(activeProjectId, activeSessionId, MAX_CHAT_HISTORY_BYTES),
              readHistoryPage(engineId, MAX_CHAT_HISTORY_BYTES),
            ]);
            if (!canCommit()) return;
            if (persistedFallback.status === "fulfilled") {
              local = persistedFallback.value.state;
              persistedHasEarlier = persistedFallback.value.hasEarlier;
            }
            if (canonicalFallback.status === "fulfilled") {
              page = canonicalFallback.value;
              canonicalHistory = foldTranscript(page.items);
              loadedBytes = MAX_CHAT_HISTORY_BYTES;
            } else {
              window.codeshell.log("session.hydrate.fail", {
                bucket,
                stage: "transcript_fallback",
                error: String(canonicalFallback.reason),
              });
            }
            if (persistedFallback.status === "rejected") {
              window.codeshell.log("session.hydrate.fail", {
                bucket,
                stage: "persisted_snapshot_fallback",
                error: String(persistedFallback.reason),
              });
            }
            state = base = canonicalHistory ? mergeHistoryWindows(canonicalHistory, local) : local;
          }
        }
        if (!freshJournal && !snapshotFailed && state.messages.length === 0 && !page?.hasMore) {
          try {
            page = await readHistoryPage(engineId, INITIAL_CHAT_HISTORY_BYTES);
            const disk = foldTranscript(page.items);
            if (disk.messages.length > 0) {
              canonicalHistory = disk;
              state = base = mergeHistoryWindows(disk, local);
            }
            historyLoaded = persistedLoaded;
          } catch (error) {
            window.codeshell.log("session.hydrate.fail", {
              bucket,
              stage: "transcript_fallback",
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      if (canCommit()) {
        historyLoaded = historyLoaded && snapshotLoaded;
        if (historyLoaded) hydratedBucketsRef.current.set(bucket, engineId);
        // A journal that is not ready yet is loaded again quietly before the load
        // shows as failed. An explicit recovery reports its own result.
        const attempts = hydrationRetriesRef.current.get(bucket)?.attempts ?? 0;
        const retryDelay =
          historyLoaded || freshJournal || !journalNotReady
            ? undefined
            : retryDelaysRef.current[attempts];
        if (retryDelay === undefined) {
          hydrationRetriesRef.current.delete(bucket);
          setRetryingBuckets((previous) => withRetrying(previous, bucket, false));
        } else {
          const timer = setTimeout(() => {
            const retry = hydrationRetriesRef.current.get(bucket);
            if (retry?.timer !== timer) return;
            retry.timer = undefined;
            if (activeBucketRef.current !== bucket) {
              // Left before the retry: the next visit loads it from the start.
              hydrationRetriesRef.current.delete(bucket);
              setRetryingBuckets((previous) => withRetrying(previous, bucket, false));
              return;
            }
            setRetryEpoch((epoch) => epoch + 1);
          }, retryDelay);
          hydrationRetriesRef.current.set(bucket, { attempts: attempts + 1, timer });
          setRetryingBuckets((previous) => withRetrying(previous, bucket, true));
          window.codeshell.log("session.hydrate.retry", { bucket, attempt: attempts + 1 });
        }
        if (freshJournal)
          setOutputRecoveries((previous) => ({
            ...previous,
            [bucket]: historyLoaded ? "joining" : "failed",
          }));
        setHistoryPages((previous) => ({
          ...previous,
          [bucket]: {
            engineId,
            loadedBytes,
            hasMore: (page?.hasMore ?? false) || persistedHasEarlier,
            loading: false,
            failed: !historyLoaded,
          },
        }));
        // Reconcile inside the reducer, against the latest live state (including
        // batches queued while the disk, snapshot, or goal request was pending).
        dispatch({
          type: "hydrate_history",
          bucket,
          state,
          history: snapshotLoaded ? (canonicalHistory ?? INITIAL_STATE) : base,
          replayBase: snapshotLoaded ? local : undefined,
          goalAtStart,
          token: snapshotLoaded ? token : undefined,
          snapshot: replaySnapshot,
          epoch: snapshotEpoch,
          sessionId: engineId,
          outputCursor,
          incomplete: snapshotFailed,
        });
        clearPreview();
        // Existing live buckets already get authoritative busy changes from the
        // host subscription, including a completion during the awaited reads.
        if (snapshotShowsRunning && !transcriptsRef.current[bucket]) {
          setBusyForKey(bucket, true);
          runningBucketRef.current = bucket;
          window.codeshell.log("session.busy_restored", {
            bucket,
            engineSessionId: engineId ?? null,
            source: "snapshot",
          });
        }
        window.codeshell.log("session.hydrate.end", {
          bucket,
          messageCount: state.messages.length,
          snapshotSeq: state.snapshotSeq,
          durationMs: Math.round(performance.now() - startedAt),
          ...(journalMs !== undefined ? { journalMs } : {}),
          ...(canonical ? { initialHistoryMs: canonical.durationMs } : {}),
        });
      }

      // Goal metadata must not delay committing a replayed stream prefix.
      if (engineId && !cancelled) {
        // Replay can retain a cached Goal even when the canonical message fold has none.
        const goalBeforeLookup = state.activeGoal ?? local.activeGoal;
        const goalLookupEpoch = state.snapshotEpoch ?? null;
        let goalLookupSucceeded = false;
        try {
          const {
            ok,
            goal,
            goalId,
            paused,
            pauseReason,
            revision,
            setAtMs,
            progress,
            waitingForUser,
            waitingForUserDetail,
            openQuestion,
            openQuestionDetail,
          } = await window.codeshell.goalGet(engineId);
          goalLookupSucceeded = ok !== false;
          if (ok !== false && goal) {
            const persistedGoalId = goalId ?? state.activeGoal?.goalId;
            const persistedRevision = revision ?? state.activeGoal?.revision;
            const replacesLocalGoal =
              state.activeGoal?.goalId !== undefined &&
              goalId !== undefined &&
              state.activeGoal.goalId !== goalId;
            state = applyStreamEvent(state, {
              type: replacesLocalGoal ? "goal_set" : "goal_updated",
              goalId: persistedGoalId,
              revision: persistedRevision,
              objective: goal,
              paused: paused ?? false,
              ...(setAtMs ? { setAtMs } : {}),
              ...(replacesLocalGoal ? { replaced: true } : {}),
            } as StreamEvent);
            // Persisted goal rounds/time fill what the replayed markers lack.
            state = {
              ...state,
              activeGoal: adoptPersistedGoalPause(
                adoptPersistedGoalProgress(
                  // The open question first: a waiting goal's clock does not run.
                  adoptPersistedGoalQuestion(
                    state.activeGoal,
                    waitingForUser,
                    waitingForUserDetail,
                    openQuestion,
                    openQuestionDetail,
                  ),
                  progress,
                ),
                pauseReason,
              ),
            };
          } else if (ok !== false && state.activeGoal) {
            state = applyStreamEvent(state, {
              type: "goal_cleared",
              goalId: state.activeGoal.goalId,
              revision: state.activeGoal.revision,
            } as StreamEvent);
          }
        } catch (error) {
          window.codeshell.log("session.hydrate.fail", {
            bucket,
            stage: "goal",
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (canCommit() && goalLookupSucceeded && state.activeGoal !== goalBeforeLookup) {
          dispatch({
            type: "goal_reconcile",
            bucket,
            sessionId: engineId,
            epoch: goalLookupEpoch,
            expected: goalBeforeLookup,
            goal: state.activeGoal,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      clearPreview();
      dispatch({ type: "hydrate_cancel", bucket, token });
    };
  }, [
    activeBucket,
    activeProjectId,
    activeSessionId,
    engineId,
    dispatch,
    runningBucketRef,
    setBusyForKey,
    retryEpoch,
  ]);

  useEffect(() => {
    for (const [bucket, phase] of Object.entries(outputRecoveries)) {
      if (phase !== "joining") continue;
      if (transcriptRecoveryFailed(transcripts, bucket)) {
        setOutputRecoveries((previous) => ({ ...previous, [bucket]: "failed" }));
      } else if (!hasTranscriptRecovery(transcripts, bucket) && transcripts[bucket]?.outputCursor) {
        setOutputRecoveries((previous) => {
          const next = { ...previous };
          delete next[bucket];
          return next;
        });
      }
    }
  }, [transcripts, outputRecoveries]);

  const loadEarlierHistory = useCallback(async (): Promise<void> => {
    if (!activeSessionId || pagingRequestsRef.current.has(activeBucket)) return;
    if (outputRecoveriesRef.current[activeBucket]) {
      reloadOutputHistory();
      return;
    }
    const previous = historyPagesRef.current[activeBucket];
    if (!previous || previous.engineId !== engineId || previous.loading) return;
    if (
      !hydratedBucketsRef.current.has(activeBucket) ||
      hydratedBucketsRef.current.get(activeBucket) !== engineId
    ) {
      setRetryEpoch((epoch) => epoch + 1);
      return;
    }
    if (!previous.hasMore) return;
    const maxBytes = Math.min(
      MAX_CHAT_HISTORY_BYTES,
      Math.max(INITIAL_CHAT_HISTORY_BYTES, previous.loadedBytes * 2),
    );
    if (maxBytes <= previous.loadedBytes) return;
    const bucket = activeBucket;
    const generation = hydrationGenerationsRef.current.get(bucket);
    const goalAtStart = transcriptsRef.current[bucket]?.activeGoal ?? null;
    pagingRequestsRef.current.add(bucket);
    setHistoryPages((pages) => ({
      ...pages,
      [bucket]: { ...previous, loading: true, failed: false },
    }));
    try {
      const [persistedResult, canonicalResult] = await Promise.allSettled([
        loadPersistedTranscript(activeProjectId, activeSessionId, maxBytes),
        engineId ? readHistoryPage(engineId, maxBytes) : Promise.resolve(undefined),
      ]);
      if (persistedResult.status === "rejected") throw persistedResult.reason;
      if (canonicalResult.status === "rejected") throw canonicalResult.reason;
      // A newly bound engine starts its own hydration. An older cache-only
      // request must not replace that session's pagination metadata.
      if (generation !== hydrationGenerationsRef.current.get(bucket)) return;
      const page = canonicalResult.value;
      const history = page
        ? mergeHistoryWindows(foldTranscript(page.items), persistedResult.value.state)
        : persistedResult.value.state;
      dispatch({ type: "hydrate_history", bucket, state: history, history, goalAtStart });
      setHistoryPages((pages) => ({
        ...pages,
        [bucket]: {
          engineId,
          // A pending save / overlapping live update can return the in-memory
          // window instead of the requested disk page. Do not spend its budget.
          loadedBytes:
            !page && persistedResult.value.readDeferred ? previous.loadedBytes : maxBytes,
          hasMore: (page?.hasMore ?? false) || persistedResult.value.hasEarlier,
          loading: false,
          failed: false,
        },
      }));
    } catch (error) {
      if (generation !== hydrationGenerationsRef.current.get(bucket)) return;
      setHistoryPages((pages) => ({
        ...pages,
        [bucket]: { ...previous, loading: false, failed: true },
      }));
      window.codeshell.log("session.history.page.fail", {
        bucket,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      pagingRequestsRef.current.delete(bucket);
    }
  }, [activeBucket, activeProjectId, activeSessionId, engineId, dispatch, reloadOutputHistory]);

  useEffect(() => {
    if (items || !activeSessionId) return;
    if (
      !hydratedBucketsRef.current.has(activeBucket) ||
      hydratedBucketsRef.current.get(activeBucket) !== engineId
    )
      return;
    const handle = setTimeout(() => {
      const state = transcripts[activeBucket];
      if (state && !hasTranscriptRecovery(transcriptsRef.current, activeBucket))
        saveTranscript(activeProjectId, activeSessionId, state);
    }, 600);
    return () => clearTimeout(handle);
  }, [transcripts, activeBucket, activeProjectId, activeSessionId, engineId]);

  const fallbackState = useMemo<MessagesReducerState>(() => {
    if (items || !activeSessionId) return INITIAL_STATE;
    const local = loadTranscript(activeProjectId, activeSessionId);
    return local.messages.length > 0 ? local : INITIAL_STATE;
    // activeBucket captures both project and session identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBucket]);
  const state = transcripts[activeBucket] ?? fallbackState;
  const activePreview =
    historyPreview?.bucket === activeBucket &&
    historyPreview.engineId === engineId &&
    historyPreview.token === hydrationGenerationsRef.current.get(activeBucket) &&
    !outputRecoveries[activeBucket]
      ? historyPreview
      : undefined;
  const displayMessages = useMemo(
    () => (activePreview ? mergeHistoryIntoLive(activePreview.state, state).messages : undefined),
    [activePreview, state],
  );
  const historyPage = historyPages[activeBucket];
  const activeHistoryPage = historyPage?.engineId === engineId ? historyPage : undefined;
  // While a failed load is retried it is still loading, not failed.
  const retrying = retryingBuckets[activeBucket] === true;
  const awaitingHydration =
    !items &&
    activeSessionId !== null &&
    (!hydratedBucketsRef.current.has(activeBucket) ||
      hydratedBucketsRef.current.get(activeBucket) !== engineId) &&
    (displayMessages ?? state.messages).length === 0 &&
    (!activeHistoryPage?.failed || retrying);

  return {
    state,
    displayMessages,
    awaitingHydration,
    historyHasMore: activePreview?.hasMore ?? activeHistoryPage?.hasMore ?? false,
    historyLoading: (activeHistoryPage?.loading ?? false) || retrying,
    historyFailed:
      !retrying && (!!outputRecoveries[activeBucket] || (activeHistoryPage?.failed ?? false)),
    outputRecoveryPending: !!outputRecoveries[activeBucket],
    historicalGap: historicalGaps[activeBucket] === true,
    beginOutputHistoryRecovery,
    reloadOutputHistory,
    historyLimitReached:
      !!activeHistoryPage?.hasMore && activeHistoryPage.loadedBytes >= MAX_CHAT_HISTORY_BYTES,
    loadEarlierHistory,
    appliedSeqRef,
    setBusyForKey,
  };
}

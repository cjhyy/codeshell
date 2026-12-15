import { advanceAutoCompaction, type AutoCompaction } from "./autoCompaction";
import { noteDesktopModelChoice } from "./useSessionModelReconcile";
import { useEffect, useRef, useState } from "react";
import { playThemeSound } from "../theme-audio";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { flushSync } from "react-dom";
import { runStateForReason } from "@cjhyy/code-shell-web";

import {
  bgCompletionText,
  isCurrentStreamRunEvent,
  type ApprovalState,
  type AskUserOption,
  type AskUserMessage,
} from "../types";
import type { TranscriptsAction, TranscriptsMap } from "../transcriptsReducer";
import {
  bindEngineSession,
  bucketKey,
  loadSessionIndex,
  NO_REPO_KEY,
  projectBucketSegment as projectBucketSegmentFor,
  renameSessionLocal,
  touchSession,
  updateSessionRunStatus,
  upsertImportedSession,
  type SessionIndex,
} from "../transcripts";
import { findAskUserOrigin, resolveBucket } from "../streamRouting";
import { removeQueuedInputById, type QueuedInputState } from "../queuedInput";
import { createEventCoalescer } from "../streamCoalescer";
import { subscribeSessionPersistenceFlush } from "../sessionPersistence";
import { logChangedFiles } from "../messages-reducer/helpers";
import { hasTranscriptRecovery } from "../transcriptHydration";
import type { PermissionMode } from "../chat/PermissionPill";
import {
  isQuickChatBucket,
  isQuickChatSessionId,
  type QuickChatSessionRef,
} from "../quickChatSession";
import {
  makeCreateProjectForCwd,
  loadProjects,
  resolveProjectCwds,
  type TrackedProject,
} from "../projects";
import { placeLiveAutomationSession } from "../automation/liveSession";
import { planDiskRebuild } from "../automation/rebuildFromDisk";
import { isCaseInsensitivePlatform } from "../automation/pathMatch";
import { browserPartitionForBucket, fromMobilePermissionMode, stablePromptHash } from "./appUtils";
import { titleFromWire } from "../chat/attachments";
import { normalizeExternalRuntimeModelKey } from "../../shared/external-runtime-models";
import { readApprovalPermission } from "./approvalPermission";
import {
  questionOrigin,
  syncQuestionCards,
  type PendingQuestion,
  type QuestionProjection,
} from "./questionCards";
import { approvalIdentity, approvalIdentityParts, approvalKey } from "../approvals/approvalRecords";
import { revealSidebarProject } from "../sidebarSessionVisibility";
import { useToast } from "../ui/ToastProvider";
import { useT, type TFunction } from "../i18n/I18nProvider";
import type {
  AgentLifecycleEvent,
  ApprovalRequestEnvelope,
  ApprovalResolvedEnvelope,
  MobilePermissionMode,
  MobileSessionSettingsEnvelope,
  StreamEventEnvelope,
} from "../../preload/types";

interface Params {
  services: {
    toast: ReturnType<typeof useToast>;
    t: ReturnType<typeof useT>["t"];
    dispatch: Dispatch<TranscriptsAction>;
  };
  routing: {
    coalescersRef: MutableRefObject<Map<string, ReturnType<typeof createEventCoalescer>>>;
    coalescerSeqRef: MutableRefObject<Map<string, number>>;
    appliedSeqRef: MutableRefObject<Map<string, number>>;
    engineToBucketRef: MutableRefObject<Map<string, string>>;
    sessionIndicesRef: MutableRefObject<Record<string, SessionIndex>>;
    runningBucketRef: MutableRefObject<string | null>;
    injectedSteerIdsRef: MutableRefObject<Set<string>>;
    steeredIdsRef: MutableRefObject<Set<string>>;
    activeBucketRef: MutableRefObject<string>;
    quickChatSessionsRef: MutableRefObject<Record<string, QuickChatSessionRef>>;
    transcriptsRef: MutableRefObject<TranscriptsMap>;
  };
  permissions: {
    approvalBucketsRef: MutableRefObject<Map<string, string>>;
    permissionOverrideForBucketRef: MutableRefObject<(bucket: string) => PermissionMode | null>;
    setApprovalQueue: Dispatch<SetStateAction<ApprovalRequestEnvelope[]>>;
    setApproval: Dispatch<SetStateAction<ApprovalState>>;
    setPermissionOverrides: Dispatch<SetStateAction<Record<string, PermissionMode>>>;
    /** Questions still waiting for a person, for the "needs you" page and badges. */
    setPendingQuestions?: Dispatch<SetStateAction<PendingQuestion[]>>;
  };
  sessions: {
    setQueuedInputs: Dispatch<SetStateAction<QueuedInputState>>;
    setUnreadBuckets: Dispatch<SetStateAction<Set<string>>>;
    setSessionIndices: Dispatch<SetStateAction<Record<string, SessionIndex>>>;
    setProjects: Dispatch<SetStateAction<TrackedProject[]>>;
    setQuickChatSessions: Dispatch<SetStateAction<Record<string, QuickChatSessionRef>>>;
    setCollapsedProjects: Dispatch<SetStateAction<Set<string>>>;
    setRevealedSessionIds: Dispatch<SetStateAction<Record<string, string>>>;
    setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  };
  activity: {
    mobileAnnounceSeqRef: MutableRefObject<number>;
    setBusyForKey: (key: string, value: boolean) => void;
    setLifecycle: Dispatch<SetStateAction<string | null>>;
    setBusyKeys: Dispatch<SetStateAction<Set<string>>>;
  };
}

/** Record label for a question Core closed without a user answer. */
export function serverResolvedQuestionLabel(
  origin: ReturnType<typeof findAskUserOrigin>,
  env: ApprovalResolvedEnvelope,
  t: TFunction,
): string {
  const expired = env.status === "expired" || (env.status === undefined && env.approved !== false);
  if (!expired) return t("msg.ask.cancelled");
  if (!origin?.skippable) return t("msg.ask.timedOut");
  return origin.timeoutDefault !== undefined
    ? t("msg.ask.timedOutChose", { label: origin.timeoutDefault })
    : t("msg.ask.timedOutSkipped");
}

/** Owns long-lived worker/mobile IPC subscriptions and stream coalescing. */
export function useHostSubscriptions({
  services,
  routing,
  permissions,
  sessions,
  activity,
}: Params): AutoCompaction {
  const [summaries, setSummaries] = useState<AutoCompaction>(() => new Map());
  const { toast, t, dispatch } = services;
  const {
    coalescersRef,
    coalescerSeqRef,
    appliedSeqRef,
    engineToBucketRef,
    sessionIndicesRef,
    runningBucketRef,
    injectedSteerIdsRef,
    steeredIdsRef,
    activeBucketRef,
    quickChatSessionsRef,
    transcriptsRef,
  } = routing;
  const {
    approvalBucketsRef,
    permissionOverrideForBucketRef,
    setApprovalQueue,
    setApproval,
    setPermissionOverrides,
    setPendingQuestions,
  } = permissions;
  const publishedQuestionsRef = useRef<PendingQuestion[]>([]);
  const {
    setQueuedInputs,
    setUnreadBuckets,
    setSessionIndices,
    setProjects,
    setQuickChatSessions,
    setCollapsedProjects,
    setRevealedSessionIds,
    setModelOverrides,
  } = sessions;
  const { mobileAnnounceSeqRef, setBusyForKey, setLifecycle, setBusyKeys } = activity;
  const pendingApprovalIdsRef = useRef(new Set<string>());
  // Phone choices that arrived before Desktop placed their Session in a bucket.
  const pendingMobileSettingsRef = useRef(
    new Map<string, { permissionMode?: PermissionMode; modelKey?: string }>(),
  );
  const coreApprovalIdsRef = useRef(new Set<string>());
  const externalRuntimeSessionIdsRef = useRef(new Set<string>());
  const externalApprovalsRef = useRef({
    ready: false,
    pending: new Set<string>(),
    resolved: new Map<string, ApprovalResolvedEnvelope>(),
  });
  const retiredQuestionsRef = useRef(new WeakSet<AskUserMessage>());
  // Questions are live approval state, not durable assistant output. Keep their
  // authoritative projection outside the transcript that hydration can replace.
  const questionsRef = useRef({
    ready: false,
    pending: new Map<string, QuestionProjection>(),
    resolved: new Map<string, ApprovalResolvedEnvelope>(),
    projectedInto: new Map<string, TranscriptsMap>(),
  });
  const [, refreshExternalApprovals] = useState(0);
  useEffect(
    () =>
      subscribeSessionPersistenceFlush((scope) => {
        flushSync(() => {
          for (const [bucket, coalescer] of coalescersRef.current)
            if (!scope || bucket === scope.bucket) coalescer.flush();
        });
      }, "events"),
    [coalescersRef],
  );
  useEffect(() => {
    const coalescers = coalescersRef.current;
    return () => {
      for (const c of coalescers.values()) c.dispose();
      coalescers.clear();
      coalescerSeqRef.current.clear();
    };
  }, []);

  function getCoalescer(bucket: string) {
    let c = coalescersRef.current.get(bucket);
    if (!c) {
      c = createEventCoalescer((events, raw) => {
        let epoch: string | undefined;
        for (const entry of raw) if (entry.epoch !== undefined) epoch = entry.epoch;
        const sequences = raw.flatMap((entry) =>
          entry.seq === undefined || (epoch && entry.epoch && entry.epoch !== epoch)
            ? []
            : [entry.seq],
        );
        const maxSeq = sequences.length ? Math.max(...sequences) : undefined;
        coalescerSeqRef.current.delete(bucket);
        if (maxSeq !== undefined && !hasTranscriptRecovery(transcriptsRef.current, bucket)) {
          const prev =
            epoch && epoch !== transcriptsRef.current[bucket]?.snapshotEpoch
              ? 0
              : (appliedSeqRef.current.get(bucket) ?? 0);
          appliedSeqRef.current.set(bucket, Math.max(prev, maxSeq));
        }
        dispatch({ type: "stream_batch", bucket, events, maxSeq, epoch, raw });
      });
      coalescersRef.current.set(bucket, c);
    }
    return c;
  }

  useEffect(() => {
    window.codeshell.log("app.mount", { codeshellKeys: Object.keys(window.codeshell ?? {}) });

    // Host-created runs can stream before their announcement arrives, and cwd
    // resolution below is asynchronous. Hold that short unbound interval so a
    // fast delegated run cannot lose its response or terminal status. Bound the
    // cache because hidden/retired sessions may never acquire a sidebar bucket.
    const unboundStreams = new Map<string, StreamEventEnvelope[]>();
    const bufferUnboundStream = (env: StreamEventEnvelope): void => {
      if (!env.sessionId || isQuickChatSessionId(env.sessionId)) return;
      const pending = unboundStreams.get(env.sessionId) ?? [];
      pending.push(env);
      if (pending.length > 2_048) {
        // Keep the authoritative binding/start event even during an unusually
        // large burst. The transcript hydrator can recover older output later.
        const discardIndex = pending.findIndex(({ event }) => event.type !== "session_started");
        pending.splice(Math.max(0, discardIndex), 1);
      }
      unboundStreams.set(env.sessionId, pending);
      if (unboundStreams.size > 32) {
        unboundStreams.delete(unboundStreams.keys().next().value!);
      }
    };
    const replayUnboundStream = (sessionId: string): void => {
      const pending = unboundStreams.get(sessionId);
      if (!pending) return;
      unboundStreams.delete(sessionId);
      for (const env of pending) handleStreamEvent(env);
    };
    const handleStreamEvent = (env: StreamEventEnvelope): void => {
      const event = env.event;
      // Multi-session routing: every envelope carries the engine sessionId.
      // We mirror engineSessionId → bucket in a ref so stream events route to
      // the right tab even when several runs are in flight at once. Fallback
      // to the single runningBucketRef only for legacy / pre-bind events
      // (engineSessionId empty or not yet in the table).
      // Route the event to its UI bucket. On a route-table miss (e.g. after a
      // renderer remount wiped the in-memory table while a worker kept resuming
      // the same engine session), resolveBucket reverse-looks-up the engine
      // sessionId in the on-disk indices instead of dropping the event.
      const target = resolveBucket(
        env.sessionId ?? "",
        engineToBucketRef.current,
        sessionIndicesRef.current,
        runningBucketRef.current,
      );
      if (!target) {
        bufferUnboundStream(env);
        if (
          !env.sessionId &&
          (event.type === "turn_complete" || event.type === "error") &&
          !event.agentId
        ) {
          const runningBucket = runningBucketRef.current;
          if (runningBucket) {
            setBusyForKey(runningBucket, false);
            runningBucketRef.current = null;
          }
        }
        return;
      }
      if (event.type === "background_agent_completed") {
        toast({
          message: bgCompletionText(event),
          ...(env.sessionId ? { sessionId: env.sessionId } : {}),
          detail: [
            env.sessionId ? `sessionId: ${env.sessionId}` : undefined,
            `workId: ${event.agentId}`,
            event.description,
            event.command,
            event.cwd,
            event.exitCode !== undefined
              ? t("misc.bgTask.exitCode", { code: event.exitCode })
              : undefined,
            event.signal ? t("misc.bgTask.signal", { signal: event.signal }) : undefined,
            event.error,
            event.finalText,
          ]
            .filter(Boolean)
            .join("\n\n"),
          variant:
            event.status === "completed"
              ? "success"
              : event.status === "cancelled"
                ? undefined
                : "error",
        });
        // fall through: the reducer still appends the system message below.
      }
      // Backfill the route table so subsequent events for this session take the
      // fast path (and so turn_complete/error below can clear the right bucket).
      if (env.sessionId && !engineToBucketRef.current.has(env.sessionId)) {
        engineToBucketRef.current.set(env.sessionId, target);
      }

      // steer_injected: the engine just spliced a queued draft into the running
      // turn. Now (and only now) remove it from the panel — the coalescer will
      // also feed this event to the reducer, which renders it as a user bubble.
      // This is the insert-time ↔ display-time decoupling: the item was visible
      // and revocable until this confirmation arrived.
      if (event.type === "steer_injected" && event.id) {
        const id = event.id;
        injectedSteerIdsRef.current.add(id);
        steeredIdsRef.current.delete(id);
        setQueuedInputs((prev) => removeQueuedInputById(prev, target, id));
      }

      const noisy =
        event.type === "text_delta" ||
        event.type === "tool_use_args_delta" ||
        event.type === "usage_update" ||
        event.type === "thinking_delta" ||
        event.type === "output_checkpoint";
      if (!noisy) {
        window.codeshell.log("stream.event", {
          type: event.type,
          bucket: target,
          engineSessionId: env.sessionId || null,
        });
      }
      if (typeof env.seq === "number") {
        const prev = coalescerSeqRef.current.get(target) ?? 0;
        coalescerSeqRef.current.set(target, Math.max(prev, env.seq));
      }
      const coalescer = getCoalescer(target);
      if (
        !("agentId" in event && event.agentId !== undefined) &&
        (event.type === "turn_complete" || event.type === "error")
      ) {
        // Commit terminal output before busy=false can send the next queued
        // user bubble. Otherwise the 50 ms stream batch lands in that new turn.
        const before = transcriptsRef.current[target];
        flushSync(() => {
          coalescer.push(event, env.seq, env.epoch);
          coalescer.flush();
        });
        const after = transcriptsRef.current[target];
        if (event.type === "turn_complete" && after && after.messages !== before?.messages) {
          // The snapshot may have already consumed this terminal. A surviving
          // card is not a new aggregation, even when a later batch updates usage.
          for (let index = after.messages.length - 1; index >= 0; index--) {
            const card = after.messages[index]!;
            if (card.kind !== "files_changed") continue;
            if (before?.messages.includes(card)) break;
            logChangedFiles("renderer.aggregated", {
              sessionId: after.sessionId,
              size: card.files.length,
              totalAdded: card.totalAdded,
              totalRemoved: card.totalRemoved,
            });
            break;
          }
        }
      } else {
        coalescer.push(event, env.seq, env.epoch);
      }
      const ownsCurrentTurn = isCurrentStreamRunEvent(transcriptsRef.current[target], event);

      if (
        (ownsCurrentTurn &&
          (event.type === "session_started" ||
            event.type === "turn_complete" ||
            event.type === "error")) ||
        (event.type === "output_checkpoint" && event.autoCompact) ||
        event.outputRecovery === "incomplete"
      ) {
        setSummaries((state) => advanceAutoCompaction(state, target, env));
      }

      // session_started carries the authoritative engine sessionId. Persist
      // the binding (engineSessionId == uiSessionId is the new normal, but
      // older sessions on disk may differ) and seed the routing table.
      if (event.type === "session_started" && ownsCurrentTurn) {
        // session_started fires once at the start of every run() — including a
        // run the renderer DIDN'T initiate, e.g. core waking an idle session
        // when a background shell (download) finishes. The send() path already
        // set busy (idempotent here); but a core-initiated wakeup never went
        // through send(), so this is the only point the composer learns "a turn
        // is now running" and shows the working spinner. turn_complete (below)
        // clears it. (session_started carries no agentId, so it's always the
        // top-level run, never a sub-agent.)
        setBusyForKey(target, true);
        if (isQuickChatBucket(target)) {
          engineToBucketRef.current.set(event.sessionId, target);
          return;
        }
        const sep = target.indexOf("::");
        if (sep > 0) {
          const projectBucketSegment = target.slice(0, sep);
          const uiSessionId = target.slice(sep + 2);
          const projectId = projectBucketSegment === NO_REPO_KEY ? null : projectBucketSegment;
          if (uiSessionId && uiSessionId !== "_none_") {
            engineToBucketRef.current.set(event.sessionId, target);
            const nextIdx = bindEngineSession(projectId, uiSessionId, event.sessionId);
            setSessionIndices((prev) => ({ ...prev, [projectBucketSegment]: nextIdx }));
          }
        }
      }

      // session_title: LLM-generated sidebar title (first turn only).
      // Reuse the session_started bucket-parse pattern. Never clobber a
      // manual rename (titleManual flag set by handleRenameSession).
      if (event.type === "session_title") {
        if (isQuickChatBucket(target)) return;
        const sep = target.indexOf("::");
        if (sep > 0) {
          const projectBucketSegment = target.slice(0, sep);
          const uiSessionId = target.slice(sep + 2);
          const projectId = projectBucketSegment === NO_REPO_KEY ? null : projectBucketSegment;
          if (uiSessionId && uiSessionId !== "_none_") {
            setSessionIndices((prev) => {
              const cur = prev[projectBucketSegment]?.sessions.find((s) => s.id === uiSessionId);
              if (!cur || cur.titleManual) return prev; // never clobber manual rename
              const next = renameSessionLocal(projectId, uiSessionId, event.title);
              return { ...prev, [projectBucketSegment]: next };
            });
          }
        }
      }

      // A *sub-agent's* turn_complete / error carries an agentId (engine.ts
      // injects it into every child stream event). It must NOT clear the main
      // bucket's busy flag, mark it unread, or terminate the automation run —
      // the parent turn is still running and will emit its own (agentId-less)
      // turn_complete when it actually finishes. Treating the child's
      // turn_complete as the parent's flipped the top-bar/sidebar to "完成"
      // (idle) mid-run while the agent kept working. The per-agent card's own
      // done state is handled separately in the reducer via `agent_end`.
      if (
        (event.type === "turn_complete" || event.type === "error") &&
        !event.agentId &&
        ownsCurrentTurn
      ) {
        setBusyForKey(target, false);
        const sound =
          event.type === "error" ||
          event.reason?.endsWith("error") ||
          event.reason === "prompt_too_long"
            ? "error"
            : event.reason === "completed"
              ? "complete"
              : null;
        if (sound) {
          playThemeSound(
            sound,
            env.seq === undefined ? undefined : `${env.epoch ?? ""}:${env.sessionId}:${env.seq}`,
          );
        }
        // A turn just finished → its file edits have landed on disk. Nudge the
        // Files panel to re-read the file it's previewing (and refresh its
        // tree): the panel reads a file once on select and otherwise never sees
        // external writes, so an AI edit to the open file would show stale until
        // re-selected. Fire-and-forget DOM event (same channel style as
        // codeshell:open-file); FilesPanel decides whether it's viewing an
        // affected path.
        window.dispatchEvent(new CustomEvent("codeshell:files-changed"));
        // A turn finished in a bucket the user is NOT looking at → mark unread
        // so the sidebar shows a dot. Read the active bucket from the ref (not
        // a captured `activeBucket`): this onStreamEvent callback is registered
        // once and would otherwise close over a stale value.
        if (target !== activeBucketRef.current) {
          setUnreadBuckets((prev) => {
            if (prev.has(target)) return prev;
            const next = new Set(prev);
            next.add(target);
            return next;
          });
        }
        // Don't null runningBucketRef here — another concurrent send may
        // still be using it as a fallback. The ref is only a soft hint;
        // engineToBucketRef is the authoritative routing for in-flight runs.

        // Flip a live automation session's runStatus from its frozen "running"
        // to a terminal state. Without this it stays "running" forever, which
        // (a) makes delete treat a long-finished run as in-flight, and (b)
        // keeps it out of the backfill dedup skip-set. Find the owning session
        // by engineSessionId (== local id for automation imports) and update it.
        if (env.sessionId) {
          const eid = env.sessionId;
          const projectsNow = loadProjects();
          for (const rid of [null as string | null, ...projectsNow.map((project) => project.id)]) {
            const owner = loadSessionIndex(rid).sessions.find(
              (s) => s.source === "automation" && s.engineSessionId === eid,
            );
            if (owner) {
              const terminalState =
                event.type === "error" ? "error" : runStateForReason(event.reason ?? "completed");
              const nextIdx = updateSessionRunStatus(
                rid,
                owner.id,
                terminalState === "error"
                  ? "failed"
                  : terminalState === "idle"
                    ? "cancelled"
                    : "completed",
              );
              setSessionIndices((prev) => ({ ...prev, [projectBucketSegmentFor(rid)]: nextIdx }));
              break;
            }
          }
        }
      }
    };
    const offStream = window.codeshell.onStreamEvent(handleStreamEvent);
    // Live automation session: main announces {sessionId, cwd, title} once when
    // an in-main automation run emits session_started. Stream events carry no
    // cwd, so without this the run can't be attributed to a project until the
    // next startup disk-backfill. We create the sidebar session immediately
    // (reusing the source:"automation" import machinery) and register the route
    // so this run's subsequent stream events land in the right bucket.
    const offAutomationSession = window.codeshell.onAutomationSession((meta) => {
      window.codeshell.log("automation.session.announce", {
        sessionId: meta.sessionId,
        cwd: meta.cwd,
      });
      // Idempotency: if any repo already has this engine session (a prior
      // announce, or a disk-backfilled import), don't duplicate.
      const projectsNow = loadProjects();
      const alreadyKnown = [
        null as string | null,
        ...projectsNow.map((project) => project.id),
      ].some((rid) =>
        loadSessionIndex(rid).sessions.some((s) => s.engineSessionId === meta.sessionId),
      );
      if (alreadyKnown) {
        // Still (re)register the route in case the table was wiped by a remount.
        const knownProjectId =
          [null as string | null, ...projectsNow.map((project) => project.id)].find((rid) =>
            loadSessionIndex(rid).sessions.some((s) => s.engineSessionId === meta.sessionId),
          ) ?? null;
        engineToBucketRef.current.set(meta.sessionId, bucketKey(knownProjectId, meta.sessionId));
        replayUnboundStream(meta.sessionId);
        return;
      }
      void (async () => {
        const resolvedMeta = meta;
        const projectsAfterResolve = loadProjects();
        const existingProjectId = [
          null as string | null,
          ...projectsAfterResolve.map((project) => project.id),
        ].find((rid) =>
          loadSessionIndex(rid).sessions.some((s) => s.engineSessionId === meta.sessionId),
        );
        if (existingProjectId !== undefined) {
          engineToBucketRef.current.set(
            meta.sessionId,
            bucketKey(existingProjectId, meta.sessionId),
          );
          replayUnboundStream(meta.sessionId);
          return;
        }
        const projectFactory = makeCreateProjectForCwd(projectsAfterResolve);
        const resolvedForCwd = await resolveProjectCwds([resolvedMeta.cwd], "live");
        const placement = placeLiveAutomationSession(resolvedMeta, projectsAfterResolve, {
          caseInsensitive: isCaseInsensitivePlatform(),
          createProjectForCwd: projectFactory.createProjectForCwd,
          resolvedForCwd,
        });
        if (!placement) return;
        const { projectId, summary } = placement;
        const nextIdx = upsertImportedSession(projectId, summary);
        const bucket = bucketKey(projectId, summary.id);
        // Register the route so this run's stream events (already arriving) bucket
        // correctly. The session_started handler's reverse-lookup would also find
        // it now that it's on disk, but setting the fast path is cheap.
        engineToBucketRef.current.set(meta.sessionId, bucket);
        // Mark the bucket busy NOW so the sidebar shows the running spinner
        // immediately. Automation never goes through send() (it runs headless in
        // main), so without this the run-now session would sit with no status
        // indicator until — and only ever — turn_complete, which then clears busy
        // and (if off-screen) flips it to the unread dot. The announce arrives
        // before this run's session_started stream event (automation-host emits
        // onSession() then emit() on the same ordered channel), so no turn_complete
        // can clear this before we set it. asking>running>unread precedence then
        // matches interactive chat.
        setBusyForKey(bucket, true);
        // Show the triggering prompt as the opening user message. Automation never
        // goes through send() (it runs in main), so without this the live UI would
        // open straight into the assistant's reply with no visible question. Only
        // on first placement (re-announce hits the alreadyKnown early-return above),
        // so the bubble isn't duplicated.
        if (meta.prompt.trim()) {
          const clientMessageId =
            meta.clientMessageId ??
            `automation:${meta.sessionId}:${stablePromptHash(meta.prompt.trim())}`;
          dispatch({ type: "user_message", bucket, text: meta.prompt, clientMessageId });
        }
        if (projectFactory.changed()) setProjects(projectsAfterResolve.slice());
        setSessionIndices((prev) => ({ ...prev, [projectBucketSegmentFor(projectId)]: nextIdx }));
        replayUnboundStream(meta.sessionId);
      })();
    });
    let hostAnnouncementSequence = 0;
    const revealedAnnouncementSequences = new Map<string, number>();
    const announceHostSession = async (
      meta: {
        sessionId: string;
        cwd: string;
        title: string;
        prompt: string;
        clientMessageId?: string;
        permissionMode?: MobilePermissionMode;
      },
      source: "mobile" | "pet-delegation",
    ): Promise<void> => {
      const announcementSequence = ++hostAnnouncementSequence;
      window.codeshell.log(`${source}.session.announce`, {
        sessionId: meta.sessionId,
        cwd: meta.cwd,
      });
      const projectsNow = loadProjects();
      const knownProjectId = [
        null as string | null,
        ...projectsNow.map((project) => project.id),
      ].find((rid) =>
        loadSessionIndex(rid).sessions.some(
          (s) => s.engineSessionId === meta.sessionId || s.id === meta.sessionId,
        ),
      );
      const known =
        knownProjectId !== undefined
          ? loadSessionIndex(knownProjectId).sessions.find(
              (s) => s.engineSessionId === meta.sessionId || s.id === meta.sessionId,
            )
          : undefined;

      let projectId: string | null;
      let sessionId: string;
      let nextIdx: SessionIndex;
      const title = titleFromWire(meta.prompt || meta.title || meta.sessionId);

      if (known) {
        projectId = knownProjectId ?? null;
        sessionId = known.id;
        nextIdx = touchSession(projectId, sessionId, title);
      } else {
        const projectFactory = makeCreateProjectForCwd(projectsNow);
        const now = Date.now();
        const resolvedForCwd = await resolveProjectCwds([meta.cwd], "live");
        const [placement] = planDiskRebuild(
          [
            {
              id: meta.sessionId,
              engineSessionId: meta.sessionId,
              cwd: meta.cwd,
              title,
              updatedAt: now,
              origin: "desktop",
            },
          ],
          projectsNow,
          {
            caseInsensitive: isCaseInsensitivePlatform(),
            createProjectForCwd: projectFactory.createProjectForCwd,
            resolvedForCwd,
          },
        );
        if (!placement) return;
        projectId = placement.projectId;
        sessionId = placement.summary.id;
        nextIdx = upsertImportedSession(projectId, {
          ...placement.summary,
          title,
          createdAt: now,
          updatedAt: now,
        });
        if (projectFactory.changed()) setProjects(projectsNow.slice());
      }

      const bucket = bucketKey(projectId, sessionId);
      if (source === "mobile") {
        // Permission messages can precede both the announcement and its async
        // project lookup. An explicit event wins over the announcement's copy.
        const alreadyAdopted =
          known ||
          resolveBucket(meta.sessionId, engineToBucketRef.current, sessionIndicesRef.current, null);
        const pending = pendingMobileSettingsRef.current.get(meta.sessionId);
        pendingMobileSettingsRef.current.delete(meta.sessionId);
        const mode =
          pending?.permissionMode ??
          (!alreadyAdopted && meta.permissionMode !== undefined
            ? fromMobilePermissionMode(meta.permissionMode)
            : undefined);
        if (mode !== undefined) {
          // Commit the override before publishing the new index: otherwise a
          // Desktop permission snapshot can send its global default for this row.
          flushSync(() => setPermissionOverrides((prev) => ({ ...prev, [bucket]: mode })));
        }
        const modelKey = pending?.modelKey;
        if (modelKey !== undefined) {
          noteDesktopModelChoice(bucket, modelKey);
          setModelOverrides((prev) => ({ ...prev, [bucket]: modelKey }));
        }
      }
      engineToBucketRef.current.set(meta.sessionId, bucket);
      window.codeshell.registerBrowserSessionBucket({
        sessionId: meta.sessionId,
        bucket,
        partition: browserPartitionForBucket(bucket),
      });
      // Both announcements follow Host acceptance on a different channel from
      // the mirrored output, so a fast run can complete before either arrives.
      const alreadyFinished =
        meta.clientMessageId &&
        Object.values(transcriptsRef.current[bucket]?.streamRuns ?? {}).some(
          (run) => run.clientMessageId === meta.clientMessageId && (run.completed || run.stopped),
        );
      if (!alreadyFinished) setBusyForKey(bucket, true);
      if (meta.prompt.trim()) {
        let clientMessageId = meta.clientMessageId;
        if (!clientMessageId) {
          mobileAnnounceSeqRef.current += 1;
          const fallbackTurnId = `${Date.now().toString(36)}-${mobileAnnounceSeqRef.current.toString(36)}`;
          clientMessageId = `${source}:${meta.sessionId}:fallback-${fallbackTurnId}:${stablePromptHash(
            meta.prompt.trim(),
          )}`;
        }
        dispatch({ type: "user_message", bucket, text: meta.prompt, clientMessageId });
      }
      const projectKey = projectBucketSegmentFor(projectId);
      sessionIndicesRef.current = { ...sessionIndicesRef.current, [projectKey]: nextIdx };
      setSessionIndices((prev) => ({ ...prev, [projectKey]: nextIdx }));
      if (
        source === "pet-delegation" &&
        announcementSequence > (revealedAnnouncementSequences.get(projectKey) ?? 0)
      ) {
        revealedAnnouncementSequences.set(projectKey, announcementSequence);
        setCollapsedProjects((current) => revealSidebarProject(current, projectId));
        setRevealedSessionIds((current) => ({ ...current, [projectKey]: sessionId }));
      }
      replayUnboundStream(meta.sessionId);
    };
    const offMobileSession = window.codeshell.onMobileSession((meta) => {
      void announceHostSession(meta, "mobile");
    });
    const offPetDelegationSession =
      window.codeshell.onPetDelegationSession?.((meta) => {
        void announceHostSession(meta, "pet-delegation");
      }) ?? (() => undefined);
    // Every map and set below is keyed by request identity (`approvalKey`):
    // two sessions may reuse one request id. A resolution that names no
    // session leaves a session-less key, which matches that id in any session.
    const keyOf = approvalIdentity;
    const settledBy = (
      settled: { has(key: string): boolean },
      sessionId: string | undefined,
      requestId: string,
    ) => settled.has(keyOf(sessionId, requestId)) || settled.has(keyOf(undefined, requestId));
    let approvalRestoreActive = true;
    let approvalHandlingActive = true;
    const approvalRequests = new Map<string, object>();
    const approvalDeadlines = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingApprovalDecisions = new Set<string>();
    let restoringApprovals = true;
    const resolvedDuringRestore = new Set<string>();
    const liveDuringRestore = new Set<string>();
    let restoreGeneration = 0;
    const externalRequestsDuringRestore = new Set<string>();
    externalApprovalsRef.current.ready = false;
    questionsRef.current.ready = false;
    const questionsDuringRestore = new Set<string>();
    // Remember a question's route before React commits its card. Another
    // client can answer in the same IPC batch as the original request.
    const pendingQuestionBuckets = new Map<string, string>();
    const handleApproval = (env: ApprovalRequestEnvelope, fromSnapshot = false): void => {
      const key = approvalKey(env);
      const identity = approvalIdentityParts(key);
      if (env.expiresAt !== undefined && env.expiresAt <= Date.now()) {
        questionsRef.current.resolved.set(key, identity);
        return;
      }
      if (settledBy(resolvedDuringRestore, env.sessionId, env.requestId)) return;
      if (restoringApprovals && !fromSnapshot) liveDuringRestore.add(key);
      if (env.expiresAt !== undefined) {
        const previous = approvalDeadlines.get(key);
        if (previous !== undefined) clearTimeout(previous);
        const expire = () => {
          const remaining = env.expiresAt! - Date.now();
          if (remaining > 0) {
            approvalDeadlines.set(key, setTimeout(expire, Math.min(2_147_483_647, remaining)));
          } else retireApproval(key, identity);
        };
        approvalDeadlines.set(
          key,
          setTimeout(expire, Math.min(2_147_483_647, Math.max(0, env.expiresAt - Date.now()))),
        );
      } else {
        // Republished without a deadline (the user chose to keep waiting).
        const previous = approvalDeadlines.get(key);
        if (previous !== undefined) clearTimeout(previous);
        approvalDeadlines.delete(key);
      }
      const republishedQuestion =
        env.request.toolName === "__ask_user__" ? questionsRef.current.pending.get(key) : undefined;
      if (republishedQuestion && pendingApprovalIdsRef.current.has(key)) {
        // Same requestId: refresh only the deadline; no second card or sound.
        // Snapshot replays of an unchanged question are no-ops.
        const args = env.request.args as Record<string, unknown> | undefined;
        const keepWaitable = args?.keepWaitable === true;
        if (
          republishedQuestion.expiresAt === env.expiresAt &&
          (republishedQuestion.keepWaitable ?? false) === keepWaitable
        )
          return;
        const updated: QuestionProjection = {
          ...republishedQuestion,
          expiresAt: env.expiresAt,
          keepWaitable,
        };
        questionsRef.current.pending.set(key, updated);
        dispatch(updated);
        return;
      }
      if (env.source === "external-runtime") {
        if (settledBy(externalApprovalsRef.current.resolved, env.sessionId, env.requestId)) return;
        externalApprovalsRef.current.pending.add(key);
        if (restoringApprovals && !fromSnapshot) externalRequestsDuringRestore.add(key);
      }
      if (
        pendingApprovalIdsRef.current.has(key) ||
        settledBy(resolvedDuringRestore, env.sessionId, env.requestId)
      )
        return;
      pendingApprovalIdsRef.current.add(key);
      if (env.source !== "external-runtime") coreApprovalIdsRef.current.add(key);
      window.codeshell.log("approval.request", {
        requestId: env.requestId,
        toolName: env.request.toolName,
        engineSessionId: env.sessionId ?? null,
      });
      let resolved = resolveBucket(
        env.sessionId ?? "",
        engineToBucketRef.current,
        sessionIndicesRef.current,
        runningBucketRef.current,
      );
      if (!resolved && env.sessionId && isQuickChatSessionId(env.sessionId)) {
        resolved =
          Object.values(quickChatSessionsRef.current).find(
            (session) => session.sessionId === env.sessionId,
          )?.bucket ?? null;
        if (!resolved) {
          // The quick-chat claim/generation is gone (closed or replaced).
          // Never project its late approval into the active parent/child UI.
          // Best-effort deny also releases a still-pending core request.
          const reason = "quick chat is no longer active";
          void window.codeshell
            .approve(env.sessionId, env.requestId, "deny", reason)
            .catch((error) =>
              window.codeshell.log("quick_chat.late_approval_deny_failed", {
                sessionId: env.sessionId,
                requestId: env.requestId,
                error: String(error),
              }),
            );
          void window.codeshell.mobileRemote.notifyApprovalResolved({
            requestId: env.requestId,
            sessionId: env.sessionId,
            approved: false,
          });
          return;
        }
      }
      // AskUserQuestion is delivered through the same channel as tool
      // approvals (toolName === "__ask_user__"). Route it into the chat
      // stream as an inline AskUserMessage instead of the approval modal
      // so the user picks an answer inline — much less disruptive than
      // a blocking dialog.
      if (env.request.toolName === "__ask_user__") {
        // Older external runtimes sent question fields at the request root.
        // Prefer the canonical args payload while still rendering those prompts.
        const args: Record<string, unknown> = { ...env.request, ...env.request.args };
        const question =
          (typeof args.question === "string" && args.question.trim()) ||
          env.request.description ||
          "";
        const header = typeof args.header === "string" ? args.header : undefined;
        const multiSelect = args.multiSelect === true;
        const optionsOnly = args.optionsOnly === true;
        const options = Array.isArray(args.options)
          ? (args.options as unknown[])
              .filter(
                (o): o is { label: string; description: string; tone?: unknown } =>
                  !!o &&
                  typeof o === "object" &&
                  typeof (o as Record<string, unknown>).label === "string" &&
                  typeof (o as Record<string, unknown>).description === "string",
              )
              .map((o): AskUserOption => {
                const tone: AskUserOption["tone"] =
                  o.tone === "ok" || o.tone === "danger" || o.tone === "neutral"
                    ? o.tone
                    : undefined;
                return {
                  label: o.label,
                  description: o.description,
                  ...(tone ? { tone } : {}),
                  ...((o as { recommended?: unknown }).recommended === true
                    ? { recommended: true }
                    : {}),
                };
              })
          : undefined;
        // Resolve the ORIGINATING session's bucket via the shared resolver
        // (live table → on-disk index reverse lookup → runningBucket only when
        // there's no sessionId). When a sessionId is present but unresolvable
        // (cold table + not yet in the index), a normal persisted session keeps
        // the legacy active-bucket fallback so the user still sees the prompt.
        // Unknown quick-chat ids were already rejected above. Either way carry
        // env.sessionId so the answer routes back to the originating session.
        if (env.sessionId && !resolved) {
          console.warn(
            "[ask_user] could not resolve bucket for session; rendering in active bucket",
            env.sessionId,
          );
        }
        const bucket = resolved ?? activeBucketRef.current;
        pendingQuestionBuckets.set(key, bucket);
        if (!fromSnapshot) playThemeSound("approval", env.requestId);
        const projection: QuestionProjection = {
          type: "ask_user",
          bucket,
          requestId: env.requestId,
          ...(typeof args.toolCallId === "string" && args.toolCallId
            ? { toolCallId: args.toolCallId }
            : {}),
          engineSessionId: env.sessionId,
          source: env.source,
          question,
          header,
          options,
          multiSelect,
          optionsOnly,
          ...(env.source === "external-runtime" &&
          args.structuredQuestion === "acp" &&
          typeof args.maxAnswerLength === "number"
            ? { maxAnswerLength: args.maxAnswerLength }
            : {}),
          asynchronous: args.asynchronous === true,
          keepWaitable: args.keepWaitable === true,
          skippable: args.skippable === true,
          expiresAt: env.expiresAt,
        };
        const questions = questionsRef.current;
        questions.pending.set(key, projection);
        questions.resolved.delete(key);
        questions.projectedInto.set(key, transcriptsRef.current);
        if (restoringApprovals && !fromSnapshot) questionsDuringRestore.add(key);
        dispatch(projection);
        return;
      }
      if (env.sessionId && !resolved) {
        console.warn(
          "[approval] could not resolve bucket for session; rendering in active bucket",
          env.sessionId,
        );
      }
      const displayBucket = resolved ?? activeBucketRef.current;
      const token = {};
      approvalRequests.set(key, token);
      const isCurrent = () =>
        approvalHandlingActive &&
        approvalRequests.get(key) === token &&
        (env.expiresAt === undefined || env.expiresAt > Date.now());
      // Display may fall back to the active tab for an unknown route. Authority
      // must not: only an exact route can supply a per-session UI override.
      const currentRoute = () => {
        if (env.sessionId && isQuickChatSessionId(env.sessionId)) {
          return (
            Object.values(quickChatSessionsRef.current).find(
              (session) => session.sessionId === env.sessionId,
            )?.bucket ?? null
          );
        }
        return resolveBucket(
          env.sessionId ?? "",
          engineToBucketRef.current,
          sessionIndicesRef.current,
          runningBucketRef.current,
        );
      };
      const currentOverride = () => {
        const bucket = currentRoute();
        // A fast first tool request may precede the async sidebar adoption.
        // Its explicit phone restriction already belongs to this Session.
        return (
          pendingMobileSettingsRef.current.get(env.sessionId ?? "")?.permissionMode ??
          (bucket ? permissionOverrideForBucketRef.current(bucket) : null)
        );
      };
      const showApproval = () => {
        if (!isCurrent()) return;
        if (!fromSnapshot) playThemeSound("approval", env.requestId);
        pendingApprovalDecisions.delete(key);
        approvalBucketsRef.current.set(key, currentRoute() ?? displayBucket);
        setApprovalQueue((q) =>
          q.some((queued) => approvalKey(queued) === key) ? q : [...q, env],
        );
        setApproval((cur) => cur ?? env);
      };
      const applyPermission = (mode: PermissionMode | null, source: string) => {
        if (!isCurrent()) return;
        window.codeshell.log("approval.permission", {
          requestId: env.requestId,
          engineSessionId: env.sessionId ?? null,
          bucket: currentRoute(),
          mode,
          source,
        });
        if (mode !== "bypass") {
          showApproval();
          return;
        }
        pendingApprovalDecisions.add(key);
        const approved = env.sessionId
          ? window.codeshell.approve(env.sessionId, env.requestId, "approve")
          : window.codeshell.approve(env.requestId, "approve");
        void approved
          .then((response) => {
            // Native approve returns a JSON-RPC envelope; a server rejection
            // resolves the transport promise rather than rejecting it.
            const error = (response as { error?: { message?: string } } | undefined)?.error;
            if (error) throw new Error(error.message || "Approval rejected by worker");
            if (!isCurrent()) return;
            pendingApprovalDecisions.delete(key);
            // Native Core publishes the accepted route identity itself. The
            // legacy mirror lacks that identity and is only needed externally.
            if (env.source !== "external-runtime") return;
            // Mirror only an accepted decision, so failed RPCs never advertise
            // a successful approval to other clients.
            void window.codeshell.mobileRemote
              .notifyApprovalResolved({
                requestId: env.requestId,
                sessionId: env.sessionId,
                approved: true,
              })
              .catch((error) =>
                window.codeshell.log("approval.mirror_failed", {
                  requestId: env.requestId,
                  error: String(error),
                }),
              );
          })
          .catch((error) => {
            window.codeshell.log("approval.auto_approve_failed", {
              requestId: env.requestId,
              error: String(error),
            });
            showApproval();
          });
      };
      const override = currentOverride();
      if (override !== null) {
        applyPermission(override, "session-override");
      } else if (env.sessionId) {
        pendingApprovalDecisions.add(key);
        void readApprovalPermission(env.sessionId).then(
          (mode) => {
            // A permission choice made while IPC was in flight takes effect
            // before this request is approved. Request tokens also prevent a
            // previous worker's lookup from approving a reused request id.
            const latestOverride = currentOverride();
            applyPermission(
              latestOverride ?? mode,
              latestOverride === null ? "session-settings" : "session-override",
            );
          },
          (error) => {
            if (!isCurrent()) return;
            window.codeshell.log("approval.permission_failed", {
              requestId: env.requestId,
              engineSessionId: env.sessionId,
              error: String(error),
            });
            applyPermission(null, "unavailable");
          },
        );
      } else {
        applyPermission(null, "unresolved-session");
      }
    };
    const offApproval = window.codeshell.onApprovalRequest(handleApproval);
    // Live requests with this id, in any session.
    const liveKeysFor = (requestId: string): string[] => {
      const live = new Set<string>([
        ...pendingApprovalIdsRef.current,
        ...questionsRef.current.pending.keys(),
        ...externalApprovalsRef.current.pending,
        ...approvalDeadlines.keys(),
        ...pendingQuestionBuckets.keys(),
      ]);
      return [...live].filter((key) => approvalIdentityParts(key).requestId === requestId);
    };
    // Which live request a resolution settles. A named session settles its
    // own request (or that id's session-less request from an older sender).
    // An unnamed one settles its only match; with several it settles none.
    const resolutionKeys = (env: ApprovalResolvedEnvelope): string[] | "ambiguous" => {
      const live = liveKeysFor(env.requestId);
      if (env.sessionId) {
        const own = keyOf(env.sessionId, env.requestId);
        const unnamed = keyOf(undefined, env.requestId);
        return [live.includes(own) || !live.includes(unnamed) ? own : unnamed];
      }
      if (live.length > 1) return "ambiguous";
      return live.length === 1 ? live : [keyOf(undefined, env.requestId)];
    };
    const retireApproval = (key: string, env: ApprovalResolvedEnvelope): void => {
      const { sessionId, requestId } = approvalIdentityParts(key);
      const deadline = approvalDeadlines.get(key);
      if (deadline !== undefined) clearTimeout(deadline);
      approvalDeadlines.delete(key);
      const questions = questionsRef.current;
      questions.pending.delete(key);
      questions.projectedInto.delete(key);
      questionsDuringRestore.delete(key);
      questions.resolved.set(key, env);
      if (questions.resolved.size > 2_048)
        questions.resolved.delete(questions.resolved.keys().next().value!);
      if (
        requestId.startsWith("external-approval-") ||
        externalApprovalsRef.current.pending.has(key)
      ) {
        externalApprovalsRef.current.pending.delete(key);
        externalRequestsDuringRestore.delete(key);
        const resolved = externalApprovalsRef.current.resolved;
        resolved.set(key, env);
        if (resolved.size > 2_048) resolved.delete(resolved.keys().next().value!);
        refreshExternalApprovals((version) => version + 1);
      }
      approvalRequests.delete(key);
      pendingApprovalDecisions.delete(key);
      pendingApprovalIdsRef.current.delete(key);
      coreApprovalIdsRef.current.delete(key);
      if (restoringApprovals) resolvedDuringRestore.add(key);
      // A server-initiated resolve (e.g. a goal-mode AskUserQuestion that timed
      // out with nobody answering) must also retire the inline ask_user card,
      // which lives in the transcript — not just the approval modal queue below.
      // A user-driven answer already marks it via handleAskUserAnswer, so only
      // touch a card that's still unanswered here.
      const routed = pendingQuestionBuckets.get(key);
      const origin = questionOrigin(transcriptsRef.current, sessionId, requestId, routed);
      const questionBucket = origin?.bucket ?? routed;
      if (questionBucket && origin?.answer === undefined) {
        dispatch({
          type: "ask_user_answered",
          bucket: questionBucket,
          requestId,
          answer: env.answer ?? serverResolvedQuestionLabel(origin, env, t),
        });
      }
      pendingQuestionBuckets.delete(key);
      approvalBucketsRef.current.delete(key);
      setApprovalQueue((prev) => {
        const remaining = prev.filter((e) => approvalKey(e) !== key);
        setApproval((cur) => {
          if (!cur || approvalKey(cur) === key) return remaining[0] ?? null;
          return cur;
        });
        return remaining;
      });
    };
    const handleApprovalResolved = (env: ApprovalResolvedEnvelope): void => {
      if (!env.requestId) return;
      const keys = resolutionKeys(env);
      if (keys === "ambiguous") {
        // Several sessions wait on this id and the sender did not say which.
        // Settle none on a guess: the Host's pending list decides.
        window.codeshell.log("approval.resolved_ambiguous", { requestId: env.requestId });
        restoreApprovals();
        return;
      }
      for (const key of keys) retireApproval(key, env);
    };
    const offApprovalResolved = window.codeshell.onApprovalResolved(handleApprovalResolved);
    // Subscribe first so a decision made while the read is in flight wins over
    // an older snapshot. Use the same routing and permission path as live events.
    const restoreApprovals = () => {
      const generation = ++restoreGeneration;
      resolvedDuringRestore.clear();
      liveDuringRestore.clear();
      externalRequestsDuringRestore.clear();
      questionsDuringRestore.clear();
      restoringApprovals = true;
      approvalRestoreActive = true;
      const pendingApprovals = window.codeshell.getPendingApprovals?.();
      if (pendingApprovals) {
        void pendingApprovals
          .then((pending) => {
            if (!approvalHandlingActive || restoreGeneration !== generation) return;
            const external = externalApprovalsRef.current;
            external.pending = new Set(externalRequestsDuringRestore);
            const pendingQuestions = new Set(questionsDuringRestore);
            const authoritative = new Set([...liveDuringRestore, ...pending.map(approvalKey)]);
            for (const key of [...pendingApprovalIdsRef.current]) {
              if (!authoritative.has(key)) retireApproval(key, approvalIdentityParts(key));
            }
            for (const env of pending) {
              // A Core worker exit invalidates only its own snapshot entries.
              if (approvalRestoreActive || env.source === "external-runtime") {
                handleApproval(env, true);
                if (
                  env.request.toolName === "__ask_user__" &&
                  !settledBy(resolvedDuringRestore, env.sessionId, env.requestId)
                )
                  pendingQuestions.add(approvalKey(env));
              }
            }
            for (const key of questionsRef.current.pending.keys()) {
              if (!pendingQuestions.has(key)) {
                questionsRef.current.pending.delete(key);
                questionsRef.current.projectedInto.delete(key);
              }
            }
            questionsRef.current.ready = true;
            external.ready = true;
            refreshExternalApprovals((version) => version + 1);
          })
          .catch((error) =>
            window.codeshell.log("approval.restore_failed", { error: String(error) }),
          )
          .finally(() => {
            if (restoreGeneration !== generation) return;
            restoringApprovals = false;
            resolvedDuringRestore.clear();
          });
      } else restoringApprovals = false;
    };
    restoreApprovals();
    let previousHostStatus: string | undefined;
    const offHostReconnect = window.codeshell.onDesktopHostStatus?.((status) => {
      if (previousHostStatus && status !== previousHostStatus) {
        if (status === "ready") restoreApprovals();
        else if (previousHostStatus === "ready") {
          ++restoreGeneration;
          restoringApprovals = false;
          resolvedDuringRestore.clear();
        }
      }
      previousHostStatus = status;
    });
    const offMobileSessionSettings = window.codeshell.onMobileSessionSettings(
      (env: MobileSessionSettingsEnvelope) => {
        if (!env.sessionId) return;
        const settings = {
          ...(env.permissionMode !== undefined
            ? { permissionMode: fromMobilePermissionMode(env.permissionMode) }
            : {}),
          ...(env.modelKey ? { modelKey: normalizeExternalRuntimeModelKey(env.modelKey) } : {}),
        };
        if (settings.permissionMode === undefined && settings.modelKey === undefined) return;
        const bucketFromRoute =
          engineToBucketRef.current.get(env.sessionId) ||
          resolveBucket(
            env.sessionId,
            engineToBucketRef.current,
            sessionIndicesRef.current,
            runningBucketRef.current,
          );
        let bucket = bucketFromRoute;
        if (!bucket) {
          for (const [projectBucketSegment, index] of Object.entries(sessionIndicesRef.current)) {
            const summary = index.sessions.find((s) => s.id === env.sessionId);
            if (summary) {
              bucket = bucketKey(
                projectBucketSegment === NO_REPO_KEY ? null : projectBucketSegment,
                summary.id,
              );
              break;
            }
          }
        }
        if (!bucket) {
          const pending = pendingMobileSettingsRef.current.get(env.sessionId);
          pendingMobileSettingsRef.current.set(env.sessionId, { ...pending, ...settings });
          return;
        }
        pendingMobileSettingsRef.current.delete(env.sessionId);
        // These are explicit choices for the target Session. Comparing them to
        // the foreground project's defaults can erase a background restriction.
        const { permissionMode, modelKey } = settings;
        if (permissionMode !== undefined)
          setPermissionOverrides((prev) => ({ ...prev, [bucket]: permissionMode }));
        if (modelKey !== undefined) {
          noteDesktopModelChoice(bucket, modelKey);
          setModelOverrides((prev) => ({ ...prev, [bucket]: modelKey }));
        }
      },
    );
    const offStatus = window.codeshell.onStatus((evt) => {
      window.codeshell.log("status", evt as Record<string, unknown>);
    });
    const expireQuickChatSessions = (): void => {
      const live = Object.values(quickChatSessionsRef.current);
      if (live.length === 0) return;
      const detail = t("panels.quickChat.contextExpired");
      const next = { ...quickChatSessionsRef.current };
      for (const session of live) {
        next[session.key] = {
          ...session,
          status: "error",
          error: { message: detail },
        };
        engineToBucketRef.current.delete(session.sessionId);
      }
      if (live.some((session) => session.bucket === runningBucketRef.current)) {
        runningBucketRef.current = null;
      }
      quickChatSessionsRef.current = next;
      setQuickChatSessions(next);
      setBusyKeys((previous) => {
        const updated = new Set(previous);
        for (const session of live) updated.delete(session.bucket);
        return updated;
      });
    };
    const offExternalSessionState = window.codeshell.externalRuntime?.onSessionState?.(
      ({ sessionId, active }) => {
        if (active) externalRuntimeSessionIdsRef.current.add(sessionId);
        else externalRuntimeSessionIdsRef.current.delete(sessionId);
      },
    );
    const offLifecycle = window.codeshell.onAgentLifecycle((evt: AgentLifecycleEvent) => {
      window.codeshell.log("lifecycle", evt as Record<string, unknown>);
      if (evt.type === "exited" || evt.type === "gave_up") {
        // A snapshot from the old worker cannot restore actionable requests.
        approvalRestoreActive = false;
        for (const key of [...coreApprovalIdsRef.current])
          retireApproval(key, approvalIdentityParts(key));
        // Main knows the exact in-flight worker owners. Shared routes also
        // contain independent Main and external runs, which survive this exit.
        // Older bridges lack the list; retain their native cleanup while
        // excluding runtimes recovered by the external state subscription.
        const sessionIds =
          evt.sessionIds ??
          [...engineToBucketRef.current.keys()].filter(
            (id) => !externalRuntimeSessionIdsRef.current.has(id),
          );
        const affected = new Set<string>();
        for (const id of sessionIds) {
          const bucket = resolveBucket(
            id,
            engineToBucketRef.current,
            sessionIndicesRef.current,
            null,
          );
          if (bucket) affected.add(bucket);
        }
        // A crash may leave a start without a finish. The next submit sets
        // busy before its own session_started, so hiding the old hint is insufficient.
        setSummaries((current) => {
          const next = new Map(current);
          for (const bucket of affected) {
            const summary = current.get(bucket);
            if (summary && sessionIds.includes(summary.sessionId)) next.delete(bucket);
          }
          return next.size === current.size ? current : next;
        });
        for (const bucket of affected) setBusyForKey(bucket, false);
        if (runningBucketRef.current && affected.has(runningBucketRef.current))
          runningBucketRef.current = null;
      }
      if (evt.type === "restarted") setLifecycle("Agent restarted.");
      else if (evt.type === "gave_up") {
        expireQuickChatSessions();
        setLifecycle("Agent crashed too many times. Quit and reopen.");
      } else if (evt.type === "exited") {
        // Quick Chat transcripts intentionally never touch disk, so a worker
        // exit invalidates their context even when the process exited cleanly.
        // Keep the panel visible, but require an explicit fresh fork/blank chat.
        expireQuickChatSessions();
        if (evt.code === 0) setLifecycle(null);
        else setLifecycle(`Agent exited (code ${evt.code}).`);
        // Do NOT clear engineToBucketRef here. The worker exits cleanly after
        // every run (and may later respawn + resume the same engine session),
        // so wiping the route table on exit is exactly what made resumed-
        // session events miss their bucket and get dropped (blank UI). The
        // bucket↔session bindings belong to the session, not the worker
        // lifecycle, and are safe to keep — resolveBucket reconciles against
        // on-disk indices anyway.
      }
    });
    return () => {
      approvalRestoreActive = false;
      approvalHandlingActive = false;
      approvalRequests.clear();
      for (const timer of approvalDeadlines.values()) clearTimeout(timer);
      approvalDeadlines.clear();
      // A language change re-registers these listeners. Let the new listener's
      // snapshot recover requests whose permission lookup or approval RPC was still in flight.
      for (const key of pendingApprovalDecisions) {
        pendingApprovalIdsRef.current.delete(key);
        coreApprovalIdsRef.current.delete(key);
      }
      pendingApprovalDecisions.clear();
      offStream();
      offAutomationSession();
      offMobileSession();
      offPetDelegationSession();
      offApproval();
      offApprovalResolved();
      offHostReconnect?.();
      offMobileSessionSettings();
      offStatus();
      offExternalSessionState?.();
      offLifecycle();
    };
    // `toast` from useToast is a stable reference (memoized in ToastProvider),
    // so listing it here does not re-register these long-lived IPC listeners.
  }, [t, toast]);

  // Recreate and retire question cards, and publish the live questions (see
  // syncQuestionCards). Inspect refs after App's transcript effect committed.
  useEffect(() => {
    const nextDeadline = syncQuestionCards({
      questions: questionsRef.current,
      map: transcriptsRef.current,
      retired: retiredQuestionsRef.current,
      dispatch,
      t,
      published: publishedQuestionsRef,
      publish: setPendingQuestions,
    });
    if (Number.isFinite(nextDeadline)) {
      const timer = setTimeout(
        () => refreshExternalApprovals((version) => version + 1),
        Math.min(2_147_483_647, Math.max(0, nextDeadline - Date.now())),
      );
      return () => clearTimeout(timer);
    }
  });

  useEffect(() => {
    const off = window.codeshell.onWorktreeCleanupSkipped((event) => {
      const count = Array.isArray(event.skipped) ? event.skipped.length : 0;
      if (count <= 0) return;
      toast({
        message: t("misc.worktree.cleanupSkipped", { count }),
        variant: "error",
      });
    });
    return off;
  }, [toast, t]);
  return summaries;
}

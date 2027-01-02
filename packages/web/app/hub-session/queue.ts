import type { BotInput } from "@cjhyy/code-shell-core/session-v2";
import { useEffect, useRef } from "react";
import { useSessionQueue } from "../../src/hooks/useSessionQueue.js";
import type { WorkbenchTurnQueue } from "../workbench-types.js";
import { captureApiScope } from "../api-context.js";
import type { ComposerDraft, SessionDrafts } from "../drafts.js";
import { currentInputScope } from "./submission.js";
import type { HubSessionLink } from "./link.js";

interface Options {
  link?: HubSessionLink;
  sessionId: string;
  online: boolean;
  busy: boolean;
  active(): boolean;
  mounted(): boolean;
  drafts: SessionDrafts;
  sync(id: string): void;
  confirm(id: string): void;
  error(message: string, id: string): void;
}

export function hubInput(task: string, files: readonly { id: string }[], modelTraceSource?: string, bot?: BotInput) {
  return {
    task, displayText: task, ...(bot && { bot }),
    ...(modelTraceSource && { modelTraceSource }),
    ...(files.length && { uploadIds: files.map(f => f.id) }),
  };
}

export function useHubQueue({ link, sessionId, online, busy, active, mounted, drafts, sync, confirm, error }: Options) {
  const target = link?.selection(sessionId) === "open" ? sessionId : undefined;
  // Hub busy includes compaction, approvals and uncertain submissions. None
  // of those may be treated as a possibly stale running indicator.
  const queue = useSessionQueue(link?.client, target, busy || !online, false,
    async entry => {
      const projectId = link?.projectOf(sessionId);
      if (!link?.hostId || !projectId || !entry.payload || !active()) return "unconfirmed";
      const { receipt } = await link.submit({
        hostId: link.hostId, projectId, sessionId,
        inputId: entry.inputId, operationId: entry.inputId,
      }, entry.payload);
      if (receipt.status === "rejected") error(receipt.message, sessionId);
      if (receipt.status !== "accepted") return "unconfirmed";
      confirm(sessionId);
      return "delivered";
    }, () => error("队列已变化，请核对后再操作。", sessionId));

  // Keep the submitted draft off the composer until the Host has answered.
  // An unedited recovery reuses its key even if the user sends directly.
  const retries = useRef(new WeakMap<ComposerDraft, string>()).current;
  const checks = useRef(new Map<string, { sessionId: string; read(): Promise<void> }>()).current;
  const checking = [...checks.values()].some((check) => check.sessionId === sessionId);
  useEffect(() => {
    if (!checking || !online || !target) return;
    // An unknown receipt can settle without a change to the queue version.
    // The first queue snapshot on reconnect may itself have failed. Only
    // repeat the reads, never the enqueue or the submission.
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout>;
    const recheck = () => {
      for (const check of checks.values()) {
        if (check.sessionId === target) void check.read();
      }
      timer = setTimeout(recheck, delay);
      delay = Math.min(delay * 2, 15_000);
    };
    recheck();
    return () => clearTimeout(timer);
  }, [checking, online, target, queue.state, checks]);

  const panel: WorkbenchTurnQueue | undefined = queue.display && {
    state: queue.display, canQueue: true, online,
    guideRunId: queue.guideRunId,
    guideQueued: queue.guideQueued,
    cancel: id => queue.edit(q => q.cancel(id)),
    retry: id => queue.edit(q => q.retry(id)),
    move: (id, to) => queue.edit(q => q.move(id, to)),
    resume: () => queue.edit(q => q.resume()),
    clear: queue.clear,
  };
  return {
    panel,
    pending: !!queue.state?.items.some(i => i.status !== "rejected"),
    checking,
    hasUnconfirmed: checks.size > 0,
    retryId: (draft: ComposerDraft) => retries.get(draft),
    enqueue(newKey: string, text: string, modelTraceSource?: string, bot?: BotInput, guideRunId?: string) {
      const hostId = link?.hostId,
        projectId = link?.projectOf(sessionId);
      if (!link || !hostId || !projectId || !active() || queue.state?.sessionId !== sessionId)
        return false;
      const saved = drafts.take(sessionId);
      const key = retries.get(saved.draft) ?? newKey;
      sync(sessionId);
      const scope = captureApiScope();
      const current = () => mounted() && currentInputScope(scope);
      const restore = (message: string) => {
        if (!current()) return;
        if (drafts.restore(saved) === "restored") retries.set(drafts.get(sessionId), key);
        sync(sessionId);
        error(message, sessionId);
      };
      let reading = false;
      const read = async () => {
        if (
          reading ||
          !current() ||
          link.hostId !== hostId ||
          link.projectOf(sessionId) !== projectId
        )
          return;
        reading = true;
        try {
          const state = await link.client.queue(sessionId, { kind: "read" });
          if (!current() || state.hostId !== hostId || state.sessionId !== sessionId) return;
          const queued = state.items.some((item) => item.inputId === key);
          const receipt = queued
            ? undefined
            : await link.receipt({
                hostId,
                projectId,
                sessionId,
                inputId: key,
                operationId: key,
              });
          if (!current() || receipt?.status === "unknown") return;
          checks.delete(key);
          if (receipt?.status === "missing" || receipt?.status === "rejected")
            restore(
              receipt.status === "rejected"
                ? receipt.message
                : "未找到排队记录，内容已恢复，可以重试。",
            );
          else {
            if (receipt?.status === "accepted") confirm(sessionId);
            sync(sessionId);
          }
        } catch {
          // Recheck the same id while this Session is connected.
        } finally {
          reading = false;
        }
      };
      void queue
        .prepare(
          sessionId,
          key,
          text,
          hubInput(text, saved.draft.files, modelTraceSource, bot),
          key !== newKey,
          guideRunId,
        )
        .then(
          async (post) => {
            if (!post) return restore("暂时无法排队，内容已恢复。");
            try {
              await post();
            } catch {
              if (!current()) return;
              checks.set(key, { sessionId, read });
              sync(sessionId);
              await read();
            }
          },
          () => restore("未能排队，内容已恢复。"),
        );
      return true;
    },
  };
}

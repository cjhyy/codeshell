import { useSessionQueue } from "../../src/hooks/useSessionQueue.js";
import type { WorkbenchTurnQueue } from "../workbench-types.js";
import { captureApiScope } from "../api-context.js";
import type { SessionDrafts } from "../drafts.js";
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

export function hubInput(task: string, files: readonly { id: string }[], modelTraceSource?: string) {
  return {
    task, displayText: task,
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

  const panel: WorkbenchTurnQueue | undefined = queue.display && {
    state: queue.display, canQueue: true, online,
    cancel: id => queue.edit(q => q.cancel(id)),
    retry: id => queue.edit(q => q.retry(id)),
    move: (id, to) => queue.edit(q => q.move(id, to)),
    resume: () => queue.edit(q => q.resume()),
    clear: queue.clear,
  };
  return {
    panel,
    pending: !!queue.state?.items.some(i => i.status !== "rejected"),
    enqueue(key: string, text: string, modelTraceSource?: string) {
      if (!active() || queue.state?.sessionId !== sessionId) return false;
      const saved = drafts.take(sessionId);
      sync(sessionId);
      const scope = captureApiScope();
      void queue.prepare(sessionId, key, text, hubInput(text, saved.draft.files, modelTraceSource))
        .then(post => post?.()).catch(() => {
        if (!mounted() || !currentInputScope(scope)) return;
        drafts.restore(saved);
        sync(sessionId);
        error("未能确认排队结果，请先核对待执行列表。", sessionId);
      });
      return true;
    },
  };
}

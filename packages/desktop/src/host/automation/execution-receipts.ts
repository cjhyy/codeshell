import { randomUUID } from "node:crypto";
import {
  mutateJsonFile,
  type CronJob,
  type CronJobLifecycleEvent,
  type CronStore,
} from "@cjhyy/code-shell-core/internal";

export type CronNotice = Omit<CronJobLifecycleEvent, "job"> & {
  job: Pick<
    CronJob,
    "id" | "name" | "createdAt" | "runCount" | "creationKey" | "nextRun" | "timezone"
  >;
};

interface Receipt {
  id: string;
  state: "running" | "pending";
  startedAt: number;
  once: boolean;
  interrupted?: boolean;
  notice: CronNotice;
}

const LIMIT = 8192;
const UNKNOWN = {
  type: "job_error",
  error: "Automation Host stopped before recording the outcome",
} as const;
export function noticeFor(event: CronJobLifecycleEvent): CronNotice {
  const { id, name, createdAt, runCount, creationKey, nextRun, timezone } = event.job;
  return {
    ...event,
    ...(event.error && { error: event.error.slice(0, 2000) }),
    ...(event.reason && { reason: event.reason.slice(0, 2000) }),
    job: { id, name, createdAt, runCount, creationKey, nextRun, timezone },
  };
}
function validReceipt(row: Receipt): boolean {
  return (
    !!row &&
    typeof row.id === "string" &&
    Number.isSafeInteger(row.startedAt) &&
    typeof row.once === "boolean" &&
    (row.state === "running" || row.state === "pending") &&
    !!row.notice &&
    typeof row.notice.job?.id === "string" &&
    typeof row.notice.job.name === "string" &&
    Number.isSafeInteger(row.notice.job.createdAt) &&
    Number.isSafeInteger(row.notice.job.runCount) &&
    ["job_start", "job_stopped", "job_error", "job_end", "job_cancelled", "job_missed"].includes(
      row.notice.type,
    )
  );
}

/** Only a completed one-shot leaves the list. Any other stays in it, disabled with the reason. */
const completedOnce = (row: Receipt) => row.once && row.notice.type === "job_end";

/** Owned by Desktop's storage thread. Reserve durably before sending an
 * execution to either Engine. Only acknowledgement of the terminal notice
 * retires the receipt. Lost acknowledgements replay its stable delivery key. */
export class CronExecutionReceipts {
  constructor(
    private readonly path: string,
    private readonly store: CronStore,
  ) {}

  private change<R>(fn: (rows: Receipt[]) => { value?: Receipt[]; result: R }): R {
    return mutateJsonFile<Receipt[], R>(this.path, {
      maxBytes: 16 * 1024 * 1024,
      mode: 0o600,
      parse(raw) {
        if (raw === undefined) return [];
        const data = JSON.parse(raw);
        if (
          data?.version !== 1 ||
          !Array.isArray(data.receipts) ||
          data.receipts.length > LIMIT ||
          !data.receipts.every(validReceipt)
        )
          throw Error("Invalid automation execution receipts");
        return data.receipts;
      },
      serialize: (receipts) => JSON.stringify({ version: 1, receipts }),
      mutation: fn,
    }) as R;
  }
  /** A `triggerId` comes with the job lease, so no earlier run of the job is still going. `lost` are
   * those whose outcome never got here: closed as unknown, they owe a notice but block nothing. */
  claim(job: CronJob, triggerId?: string): { id: string; lost: Receipt[] } {
    const id = triggerId ?? randomUUID();
    return this.change((rows) => {
      if (rows.length >= LIMIT)
        throw Error("Pending automation notifications must be delivered before starting more jobs");
      const earlier = rows.filter(
        (r) => r.notice.job.id === job.id && r.notice.job.createdAt === job.createdAt,
      );
      if (!triggerId && earlier.some((r) => r.once || r.state === "running"))
        throw Error("Automation already has a durable execution claim");
      const lost = earlier.filter((r) => r.state === "running");
      for (const r of lost) {
        r.state = "pending";
        r.notice = { ...r.notice, triggerId: r.id, ...UNKNOWN };
      }
      return {
        value: [
          ...rows,
          {
            id,
            state: "running",
            startedAt: Date.now(),
            once: job.once === true,
            notice: noticeFor({ type: "job_start", job, triggerId: id }),
          },
        ],
        result: { id, lost },
      };
    });
  }
  finish(id: string, event: CronJobLifecycleEvent): CronNotice {
    return this.change((rows) => {
      const receipt = rows.find((r) => r.id === id);
      if (!receipt || receipt.state !== "running")
        throw Error("Automation execution receipt is no longer active");
      receipt.notice = noticeFor(event);
      receipt.state = "pending";
      return { value: rows, result: receipt.notice };
    });
  }
  /** A missed timer has no Engine side effect, but still owes its notice. */
  missed(event: CronJobLifecycleEvent): string {
    const id = randomUUID();
    return this.change((rows) => {
      const old = rows.find(
        (r) =>
          r.notice.type === "job_missed" &&
          r.notice.scheduledFor === event.scheduledFor &&
          r.notice.job.id === event.job.id &&
          r.notice.job.createdAt === event.job.createdAt,
      );
      if (old) return { result: old.id };
      if (rows.length >= LIMIT) throw Error("Automation notification backlog is full");
      return {
        value: [
          ...rows,
          {
            id,
            state: "pending",
            startedAt: Date.now(),
            once: event.job.once === true,
            notice: noticeFor(event),
          },
        ],
        result: id,
      };
    });
  }
  /** Close orphaned deliveries under the job lease. A terminal journal row
   * may already be durable when Desktop dies before finishing its notice. */
  recover(
    outcomeFor: (
      jobId: string,
      id: string,
    ) => ReturnType<CronStore["recoverTrigger"]> | CronNotice = () => "unknown",
  ): Receipt[] {
    const receipts = this.change((rows) => {
      let changed = false;
      for (const r of rows) {
        if (r.state !== "running") continue;
        const outcome = outcomeFor(r.notice.job.id, r.id);
        if (!outcome) continue;
        r.state = "pending";
        changed = true;
        if (typeof outcome === "object") {
          r.notice = outcome;
          continue;
        }
        if (outcome === "unknown") r.interrupted = true;
        const terminal = {
          completed: { type: "job_end" },
          cancelled: { type: "job_cancelled" },
          stopped: { type: "job_stopped" },
          failed: { type: "job_error", error: "Automation execution failed" },
          unknown: UNKNOWN,
        } as const;
        r.notice = { ...r.notice, triggerId: r.id, ...terminal[outcome] };
      }
      return {
        ...(changed && { value: rows }),
        result: rows.filter((row) => row.state === "pending"),
      };
    });
    const settled = new Map<string, Receipt>();
    for (const row of receipts) {
      // A job may owe several notices. Its last run decides: a missed occurrence beside
      // an interrupted run must not hide that the interruption stops the job. Any other
      // one-shot was stopped by the scheduler before its outcome was recorded.
      if (row.notice.type === "job_missed") continue;
      if (row.interrupted || completedOnce(row)) settled.set(row.notice.job.id, row);
      else settled.delete(row.notice.job.id);
    }
    if (settled.size)
      this.store.mutate((jobs) => ({
        jobs: jobs.flatMap((job) => {
          const row = settled.get(job.id);
          if (row?.notice.job.createdAt !== job.createdAt) return [job];
          if (!row.interrupted) return [];
          return [
            {
              ...job,
              enabled: false,
              disabledReason: row.notice.error,
              lastExecution: {
                id: row.id,
                status: "interrupted" as const,
                startedAt: row.startedAt,
                finishedAt: Math.max(Date.now(), row.startedAt),
                detail: row.notice.error,
              },
            },
          ];
        }),
        result: null,
      }));
    return receipts;
  }
  acknowledge(id: string): void {
    const receipt = this.change((rows) => ({
      result: rows.find((r) => r.id === id && r.state === "pending"),
    }));
    if (!receipt) return;
    // A crash between delivery and the scheduler's own finally must not re-arm an absolute one-shot.
    if (completedOnce(receipt))
      this.store.mutate((jobs) => ({
        jobs: jobs.filter(
          (job) =>
            job.id !== receipt.notice.job.id || job.createdAt !== receipt.notice.job.createdAt,
        ),
        result: null,
      }));
    this.change((rows) => ({ value: rows.filter((r) => r.id !== id), result: undefined }));
  }
}

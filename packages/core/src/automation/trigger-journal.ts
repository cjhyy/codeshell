import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { CronJob } from "./scheduler.js";
import { CronStoreOwner } from "./store-owner.js";

type Outcome = "started" | "completed" | "failed" | "cancelled" | "stopped" | "unknown";
export interface CronTrigger {
  id: string;
  jobId: string;
  createdAt: number;
  scheduledFor: number | null;
  lastScheduledFor: number | null;
  startedAt: number;
  status: Outcome;
  updatedAt: number;
}

const MAX_ROW_BYTES = 2048;

function latest(fd: number): CronTrigger | undefined {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Unsafe automation trigger history");
  if (!stat.size) return;
  const size = Math.min(stat.size, MAX_ROW_BYTES + 1);
  const tail = Buffer.alloc(size);
  if (readSync(fd, tail, 0, size, stat.size - size) !== size || tail[size - 1] !== 10)
    throw Error("Incomplete automation trigger history");
  const newline = tail.lastIndexOf(10, size - 2);
  if (newline === -1 && size < stat.size) throw Error("Oversized automation trigger history row");
  const row = JSON.parse(tail.toString("utf8", newline + 1, size - 1)) as CronTrigger;
  if (
    !row ||
    typeof row.id !== "string" ||
    typeof row.jobId !== "string" ||
    !Number.isSafeInteger(row.createdAt) ||
    !Number.isSafeInteger(row.startedAt) ||
    !Number.isSafeInteger(row.updatedAt) ||
    !(row.scheduledFor === null || Number.isSafeInteger(row.scheduledFor)) ||
    !(row.lastScheduledFor === null || Number.isSafeInteger(row.lastScheduledFor)) ||
    !["started", "completed", "failed", "cancelled", "stopped", "unknown"].includes(row.status)
  )
    throw Error("Invalid automation trigger history");
  return row;
}

/** The last recorded outcome of a superseded trigger. Only recovery reads history. */
function outcomeInHistory(fd: number, id: string): Exclude<Outcome, "started"> {
  const rows = readFileSync(fd, "utf8").trimEnd().split("\n");
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!rows[i].includes(id)) continue;
    const row = JSON.parse(rows[i]) as CronTrigger;
    if (row.id === id) return row.status === "started" ? "unknown" : row.status;
  }
  return "unknown";
}

function append(fd: number, record: CronTrigger) {
  const line = Buffer.from(JSON.stringify(record) + "\n");
  if (line.length >= MAX_ROW_BYTES) throw Error("Oversized automation trigger");
  if (writeSync(fd, line) !== line.length) throw Error("Incomplete automation trigger write");
  fsyncSync(fd);
}

/** Called under the cron definition's short store transaction. The journal is
 * append-only and retains one record per transition without rereading history. */
export class CronTriggerJournal {
  constructor(private readonly directory: string) {}

  private path(jobId: string) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.directory).isDirectory())
      throw Error("Unsafe automation trigger directory");
    return join(this.directory, createHash("sha256").update(jobId).digest("hex") + ".jsonl");
  }

  executionOwner(jobId: string, lost: () => void) {
    return new CronStoreOwner(this.path(jobId), lost);
  }

  private withJob<T>(jobId: string, action: (fd: number, last?: CronTrigger) => T): T {
    const path = this.path(jobId);
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (before && (!before.isFile() || before.nlink !== 1))
      throw Error("Unsafe automation trigger history");
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      const opened = fstatSync(fd, { bigint: true });
      const named = lstatSync(path, { bigint: true });
      if (
        !named.isFile() ||
        named.nlink !== 1n ||
        named.dev !== opened.dev ||
        named.ino !== opened.ino
      )
        throw Error("Automation trigger history changed during open");
      const last = latest(fd);
      if (last && last.jobId !== jobId) throw Error("Automation trigger job changed");
      return action(fd, last);
    } finally {
      closeSync(fd);
    }
  }

  claim(
    job: Pick<CronJob, "id" | "createdAt" | "once">,
    scheduledFor: number | null,
  ): { start: CronTrigger } | { prior: CronTrigger } | undefined {
    return this.withJob(job.id, (fd, last) => {
      let prior = last?.createdAt === job.createdAt ? last : undefined;
      const at = Date.now();
      // Only the exclusive job lease can admit or retire an occurrence.
      if (prior?.status === "started") {
        prior = { ...prior, status: "unknown", updatedAt: at };
        append(fd, prior);
      }
      if (prior && job.once) return { prior };
      if (
        prior &&
        scheduledFor !== null &&
        prior.lastScheduledFor !== null &&
        scheduledFor <= prior.lastScheduledFor
      )
        return;
      const row: CronTrigger = {
        id: randomUUID(),
        jobId: job.id,
        createdAt: job.createdAt,
        scheduledFor,
        lastScheduledFor: scheduledFor ?? prior?.lastScheduledFor ?? null,
        startedAt: at,
        status: "started",
        updatedAt: at,
      };
      append(fd, row);
      return { start: row };
    });
  }

  recover(jobId: string, id: string): false | Exclude<Outcome, "started"> {
    const execution = this.executionOwner(jobId, () => {});
    if (!execution.acquire()) return false;
    try {
      return this.withJob(jobId, (fd, last) => {
        // Later triggers may have followed the one whose receipt was left behind.
        if (last?.id !== id) return outcomeInHistory(fd, id);
        if (last.status !== "started") return last.status;
        append(fd, { ...last, status: "unknown", updatedAt: Date.now() });
        return "unknown";
      });
    } finally {
      execution.close();
    }
  }

  finish(record: CronTrigger, status: Exclude<Outcome, "started" | "unknown">) {
    this.withJob(record.jobId, (fd, last) => {
      if (last?.id === record.id && last.status === "started")
        append(fd, { ...last, status, updatedAt: Date.now() });
    });
  }
}

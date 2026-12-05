import { createHash } from "node:crypto";
import {
  isCronExpression,
  nextCronTime,
  parseCronExpression,
  type ParsedCron,
} from "@cjhyy/code-shell-core/internal";
import { ProjectRegistryError } from "./control-error.js";
import type { OneShotTasks } from "./one-shot.js";

const minuteMs = 60_000;

export interface OneShotSchedule {
  id: string;
  owner: string;
  cron: ParsedCron;
  timezone: string;
  body: { prompt: string; repository?: string };
}

export function parseOneShotSchedules(
  value: unknown,
  owners: readonly string[],
): OneShotSchedule[] {
  if (!Array.isArray(value) || !value.length || value.length > 32)
    throw new Error("Expected between 1 and 32 one-shot schedules");
  const ids = new Set<string>();
  return value.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).some(
        (key) => !["id", "owner", "cron", "timezone", "prompt", "repository"].includes(key),
      )
    )
      throw new Error("Invalid one-shot schedule");
    const { id, owner, cron, timezone, prompt, repository } = entry as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) ||
      typeof owner !== "string" ||
      !owners.includes(owner) ||
      typeof cron !== "string" ||
      cron.length > 128 ||
      !isCronExpression(cron) ||
      (timezone !== undefined && (typeof timezone !== "string" || timezone.length > 64)) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 6000 ||
      (repository !== undefined &&
        (typeof repository !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,128}$/.test(repository) ||
          repository.includes("..") ||
          repository.includes("//")))
    )
      throw new Error("Invalid one-shot schedule");
    const key = JSON.stringify([owner, id]);
    if (ids.has(key)) throw new Error("Duplicate one-shot schedule identity");
    ids.add(key);

    const zone = timezone ?? "UTC";
    let parsed: ParsedCron;
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      parsed = parseCronExpression(cron);
    } catch {
      throw new Error("Invalid one-shot schedule time");
    }
    return { id, owner, cron: parsed, timezone: zone, body: { prompt, repository } };
  });
}

function scheduledTaskId(schedule: OneShotSchedule, slot: number): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(["one-shot-cron", schedule.owner, schedule.id, slot]))
    .digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join("-");
}

/** Controller-local timer. The task receipt owns idempotence across process restarts. */
export class OneShotScheduler {
  private readonly schedules: Array<{ schedule: OneShotSchedule; due?: number | null }>;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private closed = false;

  constructor(
    schedules: readonly OneShotSchedule[],
    private readonly tasks: Pick<OneShotTasks, "start">,
  ) {
    this.schedules = schedules.map((schedule) => ({ schedule }));
  }

  start(): void {
    if (this.timer || this.closed) return;
    const poll = () => {
      void this.tick().catch(() => console.error("[one-shot] task schedule poll failed"));
    };
    this.timer = setInterval(poll, 10_000);
    this.timer.unref();
    poll();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.pending;
  }

  tick(now = Date.now()): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.pending ??= this.dispatch(Math.floor(now / minuteMs) * minuteMs).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async dispatch(slot: number): Promise<void> {
    for (const job of this.schedules) {
      if (this.closed) break;
      const { schedule } = job;
      if (job.due === undefined || (job.due !== null && job.due < slot)) {
        // Catch the current minute after a restart or delay, without replaying older minutes.
        job.due = nextCronTime(schedule.cron, schedule.timezone, slot - 1);
      }
      if (job.due !== slot) continue;
      try {
        await this.tasks.start(
          schedule.owner,
          scheduledTaskId(schedule, slot),
          schedule.body,
          async () => {
            if (this.closed) throw new ProjectRegistryError(503, "Task schedule is stopping");
          },
        );
      } catch (error) {
        // Capacity can free up while this minute is still current.
        if (error instanceof ProjectRegistryError && error.status === 429) continue;
        if (!this.closed)
          console.error("[one-shot] scheduled task admission failed", { schedule: schedule.id });
      }
      job.due = nextCronTime(schedule.cron, schedule.timezone, slot);
    }
  }
}

import { logger } from "../logging/logger.js";
import type { ToolExecutionOutcome, ToolExecutionSettlement } from "../protocol/stream-event.js";
import type { ToolCall } from "../types.js";

type Point =
  | "enqueuedAt"
  | "dequeuedAt"
  | "approvalStartedAt"
  | "approvalResolvedAt"
  | "executionStartedAt"
  | "executionSettledAt"
  | "settledAt"
  | "resultCommittedAt"
  | "publishedAt";

export class ToolTiming {
  private readonly wall: Partial<Record<Point, number>> = {};
  private readonly clock: Partial<Record<Point, number>> = {};
  private outcome?: ToolExecutionOutcome;

  private readonly id: string;
  private readonly tool: string;

  constructor({ id, toolName }: Pick<ToolCall, "id" | "toolName">) {
    this.id = id;
    this.tool = toolName;
    this.mark("enqueuedAt");
  }

  mark(point: Point): void {
    if (this.wall[point] !== undefined) return;
    this.wall[point] = Date.now();
    this.clock[point] = performance.now();
  }

  async approve<T>(request: () => Promise<T>): Promise<T> {
    this.mark("approvalStartedAt");
    try {
      return await request();
    } finally {
      this.mark("approvalResolvedAt");
    }
  }

  execute<T>(handler: () => T): T {
    this.mark("executionStartedAt");
    try {
      const result = handler();
      const settled = () => this.mark("executionSettledAt");
      // Observe the real handler. The registry can settle its public result
      // on Stop or timeout while the handler's own promise is still pending.
      void Promise.resolve(result).then(settled, settled);
      return result;
    } catch (error) {
      this.mark("executionSettledAt");
      throw error;
    }
  }

  settle(outcome: ToolExecutionOutcome): void {
    if (outcome === "cancelled" || this.outcome === undefined) this.outcome = outcome;
    this.mark("settledAt");
  }

  settleResult(error: boolean): void {
    this.settle(
      error ? (this.wall.executionStartedAt === undefined ? "skipped" : "failed") : "completed",
    );
  }

  readSettlement(): ToolExecutionSettlement | undefined {
    const { settledAt } = this.wall;
    const elapsedMs = this.duration("enqueuedAt", "settledAt");
    if (this.outcome && settledAt !== undefined && elapsedMs !== undefined) {
      return { outcome: this.outcome, settledAt, elapsedMs };
    }
  }

  private duration(from: Point, to: Point): number | undefined {
    const start = this.clock[from];
    const end = this.clock[to];
    if (start !== undefined && end !== undefined) return Math.round((end - start) * 100) / 100;
  }

  report(): void {
    try {
      logger.debug("tool.timing", {
        cat: "tool",
        toolCallId: this.id,
        tool: this.tool,
        ...this.wall,
        outcome: this.outcome,
        queueMs: this.duration("enqueuedAt", "dequeuedAt"),
        approvalMs: this.duration("approvalStartedAt", "approvalResolvedAt"),
        executionMs: this.duration("executionStartedAt", "executionSettledAt"),
        elapsedMs: this.duration("enqueuedAt", "settledAt"),
        commitToPublishMs: this.duration("resultCommittedAt", "publishedAt"),
      });
    } catch {
      // Timing has no effect on tool execution or result publication.
    }
  }
}

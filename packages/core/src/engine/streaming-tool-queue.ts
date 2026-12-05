/**
 * Tool execution queue for a completed model response.
 *
 * Despite the historical name, TurnLoop currently enqueues tool calls only
 * after `callModelWithFallback()` returns a complete LLMResponse. The queue's
 * job is concurrency policy inside that post-response batch: start
 * concurrency-safe tools as soon as they are enqueued, keep unsafe tools
 * sequential, and return results in original tool-call order.
 *
 * Usage:
 *   const queue = new StreamingToolQueue(executor);
 *   // After the full LLMResponse is available:
 *   queue.enqueue(toolCall);
 *   const results = await queue.drain();
 */

import type { ToolCall, ToolResult } from "../types.js";
import type { ToolExecutionSettlement } from "../protocol/stream-event.js";
import type { ToolExecutor } from "../tool-system/executor.js";
import { ToolTiming } from "../tool-system/tool-timing.js";

export class StreamingToolQueue {
  private readonly executor: ToolExecutor;
  private readonly pendingUnsafeSkipReason?: () => string | undefined;
  private readonly onSettled?: (callId: string, settlement: ToolExecutionSettlement) => void;
  private readonly pending = new Map<string, Promise<ToolResult>>();
  private readonly unsafeQueue: ToolCall[] = [];
  private readonly callOrder: string[] = [];
  private readonly timings = new Map<string, ToolTiming>();
  private readonly toolNameById = new Map<string, string>();
  private draining = false;

  constructor(
    executor: ToolExecutor,
    options?: {
      pendingUnsafeSkipReason?: () => string | undefined;
      onSettled?: (callId: string, settlement: ToolExecutionSettlement) => void;
    },
  ) {
    this.executor = executor;
    this.pendingUnsafeSkipReason = options?.pendingUnsafeSkipReason;
    this.onSettled = options?.onSettled;
  }

  /**
   * Enqueue a tool from the completed response. Concurrency-safe tools start
   * immediately within this post-response phase; unsafe tools are queued for
   * sequential execution during drain().
   */
  enqueue(call: ToolCall): void {
    this.callOrder.push(call.id);
    this.toolNameById.set(call.id, call.toolName);
    const timing = new ToolTiming(call);
    this.timings.set(call.id, timing);

    if (this.executor.isConcurrencySafe(call.toolName)) {
      // Start immediately. The observer converts a rejection to a ToolResult
      // before drain awaits the rest of the batch.
      this.start(call);
    } else {
      this.unsafeQueue.push(call);
    }
  }

  /**
   * Execute all remaining unsafe tools sequentially, then await all results.
   * Returns results in original enqueue order.
   *
   * A tool's promise can REJECT — not just resolve to an error ToolResult —
   * because permission.handleAsk (and pre_tool_use "ask") throw outside
   * executeSingle's try/catch. We must never let one rejection (a) abort the
   * drain and lose the other tools' results, or (b) leave a hole that surfaces
   * as `undefined` downstream (toolResultToBlock would crash on it). So every
   * await is funneled through toResult(), which converts a thrown value into a
   * synthetic error ToolResult, and any id still missing at the end is filled
   * with one too.
   */
  async drain(): Promise<ToolResult[]> {
    if (this.draining) throw new Error("StreamingToolQueue already draining");
    this.draining = true;

    const resultMap = new Map<string, ToolResult>();

    // Execute unsafe tools sequentially. A rejection here must not stop the
    // remaining unsafe tools from running. A trusted terminal boundary may,
    // however, skip calls that have not started yet, except tools that declare
    // runsAfterCommittedReply (the committed reply may already describe them). We still synthesize one
    // result per call so tool_use/tool_result history remains structurally
    // complete even though the run will stop after this batch.
    for (const call of this.unsafeQueue) {
      const skipReason = this.executor.runsAfterCommittedReply?.(call.toolName)
        ? undefined
        : this.pendingUnsafeSkipReason?.();
      if (skipReason) {
        this.timings.get(call.id)?.settle("skipped");
        this.publishSettlement(call.id);
        resultMap.set(call.id, {
          id: call.id,
          toolName: call.toolName,
          error: `Tool execution skipped: ${skipReason}`,
          isError: true,
        });
        continue;
      }
      resultMap.set(call.id, await this.start(call));
    }

    // Await all results (concurrency-safe tools started at enqueue time).
    for (const [id, promise] of this.pending) {
      if (resultMap.has(id)) continue; // already drained above
      resultMap.set(id, await promise);
    }

    // Return in original order, with a synthetic error for any id that somehow
    // never produced a result (defensive — should not happen now).
    return this.callOrder.map(
      (id) =>
        resultMap.get(id) ?? {
          id,
          toolName: this.toolNameById.get(id) ?? "unknown",
          error: "Tool execution produced no result.",
          isError: true,
        },
    );
  }

  private start(call: ToolCall): Promise<ToolResult> {
    // Settle every rejection immediately while keeping the batch's final result order.
    const running = this.executor.executeSingle(call, undefined, this.timings.get(call.id));
    const observed = this.toResult(call.id, call.toolName, running).then((result) => {
      this.publishSettlement(call.id);
      return result;
    });
    this.pending.set(call.id, observed);
    return observed;
  }

  private publishSettlement(id: string): void {
    if (!this.onSettled) return;
    const settlement = this.timings.get(id)?.readSettlement();
    if (!settlement) return;
    try {
      this.onSettled(id, settlement);
    } catch {
      // Hosted publishers fence the stream on journal failure. Observation
      // cannot change the tool's result or start the tool again.
    }
  }

  /** Await a tool promise, converting a rejection into an error ToolResult. */
  private async toResult(
    id: string,
    toolName: string,
    p: Promise<ToolResult>,
  ): Promise<ToolResult> {
    const timing = this.timings.get(id);
    try {
      const result = await p;
      timing?.settleResult(result.isError === true);
      return result;
    } catch (err) {
      timing?.settle("failed");
      return {
        id,
        toolName,
        error: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  }

  takeTiming(id: string): ToolTiming | undefined {
    const timing = this.timings.get(id);
    this.timings.delete(id);
    return timing;
  }

  /** Number of tools currently enqueued or executing. */
  get size(): number {
    return this.callOrder.length;
  }
}

import type { TerminalReason, ToolContext } from "@cjhyy/code-shell-core/extension";
import type { ToolResult } from "@cjhyy/code-shell-core/extension/host";

/**
 * A call the control refused without running it. Callers turn it into an
 * error tool result so the model reads the reason instead of a transport error.
 */
export class ExternalToolRefusal extends Error {}

/** One provider turn's bounded capability loop; never shared with a successor. */
export class ExternalRuntimeProfileControl {
  private readonly reasons = new Set<"reply_committed" | "background_notification">();
  private calls = 0;
  private limitReached = false;
  private refusedAfterBudget = 0;
  /** Ended by this control for calling past the budget, not by the model. */
  private stoppedForLimit = false;
  private finalReplyUsed = false;
  private interruptRequested = false;
  readonly runYield: NonNullable<ToolContext["runYield"]> = {
    request: (reason) => {
      this.reasons.add(reason);
    },
    peek: (reason) => this.reasons.has(reason),
    consume: (reason) => this.reasons.delete(reason),
  };

  /**
   * Over-budget calls refused before the turn is ended. A provider sends
   * several calls in one response and every one of them is refused before
   * the model reads the first refusal, so a single batch must not end it.
   */
  static readonly REFUSALS_BEFORE_STOP = 8;

  private readonly maxToolCalls: number;
  /** May run once after the budget is spent; empty keeps the hard stop. */
  private readonly finalReplyToolNames: readonly string[];
  /** This turn's answer is ordinary assistant text, not a reply tool call. */
  private readonly replyAsText: boolean;

  constructor(
    budget: {
      maxToolCalls?: number;
      finalReplyToolNames?: readonly string[];
      replyAsText?: () => boolean;
    },
    private readonly isCurrent: () => boolean,
    private readonly interrupt: () => Promise<void>,
  ) {
    this.maxToolCalls = budget.maxToolCalls ?? 6;
    this.finalReplyToolNames = budget.finalReplyToolNames ?? [];
    this.replyAsText = budget.replyAsText?.() ?? false;
  }

  /** The budget leaves the turn open for an answer instead of stopping it. */
  private get answersAfterBudget(): boolean {
    return this.replyAsText || this.finalReplyToolNames.length > 0;
  }

  get replyCommitted(): boolean {
    return this.reasons.has("reply_committed");
  }

  /** runTool for a host tool call: a refusal becomes an error result the model reads. */
  async call(
    toolCallId: string,
    toolName: string | undefined,
    operation: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    try {
      return await this.runTool(operation, toolName);
    } catch (error) {
      if (!(error instanceof ExternalToolRefusal)) throw error;
      return { id: toolCallId, toolName: toolName ?? "", error: error.message, isError: true };
    }
  }

  async runTool<T>(operation: () => Promise<T>, toolName?: string): Promise<T> {
    if (this.replyCommitted) {
      this.requestInterrupt();
      throw new ExternalToolRefusal("The reply is already committed. End this turn.");
    }
    if (this.calls >= this.maxToolCalls) return this.runAfterBudget(operation, toolName);
    this.calls++;
    try {
      return await operation();
    } finally {
      if (this.replyCommitted) this.requestInterrupt();
      else if (this.calls >= this.maxToolCalls) {
        this.limitReached = true;
        // With a reply still to give, leave the turn open for it.
        if (!this.answersAfterBudget) this.requestInterrupt();
      }
    }
  }

  /**
   * The budget is spent. A reserved reply tool runs once so the owner gets an
   * answer from what was already found; other calls are refused with that
   * instruction, and a manager that keeps calling anyway is stopped.
   */
  private async runAfterBudget<T>(operation: () => Promise<T>, toolName?: string): Promise<T> {
    this.limitReached = true;
    const isFinalReply = toolName !== undefined && this.finalReplyToolNames.includes(toolName);
    if (isFinalReply && !this.finalReplyUsed) {
      this.finalReplyUsed = true;
      try {
        return await operation();
      } finally {
        this.requestInterrupt();
      }
    }
    if (
      this.answersAfterBudget &&
      !this.finalReplyUsed &&
      this.refusedAfterBudget < ExternalRuntimeProfileControl.REFUSALS_BEFORE_STOP
    ) {
      this.refusedAfterBudget++;
      throw new ExternalToolRefusal(
        `The tool-call budget for this turn is used up, so this call did not run. ` +
          (this.replyAsText
            ? `Do not call any more tools. Answer now in normal assistant text `
            : `Call ${this.finalReplyToolNames[0]} now: answer `) +
          `with what you already found and say plainly what you could not check.`,
      );
    }
    this.stoppedForLimit = true;
    this.requestInterrupt();
    throw new ExternalToolRefusal("The manager tool-call limit was reached.");
  }

  terminalReason(reason: TerminalReason): TerminalReason {
    if (!this.isCurrent()) return reason;
    if (this.replyCommitted && (reason === "aborted_tools" || reason === "aborted_streaming"))
      return "completed";
    // A text-reply turn that ended on its own wrote its answer after the budget.
    if (this.replyAsText && !this.stoppedForLimit && reason === "completed") return reason;
    if (
      this.limitReached &&
      (reason === "completed" || reason === "aborted_tools" || reason === "aborted_streaming")
    )
      return "max_turns";
    return reason;
  }

  private requestInterrupt(): void {
    if (this.interruptRequested) return;
    this.interruptRequested = true;
    // Let the accepted tool response leave the MCP bridge before interrupting
    // its provider; awaiting interrupt here would deadlock that response.
    setTimeout(() => {
      if (this.isCurrent()) void this.interrupt().catch(() => undefined);
    }, 0);
  }
}

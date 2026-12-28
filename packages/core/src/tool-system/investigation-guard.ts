/**
 * Investigation Guard — runtime enforcement of read budgets.
 *
 * Background: prompt rules in coding.md ("never re-read the same file",
 * "after ~3 read-only calls, change strategy") describe a behavior the model
 * frequently violates under context pressure. This module turns those soft
 * rules into in-loop reminders/blocks delivered through tool results.
 *
 * Three independent counters share one guard instance per Engine:
 *   A) dedupe          — same Read offset hit ≥2 times → reminder; ≥3 times → block
 *   B) read-budget     — N consecutive read-only tools with no side-effecting
 *                        tool in between → reminder on the next read
 *   C) silent turns    — N consecutive turns of only read-only tools with no
 *                        text output → injected into the *next* turn's user
 *                        message by turn-loop (the guard just tracks state).
 *
 * Actions interrupt both streaks but preserve same-target read history.
 */

import type { RegisteredTool, ToolCall, ToolResult } from "../types.js";
import { READ_ONLY_TOOLS } from "./plan-mode-allowlist.js";

const READ_BUDGET = 3;
const SILENT_TURN_BUDGET = 3;
const DEDUPE_OFFSET_BUCKET = 50;
// Cap readHistory so a long-running session can't grow it unbounded.
// 512 distinct read signatures is far above what any real investigation
// touches; once exceeded, evict oldest insertion-order entries.
const READ_HISTORY_MAX = 512;

// Only for legacy preToolCheck(call) callers without a registry. Unknown names stay neutral.
const LEGACY_ACTIONS = new Set(["Bash", "Edit", "Write", "NotebookEdit"]);

interface ReadKey {
  tool: string;
  signature: string;
}

export interface GuardDecision {
  block?: string;
  prepend?: string;
}

export type InvestigationGuardPolicy = "normal" | "soft" | "read-only-review";

export class InvestigationGuard {
  private readHistory = new Map<string, number>();
  private consecutiveReads = 0;
  private silentTurns = 0;
  private turnHasText = false;
  private turnHasSideEffect = false;
  private lastReminderSilent = -1;
  /**
   * Soft mode replaces hard blocks (3rd-read dedupe) with a stronger
   * reminder. Used in headless runs (`code-shell run …`) where there is
   * no human to retry the task, so an unattended automation should not
   * be killed by the guard — it should still get the signal to change
   * strategy, but the tool call goes through.
   */
  private policy: InvestigationGuardPolicy = "normal";
  private readOnlyReviewBudgetReminderShown = false;

  setSoftMode(soft: boolean): void {
    this.policy = soft ? "soft" : "normal";
  }

  setPolicy(policy: InvestigationGuardPolicy): void {
    this.policy = policy;
  }

  preToolCheck(
    call: ToolCall,
    toolDef?: Pick<RegisteredTool, "isReadOnly">,
  ): GuardDecision | undefined {
    const tool = call.toolName;
    const isAction = toolDef
      ? !(toolDef.isReadOnly ?? READ_ONLY_TOOLS.has(tool))
      : LEGACY_ACTIONS.has(tool);
    // Questions are read-only but communicate with the user.
    if (isAction || tool === "AskUserQuestion" || tool === "AskUserQuestionAsync") {
      this.consecutiveReads = 0;
      this.turnHasSideEffect = true;
      return undefined;
    }

    const key = this.buildKey(call);
    if (!key) return undefined;
    const hits = (this.readHistory.get(key.signature) ?? 0) + 1;
    this.readHistory.set(key.signature, hits);
    if (this.readHistory.size > READ_HISTORY_MAX) {
      const oldest = this.readHistory.keys().next().value;
      if (oldest !== undefined) this.readHistory.delete(oldest);
    }
    this.consecutiveReads += 1;

    const prependParts: string[] = [];

    if (hits >= 3) {
      const message =
        `Investigation guard: ${tool} on this exact target has been called ${hits} times in this session. ` +
        `Re-reading the same content will not produce new information. ` +
        `Switch strategy: run a command with side effects (Bash, debug log, repro), make a code change, or ask the user a specific question. ` +
        `If you genuinely need this content, summarize what you already know about it from prior reads instead of re-fetching.`;
      if (this.policy !== "normal") {
        // Soft mode (headless): deliver the same signal as a prepend so the
        // model still sees it, but allow the tool call to proceed. Hard-
        // blocking an unattended `code-shell run …` would dead-end the task
        // with no human to retry.
        prependParts.push(`<system-reminder>${message}</system-reminder>`);
      } else {
        return { block: message };
      }
    }
    if (hits === 2) {
      prependParts.push(
        `<system-reminder>Investigation guard: you already read this target once in this session. ` +
          `Re-reading rarely yields new information. After this result, change strategy (Bash side-effect, edit, or ask user) rather than reading further.</system-reminder>`,
      );
    }

    if (this.consecutiveReads > READ_BUDGET) {
      if (this.policy === "read-only-review") {
        if (!this.readOnlyReviewBudgetReminderShown) {
          this.readOnlyReviewBudgetReminderShown = true;
          prependParts.push(
            `<system-reminder>Investigation guard: ${this.consecutiveReads} consecutive read-only calls during an explicit read-only review. ` +
              `Continue only if each read is adding new evidence, and surface a concise status update when useful.</system-reminder>`,
          );
        }
        return prependParts.length ? { prepend: prependParts.join("\n") } : undefined;
      }
      prependParts.push(
        `<system-reminder>Investigation guard: ${this.consecutiveReads} consecutive read-only calls with no action taken. ` +
          `Per coding.md, change strategy now — make a code change, run a command with side effects, or ask the user.</system-reminder>`,
      );
    }

    return prependParts.length ? { prepend: prependParts.join("\n") } : undefined;
  }

  noteText(text: string | undefined): void {
    if (text && text.trim().length > 0) this.turnHasText = true;
  }

  /** A Write that found its file changed asks for a new read, which is then no repeat. */
  noteToolResult(call: ToolCall, result: ToolResult): void {
    if (call.toolName !== "Write" || !result.isError) return;
    const reads = `Read::${call.args?.file_path}::`;
    for (const signature of this.readHistory.keys()) {
      if (signature.startsWith(reads)) this.readHistory.delete(signature);
    }
  }

  turnEnded(turnNumber: number): string | undefined {
    if (!this.turnHasText && !this.turnHasSideEffect) {
      this.silentTurns += 1;
    } else {
      this.silentTurns = 0;
    }
    const wasSilent = this.silentTurns;
    this.turnHasText = false;
    this.turnHasSideEffect = false;

    if (wasSilent >= SILENT_TURN_BUDGET && turnNumber !== this.lastReminderSilent) {
      this.lastReminderSilent = turnNumber;
      if (this.policy === "read-only-review") {
        return (
          `<system-reminder>Investigation guard: you have taken ${wasSilent} consecutive turns of read-only investigation ` +
          `without any text update to the user. Surface a brief status update with what you have confirmed, ruled out, and will inspect next.</system-reminder>`
        );
      }
      return (
        `<system-reminder>Investigation guard: you have taken ${wasSilent} consecutive turns of read-only investigation ` +
        `without any text update to the user or side-effecting action. ` +
        `Either surface a status update (what have you ruled out, what's your current hypothesis?), ` +
        `or change tactic — verify at runtime (logs, repro, Bash) instead of reading further.</system-reminder>`
      );
    }
    return undefined;
  }

  private buildKey(call: ToolCall): ReadKey | undefined {
    const tool = call.toolName;
    const args = (call.args ?? {}) as Record<string, unknown>;
    if (tool === "Read") {
      const fp = typeof args.file_path === "string" ? args.file_path : "";
      if (!fp) return undefined;
      const off = typeof args.offset === "number" ? args.offset : 0;
      const bucket = Math.floor(off / DEDUPE_OFFSET_BUCKET);
      return { tool, signature: `Read::${fp}::${bucket}` };
    }
    if (tool === "Grep") {
      const pat = typeof args.pattern === "string" ? args.pattern : "";
      const path = typeof args.path === "string" ? args.path : "";
      const glob = typeof args.glob === "string" ? args.glob : "";
      if (!pat) return undefined;
      return { tool, signature: `Grep::${pat}::${path}::${glob}` };
    }
    if (tool === "Glob") {
      const pat = typeof args.pattern === "string" ? args.pattern : "";
      const path = typeof args.path === "string" ? args.path : "";
      if (!pat) return undefined;
      return { tool, signature: `Glob::${pat}::${path}` };
    }
    return undefined;
  }
}

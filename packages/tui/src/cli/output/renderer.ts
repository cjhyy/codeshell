/**
 * Output renderers for different formats.
 */

import { terminalText, visible } from "../../utils/terminal-text.js";
import chalk from "chalk";
import type { StreamEvent, TerminalReason } from "@cjhyy/code-shell-core";
import { formatToolArgs, singleLine, formatBytes } from "@cjhyy/code-shell-core/internal";
import { truncate } from "../../ui/truncate.js";
import { parseGlobResult } from "../../ui/glob-result.js";

export type OutputFormat = "text" | "json" | "jsonl" | "stream-json";

export interface OutputRenderer {
  onEvent(event: StreamEvent): void;
  onComplete(text: string, reason: TerminalReason, meta: Record<string, unknown>): void;
}

export class TextRenderer implements OutputRenderer {
  private activeAgents = new Set<string>();

  onEvent(event: StreamEvent): void {
    const agentId = (event as any).agentId as string | undefined;
    const indent = agentId ? "    " : "";
    const prefix = agentId ? chalk.dim("│ ") : "";

    switch (event.type) {
      case "text_delta":
        // Only show main agent text in headless mode
        if (!agentId) {
          process.stdout.write(terminalText(event.text));
        }
        break;

      case "agent_start": {
        const ev = event as any;
        this.activeAgents.add(ev.agentId);
        const startType = ev.agentType ? `${chalk.cyan(`[${visible(ev.agentType)}]`)} ` : "";
        process.stderr.write(
          `\n${indent}${chalk.magenta("▸")} ${chalk.bold("Agent")} ${startType}${chalk.dim(visible(ev.description ?? ""))}\n`,
        );
        break;
      }

      case "agent_end": {
        const ev = event as any;
        this.activeAgents.delete(ev.agentId);
        const endType = ev.agentType ? `[${visible(ev.agentType)}] ` : "";
        if (ev.error) {
          process.stderr.write(
            `${indent}${chalk.red("✗")} ${chalk.dim(`Agent ${endType}${visible(ev.description ?? "")}: ${visible(ev.error)}`)}\n`,
          );
        } else {
          process.stderr.write(
            `${indent}${chalk.green("✓")} ${chalk.dim(`Agent ${endType}${visible(ev.description ?? "")}`)}\n`,
          );
        }
        break;
      }

      case "tool_use_start": {
        const tc = event.toolCall;
        const argsStr = formatToolArgs(tc.toolName, tc.args);
        process.stderr.write(
          `${indent}${prefix}${chalk.cyan("●")} ${chalk.bold(visible(tc.toolName))} ${chalk.dim(visible(argsStr))}\n`,
        );
        break;
      }

      case "tool_result": {
        const r = event.result;
        if (r.error) {
          process.stderr.write(
            `${indent}${prefix}${chalk.red("✗")} ${chalk.bold(visible(r.toolName))} ${chalk.red(visible(truncate(singleLine(r.error), 80)))}\n`,
          );
        } else {
          const content = r.result ?? "";
          const summary = compactSummary(r.toolName, content);
          process.stderr.write(
            `${indent}${prefix}${chalk.green("✓")} ${chalk.bold(visible(r.toolName))} ${chalk.dim(visible(summary))}\n`,
          );
        }
        break;
      }

      case "error":
        process.stderr.write(`${indent}${prefix}${chalk.red("✗")} ${visible(event.error)}\n`);
        break;
    }
  }

  onComplete(_text: string, reason: TerminalReason): void {
    if (reason !== "completed") {
      process.stdout.write(`\n${chalk.yellow(`[${reason}]`)}\n`);
    } else {
      process.stdout.write("\n");
    }
  }
}

export class JsonRenderer implements OutputRenderer {
  private text = "";
  onEvent(event: StreamEvent): void {
    // Only the main agent's text can stand in for its final result; sub-agent
    // deltas carry an agentId (TextRenderer hides them the same way).
    if (event.type === "text_delta" && !(event as any).agentId) this.text += event.text;
  }
  onComplete(text: string, reason: TerminalReason, meta: Record<string, unknown>): void {
    process.stdout.write(
      JSON.stringify({ result: text || this.text, reason, ...meta }, null, 2) + "\n",
    );
  }
}

export class JsonlRenderer implements OutputRenderer {
  onEvent(event: StreamEvent): void {
    process.stdout.write(JSON.stringify(event) + "\n");
  }
  onComplete(text: string, reason: TerminalReason, meta: Record<string, unknown>): void {
    process.stdout.write(JSON.stringify({ type: "result", text, reason, ...meta }) + "\n");
  }
}

export class StreamJsonRenderer implements OutputRenderer {
  onEvent(event: StreamEvent): void {
    process.stdout.write(JSON.stringify(event) + "\n");
  }
  onComplete(text: string, reason: TerminalReason, meta: Record<string, unknown>): void {
    process.stdout.write(JSON.stringify({ type: "result", text, reason, ...meta }) + "\n");
  }
}

export function createRenderer(format: OutputFormat): OutputRenderer {
  switch (format) {
    case "json":
      return new JsonRenderer();
    case "jsonl":
      return new JsonlRenderer();
    case "stream-json":
      return new StreamJsonRenderer();
    default:
      return new TextRenderer();
  }
}

// ─── Helpers ─────────────────────────────────────────────────────

function extractViewImagePath(content: string): string | null {
  const loaded = content.match(/^\[已加载图片: (.+?) \(/);
  if (loaded) return loaded[1] ?? null;
  const skipped = content.match(/^\[图片未加载: (.+?) ——/);
  if (skipped) return skipped[1] ?? null;
  return null;
}

function compactSummary(toolName: string, content: string): string {
  const lines = content.split("\n");
  const total = lines.length;

  switch (toolName) {
    case "Read":
      return `${total} lines, ${formatBytes(content.length)}`;
    case "Glob":
      return `${parseGlobResult(content).total} files`;
    case "Grep":
      return `${lines.filter((l) => l.trim()).length} matches`;
    case "Write":
    case "Edit":
      return truncate(singleLine(content), 60);
    case "Bash": {
      if (total <= 1) return truncate(singleLine(content), 80);
      const preview = truncate(lines[0], 60);
      return `${preview} (+${total - 1} lines)`;
    }
    case "view_image":
      return extractViewImagePath(content) ?? truncate(content, 80);
    default:
      if (total <= 1) return truncate(content, 80);
      return `${truncate(lines[0], 60)} (+${total - 1} lines)`;
  }
}

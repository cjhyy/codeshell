/**
 * Tool call display — CC-style visual blocks with dots and vertical lines.
 *
 * Layout (collapsed, default):
 *   ● Bash  git status
 *   ⎿  On branch main
 *      Changes not staged for commit:
 *      … +12 lines (ctrl+o to expand)
 *
 * Layout (expanded, in transcript mode):
 *   ● Bash  git status
 *   ⎿  On branch main
 *      Changes not staged for commit:
 *      ... (all lines shown)
 *
 * Formatting logic shared with cli/output/renderer.ts via utils/toolDisplay.ts.
 */
import { visible } from "../../utils/terminal-text.js";
import { useState } from "react";
import { Box, Text } from "../../render/index.js";
import {
  TOOL_DOT_COLORS,
  formatToolArgs,
  singleLine,
  formatBytes,
  MAX_LINE_WIDTH,
  classifyBashLines,
} from "@cjhyy/code-shell-core/internal";
import { truncate } from "../truncate.js";
import { parseGlobResult } from "../glob-result.js";
import { DiffLine, classifyDiffLine } from "./DiffLine.js";

/** Max visible output lines in collapsed mode (matches CC's MAX_LINES_TO_SHOW). */
const COLLAPSED_LINES = 3;

// ─── ToolCallStart ──────────────────────────────────────────────────

interface ToolCallStartProps {
  toolName: string;
  args: Record<string, unknown>;
  nested?: boolean;
}

export function ToolCallStart({ toolName, args, nested }: ToolCallStartProps) {
  const argsStr = formatToolArgs(toolName, args);
  const dotColor = TOOL_DOT_COLORS[toolName] ?? "ansi:cyan";
  const ml = nested ? 3 : 0;

  // Top-level tool blocks get a blank line above them so back-to-back tool
  // calls don't visually fuse into one wall (matches Claude Code's spacing).
  // Nested (under Agent) stays tight because the agent block already groups.
  return (
    <Box marginLeft={ml} marginTop={nested ? 0 : 1}>
      <Text color={dotColor}>{"  ●"}</Text>
      <Text bold> {visible(toolName)}</Text>
      <Text dim>
        {"  "}
        {visible(argsStr)}
      </Text>
    </Box>
  );
}

// ─── ToolCallRunning ────────────────────────────────────────────────

interface ToolCallRunningProps {
  toolName: string;
  nested?: boolean;
}

export function ToolCallRunning({ toolName, nested }: ToolCallRunningProps) {
  const ml = nested ? 3 : 0;
  return (
    <Box marginLeft={ml}>
      <Text dim>{"  │ "}</Text>
      <Text color="ansi:cyan">{"⠹ "}</Text>
      <Text dim>{visible(toolName)}…</Text>
    </Box>
  );
}

// ─── ToolCallResult ─────────────────────────────────────────────────

interface ToolCallResultProps {
  toolName: string;
  result?: string;
  error?: string;
  nested?: boolean;
  /** When true, show full output instead of collapsed preview. */
  expanded?: boolean;
  /**
   * When true, render as a single dim line — used for transient
   * "this attempt failed and was retried" cases (e.g. a tool's
   * fail-fast parameter check) so the feed isn't swamped with scary
   * red error cards for what was just a parameter fix-up.
   */
  compact?: boolean;
}

export function ToolCallResult({
  toolName,
  result,
  error,
  nested,
  expanded: forceExpand,
  compact,
}: ToolCallResultProps) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const expanded = forceExpand || localExpanded;
  const ml = nested ? 3 : 0;

  if (compact) {
    const summary = singleLine(result ?? error ?? "");
    return (
      <Box marginLeft={ml}>
        <Text dim>
          {"  · "}
          {visible(toolName)}
          {" retried — "}
          {visible(truncate(summary, 90))}
        </Text>
      </Box>
    );
  }

  if (error) {
    return (
      <Box marginLeft={ml}>
        <Text color="ansi:red">{"  ✗ "}</Text>
        <Text dim>{visible(toolName)} </Text>
        <Text color="ansi:red">{visible(truncate(singleLine(error), 72))}</Text>
      </Box>
    );
  }

  const content = result ?? "";
  if (!content) {
    return (
      <Box marginLeft={ml}>
        <Text color="ansi:green">{"  ✓ "}</Text>
        <Text dim>{visible(toolName)}</Text>
      </Box>
    );
  }

  // Tool-specific rendering
  const rendered = renderToolOutput(toolName, content, expanded);

  return (
    <Box flexDirection="column" marginLeft={ml}>
      <Box>
        <Text color="ansi:green">{"  ✓ "}</Text>
        <Text dim>{visible(toolName)}</Text>
        {rendered.summary ? <Text dim> {visible(rendered.summary)}</Text> : null}
      </Box>
      {rendered.lines.length > 0 && (
        <Box flexDirection="column">
          {rendered.lines.map((line, i) => (
            <DiffOrPlainRow key={i} line={visible(clampLine(line))} isError={rendered.errorLines?.[i]} />
          ))}
          {rendered.hiddenCount > 0 && (
            <Box>
              <Text dim>{"  ⎿  "}</Text>
              <Text dim>
                {"… +"}
                {rendered.hiddenCount}
                {" lines"}
                {!forceExpand ? " (ctrl+o to expand)" : ""}
              </Text>
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
}

// ─── Tool Output Rendering ──────────────────────────────────────────

interface RenderedOutput {
  summary: string;
  lines: string[];
  hiddenCount: number;
  /**
   * Optional per-line error flag, index-aligned with `lines`. Set only by the
   * Bash branch (A1): the `STDERR:` section and `Exit code:` / `Killed by
   * signal:` status lines render in the error color without altering the text.
   */
  errorLines?: boolean[];
}

/**
 * Strip <system-reminder>…</system-reminder> blocks from tool output before
 * rendering. The InvestigationGuard prepends these to nudge the LLM mid-loop;
 * they're context for the model, not status for the user.
 */
function stripSystemReminders(content: string): string {
  return content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "");
}

function renderToolOutput(toolName: string, content: string, expanded: boolean): RenderedOutput {
  content = stripSystemReminders(content);
  const rawLines = content.split("\n");
  const totalLines = rawLines.length;

  switch (toolName) {
    case "Read": {
      // Read: show summary only (no preview lines)
      return {
        summary: `${totalLines} lines, ${formatBytes(content.length)}`,
        lines: [],
        hiddenCount: 0,
      };
    }

    case "Write": {
      // Write returns the raw file content. Show only the first-line summary
      // when collapsed; the rest of the body isn't useful inline — the user
      // can re-read the file if they need it.
      const summary = singleLine(rawLines[0] ?? "").slice(0, 80);
      return { summary, lines: [], hiddenCount: 0 };
    }

    case "Edit": {
      // Edit tool returns "Successfully edited <file>\n<diff>" where the
      // diff is a `  - …` / `  + …` block (see edit.ts generateCompactDiff).
      // Show the summary collapsed; expose the full diff in expanded /
      // transcript mode so additions/removals get DiffColoredLine treatment.
      const [summaryLine, ...rest] = rawLines;
      const summary = singleLine(summaryLine ?? "").slice(0, 80);
      const diffLines = rest.filter((l) => l.length > 0);
      if (expanded) {
        return { summary, lines: diffLines, hiddenCount: 0 };
      }
      if (diffLines.length === 0) {
        return { summary, lines: [], hiddenCount: 0 };
      }
      const previewCount = Math.min(diffLines.length, COLLAPSED_LINES);
      return {
        summary,
        lines: diffLines.slice(0, previewCount),
        hiddenCount: Math.max(0, diffLines.length - previewCount),
      };
    }

    case "Glob": {
      // Header, trailer and no-match status are not file rows; the count is
      // the real match total, which can exceed the listed rows.
      const { files, total } = parseGlobResult(content);
      const summary = `${total} files`;
      if (expanded) {
        return { summary, lines: files, hiddenCount: 0 };
      }
      // Few results: show them inline — making the user ctrl+o for a 2-file
      // match was a regression. Many results: summary + first N + "+M lines".
      if (files.length <= COLLAPSED_LINES) {
        return { summary, lines: files, hiddenCount: 0 };
      }
      return {
        summary,
        lines: files.slice(0, COLLAPSED_LINES),
        hiddenCount: files.length - COLLAPSED_LINES,
      };
    }

    case "Grep": {
      // Dedupe to unique file paths. ripgrep emits one line per match, so a
      // file with 24 matches produces 24 lines — rendering each one is noise
      // since users just want to know which files matched.
      const seen = new Set<string>();
      const files: string[] = [];
      let matchCount = 0;
      for (const l of rawLines) {
        if (!l.trim()) continue;
        matchCount++;
        const m = l.match(/^(.+?)[:-]\d+(?:[:-]|$)/);
        const path = m ? m[1] : l;
        if (!seen.has(path)) {
          seen.add(path);
          files.push(path);
        }
      }
      const fileCount = files.length;
      const summary =
        matchCount === fileCount
          ? `${fileCount} ${fileCount === 1 ? "file" : "files"}`
          : `${matchCount} matches in ${fileCount} ${fileCount === 1 ? "file" : "files"}`;
      if (expanded || fileCount <= COLLAPSED_LINES) {
        return { summary, lines: files, hiddenCount: 0 };
      }
      return {
        summary,
        lines: files.slice(0, COLLAPSED_LINES),
        hiddenCount: fileCount - COLLAPSED_LINES,
      };
    }

    case "Bash": {
      // Bash: show output with fold/expand — this is the most important one.
      // Classify the FULL body first so the stderr region (sticky after the
      // `STDERR:` marker) is correct even when we only show a head slice; then
      // slice the error flags in parallel with the lines (A1 highlighting).
      if (totalLines <= 1 && rawLines[0]?.trim() === "") {
        return { summary: "(no output)", lines: [], hiddenCount: 0 };
      }
      const errorFlags = classifyBashLines(rawLines).map((c) => c.kind === "error");
      if (expanded) {
        return { summary: "", lines: rawLines, hiddenCount: 0, errorLines: errorFlags };
      }
      if (totalLines <= COLLAPSED_LINES + 1) {
        // +1: if only 1 hidden line, just show it
        return { summary: "", lines: rawLines, hiddenCount: 0, errorLines: errorFlags };
      }
      return {
        summary: `${totalLines} lines`,
        lines: rawLines.slice(0, COLLAPSED_LINES),
        hiddenCount: totalLines - COLLAPSED_LINES,
        errorLines: errorFlags.slice(0, COLLAPSED_LINES),
      };
    }

    case "Agent": {
      return { summary: truncate(singleLine(content), 80), lines: [], hiddenCount: 0 };
    }

    case "TodoWrite":
      return { summary: singleLine(content), lines: [], hiddenCount: 0 };

    case "WebSearch":
    case "WebFetch": {
      if (expanded) {
        return { summary: "", lines: rawLines, hiddenCount: 0 };
      }
      if (totalLines <= COLLAPSED_LINES + 1) {
        return { summary: "", lines: rawLines, hiddenCount: 0 };
      }
      return {
        summary: `${totalLines} lines`,
        lines: rawLines.slice(0, COLLAPSED_LINES),
        hiddenCount: totalLines - COLLAPSED_LINES,
      };
    }

    default: {
      if (totalLines <= 1) {
        return { summary: truncate(content, 80), lines: [], hiddenCount: 0 };
      }
      if (expanded) {
        return { summary: "", lines: rawLines, hiddenCount: 0 };
      }
      if (totalLines <= COLLAPSED_LINES + 1) {
        return { summary: "", lines: rawLines, hiddenCount: 0 };
      }
      return {
        summary: `${totalLines} lines`,
        lines: rawLines.slice(0, COLLAPSED_LINES),
        hiddenCount: totalLines - COLLAPSED_LINES,
      };
    }
  }
}

// ─── Helpers ────────────────────────────────────────────────────────

function clampLine(s: string): string {
  return s.length > MAX_LINE_WIDTH ? s.slice(0, MAX_LINE_WIDTH - 1) + "…" : s;
}

/**
 * Renders one line of tool output. Diff lines (Edit / ApplyPatch / `git diff`
 * output) delegate to the shared <DiffLine> so every diff surface in the app
 * (PermissionPrompt previews, ToolCall expansions) looks identical.
 *
 * Plain (non-diff) rows keep the `⎿` gutter so the result body still groups
 * visually under the `✓ ToolName` header.
 */
function DiffOrPlainRow({ line, isError }: { line: string; isError?: boolean }) {
  // Bash stderr / failure status lines (A1): tint the text red, leaving the
  // bytes untouched so copy still yields the original. Checked before diff
  // classification — a stderr line that happens to start with `-`/`+` is an
  // error line, not a diff line.
  if (isError) {
    return (
      <Box>
        <Text dim>{"  ⎿  "}</Text>
        <Text color="ansi:red">{line}</Text>
      </Box>
    );
  }
  const classified = classifyDiffLine(line);
  if (classified.kind === "add" || classified.kind === "remove") {
    return <DiffLine kind={classified.kind} text={classified.text} gutter={"  ⎿  "} />;
  }
  if (classified.kind === "hunk") {
    return (
      <Box>
        <Text dim>{"  ⎿  "}</Text>
        <Text color="ansi:cyan">{classified.text}</Text>
      </Box>
    );
  }
  return (
    <Box>
      <Text dim>{"  ⎿  "}</Text>
      <Text>{line}</Text>
    </Box>
  );
}

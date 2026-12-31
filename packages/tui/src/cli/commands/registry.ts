import type { LocalSession } from "@cjhyy/code-shell-session-client";
/**
 * Slash command registry — replaces the monolithic switch-case in App.tsx.
 *
 * Commands are registered with a name, aliases, and an execute function.
 * The registry handles parsing, dispatch, and help generation.
 */

import type { PermissionMode, RunResult } from "@cjhyy/code-shell-core";
import type { TaskInfo } from "@cjhyy/code-shell-core/internal";

/** A reconstructed chat entry for loading into the UI. */
export interface RestoredChatEntry {
  type: "user" | "assistant_text" | "tool_start" | "tool_result" | "status";
  text?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  result?: string;
  error?: string;
}

/** The slot a slash command acquired before collecting its model input. */
export interface PreparedCommand {
  token: number;
  controller: AbortController;
}

/** Context passed to every slash command handler. */
export interface CommandContext {
  client: LocalSession;
  cwd: string;
  model: string;
  setModel: (model: string) => void;
  changePermissionMode?: (mode: PermissionMode) => Promise<PermissionMode>;
  setMaxContextTokens?: (tokens: number) => void;
  sessionId: string | undefined;
  setSessionId: (id: string, cwd?: string) => void | Promise<void>;
  queryGuard: import("../../ui/query-guard.js").QueryGuard;
  addStatus: (msg: string) => void;
  vimInput?: { enabled: boolean; set: (enabled: boolean) => void };
  voiceInput?: (arg: string, status: (message: string) => void) => Promise<void>;
  /** Add a message that renders with full markdown formatting (like assistant output). */
  addMessage: (text: string) => void;
  /** Set context that will be prepended to the next user message sent to the engine. */
  setNextContext: (text: string) => void;
  /**
   * Set a persistent goal (CC /goal) and immediately run it: the objective is
   * sent as the directive and stored on the session, so later bare sends keep
   * working toward it until met or cleared. Used by the /goal command.
   */
  submitGoal?: (objective: string) => void;
  /** Submit a normal model turn while keeping a shorter user-facing command bubble. */
  submitPrompt?: (
    prompt: string,
    displayText?: string,
    opts?: { disableGoal?: boolean },
  ) => Promise<boolean> | boolean | void;
  runPreparedCommand?: (
    prompt: string,
    displayText: string,
    prepared: PreparedCommand,
  ) => Promise<RunResult | undefined>;
  /** Clear the session's active persistent goal (/goal clear). */
  clearGoal?: () => Promise<boolean>;
  /** Edit or pause/resume the active goal at the next safe turn boundary. */
  updateGoal?: (patch: { objective?: string; paused?: boolean }) => Promise<boolean>;
  /** Delete the active goal using its current id/revision as a stale-write fence. */
  deleteGoal?: () => Promise<boolean>;
  /** The session's active goal objective, if any (for /goal status). */
  activeGoal?: string | null;
  /** Whether the mirrored active goal is paused. */
  activeGoalPaused?: boolean;
  /** False while a set/hydrate is still missing the Goal CAS identity. */
  activeGoalVersionReady?: boolean;
  /** True only for an older server that returned a Goal without version fields. */
  activeGoalLegacy?: boolean;
  exit: () => void;
  // State accessors
  effort: string;
  setEffort: (e: string) => void;
  tasks: TaskInfo[];
  clearChat: () => void | Promise<void>;
  chatLog: unknown[];
  /** Load restored chat entries into the UI (used by /resume). */
  loadChatEntries?: (entries: RestoredChatEntry[]) => void;
  /** Open the Ink onboarding wizard (used by /login). */
  startOnboarding?: () => void;
  /** Open the Ink model selector (used by /model with no args). */
  openModelSelector?: () => void;
  /** Open the Ink session picker (used by /resume with no args). */
  openSessionPicker?: () => Promise<string | undefined>;
  /** Open the Ink model management panel (used by /models). */
  openModelManager?: () => void;
  /** Current fullscreen mode (used by /fullscreen status check). */
  fullscreen?: boolean;
  /** Set fullscreen mode explicitly (used by /fullscreen on|off). */
  setFullscreen?: (next: boolean) => void;
  /** Toggle fullscreen mode (used by bare /fullscreen). */
  toggleFullscreen?: () => void;
  /**
   * Queue of staged image blocks for the next user message. `/image`
   * pushes onto it; `submitToEngine` drains it and prepends the blocks
   * to the message right before shipping to the engine. Optional so
   * non-REPL command callers (one-shot CLI mode) can omit it cleanly.
   */
  pendingImages?: {
    /** Append one wire-format `<codeshell-image>...</codeshell-image>` block. */
    add: (block: string) => void;
    /** Drop all queued blocks. */
    clear: () => void;
    /** Snapshot for display. */
    list: () => readonly string[];
  };
}

export type CommandGroup = "core" | "git" | "context" | "config" | "advanced";

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  usage?: string;
  group?: CommandGroup;
  execute: (arg: string, ctx: CommandContext) => void | Promise<void>;
}

export class CommandRegistry {
  private commands = new Map<string, SlashCommand>();

  register(cmd: SlashCommand): void {
    this.commands.set(cmd.name, cmd);
    if (cmd.aliases) {
      for (const alias of cmd.aliases) {
        this.commands.set(alias, cmd);
      }
    }
  }

  registerAll(cmds: SlashCommand[]): void {
    for (const cmd of cmds) this.register(cmd);
  }

  get(name: string): SlashCommand | undefined {
    return this.commands.get(name);
  }

  dispatch(input: string, ctx: CommandContext): void | Promise<void> {
    const parts = input.split(/\s+/);
    const name = parts[0].toLowerCase();
    const arg = parts.slice(1).join(" ").trim();
    const cmd = this.commands.get(name);
    if (!cmd) {
      ctx.addStatus(`Unknown command: ${name}. Type /help for available commands.`);
      return;
    }
    return cmd.execute(arg, ctx);
  }

  /** Generate grouped help text from all registered commands. */
  helpText(): string {
    const seen = new Set<string>();
    const groups = new Map<string, SlashCommand[]>();

    const groupLabels: Record<string, string> = {
      core: "Core",
      git: "Git & Code Review",
      context: "Context & Memory",
      config: "Configuration",
      advanced: "Advanced",
    };

    for (const cmd of this.commands.values()) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      const g = cmd.group ?? "core";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(cmd);
    }

    const lines: string[] = ["Available Commands:", ""];

    for (const [groupKey, label] of Object.entries(groupLabels)) {
      const cmds = groups.get(groupKey);
      if (!cmds || cmds.length === 0) continue;
      lines.push(`  ${label}:`);
      for (const cmd of cmds.sort((a, b) => a.name.localeCompare(b.name))) {
        const aliases = cmd.aliases?.length ? ` (${cmd.aliases.join(", ")})` : "";
        lines.push(`    ${cmd.name.padEnd(16)} ${cmd.description}${aliases}`);
      }
      lines.push("");
    }

    lines.push("  Shift+Tab to cycle permission mode · Ctrl+C to cancel/exit");

    return lines.join("\n");
  }

  listNames(): string[] {
    const seen = new Set<string>();
    for (const cmd of this.commands.values()) seen.add(cmd.name);
    return [...seen].sort();
  }

  /** Return deduplicated list of { name, description, usage } sorted by name. */
  listCommands(): Array<{ name: string; description: string; usage?: string }> {
    const seen = new Set<string>();
    const result: Array<{ name: string; description: string; usage?: string }> = [];
    for (const cmd of this.commands.values()) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      result.push({ name: cmd.name, description: cmd.description, usage: cmd.usage });
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }
}

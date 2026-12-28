/**
 * `runs` command group — manage long-running agent tasks.
 *
 * Subcommands:
 *   code-shell runs list     — List recent runs
 *   code-shell runs get      — Inspect a run
 *   code-shell runs submit   — Submit a new managed run
 *   code-shell runs resume   — Resume a waiting/blocked run
 *   code-shell runs cancel   — Cancel a run
 *   code-shell runs events   — View run event log
 *   code-shell runs recover  — Recover crashed runs
 */

import { terminalText } from "../../utils/terminal-text.js";
import { Command } from "commander";
import { positiveIntOption } from "../parse-int-option.js";
import { applyProjectTrust, leftOutNotice, otherFolder } from "../project-trust.js";
import { TRUST_PROJECT_OPTION } from "../trust-option.js";
import { FileRunStore } from "@cjhyy/code-shell-core";
import { RunManager } from "@cjhyy/code-shell-core";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { resolveLLMConfigForTag } from "@cjhyy/code-shell-core";
import type { AgentPresetName } from "@cjhyy/code-shell-core";
import type { RunStatus } from "@cjhyy/code-shell-core";
import { terminalPermissionMode } from "../terminal-permission.js";
import { resolveMaxContextTokens } from "./max-context-tokens.js";

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Store-only accessor for the READ-ONLY subcommands (list/get/events).
 *
 * These just read JSON out of the runs directory, but they used to go through
 * createRunManager(), which resolves a text LLM connection and exits 1 when none
 * is configured. So a broken/missing model connection also took away the ability
 * to inspect run history — exactly when you most need it for diagnosis. Reading
 * the store needs no model, no executor, and no engine.
 */
function openRunStore(): FileRunStore {
  // Same default location createRunManager() uses (~/.code-shell/runs) — it also
  // constructs FileRunStore with no argument.
  return new FileRunStore();
}

function createRunManager(command: Command): RunManager | undefined {
  const cwd = process.cwd();
  applyProjectTrust(cwd, command.optsWithGlobals().trustProject);
  // Like `run`, the user's own settings too: a project may bring none, or not be trusted.
  const settings = new SettingsManager(cwd, "full").get();

  const llm = resolveLLMConfigForTag(settings, "text", (settings as any).defaults?.text);
  if (!llm) {
    // Every `runs` subcommand's first act is createRunManager(); a missing text
    // connection is a config state, not a crash — print the clean guidance and
    // exit 1 (mirrors plugin.ts's clean-exit convention) instead of throwing a
    // raw stack trace up through the generic reportFatal handler.
    console.error("没有可用的文本模型连接(runs)。请在「连接」页配置。");
    process.exitCode = 1;
    return;
  }

  const store = new FileRunStore();
  return new RunManager({
    store,
    executor: {
      llm,
      // temperature is a ClientDefaults knob now; the executor's engine derives
      // it from the unified catalog — no explicit pass needed.
      maxTurns: 30,
      maxContextTokens: resolveMaxContextTokens(llm, settings.context.maxTokens),
      sessionStorageDir: settings.session.storageDir,
      settingsScope: "full",
      permissionMode: terminalPermissionMode(
        command.optsWithGlobals().permissionMode ?? settings.permissions.defaultMode,
      ),
      mcpServers: settings.mcpServers,
    },
  });
}

function formatDate(ts: number | null): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString();
}

function formatStatus(status: RunStatus): string {
  const icons: Record<RunStatus, string> = {
    queued: "[ ]",
    running: "[>]",
    waiting_input: "[?]",
    waiting_approval: "[!]",
    blocked: "[x]",
    completed: "[+]",
    failed: "[-]",
    cancelled: "[~]",
  };
  return `${icons[status]} ${status}`;
}

// ─── Command ─────────────────────────────────────────────────────

export function createRunsCommand(): Command {
  const runs = new Command("runs").description("Manage long-running agent tasks");

  // ─── list ────────────────────────────────────────────────────

  runs
    .command("list")
    .description("List recent runs")
    .option("-n, --limit <n>", "Number of runs to show", positiveIntOption("--limit"), 20)
    .option("-s, --status <status>", "Filter by status (queued, running, completed, etc.)")
    .option("-t, --tag <tag>", "Filter by tag")
    .action(async (opts) => {
      // Read-only: store access only, no LLM connection required.
      const snapshots = await openRunStore().list({
        limit: opts.limit as number,
        status: opts.status as RunStatus | undefined,
        tag: opts.tag,
      });

      if (snapshots.length === 0) {
        console.log("No runs found.");
        return;
      }

      console.log(
        `\n  ${"ID".padEnd(18)} ${"Status".padEnd(22)} ${"Created".padEnd(22)} Objective`,
      );
      console.log("  " + "─".repeat(90));

      for (const r of snapshots) {
        const id = r.runId.slice(0, 16);
        const status = formatStatus(r.status);
        const created = formatDate(r.createdAt);
        const obj = r.objective.slice(0, 40).replace(/\n/g, " ");
        console.log(terminalText(`  ${id.padEnd(18)} ${status.padEnd(22)} ${created.padEnd(22)} ${obj}`));
      }
      console.log();
    });

  // ─── get ─────────────────────────────────────────────────────

  runs
    .command("get")
    .description("Inspect a run")
    .argument("<runId>", "Run ID")
    .action(async (runId: string) => {
      // Read-only: store access only, no LLM connection required.
      const run = await openRunStore().get(runId);

      if (!run) {
        console.error(terminalText(`Run not found: ${runId}`));
        process.exitCode = 1;
        return;
      }

      console.log(terminalText(`
  Run: ${run.runId}
  Status:    ${formatStatus(run.status)}
  Objective: ${run.objective.slice(0, 100)}
  Preset:    ${run.preset}
  CWD:       ${run.cwd}
  Created:   ${formatDate(run.createdAt)}
  Started:   ${formatDate(run.startedAt)}
  Finished:  ${formatDate(run.finishedAt)}
  Attempts:  ${run.attemptCount}
  Session:   ${run.sessionId ?? "—"}
  Tags:      ${run.tags.length > 0 ? run.tags.join(", ") : "—"}
  Summary:   ${run.summary ?? "—"}
  Error:     ${run.error ?? "—"}
`));
    });

  // ─── submit ──────────────────────────────────────────────────

  runs
    .command("submit")
    .description("Submit a new managed run")
    .argument("<objective>", "Task objective")
    .option("--preset <preset>", "Agent preset")
    .option("--tag <tags>", "Comma-separated tags")
    .option(...TRUST_PROJECT_OPTION)
    .action(async (objective: string, opts, command: Command) => {
      const manager = createRunManager(command);
      if (!manager) return;
      const tags = opts.tag ? opts.tag.split(",").map((t: string) => t.trim()) : [];

      const run = await manager.submit({
        objective,
        preset: opts.preset as AgentPresetName | undefined,
        tags,
      });

      console.log(terminalText(`\n  Run submitted: ${run.runId}`));
      console.log(terminalText(`  Status: ${formatStatus(run.status)}`));
      console.log(terminalText(`  Objective: ${run.objective.slice(0, 80)}\n`));

      // Attach and stream output
      console.log("  Streaming output...\n");
      const detach = manager.attach(run.runId, (event) => {
        if (event.type === "engine_stream") {
          const e = event.event;
          if (e.type === "text_delta") {
            process.stdout.write(terminalText(e.text));
          } else if (e.type === "tool_use_start") {
            console.log(terminalText(`\n  [tool] ${e.toolCall.toolName}`));
          }
        } else if (event.type === "run_status_changed") {
          const s = event.run.status;
          if (s === "completed" || s === "failed" || s === "cancelled") {
            console.log(terminalText(`\n\n  Run ${s}: ${event.run.runId}`));
            if (event.run.error) console.log(terminalText(`  Error: ${event.run.error}`));
            detach();
          } else if (s === "waiting_input" || s === "waiting_approval") {
            console.log(terminalText(`\n\n  Run paused: ${s}`));
            console.log(terminalText(`  Use: code-shell runs resume ${event.run.runId}`));
            detach();
          }
        }
      });
    });

  // ─── resume ──────────────────────────────────────────────────

  runs
    .command("resume")
    .description("Resume a waiting or blocked run")
    .argument("<runId>", "Run ID")
    .option("--input <text>", "User input to provide")
    .option("--approve", "Approve pending approval")
    .option("--reject", "Reject pending approval")
    .option(...TRUST_PROJECT_OPTION)
    .action(async (runId: string, opts, command: Command) => {
      const manager = createRunManager(command);
      if (!manager) return;
      const run = await manager.get(runId);

      if (!run) {
        console.error(terminalText(`Run not found: ${runId}`));
        process.exitCode = 1;
        return;
      }
      const elsewhere = otherFolder(run.cwd);
      if (elsewhere) applyProjectTrust(elsewhere, command.optsWithGlobals().trustProject);

      const store = new FileRunStore();
      let approvalDecision: { approvalId: string; approved: boolean; reason?: string } | undefined;

      if (opts.approve || opts.reject) {
        const pendingApproval = await store.getPendingApproval(runId);
        if (!pendingApproval) {
          console.error("No pending approval found for this run.");
          process.exitCode = 1;
          return;
        }
        approvalDecision = {
          approvalId: pendingApproval.approvalId,
          approved: !!opts.approve,
          reason: opts.reject ? "rejected by user" : undefined,
        };
      }

      await manager.resume(runId, {
        userInput: opts.input,
        approvalDecision,
      });

      console.log(terminalText(`\n  Run resumed: ${runId}\n`));
    });

  // ─── cancel ──────────────────────────────────────────────────

  runs
    .command("cancel")
    .description("Cancel a run")
    .argument("<runId>", "Run ID")
    .option("--reason <text>", "Cancellation reason")
    .option(...TRUST_PROJECT_OPTION)
    .action(async (runId: string, opts) => {
      // Stop must remain available after logout or a settings failure.
      const manager = new RunManager({
        store: openRunStore(),
        executor: {
          async execute() {
            throw new Error("A stop request cannot start work");
          },
        },
      });
      try {
        await manager.cancel(runId, opts.reason);
        console.log(terminalText(`\n  Run cancelled: ${runId}\n`));
      } catch (err) {
        console.error(terminalText(`Error: ${(err as Error).message}`));
        process.exitCode = 1;
        return;
      }
    });

  // ─── events ──────────────────────────────────────────────────

  runs
    .command("events")
    .description("View run event log")
    .argument("<runId>", "Run ID")
    .option("-n, --limit <n>", "Number of events to show", positiveIntOption("--limit"), 50)
    .action(async (runId: string, opts) => {
      // Read-only: store access only, no LLM connection required.
      const events = await openRunStore().listEvents(runId);

      if (events.length === 0) {
        console.log("No events found.");
        return;
      }

      const limit = opts.limit as number;
      const shown = events.slice(-limit);

      console.log(
        `\n  Events for run ${runId} (showing last ${shown.length} of ${events.length}):\n`,
      );

      for (const e of shown) {
        const time = new Date(e.timestamp).toLocaleTimeString();
        const data =
          Object.keys(e.data).length > 0 ? " " + JSON.stringify(e.data).slice(0, 80) : "";
        console.log(terminalText(`  ${time}  ${e.type}${data}`));
      }
      console.log();
    });

  // ─── recover ─────────────────────────────────────────────────

  runs
    .command("recover")
    .description("Recover crashed runs (run on startup)")
    .option(...TRUST_PROJECT_OPTION)
    .action(async (_opts, command: Command) => {
      const manager = createRunManager(command);
      if (!manager) return;
      const recovered = await manager.recover();

      if (recovered.length === 0) {
        console.log("No crashed runs found.");
      } else {
        console.log(terminalText(`\n  Recovered ${recovered.length} run(s):`));
        const elsewhere = new Set<string>();
        for (const id of recovered) {
          const run = await manager.get(id);
          console.log(terminalText(`    ${id}  ${formatStatus(run?.status ?? "blocked")}`));
          const directory = otherFolder(run?.cwd);
          if (directory) elsewhere.add(directory);
        }
        console.log();
        for (const directory of elsewhere) {
          const notice = leftOutNotice(directory);
          if (notice) console.error(terminalText(`code-shell: ${notice}`));
        }
      }
    });

  return runs;
}

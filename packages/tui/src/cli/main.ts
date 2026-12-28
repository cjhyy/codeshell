#!/usr/bin/env node

/**
 * code-shell — general orchestration framework with a terminal coding preset
 */

import { visible, terminalText } from "../utils/terminal-text.js";
import { Command, Option } from "commander";
import { EFFORT_LEVELS, type EffortLevel } from "./commands/run-llm-config.js";
import { positiveIntOption } from "./parse-int-option.js";
import { TRUST_PROJECT_OPTION } from "./trust-option.js";
import type { RunOptions } from "./commands/run.js";
import type { ReplOptions } from "./commands/repl.js";
import { resolveTaskFromArgOrStdin } from "./input/read-stdin.js";
import { registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";
import { CHALK_COLORIZER } from "../utils/colorizer.js";
import type { AgentPresetName } from "@cjhyy/code-shell-core";
import type { SessionStatus } from "@cjhyy/code-shell-core";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();

function formatSessionStatus(s: SessionStatus): string {
  switch (s) {
    case "completed":
      return "done";
    case "aborted_streaming":
    case "aborted_tools":
      return "aborted";
    case "prompt_too_long":
      return "ptl";
    case "model_error":
    case "image_error":
    case "batch_incomplete":
    case "unverified_write":
      return "error";
    case "goal_budget_exhausted":
      return "budget";
    case "stop_hook_prevented":
    case "hook_stopped":
      return "hook_stop";
    default:
      return s;
  }
}

const program = new Command();

program
  .name("code-shell")
  .description(
    "Code Shell — general orchestration framework with a terminal coding assistant preset",
  );

// ─── Shared options ───────────────────────────────────────────────

function addCommonOptions(cmd: Command): Command {
  return (
    cmd
      .option("-m, --model <model>", "Model name (e.g. anthropic/claude-opus-4-6)")
      // No default here: a hard "openai" default would make opts.provider always
      // truthy, so the `options.provider ?? settings.model.provider` fallback in
      // repl.ts/run.ts could never reach the user's configured provider. The
      // "openai" last-resort default lives at the tail of those ?? chains.
      .option(
        "-p, --provider <provider>",
        "LLM provider (anthropic, openai, or openrouter for run)",
      )
      .option("--preset <preset>", "Agent preset (general, terminal-coding)")
      .option("--base-url <url>", "LLM API base URL (e.g. https://openrouter.ai/api/v1)")
      .option("--api-key <key>", "API key (or set OPENROUTER_API_KEY / ANTHROPIC_API_KEY env var)")
      .option(
        "--permission-mode <mode>",
        "Permission mode (default, acceptEdits, plan, auto, dontAsk, bypassPermissions)",
      )
      .option("-o, --output <format>", "Output format (text, json, jsonl, stream-json)", "text")
      .option("--max-turns <n>", "Maximum turns", positiveIntOption("--max-turns"), 100)
      .addOption(
        new Option(
          "--effort <level>",
          "Reasoning effort (run defaults to the model setting; interactive defaults to high)",
        ).choices([...EFFORT_LEVELS]),
      )
      .option(...TRUST_PROJECT_OPTION)
  );
}

/** Options shared by both ways of entering interactive mode:
 * `code-shell repl` and the command-less `code-shell` default. Keeping these
 * in one builder prevents the two entry points from silently drifting apart. */
function addInteractiveOptions(cmd: Command): Command {
  return cmd
    .option("--resume <sessionId>", "Resume a previous session")
    .option("--prefill <text>", "Pre-fill the input box without submitting");
}

program
  .command("account")
  .helpOption(false)
  .description("Optional account login, status, features, logout, or website registration")
  .argument("[args...]")
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async (args: string[]) => {
    const { runAccountCli } = await import("@cjhyy/code-shell-server/account");
    await runAccountCli(args);
  });

// ─── run ──────────────────────────────────────────────────────────

addCommonOptions(
  program
    .command("run")
    .description(
      "Execute a single task (headless mode). Reads the task from stdin if omitted and piped.",
    )
    .argument("[task]", "The task to execute (or pipe it via stdin)"),
)
  .option("--resume <sessionId>", "Resume a previous session")
  .option(
    "--model-time-budget-ms <ms>",
    "Time available for model steps in this run",
    positiveIntOption("--model-time-budget-ms"),
  )
  .option(
    "--attempt-timeout-ms <ms>",
    "Time one provider request has to begin its reply",
    positiveIntOption("--attempt-timeout-ms"),
  )
  .option(
    "--service-grace-ms <ms>",
    "Keep the service selected by --service-port available to the parent for up to this long",
    positiveIntOption("--service-grace-ms"),
  )
  .option(
    "--service-port <port>",
    "Select one reported background port for the parent to verify",
    positiveIntOption("--service-port"),
  )
  .option("--output-last-message <file>", "Write the final assistant message to a file")
  .option("--no-wait-background-agents", "Exit without waiting for in-flight background work")
  .option(
    "--background-wait-ms <ms>",
    "Max ms to wait for background work to finish (default: 300000)",
    positiveIntOption("--background-wait-ms"),
  )
  .action(async (task: string | undefined, opts, command: Command) => {
    const resolvedTask = await resolveTaskFromArgOrStdin(task);
    if (!resolvedTask) {
      console.error("Error: no task provided. Pass a <task> argument or pipe a prompt via stdin.");
      process.exit(2);
    }
    await runCommand({
      task: resolvedTask,
      ...resolveOpts(entryOptions(command)),
      // Commander maps --no-wait-background-agents to waitBackgroundAgents=false.
      waitBackgroundAgents: opts.waitBackgroundAgents as boolean | undefined,
      backgroundWaitMs: opts.backgroundWaitMs as number | undefined,
      modelTimeBudgetMs: opts.modelTimeBudgetMs,
      attemptTimeoutMs: opts.attemptTimeoutMs,
      serviceGraceMs: opts.serviceGraceMs,
      servicePort: opts.servicePort,
    });
  });

// A resident panel owns the terminal until it exits. Defer task and chat
// handlers so the console doesn't keep their clients and renderers in memory.
async function runCommand(options: RunOptions) {
  const task = await import("./commands/run.js");
  return task.runCommand(options);
}

async function replCommand(options: ReplOptions) {
  const chat = await import("./commands/repl.js");
  return chat.replCommand(options);
}

// ─── repl (default) ──────────────────────────────────────────────

addInteractiveOptions(
  addCommonOptions(program.command("repl").description("Interactive REPL mode (default)")),
).action(async (_opts, command: Command) => {
  const opts = entryOptions(command);
  await replCommand({ ...resolveOpts(opts), prefill: opts.prefill as string | undefined });
});

// ─── sessions ─────────────────────────────────────────────────────

program
  .command("sessions")
  .description("List recent sessions")
  .option("-n, --limit <n>", "Number of sessions to show", positiveIntOption("--limit"), 10)
  .action(async (opts) => {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const sm = new SessionManager();
    const sessions = sm.list(opts.limit as number);

    if (sessions.length === 0) {
      console.log("No sessions found.");
      return;
    }

    for (const s of sessions) {
      const date = new Date(s.startedAt).toLocaleString();
      const status = formatSessionStatus(s.status);
      console.log(`  ${visible(s.sessionId)}  ${date}  ${status}  ${visible(s.model)}  turns:${s.turnCount}`);
    }
  });

import { createPanelCommand, startPreferredPanel } from "./commands/panel.js";
const panelCommand = createPanelCommand();

import { createLinkCommand, isLinkStatusCommand } from "./commands/link.js";

import {
  createSettingsRecoveryCommand,
  isSettingsRecoveryCommand,
} from "./commands/settings-recovery.js";

// ─── Helpers ──────────────────────────────────────────────────────

/** Commander stores options before a subcommand on its parent. Only an
 * explicit subcommand value takes precedence over an explicit root value. */
function entryOptions(command: Command) {
  const result = { ...program.opts() };
  for (const [key, value] of Object.entries(command.opts())) {
    if (command.getOptionValueSource(key) !== "default" || !(key in result)) {
      result[key] = value;
    }
  }
  return result;
}

function resolveOpts(opts: Record<string, unknown>) {
  return {
    model: opts.model as string | undefined,
    provider: opts.provider as string | undefined,
    preset: opts.preset as AgentPresetName | undefined,
    baseUrl: opts.baseUrl as string | undefined,
    apiKey: opts.apiKey as string | undefined,
    permissionMode: opts.permissionMode as string | undefined,
    output: opts.output as "text" | "json" | "jsonl" | "stream-json" | undefined,
    // commander's argParser already converted --max-turns to a number.
    maxTurns: opts.maxTurns as number | undefined,
    resume: opts.resume as string | undefined,
    effort: opts.effort as EffortLevel | undefined,
    outputLastMessage: opts.outputLastMessage as string | undefined,
    trustProject: opts.trustProject as boolean | undefined,
  };
}

// ─── Initialization ──────────────────────────────────────────────

// PreAction hook: shared setup before any command executes.
//
// Onboarding is no longer driven from here. REPL-style commands render the
// Ink-based OnboardingPrompt themselves when no API key is configured;
// headless commands (run) check for a key in their own action and
// error out if missing. This keeps the input stack unified on Ink and
// avoids the raw-mode/Ink stdin handoff we used to have to do.
program.hook("preAction", async (_thisCommand, actionCommand) => {
  // This diagnostic only reads connection metadata and CLI login. Shared setup
  // rotates logs and writes the settings schema, neither of which it needs.
  if (isLinkStatusCommand(actionCommand) || isSettingsRecoveryCommand(actionCommand)) return;
  // An explicit local terminal command needs no agent, credentials or session setup.
  if (actionCommand === panelCommand || actionCommand.parent === panelCommand) return;
  const opts = entryOptions(actionCommand);
  const { setup } = await import("../bootstrap/setup.js");
  await setup({
    cwd: process.cwd(),
    permissionMode: (opts.permissionMode ??
      "acceptEdits") as import("@cjhyy/code-shell-core").PermissionMode,
  });
});

// ─── Parse ────────────────────────────────────────────────────────

/** Print an error the way a CLI should — message + stack, no JSON noise. */
function reportFatal(err: unknown): never {
  process.stderr.write(terminalText(err instanceof Error ? (err.stack ?? err.message) : String(err)) + "\n");
  process.exit(1);
}

// Backstop for any promise that rejects outside the awaited parse chain
// (e.g. a fire-and-forget started by a command). Without this, Node prints a
// raw "UnhandledPromiseRejection" stack and the deliberate exit code is lost.
process.on("unhandledRejection", reportFatal);

// Every command, resident panels included, reads settings under the user's
// decisions about projects.
registerProjectSettingsTrust();

// Panel consoles do not run an agent. Keep provider clients, plugins, cost
// tracking and the task store out of their resident process. Global options
// and other command forms still use the full Commander registration.
async function installAgentRuntime() {
  const { getCurrentVersion } = await import("@cjhyy/code-shell-core/internal");
  program.version(getCurrentVersion());
  const { createRunsCommand } = await import("./commands/runs.js");
  const { createTrustCommand } = await import("./commands/trust.js");
  const { createPluginCommand } = await import("./commands/plugin.js");
  program.addCommand(createRunsCommand());
  program.addCommand(createTrustCommand());
  program.addCommand(createPluginCommand());
  const { costTracker, installCostTracking } = await import("@cjhyy/code-shell-core");
  // Print cost summary on exit
  process.on("exit", () => {
    const tokens = costTracker.getTotalTokens();
    if (tokens.total > 0 || (costTracker.getUsageSummary()?.requests ?? 0) > 0) {
      process.stderr.write("\n" + costTracker.formatSummary(CHALK_COLORIZER) + "\n");
    }
  });

  // Funnel every LLM call through the singleton cost tracker before any
  // command runs. Awaited so an early sub-agent can't fire before the hook
  // is installed.
  await installCostTracking();
  const { installDefaultLinkProviders } = await import("@cjhyy/code-shell-server/links");
  installDefaultLinkProviders();
}

// parseAsync (not parse) so commander awaits each async .action() handler and
// a rejection surfaces here instead of floating off as an unhandledRejection
// with a raw stack and a collapsed exit code.
try {
  if (!(await startPreferredPanel())) {
    if (process.argv[2] !== "panel") await installAgentRuntime();
    program.addCommand(panelCommand);
    program.addCommand(createLinkCommand());
    program.addCommand(createSettingsRecoveryCommand());

    // ─── Default: if no command, go to REPL or run ───────────────────
    // Register root options after subcommands and keep passThroughOptions enabled:
    // Commander otherwise lets root parsing/defaults interfere with subcommand
    // options that use the same names (for example `run --output`). The option
    // builders are safe here because registration order + pass-through preserve
    // the subcommand namespace while sharing one source of truth.

    addInteractiveOptions(
      addCommonOptions(program.argument("[task]", "Task to execute (or omit for REPL mode)")),
    )
      .passThroughOptions()
      .action(async (task: string | undefined, opts) => {
        const resolved = resolveOpts(opts);
        if (task) {
          await runCommand({ task, ...resolved });
        } else {
          await replCommand({ ...resolved, prefill: opts.prefill });
        }
      });

    await program.parseAsync();
  }
} catch (err) {
  reportFatal(err);
}

/**
 * Git workflow slash commands — /commit, /diff, /branch, /review, /pr-comments
 */

import { runCommandTurn } from "../run-command-turn.js";
import type { SlashCommand } from "../registry.js";
import {
  isGitRepo,
  getGitStatus,
  getGitDiff,
  getGitDiffStat,
  getGitLog,
  getUntrackedFiles,
  gitAdd,
  gitCommit,
  gitListBranches,
  gitCheckout,
  ghAvailable,
  ghPrComments,
  buildReviewPrompt,
  parseReviewArguments,
  collectReviewTarget,
} from "@cjhyy/code-shell-capability-coding/git";

export const gitCommands: SlashCommand[] = [
  {
    name: "/commit",
    group: "git",
    description: "Generate commit message and commit",
    usage: "/commit [-m message]",
    execute: async (arg, ctx) => {
      if (!isGitRepo(ctx.cwd)) {
        ctx.addStatus("Not a git repository.");
        return;
      }

      const status = getGitStatus(ctx.cwd);
      if (status.length === 0) {
        ctx.addStatus("No changes to commit.");
        return;
      }

      // If -m flag provided, commit directly
      if (arg.startsWith("-m ")) {
        const msg = arg
          .slice(3)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (!msg) {
          ctx.addStatus("Empty commit message.");
          return;
        }
        try {
          gitAdd(ctx.cwd);
          const result = gitCommit(ctx.cwd, msg);
          ctx.addStatus(result);
        } catch (err) {
          ctx.addStatus(`Commit failed: ${(err as Error).message}`);
        }
        return;
      }

      // Otherwise, send diff to model to generate commit message
      const guardToken = ctx.queryGuard.reserve();
      if (guardToken === null) {
        ctx.addStatus("Busy — wait for current turn to finish.");
        return;
      }
      const ac = new AbortController();
      ctx.queryGuard.tryStart(ac, guardToken);
      try {
        // Describe exactly what `git add .` + commit will record: everything
        // already staged (repo-wide) plus unstaged and untracked changes under cwd.
        const unstagedScope = { file: "." };
        const stat = [
          getGitDiffStat(ctx.cwd, { staged: true }),
          getGitDiffStat(ctx.cwd, unstagedScope),
        ]
          .filter(Boolean)
          .join("\n");
        const diff = [getGitDiff(ctx.cwd, { staged: true }), getGitDiff(ctx.cwd, unstagedScope)]
          .filter(Boolean)
          .join("\n");
        const untracked = getUntrackedFiles(ctx.cwd);
        const log = getGitLog(ctx.cwd, 5);
        const recentMessages = log.map((l) => l.message).join("\n");

        const prompt =
          `Generate a concise git commit message for the following changes.\n\n` +
          `## Recent commit messages (follow this style):\n${recentMessages}\n\n` +
          `## Diff stat:\n${stat}\n\n` +
          (untracked.length > 0 ? `## New files:\n${untracked.join("\n")}\n\n` : "") +
          `## Diff (first 3000 chars):\n${diff.slice(0, 3000)}\n\n` +
          `Respond with ONLY the commit message, nothing else. ` +
          `Use conventional commit format if the recent messages use it. ` +
          `Keep it under 72 characters for the first line.`;

        const result = await runCommandTurn(ctx, prompt, "/commit", {
          token: guardToken,
          controller: ac,
        });
        if (!result) return;
        // A failed or interrupted run may still carry text from an earlier
        // round; never turn that into a commit.
        if (result.reason !== "completed") {
          ctx.addStatus(`Commit message generation ${result.reason}; nothing was committed.`);
          return;
        }

        const commitMsg = result.text.trim().replace(/^["'`]+|["'`]+$/g, "");
        if (commitMsg) {
          gitAdd(ctx.cwd);
          const commitResult = gitCommit(ctx.cwd, commitMsg);
          ctx.addStatus(`${commitResult}`);
        }
      } catch (err) {
        ctx.addStatus(`Commit failed: ${(err as Error).message}`);
      } finally {
        ctx.queryGuard.end(guardToken);
      }
    },
  },

  {
    name: "/branch",
    group: "git",
    description: "List, create, or switch branches",
    usage: "/branch [name] [--create]",
    execute: (_arg, ctx) => {
      if (!isGitRepo(ctx.cwd)) {
        ctx.addStatus("Not a git repository.");
        return;
      }

      const arg = _arg.trim();
      if (!arg) {
        // List branches
        const branches = gitListBranches(ctx.cwd);
        const lines = branches.map((b) => `  ${b.current ? "* " : "  "}${b.name}`);
        ctx.addStatus("Branches:\n" + lines.join("\n"));
        return;
      }

      try {
        const create = /(^|\s)(?:--create|-c)(?=\s|$)/.test(arg);
        const name = arg.replace(/(^|\s)(?:--create|-c)(?=\s|$)/g, "$1").trim();
        gitCheckout(ctx.cwd, name, create);
        ctx.addStatus(`Switched to branch: ${name}${create ? " (created)" : ""}`);
      } catch (err) {
        ctx.addStatus(`Branch operation failed: ${(err as Error).message}`);
      }
    },
  },

  {
    name: "/review",
    group: "git",
    description: "Structured code review of the git diff (P0-P3 findings)",
    usage:
      "/review [file] [--json] [--dimensions=security,performance,...] [--all|--staged|--unstaged|--base=<ref>|--commit=<hash>]",
    execute: async (arg, ctx) => {
      if (!isGitRepo(ctx.cwd)) {
        ctx.addStatus("Not a git repository.");
        return;
      }

      let options: ReturnType<typeof parseReviewArguments>;
      try {
        options = parseReviewArguments(arg);
      } catch (err) {
        ctx.addStatus(`Review arguments: ${(err as Error).message}`);
        return;
      }

      const guardToken = ctx.queryGuard.reserve();
      if (guardToken === null) {
        ctx.addStatus("Busy — wait for current turn to finish.");
        return;
      }
      const ac = new AbortController();
      ctx.queryGuard.tryStart(ac, guardToken);
      try {
        const review = await collectReviewTarget(ctx.cwd, options.target);
        // Collection now yields to Git/filesystem I/O. Esc may have released
        // this query and allowed another turn to start while it was pending.
        if (ac.signal.aborted) return;

        if (!review.content) {
          ctx.addStatus(`No ${review.label} to review.`);
          return;
        }

        const prompt = buildReviewPrompt({
          content: review.content,
          dimensions: options.dimensions,
          incremental: true,
          json: options.json,
          label: review.label,
          // Collection already enforces a bounded complete scope. Never silently
          // cut off a later file or half a hunk at the prompt's legacy limit.
          maxChars: review.content.length,
        });

        await runCommandTurn(ctx, prompt, ["/review", arg.trim()].filter(Boolean).join(" "), {
          token: guardToken,
          controller: ac,
        });
      } catch (err) {
        ctx.addStatus(`Review failed: ${(err as Error).message}`);
      } finally {
        ctx.queryGuard.end(guardToken);
      }
    },
  },

  {
    name: "/pr-comments",
    group: "git",
    description: "Fetch PR comments via gh CLI",
    usage: "/pr-comments <PR-url|number>",
    execute: (_arg, ctx) => {
      if (!ghAvailable()) {
        ctx.addStatus("gh CLI is not installed. Install it from https://cli.github.com/");
        return;
      }
      if (!_arg) {
        ctx.addStatus("Usage: /pr-comments <PR-url|number>");
        return;
      }
      try {
        const comments = ghPrComments(ctx.cwd, _arg.trim());
        if (!comments) {
          ctx.addStatus("No comments found.");
        } else {
          ctx.addStatus(comments.slice(0, 5000));
        }
      } catch (err) {
        ctx.addStatus(`Failed to fetch PR comments: ${(err as Error).message}`);
      }
    },
  },

  {
    name: "/autofix-pr",
    group: "git",
    description: "Auto-fix based on PR review comments",
    usage: "/autofix-pr <PR-url|number>",
    execute: async (arg, ctx) => {
      if (!ghAvailable()) {
        ctx.addStatus("gh CLI is not installed.");
        return;
      }
      if (!arg) {
        ctx.addStatus("Usage: /autofix-pr <PR-url|number>");
        return;
      }

      const guardToken = ctx.queryGuard.reserve();
      if (guardToken === null) {
        ctx.addStatus("Busy — wait for current turn to finish.");
        return;
      }
      const ac = new AbortController();
      ctx.queryGuard.tryStart(ac, guardToken);
      try {
        const comments = ghPrComments(ctx.cwd, arg.trim());
        if (!comments) {
          ctx.addStatus("No review comments found.");
          return;
        }

        const prompt =
          `The following are review comments on a PR. ` +
          `Please read each comment, find the relevant code, and fix the issues mentioned.\n\n` +
          `## Review Comments:\n${comments.slice(0, 5000)}\n\n` +
          `Fix all the issues in the codebase. Use the Edit and Read tools.`;

        await runCommandTurn(ctx, prompt, `/autofix-pr ${arg.trim()}`, {
          token: guardToken,
          controller: ac,
        });
      } catch (err) {
        ctx.addStatus(`Autofix failed: ${(err as Error).message}`);
      } finally {
        ctx.queryGuard.end(guardToken);
      }
    },
  },
];

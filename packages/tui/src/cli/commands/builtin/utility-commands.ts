/**
 * Utility slash commands — /copy, /undo, /theme, /hooks, /update
 */

import type { SlashCommand } from "../registry.js";
import { execSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { ErrorCodes } from "@cjhyy/code-shell-core";

function terminalLabel(label: string): string {
  return stripVTControlCharacters(label).replace(/\p{Cc}/gu, " ");
}

export const utilityCommands: SlashCommand[] = [
  {
    name: "/copy",
    description: "Copy last assistant response to clipboard",
    execute: (_arg, ctx) => {
      // Find last assistant text in chat log
      const lastAssistant = [...ctx.chatLog]
        .reverse()
        .find((e: any) => e.type === "assistant_text") as any;

      if (!lastAssistant?.text) {
        ctx.addStatus("No assistant response to copy.");
        return;
      }

      try {
        const platform = process.platform;
        let cmd: string;
        if (platform === "darwin") {
          cmd = "pbcopy";
        } else if (platform === "win32") {
          cmd = "clip";
        } else {
          cmd = "xclip -selection clipboard";
        }
        execSync(cmd, { input: lastAssistant.text, timeout: 5000 });
        ctx.addStatus("Copied to clipboard.");
      } catch {
        ctx.addStatus("Failed to copy to clipboard. Command not available.");
      }
    },
  },

  {
    name: "/undo",
    description: "撤销文件修改:/undo 最近一轮对话的改动,/undo all 整会话(先预览,加 confirm 执行)",
    usage: "/undo [all] [confirm]",
    execute: async (arg, ctx) => {
      try {
        const { FileHistory, renderDiffPreview, sessionsRoot } =
          await import("@cjhyy/code-shell-core");
        const { join } = await import("node:path");
        const { readFileSync, existsSync } = await import("node:fs");

        if (!ctx.sessionId) {
          ctx.addStatus("No active session.");
          return;
        }

        const configResult = await ctx.client.query("config", ctx.sessionId);
        const config = configResult.data as any;
        // Same root the session engine writes file history under.
        const sessionDir = join(config.sessionStorageDir ?? sessionsRoot(), ctx.sessionId);
        const history = FileHistory.loadFromDir(sessionDir);

        // Parse "[all] [confirm]" in any order.
        const tokens = (arg ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
        const isAll = tokens.includes("all");
        const confirm = tokens.includes("confirm");

        const readFile = (p: string): string => (existsSync(p) ? readFileSync(p, "utf-8") : "");

        if (isAll) {
          // Whole session: each touched file → its state before the first AI
          // edit this session (earliest snapshot, or absent if it was created).
          const plan = history.getSessionUndoPlan();
          if (plan.filePaths.length === 0) {
            ctx.addStatus("没有可撤销的文件修改。");
            return;
          }
          if (!confirm) {
            const MAX_PREVIEW = 5;
            const snapshots = new Map(
              plan.snapshots.map((snapshot) => [snapshot.filePath, snapshot]),
            );
            const shown = plan.filePaths.slice(0, MAX_PREVIEW);
            const blocks = shown.map((filePath) => {
              const snapshot = snapshots.get(filePath);
              const backup =
                snapshot && existsSync(snapshot.backupPath)
                  ? readFileSync(snapshot.backupPath, "utf-8")
                  : "";
              const diff = renderDiffPreview(readFile(filePath), backup);
              return `\`${filePath}\`\n` + (diff ? "```diff\n" + diff + "\n```" : "_(无变化)_");
            });
            const more =
              plan.filePaths.length > MAX_PREVIEW
                ? `\n\n…以及另外 ${plan.filePaths.length - MAX_PREVIEW} 个文件。`
                : "";
            ctx.addMessage(
              `**/undo all 预览** — 将把 ${plan.filePaths.length} 个文件还原到本会话首次编辑前:\n\n` +
                blocks.join("\n\n") +
                more +
                `\n\n运行 \`/undo all confirm\` 执行。`,
            );
            return;
          }
          const results = history.restoreAllToEarliest();
          const failed = results.filter((r) => !r.ok);
          ctx.addStatus(
            failed.length === 0
              ? `已撤销全部 ${results.length} 个文件的本会话修改。`
              : `部分失败:${failed.length}/${results.length}(首个:${failed[0]!.filePath})`,
          );
          return;
        }

        // Turn-level: revert every file the MOST RECENT conversation turn (one
        // user message = one turn) changed, each back to its pre-turn state.
        // Edits from earlier turns stay intact. Files re-edited within the turn
        // still revert to the turn-start baseline (latestTurnUndoTargets picks
        // the earliest snapshot of the latest turn per file).
        const plan = history.getLatestTurnUndoPlan();
        if (!plan) {
          ctx.addStatus("没有可撤销的文件修改。");
          return;
        }
        if (!confirm) {
          const MAX_PREVIEW = 5;
          const snapshots = new Map(
            plan.snapshots.map((snapshot) => [snapshot.filePath, snapshot]),
          );
          const shown = plan.filePaths.slice(0, MAX_PREVIEW);
          const blocks = shown.map((filePath) => {
            const snapshot = snapshots.get(filePath);
            const backup =
              snapshot && existsSync(snapshot.backupPath)
                ? readFileSync(snapshot.backupPath, "utf-8")
                : "";
            const diff = renderDiffPreview(readFile(filePath), backup);
            return `\`${filePath}\`\n` + (diff ? "```diff\n" + diff + "\n```" : "_(无变化)_");
          });
          const more =
            plan.filePaths.length > MAX_PREVIEW
              ? `\n\n…以及另外 ${plan.filePaths.length - MAX_PREVIEW} 个文件。`
              : "";
          const fileWord =
            plan.filePaths.length > 1 ? `${plan.filePaths.length} 个文件` : "1 个文件";
          ctx.addMessage(
            `**/undo 预览** — 将把最近一轮对话改动的 ${fileWord}还原到该轮编辑前:\n\n` +
              (plan.changedPaths?.length
                ? "以下文件在本轮编辑之后又有改动，撤销也会还原这些改动。\n" +
                  plan.changedPaths.join("\n") +
                  "\n\n"
                : "") +
              blocks.join("\n\n") +
              more +
              `\n\n运行 \`/undo confirm\` 执行;\`/undo all\` 撤销整个会话。`,
          );
          return;
        }
        const results = history.undoLatestTurn(plan.snapshots);
        const failed = results.filter((r) => !r.ok);
        ctx.addStatus(
          failed.length === 0
            ? `已撤销最近一轮的 ${results.length} 个文件改动。`
            : `部分失败:${failed.length}/${results.length}(首个:${failed[0]!.filePath})`,
        );
      } catch (err) {
        ctx.addStatus(`Undo failed: ${(err as Error).message}`);
      }
    },
  },

  {
    name: "/hooks",
    description: "List registered hooks for the current session or workspace",
    usage: "/hooks [workspace]",
    execute: async (arg, ctx) => {
      const scope = arg.trim();
      if (scope && scope !== "workspace") {
        ctx.addStatus("Usage: /hooks [workspace]");
        return;
      }
      let sessionId = scope === "workspace" ? undefined : ctx.sessionId;
      try {
        const result = await ctx.client.query("hooks", sessionId).catch((error: unknown) => {
          if (
            !sessionId ||
            !(
              error instanceof Error &&
              "code" in error &&
              error.code === ErrorCodes.SessionNotFound
            )
          )
            throw error;
          // A fresh REPL already has a routing ID before its first persisted turn.
          sessionId = undefined;
          return ctx.client.query("hooks");
        });
        const rows = result.data as Array<{ event: string; handlers: string[] }>;
        const label = sessionId ? "Session" : "Workspace";
        const lines = rows
          .filter((row) => row.handlers.length > 0)
          .map(
            (row) => `  ${terminalLabel(row.event)}: ${row.handlers.map(terminalLabel).join(", ")}`,
          );
        ctx.addStatus(
          lines.length
            ? [
                `${label} hooks (${rows.reduce((total, row) => total + row.handlers.length, 0)}):`,
                ...lines,
              ].join("\n")
            : `${label} has no registered hooks.`,
        );
      } catch (error) {
        ctx.addStatus(
          `Cannot list hooks: ${terminalLabel(error instanceof Error ? error.message : String(error))}`,
        );
      }
    },
  },

  {
    name: "/fullscreen",
    description:
      "Toggle fullscreen UI mode (alt-screen + ScrollBox) vs flow mode (native terminal scrollback)",
    usage: "/fullscreen [on|off|toggle]",
    execute: (arg, ctx) => {
      if (ctx.fullscreen === undefined || !ctx.setFullscreen) {
        ctx.addStatus("Fullscreen toggle is not wired in this build.");
        return;
      }
      const a = (arg ?? "").trim().toLowerCase();
      let next: boolean;
      if (a === "on" || a === "1" || a === "true") next = true;
      else if (a === "off" || a === "0" || a === "false") next = false;
      else if (a === "" || a === "toggle") next = !ctx.fullscreen;
      else {
        ctx.addStatus(`/fullscreen: unknown arg "${arg}". Use on | off | toggle.`);
        return;
      }
      if (next === ctx.fullscreen) {
        ctx.addStatus(`Fullscreen is already ${next ? "on" : "off"}.`);
        return;
      }
      ctx.setFullscreen(next);
      // Don't addStatus the new mode — the React re-render is what users
      // see. A status line would just add noise to the scrollback.
    },
  },

  {
    name: "/update",
    description: "Check for and install updates",
    execute: async (_arg, ctx) => {
      try {
        const { getCurrentVersion, getUpdateAvailable, getAutoUpdateDisabledReason } =
          await import("@cjhyy/code-shell-core/internal");
        const current = getCurrentVersion();
        const info = getUpdateAvailable();
        const disabledReason = getAutoUpdateDisabledReason();

        if (!info) {
          const tail = disabledReason ? `\nAuto-update is off: ${disabledReason}` : "";
          ctx.addStatus(`code-shell v${current} is up to date.${tail}`);
          return;
        }

        const head = `Update available: ${current} → ${info.latestVersion}`;
        if (info.canAutoInstall) {
          ctx.addStatus(
            `${head}\nWill install on exit. (Or run now: npm install -g @cjhyy/code-shell@${info.latestVersion})`,
          );
        } else {
          ctx.addStatus(
            `${head}\nRun: sudo npm install -g @cjhyy/code-shell@${info.latestVersion}`,
          );
        }
      } catch (err) {
        ctx.addStatus(`Update check failed: ${(err as Error).message}`);
      }
    },
  },
];

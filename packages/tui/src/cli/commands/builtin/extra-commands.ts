/**
 * Extra slash commands — /login, /logout, /mcp (config & auth);
 * /skills, /log (read-only inspection); /models (interactive panel).
 */

import type { SlashCommand } from "../registry.js";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { codeShellHome, scanSkills } from "@cjhyy/code-shell-core";
import { keepDamagedFile, mutateJsonFile } from "@cjhyy/code-shell-core/internal";

const AUTH_KEYS = [
  "model",
  "models",
  "providers",
  "arena",
  "activeKey",
  "credentials",
  "modelConnections",
  "defaults",
] as const;

/** `edit` changes the saved settings in place; an undefined result leaves the file alone. */
function editSettingsFile<R>(
  settingsFile: string,
  edit: (settings: Record<string, any>) => R | undefined,
): R | undefined {
  return mutateJsonFile<Record<string, any>, R>(settingsFile, {
    parse: (raw) => {
      if (raw === undefined) return {};
      try {
        const settings: unknown = JSON.parse(raw);
        if (settings && typeof settings === "object" && !Array.isArray(settings)) return settings;
      } catch {
        // Reported without the parser's message, which can quote a credential.
      }
      throw keepDamagedFile(settingsFile, "it does not contain a JSON object");
    },
    serialize: (settings) => JSON.stringify(settings, null, 2),
    mutation: (settings) => {
      const result = edit(settings);
      return result === undefined ? {} : { value: settings, result };
    },
    mode: 0o600,
  });
}

export function clearAuthSettingsFile(settingsFile: string): string[] {
  if (!lstatSync(settingsFile, { throwIfNoEntry: false })) return [];

  const cleared = editSettingsFile(settingsFile, (settings) => {
    const present = AUTH_KEYS.filter((k) => settings[k] !== undefined);
    for (const k of present) delete settings[k];
    return present.length > 0 ? present : undefined;
  });
  return cleared ?? [];
}

/** False only when the file was read and holds nothing to clear. */
function mayHoldLogin(settingsFile: string): boolean {
  try {
    const settings: Record<string, unknown> = JSON.parse(readFileSync(settingsFile, "utf8"));
    return AUTH_KEYS.some((key) => settings[key] !== undefined);
  } catch {
    return true;
  }
}

/**
 * Unified store: the active text model is settings.defaults.text (a connection
 * id). Route the key into that connection's credential — settings.model.apiKey
 * is dead (nothing reads it anymore). Returns that id, or undefined without one.
 */
function saveActiveConnectionKey(settingsFile: string, key: string): string | undefined {
  return editSettingsFile(settingsFile, (settings) => {
    const activeConnId = settings.defaults?.text;
    if (!activeConnId || typeof activeConnId !== "string") return undefined;
    const connections: any[] = Array.isArray(settings.modelConnections)
      ? settings.modelConnections
      : [];
    const conn = connections.find((c) => c?.id === activeConnId);
    const credentials: any[] = Array.isArray(settings.credentials) ? settings.credentials : [];
    const cred = conn?.credentialId
      ? credentials.find((c) => c?.id === conn.credentialId)
      : undefined;
    if (!cred) return undefined;
    cred.apiKey = key;
    return activeConnId;
  });
}

export function loginConfigureParams(
  sessionId: string | undefined,
  model: string,
): { sessionId?: string; reloadModels: true; model: string } {
  return sessionId ? { sessionId, reloadModels: true, model } : { reloadModels: true, model };
}

export const extraCommands: SlashCommand[] = [
  {
    name: "/login",
    group: "config",
    description: "Reconfigure API key and provider interactively",
    usage: "/login [api-key]",
    execute: async (arg, ctx) => {
      const key = arg.trim();
      if (key) {
        let activeConnId: string | undefined;
        try {
          activeConnId = saveActiveConnectionKey(join(codeShellHome(), "settings.json"), key);
        } catch (err) {
          ctx.addStatus(`Failed: ${(err as Error).message}`);
          return;
        }
        if (!activeConnId) {
          ctx.addStatus(
            "No active model connection to attach the key to. " +
              "Add a connection first via /login (onboarding) or the desktop Connections page, then re-run /login <key>.",
          );
          return;
        }

        // Hot-reload the model pool so the new key takes effect without a
        // restart — matches the onboarding flow's behavior.
        try {
          await ctx.client.configure(loginConfigureParams(ctx.sessionId, activeConnId));
          ctx.addStatus("✓ API key saved and applied.");
        } catch (err) {
          ctx.addStatus(
            `✓ API key saved. Hot-reload failed, please restart code-shell: ${(err as Error).message}`,
          );
        }
        return;
      }
      if (ctx.startOnboarding) {
        ctx.startOnboarding();
      } else {
        ctx.addStatus("Onboarding wizard only available in REPL mode. Restart code-shell.");
      }
    },
  },

  {
    name: "/logout",
    group: "config",
    description: "Remove saved API key and configuration",
    execute: async (_arg, ctx) => {
      try {
        const files = [
          join(codeShellHome(), "settings.json"),
          join(process.cwd(), ".code-shell", "settings.json"),
          join(process.cwd(), ".code-shell", "settings.local.json"),
        ];
        // A file that cannot be changed must not hide what happened to the others.
        const failures: string[] = [];
        const cleared = files.flatMap((file) => {
          try {
            return clearAuthSettingsFile(file).map(
              (key) => `${file.replace(`${homedir()}/`, "~/")}:${key}`,
            );
          } catch (err) {
            // Such as a read-only project that never held a login.
            if (mayHoldLogin(file)) failures.push((err as Error).message);
            return [];
          }
        });
        if (cleared.length === 0 && failures.length > 0) throw new Error(failures.join("\n"));

        // Detect provider env vars that would silently override a "logged out"
        // state on next startup, so the user knows /logout alone isn't enough.
        const ENV_KEYS = [
          "ANTHROPIC_API_KEY",
          "OPENAI_API_KEY",
          "OPENROUTER_API_KEY",
          "DEEPSEEK_API_KEY",
        ];
        const activeEnv = ENV_KEYS.filter((k) => process.env[k]);

        if (cleared.length === 0) {
          const envNote = activeEnv.length
            ? `\nNote: env var(s) still set: ${activeEnv.join(", ")} — unset to fully log out.`
            : "";
          ctx.addStatus(`No saved API key.${envNote}`);
          return;
        }

        try {
          await ctx.client.configure({ sessionId: ctx.sessionId, clearModels: true });
        } catch {
          // Best effort: saved credentials are already removed; a restart will also clear memory.
        }
        const envNote = activeEnv.length
          ? `\n⚠ Env var(s) still set: ${activeEnv.join(", ")} — unset to fully log out.`
          : "";
        const failureNote = failures.length ? `\n⚠ Not cleared:\n${failures.join("\n")}` : "";
        ctx.addStatus(
          `✓ Cleared saved auth/model config:\n${cleared.map((x) => `  ${x}`).join("\n")}\nRestart to re-enter onboarding.${failureNote}${envNote}`,
        );
      } catch (err) {
        ctx.addStatus(`Failed: ${(err as Error).message}`);
      }
    },
  },

  {
    name: "/mcp",
    group: "config",
    description: "Show MCP server connection status",
    usage: "/mcp [list|status]",
    execute: async (_arg, ctx) => {
      const configResult = await ctx.client.query("config", ctx.sessionId);
      const config = configResult.data as any;
      const servers = config.mcpServers ?? {};
      const names = Object.keys(servers);

      if (names.length === 0) {
        ctx.addStatus(
          "No MCP servers configured.\n" +
            "Add to .code-shell/settings.json:\n" +
            '  "mcpServers": { "name": { "command": "...", "args": [...] } }',
        );
        return;
      }

      const lines = names.map((name) => {
        const s = servers[name];
        const transport = s.transport ?? "stdio";
        const cmd = s.command ?? s.url ?? "?";
        return `  ${name} [${transport}] — ${cmd}`;
      });
      ctx.addStatus(`MCP Servers (${names.length}):\n${lines.join("\n")}`);
    },
  },

  {
    name: "/models",
    group: "config",
    description: "Open the model management panel (list, switch, sync)",
    execute: (_arg, ctx) => {
      if (ctx.openModelManager) {
        ctx.openModelManager();
      } else {
        ctx.addStatus("Model manager only available in REPL mode. Use /model <key> to switch.");
      }
    },
  },

  {
    name: "/skills",
    group: "config",
    description: "List skills available to the model",
    execute: (_arg, ctx) => {
      try {
        const skills = scanSkills(ctx.cwd);
        if (skills.length === 0) {
          ctx.addStatus(
            "No skills found.\n" +
              "Create skills in:\n" +
              "  .code-shell/skills/<name>/SKILL.md   (project)\n" +
              "  ~/.code-shell/skills/<name>/SKILL.md  (user)",
          );
          return;
        }
        const project = skills.filter((s) => s.source === "project");
        const user = skills.filter((s) => s.source === "user");
        const groups: string[] = [];
        if (project.length > 0) {
          const lines = project.map((s) => `  ${s.name} — ${s.description || "(no description)"}`);
          groups.push(`Project skills (${project.length}):\n${lines.join("\n")}`);
        }
        if (user.length > 0) {
          const lines = user.map((s) => `  ${s.name} — ${s.description || "(no description)"}`);
          groups.push(`User skills (${user.length}):\n${lines.join("\n")}`);
        }
        const plugin = skills.filter((s) => s.source === "plugin");
        if (plugin.length > 0) {
          const lines = plugin.map((s) => `  ${s.name} — ${s.description || "(no description)"}`);
          groups.push(`Plugin skills (${plugin.length}):\n${lines.join("\n")}`);
        }
        const panel = skills.filter((s) => s.source === "panel-app");
        if (panel.length > 0) {
          const lines = panel.map((s) => `  ${s.name} — ${s.description || "(no description)"}`);
          groups.push(`Panel App skills (${panel.length}):\n${lines.join("\n")}`);
        }
        ctx.addStatus(groups.join("\n\n"));
      } catch (err) {
        ctx.addStatus(`Failed to scan skills: ${(err as Error).message}`);
      }
    },
  },

  {
    name: "/plugin",
    group: "config",
    description: "Manage plugin marketplaces and installed plugins",
    usage:
      "/plugin marketplace add|remove|list ... | /plugin install|uninstall <p>@<mkt> | /plugin list | /plugin approve|revoke <plugin> | /plugin native list|review ... | /plugin hooks list|diff|approve|revoke ... | /plugin mcp list|approve|revoke|enable|disable|tools|allow|deny|tools-reset ...",
    execute: async (arg, ctx) => {
      try {
        const { pluginTrustDecisionSucceeded, runPluginCommand } =
          await import("./plugin-handler.js");
        const out = await runPluginCommand(arg ?? "", ctx.cwd);
        if (pluginTrustDecisionSucceeded(arg ?? "", out)) {
          try {
            await ctx.client.configure({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              reloadSettings: true,
            });
            ctx.addStatus(
              `${out}\nRuntime settings reloaded; hook/MCP changes apply at the next turn boundary.`,
            );
            return;
          } catch (reloadError) {
            ctx.addStatus(
              `${out}\nPlugin trust decision was saved, but the current runtime could not reload: ${
                reloadError instanceof Error ? reloadError.message : String(reloadError)
              }. It will apply to a new session.`,
            );
            return;
          }
        }
        ctx.addStatus(out);
      } catch (err) {
        ctx.addStatus(`/plugin failed: ${(err as Error).message}`);
      }
    },
  },

  {
    name: "/log",
    aliases: ["/logs"],
    group: "config",
    description: "Show recent log entries; filter by sid / turn / cat",
    usage: "/log [n] | /log sid <id> [n] | /log turn <id> [n] | /log cat <name> [n]",
    execute: (arg, ctx) => {
      const logDir = join(homedir(), ".code-shell", "logs");
      const dateStr = new Date().toISOString().slice(0, 10);
      const logFile = join(logDir, `${dateStr}.log`);

      if (!existsSync(logFile)) {
        ctx.addStatus(`No logs found for today (${dateStr}).`);
        return;
      }

      // Parse: "[mode value] [n]". Modes: sid|turn|cat. Defaults: tail mode + 20.
      const parts = arg.trim().split(/\s+/).filter(Boolean);
      let mode: "tail" | "sid" | "turn" | "cat" = "tail";
      let value: string | null = null;
      let countArg: string | undefined;
      if (parts[0] === "sid" || parts[0] === "turn" || parts[0] === "cat") {
        mode = parts[0];
        value = parts[1] ?? null;
        countArg = parts[2];
        if (!value) {
          ctx.addStatus(`Usage: /log ${mode} <value> [n]`);
          return;
        }
      } else {
        countArg = parts[0];
      }
      // Filtered queries can scan up to 2000 entries; tail caps at 200 to
      // keep the chat output readable.
      const cap = mode === "tail" ? 200 : 2000;
      const count = Math.max(1, Math.min(parseInt(countArg ?? "") || 20, cap));

      try {
        const content = readFileSync(logFile, "utf-8");
        const lines = content
          .trim()
          .split("\n")
          .filter((l) => l.trim());

        // Filter by mode. We parse JSON once and reuse it for the formatter
        // so we don't pay JSON.parse twice per matched line.
        type Entry = {
          t?: string;
          l?: string;
          msg?: string;
          cat?: string;
          sid?: string;
          turn?: number;
          turnId?: string;
          d?: {
            latencyMs?: number;
            duration_ms?: number;
            usage?: { totalTokens?: number };
            tool?: string;
            stopReason?: string;
            decision?: string;
            approved?: boolean;
            ttft_ms?: number;
            error?: string;
          };
        };
        const matched: Array<{ raw: string; e: Entry | null }> = [];
        for (const line of lines) {
          let e: Entry | null = null;
          try {
            e = JSON.parse(line) as Entry;
          } catch {
            // Non-JSON line — only keep it for unfiltered tail mode.
            if (mode === "tail") matched.push({ raw: line, e: null });
            continue;
          }
          if (mode === "sid" && e.sid !== value) continue;
          if (mode === "turn" && e.turnId !== value) continue;
          if (mode === "cat" && e.cat !== value) continue;
          matched.push({ raw: line, e });
        }

        const recent = matched.slice(-count);
        const formatted = recent.map(({ raw, e }) => {
          if (!e) return `  ${raw.slice(0, 120)}`;
          const time = e.t?.split("T")[1]?.slice(0, 12) ?? "";
          const level = (e.l ?? "").toUpperCase().padEnd(5);
          const msg = e.msg ?? "";
          let head = `  ${time} ${level}`;
          // Always surface turn ID inline for filtered views so the user
          // sees boundaries between turns at a glance.
          if (mode !== "turn" && e.turnId) head += ` [t#${e.turn}/${e.turnId}]`;
          if (mode === "tail" && e.cat) head += ` ${e.cat}`;
          let detail = "";
          const d = e.d;
          if (d) {
            if (d.duration_ms !== undefined) detail += ` ${d.duration_ms}ms`;
            else if (d.latencyMs !== undefined) detail += ` ${d.latencyMs}ms`;
            if (d.ttft_ms !== undefined) detail += ` ttft=${d.ttft_ms}ms`;
            if (d.usage?.totalTokens) detail += ` ${d.usage.totalTokens}tok`;
            if (d.tool) detail += ` tool=${d.tool}`;
            if (d.decision) detail += ` decision=${d.decision}`;
            if (d.approved !== undefined) detail += ` approved=${d.approved}`;
            if (d.stopReason) detail += ` [${d.stopReason}]`;
            if (d.error) detail += ` err=${d.error.slice(0, 80)}`;
          }
          return `${head} ${msg}${detail}`;
        });

        const header =
          mode === "tail"
            ? `Recent logs (${recent.length}/${lines.length})`
            : `Logs filtered by ${mode}=${value} (${recent.length}/${matched.length}, scanned ${lines.length})`;
        ctx.addStatus(`${header}:\n${formatted.join("\n")}`);
      } catch (err) {
        ctx.addStatus(`Error reading logs: ${(err as Error).message}`);
      }
    },
  },
];

/**
 * Plugin content inventory (插件详情页) — enumerate everything one installed
 * plugin contributes: skills, commands, agents, hooks, MCP servers. The
 * plugins list only showed "N skills", so users couldn't see what a plugin
 * actually installs (feedback#15). Read-only; reuses the same parsers the
 * loaders use so the inventory can't drift from what actually loads.
 */

import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { readBoundedRegularFile } from "../utils/bounded-file.js";
import { MAX_SKILL_MARKDOWN_BYTES, parseFrontmatter } from "../utils/frontmatter.js";
import { listPluginHooks, type PluginHookEntry } from "./loadPluginHooks.js";
import { reviewPluginHooks, type PluginHookReview } from "./pluginHookApproval.js";
import { readPluginMcp } from "./installer/loadPluginMcp.js";
import type { PluginAutomationTemplate } from "./installer/types.js";
import { pluginAutomationTemplateRevision, readCatalogPluginManifest } from "./pluginCatalog.js";

export type PluginAutomationTemplateDescriptor = PluginAutomationTemplate & {
  revision: string;
};

import type { PluginHookDiagnostic, PluginHookDiagnostics } from "./pluginHookIntegrity.js";

export interface PluginContentInventory extends PluginHookDiagnostics {
  /** skills/<name>/SKILL.md — name + frontmatter description when present. */
  skills: { name: string; description?: string }[];
  /** commands/<name>.md */
  commands: string[];
  /** agents/<name>.md */
  agents: string[];
  /** hooks/hooks.json entries (event + command), owner-filtered. */
  hooks: PluginHookEntry[];
  /** Current hook definition compared with the last explicitly approved snapshot. */
  hookReview?: PluginHookReview;
  /** MCP server names as merged (keyed `<plugin>:<server>` — bare name here). */
  mcpServers: string[];
  /** Reusable scheduled-task templates; never instantiated automatically. */
  automationTemplates: PluginAutomationTemplateDescriptor[];
}

function resolveContainedPath(root: string, candidate: string): string | null {
  try {
    const realRoot = realpathSync(root);
    const realCandidate = realpathSync(candidate);
    const rel = relative(realRoot, realCandidate);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function listMdNames(installPath: string, dirName: string): string[] {
  const dir = resolveContainedPath(installPath, join(installPath, dirName));
  if (!dir) return [];
  try {
    return readdirSync(dir)
      .filter((file) => {
        if (!file.endsWith(".md")) return false;
        const target = resolveContainedPath(dir, join(dir, file));
        if (!target) return false;
        try {
          return statSync(target).isFile();
        } catch {
          return false;
        }
      })
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
  } catch {
    return [];
  }
}

function listSkills(installPath: string): { name: string; description?: string }[] {
  const dir = resolveContainedPath(installPath, join(installPath, "skills"));
  if (!dir) return [];
  const out: { name: string; description?: string }[] = [];
  try {
    for (const entry of readdirSync(dir).sort()) {
      try {
        const skillDir = resolveContainedPath(dir, join(dir, entry));
        if (!skillDir || !statSync(skillDir).isDirectory()) continue;
        const skillMd = resolveContainedPath(skillDir, join(skillDir, "SKILL.md"));
        if (!skillMd || !statSync(skillMd).isFile()) continue;
        const raw = readBoundedRegularFile(skillMd, MAX_SKILL_MARKDOWN_BYTES).toString("utf-8");
        const { frontmatter } = parseFrontmatter(raw);
        const desc =
          typeof frontmatter.description === "string" ? frontmatter.description : undefined;
        out.push({ name: entry, description: desc });
      } catch {
        // unreadable skill dir — skip, same as the loader would
      }
    }
  } catch {
    return [];
  }
  return out;
}

/**
 * Inventory one plugin's contributions. `pluginName` is the bare name (no
 * @marketplace); `installPath` its install dir. Hooks/MCP go through the same
 * scanners the runtime loaders use (filtered to this plugin) so naming —
 * e.g. MCP's `<plugin>:<server>` record keys — matches what users see live.
 */
export function describePluginContent(
  pluginName: string,
  installPath: string,
  installKey?: string,
): PluginContentInventory {
  const mcpPrefix = `${pluginName}:`;
  const mcpServers = (() => {
    try {
      return Object.keys(readPluginMcp(installPath, pluginName))
        .filter((k) => k.startsWith(mcpPrefix))
        .map((k) => k.slice(mcpPrefix.length))
        .sort();
    } catch {
      return [];
    }
  })();
  const hookDiagnostics: PluginHookDiagnostic[] = [];
  const hooks: PluginHookEntry[] = (() => {
    try {
      return listPluginHooks([], (key, items, name) => {
        if (installKey !== undefined ? key === installKey : name === pluginName)
          hookDiagnostics.push(...items);
      }).filter(
        (h) => h.plugin === pluginName && (installKey === undefined || h.installKey === installKey),
      );
    } catch {
      return [];
    }
  })();
  const hookReview = (() => {
    if (!installKey) return undefined;
    try {
      return reviewPluginHooks(installKey)[0];
    } catch {
      return undefined;
    }
  })();
  const manifest = readCatalogPluginManifest(installPath);
  return {
    skills: listSkills(installPath),
    commands: listMdNames(installPath, "commands"),
    agents: listMdNames(installPath, "agents"),
    hooks,
    ...(hookDiagnostics.length ? { hookDiagnostics } : {}),
    ...(hookReview ? { hookReview } : {}),
    mcpServers,
    automationTemplates: (manifest?.automations?.templates ?? []).map((template) => ({
      ...template,
      revision: pluginAutomationTemplateRevision(installKey ?? pluginName, template),
    })),
  };
}

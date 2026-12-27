/**
 * Capability-control forwarders for the 扩展能力 settings page.
 *
 * The desktop main process imports core's host surface directly (same rationale as
 * skills-service): the agent worker isn't running between turns, and this is
 * "what's configured on disk" data. We build a fresh CapabilityService per
 * call — it holds no mutable state, so there's nothing to cache.
 *
 * Scope "full" is used so list() reflects the user-level toggles that
 * setEnabled writes (SettingsManager.saveUserSetting always targets
 * ~/.code-shell/settings.json; "project" scope wouldn't read that layer back).
 *
 * Note: the registry built here is NOT MCP-connected, so MCP toolCount reads
 * as 0. That's acceptable for the settings UI — a server's enabled/disabled
 * state is driven entirely by the mcpServers config, not by live tool counts.
 */

import {
  SettingsManager,
  ToolRegistry,
  scanSkills,
  invalidateSkillCache,
  readInstalledPlugins,
  compileComposition,
  compositionToolCatalog,
  resolvePresetFromComposition,
  loadAgentDefinitionsForCwd,
  type CapabilityDescriptor,
} from "@cjhyy/code-shell-core";
import { CapabilityService, effectiveProjectOverrides, presetToolNames } from "@cjhyy/code-shell-core/internal";
import { createCodingModule } from "@cjhyy/code-shell-capability-coding/capability";
import { createPetModule } from "@cjhyy/code-shell-pet/capability";

// These shipped modules contribute the worker's built-in tools and presets.
const composition = compileComposition({ modules: [createCodingModule(), createPetModule()] });
const toolCatalog = compositionToolCatalog(composition);

function resolveNames(options?: {
  preset?: string;
  host?: string;
  enabledBuiltinTools?: string[];
  disabledBuiltinTools?: string[];
}): string[] {
  return presetToolNames({
    composition,
    toolCatalog,
    preset: resolvePresetFromComposition(composition, options?.preset),
    host: options?.host,
    enabledBuiltinTools: options?.enabledBuiltinTools ?? [],
    disabledBuiltinTools: options?.disabledBuiltinTools ?? [],
  });
}

function makeService(cwd: string, readOnly = false): CapabilityService {
  const settings = new SettingsManager(cwd, "full");
  if (readOnly) settings.load(undefined, { persistMigrations: false });
  const { agent, profile } = settings.get();
  const options = { preset: agent.preset ?? profile?.preset, host: "desktop" };
  const overrides = effectiveProjectOverrides(settings, cwd)?.builtin;
  // Keep preset defaults visible when disabled and include installed opt-ins.
  // A setting for an absent plugin can persist after its catalog disappears.
  const membership = new Set([
    ...resolveNames(options),
    ...resolveNames({
      ...options,
      enabledBuiltinTools: [...agent.enabledBuiltinTools, ...Object.keys(overrides ?? {})],
    }),
  ]);
  const registry = new ToolRegistry({
    builtinTools: toolCatalog
      .map((tool) => tool.definition.name)
      .filter((name) => membership.has(name)),
    toolCatalog,
  });
  return new CapabilityService({
    registry,
    settings,
    // Only the Settings switch reads the saved choice. Tool availability uses settings.
    storedSettings: new SettingsManager(cwd, "full", true),
    cwd,
    scanSkills,
    // Full agent role set (user + project), UNFILTERED by disabledAgents so the
    // capability list shows disabled roles too. loadAgentDefinitionsForCwd
    // tolerates an empty cwd (skips the project dir → user roles only).
    scanAgents: (c: string) => loadAgentDefinitionsForCwd(c, [], []).list(),
    readInstalledPlugins,
    resolveBuiltinToolNames: resolveNames,
    builtinToolHost: "desktop",
  });
}

export function listCapabilities(cwd: string): CapabilityDescriptor[] {
  // A non-empty cwd → project view (descriptors carry the tri-state overlay
  // via globalEnabled/projectOverride/effectiveSource). Empty cwd → user view.
  // Let IPC reject on a read failure so Settings can show the error instead of
  // presenting a broken inventory as an empty, successfully loaded list.
  return makeService(cwd).list(cwd || undefined);
}

/** Unfolded switch baseline and inventory for a reviewed Profile configuration plan. */
export function profileSwitchCapabilitySnapshot(cwd: string) {
  const capabilities = makeService(cwd, true).list();
  return {
    capabilities: capabilities.map(({ kind, name, enabled }) => ({ kind, name, enabled })),
    installed: {
      skills: [...new Set(scanSkills(cwd).map((skill) => skill.name))].sort(),
      plugins: capabilities
        .filter((item) => item.kind === "plugin")
        .map((item) => item.name)
        .sort(),
      mcp: capabilities
        .filter((item) => item.kind === "mcp")
        .map((item) => item.name)
        .sort(),
      agents: capabilities
        .filter((item) => item.kind === "agent")
        .map((item) => item.name)
        .sort(),
    },
  };
}

export function setCapabilityEnabled(
  cwd: string,
  id: string,
  on: boolean,
  opts?: { scope?: "user" | "project"; beforeCommit?: () => void },
): void {
  invalidateSkillCache();
  makeService(cwd, true).setEnabled(id, on, {
    scope: opts?.scope ?? "user",
    beforeCommit: opts?.beforeCommit,
    cwd,
  });
}

export function setCapabilityOverride(
  cwd: string,
  id: string,
  state: "inherit" | "on" | "off",
  beforeCommit?: () => void,
): void {
  invalidateSkillCache();
  makeService(cwd, true).setOverride(id, state, { scope: "project", cwd, beforeCommit });
}

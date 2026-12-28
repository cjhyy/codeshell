/**
 * CapabilityService — the single control-layer entry point.
 *
 *  - list(): composes the four projections into one CapabilityDescriptor[].
 *  - setEnabled(id, on): reads the target descriptor's inlined `control` and
 *    routes the write to the right settings key. It never branches on `kind`.
 *
 * Dependencies are injected (not imported) so the service is unit-testable
 * without touching disk: the engine / desktop wiring supplies the real
 * ToolRegistry, SettingsManager, and loaders.
 */

import type { ToolRegistry } from "../tool-system/registry.js";
import { setDottedSetting, type SettingsManager } from "../settings/manager.js";
import type { SkillDefinition } from "../skills/scanner.js";
import type { AgentDefinition } from "../agent/agent-definition.js";
import type { InstalledPluginsV2 } from "../plugins/types.js";
import type { CapabilityDescriptor, WriteScope, CapabilityOverrideState } from "./types.js";
import { CapabilityNotFoundError } from "./types.js";
import {
  projectBuiltin,
  projectMcp,
  projectSkills,
  projectPlugins,
  projectAgents,
} from "./project.js";
import {
  applyOverride,
  bucketForKind,
  effectiveProjectOverrides,
  overrideTokenForId,
  overrideFor,
} from "./overlay.js";
import type { CapabilityOverrides } from "../settings/schema.js";

export interface CapabilityServiceDeps {
  registry: Pick<ToolRegistry, "listToolsDetailed">;
  settings: Pick<SettingsManager, "get" | "mutateSettingsForScope" | "getForScope">;
  /** Reads the project's settings as they are stored, also while they are not applied. */
  storedSettings?: Pick<SettingsManager, "getForScope">;
  cwd: string;
  scanSkills: (
    cwd: string,
    opts?: { disabledSkills?: string[]; disabledPlugins?: string[] },
  ) => SkillDefinition[];
  /** Full agent role set for `cwd` (user + project), loaded WITHOUT the
   *  disabled filter so disabled roles still list and can be re-enabled. */
  scanAgents: (cwd: string) => AgentDefinition[];
  readInstalledPlugins: () => InstalledPluginsV2;
  resolveBuiltinToolNames: (o?: {
    preset?: string;
    host?: "desktop";
    enabledBuiltinTools?: string[];
    disabledBuiltinTools?: string[];
  }) => string[];
  builtinToolHost?: "desktop";
}

export class CapabilityService {
  constructor(private readonly deps: CapabilityServiceDeps) {}

  /**
   * List capability descriptors. With no `cwd` this is the user/global view
   * (enabled === global baseline). With a `cwd` it's that project's view:
   * each descriptor gains globalEnabled / projectOverride / effectiveSource
   * and `enabled` reflects the tri-state overlay (spec §6.1).
   */
  list(cwd?: string): CapabilityDescriptor[] {
    const s = this.deps.settings.get() as Record<string, any>;
    const agent = (s.agent ?? {}) as Record<string, any>;
    const tools = this.deps.registry.listToolsDetailed();
    const preset: string | undefined = agent.preset ?? s.profile?.preset;
    const host = this.deps.builtinToolHost;

    const base: CapabilityDescriptor[] = [
      ...projectBuiltin({
        tools: tools.filter((t) => t.source === "builtin"),
        presetDefaults: this.deps.resolveBuiltinToolNames({ preset, host }),
        effective: this.deps.resolveBuiltinToolNames({
          preset,
          host,
          enabledBuiltinTools: agent.enabledBuiltinTools ?? [],
          disabledBuiltinTools: agent.disabledBuiltinTools ?? [],
        }),
      }),
      ...projectMcp({
        mcpServers: s.mcpServers ?? {},
        mcpTools: tools.filter((t) => t.source === "mcp"),
      }),
      ...projectSkills({
        skills: this.deps.scanSkills(this.deps.cwd, {}),
        disabledSkills: s.disabledSkills ?? [],
      }),
      ...projectPlugins({
        installed: this.deps.readInstalledPlugins().plugins,
        disabledPlugins: s.disabledPlugins ?? [],
      }),
      ...projectAgents({
        agents: this.deps.scanAgents(this.deps.cwd),
        disabledAgents: s.disabledAgents ?? [],
      }),
    ];

    const stored = this.deps.storedSettings ?? this.deps.settings;
    const userOverrides: CapabilityOverrides | undefined = cwd
      ? (stored.getForScope("project", cwd).capabilityOverrides as CapabilityOverrides)
      : undefined;
    const foldedOverrides = cwd ? effectiveProjectOverrides(this.deps.settings, cwd) : undefined;

    return base.map((d) => {
      const globalEnabled = d.enabled;
      const token = overrideTokenForId(d.id);
      const ov = cwd ? overrideFor(foldedOverrides, d.kind, token) : undefined;
      const userOverride = cwd ? overrideFor(userOverrides, d.kind, token) : undefined;
      const enabled = applyOverride(globalEnabled, ov);
      return {
        ...d,
        enabled,
        globalEnabled,
        projectOverride: userOverride,
        effectiveSource: ov ? "project" : cwd ? "default" : "user",
      } as CapabilityDescriptor;
    });
  }

  /**
   * Toggle a capability. Default scope is "user" (back-compat: old callers
   * pass no opts → global write, unchanged). scope:"project" maps on/off to a
   * tri-state override and writes capabilityOverrides (requires cwd).
   */
  setEnabled(
    id: string,
    on: boolean,
    opts?: { scope?: WriteScope; cwd?: string; beforeCommit?: () => void },
  ): void {
    if (opts?.scope === "project") {
      this.setOverride(id, on ? "on" : "off", {
        scope: "project",
        cwd: opts.cwd ?? this.deps.cwd,
        beforeCommit: opts.beforeCommit,
      });
      return;
    }
    this.writeUserScope(id, on, opts?.beforeCommit);
  }

  /**
   * Write a project tri-state override. "inherit" deletes the key (we never
   * persist the literal). All capability kinds — including builtin, which
   * writes to capabilityOverrides.builtin.<token> — now support project
   * overrides; only a kind with no bucket (bucketForKind returns undefined)
   * is rejected.
   */
  setOverride(
    id: string,
    state: CapabilityOverrideState,
    opts: { scope: "project"; cwd: string; beforeCommit?: () => void },
  ): void {
    const descriptor = this.list().find((c) => c.id === id);
    if (!descriptor) throw new CapabilityNotFoundError(id);
    const bucket = bucketForKind(descriptor.kind);
    if (!bucket) throw new Error(`Capability kind '${descriptor.kind}' has no project override`);
    if (!opts.cwd) throw new Error("project override requires cwd");
    const token = overrideTokenForId(id);
    this.deps.settings.mutateSettingsForScope("project", opts.cwd, (current) => {
      const rawOverrides = current.capabilityOverrides;
      if (
        rawOverrides != null &&
        (typeof rawOverrides !== "object" || Array.isArray(rawOverrides))
      ) {
        throw new Error("capabilityOverrides must be an object");
      }
      const overrides = (rawOverrides ?? {}) as Record<string, unknown>;
      const rawBucket = overrides[bucket];
      if (rawBucket != null && (typeof rawBucket !== "object" || Array.isArray(rawBucket))) {
        throw new Error(`capabilityOverrides.${bucket} must be an object`);
      }
      const entries = (rawBucket ?? {}) as Record<string, unknown>;
      // Tokens are record keys: a server such as "team.docs" is one entry.
      if (state === "inherit") {
        if (!Object.hasOwn(entries, token)) return false;
        const next = { ...entries };
        delete next[token];
        current.capabilityOverrides = { ...overrides, [bucket]: next };
      } else {
        current.capabilityOverrides = { ...overrides, [bucket]: { ...entries, [token]: state } };
      }
      opts.beforeCommit?.();
    });
  }

  /** Existing global write path — unchanged behavior, refactored out of setEnabled. */
  private writeUserScope(id: string, on: boolean, beforeCommit?: () => void): void {
    const descriptor = this.list().find((c) => c.id === id);
    if (!descriptor) throw new CapabilityNotFoundError(id);
    const { settingsKey, mode, token } = descriptor.control;
    this.deps.settings.mutateSettingsForScope("user", this.deps.cwd, (current) => {
      if (mode === "record-flag") {
        const servers = current.mcpServers as Record<string, Record<string, unknown>> | undefined;
        if (!servers || !Object.hasOwn(servers, token) || !servers[token]) return false;
        current.mcpServers = { ...servers, [token]: { ...servers[token], enabled: on } };
      } else {
        const arr = new Set(readArray(current, settingsKey));
        if (mode === "allowlist" ? on : !on) arr.add(token);
        else arr.delete(token);
        setDottedSetting(current, settingsKey, [...arr]);
      }
      beforeCommit?.();
    });
  }
}

/** Read an array at a dotted settings path (e.g. agent.disabledBuiltinTools). */
function readArray(s: Record<string, any>, key: string): string[] {
  let cur: any = s;
  for (const part of key.split(".")) cur = cur?.[part];
  return Array.isArray(cur) ? cur : [];
}

/**
 * What trusting a project switches on, by name and count.
 *
 * It backs the question whether to trust the project, so nothing may go
 * missing: a setting without a field of its own is named in `otherSettings`,
 * and a file that cannot be read is reported. Values can hold secrets and
 * commands, so none are returned.
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { skippedInstructionLinks } from "../prompt/instruction-scanner.js";
import { CredentialStore } from "../credentials/store.js";
import {
  resolvePanelAppBindingPolicy,
  resolvePanelAppBindingProjectPath,
} from "../panel-apps/bindings.js";
import { SettingsManager } from "../settings/manager.js";
import type { ValidatedSettings } from "../settings/schema.js";
import { damagedLayer } from "../settings/settings-problems.js";
import { readBoundedRegularFile } from "../utils/bounded-file.js";

const MAX_AGENT_FILE_BYTES = 4 * 1024 * 1024;

/** What a project carries for another agent, which applies it when it runs there. */
export interface ProjectAgentConfig {
  agent: "claude-code" | "codex";
  hooks: number;
  mcpServers: string[];
  /** Settings that hold a command to run, such as a key helper or a status line. */
  commands: string[];
  otherSettings: string[];
}

export interface ProjectTrustSummary {
  /** The permission of sessions nobody picked one for, when the project sets it. */
  defaultPermission?: string;
  permissionRules: number;
  hooks: number;
  /** A script runs in every worktree created for the project. */
  setupScripts: boolean;
  mcpServers: string[];
  envKeys: string[];
  /** Variables filled from the project's own credentials file. */
  credentialEnvKeys: string[];
  credentialsWithoutAsking: boolean;
  modelConnections: string[];
  sandbox: boolean;
  /** Plugins, Skills, tools and agents the project switches on or off. */
  capabilities: string[];
  panels: string[];
  otherSettings: string[];
  agents: ProjectAgentConfig[];
  /** Files that exist and cannot be read, relative to the project. */
  unreadable: string[];
  skippedInstructions?: string[];
}

export function summarizeProjectTrust(cwd: string): ProjectTrustSummary {
  const unreadable: string[] = [];
  const { settings, withheld, setsPermission } = ownSettings(cwd, unreadable);
  const skippedInstructions = skippedInstructionLinks(cwd);
  const credentials = new CredentialStore(cwd);
  if (!credentials.listLayerWithStatus("project").readable)
    unreadable.push(".code-shell/credentials.json");
  // A project inside a repository keeps its panel choices at the repository root.
  const panelRoot = resolvePanelAppBindingProjectPath(cwd);
  const panelSettings = new SettingsManager(panelRoot, "project", true).getRawForScope("project");
  const mode =
    (settings as { permissionMode?: unknown }).permissionMode ?? settings.permissions?.defaultMode;

  /** A field with something to say speaks for these settings; the rest stay in `withheld`. */
  const listed = <T>(value: T, ...names: string[]): T => {
    if (Array.isArray(value) ? value.length : value) names.forEach((name) => withheld.delete(name));
    return value;
  };
  return {
    ...(setsPermission && typeof mode === "string"
      ? { defaultPermission: listed(mode, "permissionMode", "permissions") }
      : {}),
    permissionRules: listed(
      // A rule that stands in for an unreadable limit is not one the project wrote.
      settings.permissions?.rules.filter((rule) => !("unreadable" in rule)).length ?? 0,
      "permissions",
    ),
    hooks: listed(settings.hooks?.filter((hook) => !hook.disabled).length ?? 0, "hooks"),
    setupScripts: listed(
      Object.values(settings.localEnvironment?.setupScripts ?? {}).some(Boolean),
      "localEnvironment",
    ),
    mcpServers: listed(Object.keys(settings.mcpServers ?? {}), "mcpServers"),
    envKeys: [
      ...new Set([
        ...listed(Object.keys(settings.localEnvironment?.env ?? {}), "localEnvironment"),
        ...listed(Object.keys(settings.env ?? {}), "env"),
      ]),
    ],
    credentialEnvKeys: Object.keys(credentials.envExposures("project")),
    credentialsWithoutAsking: listed(settings.credentialUse?.autoApprove === true, "credentialUse"),
    modelConnections: listed(
      (settings.modelConnections ?? []).map(({ id }) => id),
      "modelConnections",
    ),
    sandbox: listed(withheld.has("sandbox"), "sandbox"),
    capabilities: [
      ...listed(
        Object.entries(settings.capabilityOverrides ?? {})
          // Their keys spell out the hook's command.
          .filter(([kind]) => kind !== "pluginHooks")
          .flatMap(([, states]) => Object.keys(states ?? {})),
        "capabilityOverrides",
      ),
      ...listed(Object.keys(settings.mcpServerOverrides ?? {}), "mcpServerOverrides"),
    ],
    panels: listed(
      [...resolvePanelAppBindingPolicy(undefined, panelSettings, true).boundApps],
      "panelAppBindings",
      "panelAppOverrides",
    ),
    otherSettings: [...withheld],
    agents: agentConfigs(cwd, unreadable),
    ...(skippedInstructions.length ? { skippedInstructions } : {}),
    unreadable,
  };
}

/** The project's settings files merged as they apply, and the fields that wait for trust. */
function ownSettings(cwd: string, unreadable: string[]) {
  const trusted = new SettingsManager(cwd, "project", true);
  const untrusted = new SettingsManager(cwd, "project", false);
  const withheld = new Set<string>();
  let setsPermission = false;
  for (const [scope, file] of [
    ["project", "settings.json"],
    ["local", "settings.local.json"],
  ] as const) {
    let written: Record<string, unknown>;
    try {
      written = trusted.getRawForScope(scope, cwd, { strict: true });
      // Throws for a value the schema rejects. The rest of the file still applies.
      trusted.getForScope(scope, cwd, { strict: true });
    } catch {
      unreadable.push(`.code-shell/${file}`);
      // What can be made out of a damaged file applies too, without the limits
      // that stand in for the lost part.
      const standIns = damagedLayer(scope, file, "").data;
      written = Object.fromEntries(
        Object.entries(trusted.getRawForScope(scope, cwd)).filter(
          ([name, value]) => !isDeepStrictEqual(value, standIns[name]),
        ),
      );
    }
    const applied = untrusted.getRawForScope(scope, cwd);
    for (const [name, value] of Object.entries(written))
      // An empty object leaves the layer below as it is.
      if (!isDeepStrictEqual(value, applied[name]) && !isDeepStrictEqual(value, {}))
        withheld.add(name);
    setsPermission ||=
      typeof written.permissionMode === "string" ||
      typeof record(written.permissions).defaultMode === "string";
  }
  withheld.delete("$schema");
  withheld.delete("configVersion");
  let settings: Partial<ValidatedSettings> = {};
  try {
    settings = trusted.load(undefined, { persistMigrations: false });
  } catch {
    // The file at fault is in `unreadable`; every setting is still named.
  }
  return { settings, withheld, setsPermission };
}

const AGENT_COMMAND_SETTINGS = new Set([
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "fileSuggestion",
  "gcpAuthRefresh",
  "notify",
  "otelHeadersHelper",
  "proxyAuthHelper",
  "statusLine",
  "subagentStatusLine",
]);

function agentConfigs(cwd: string, unreadable: string[]): ProjectAgentConfig[] {
  const read = (file: string): Record<string, unknown> => {
    try {
      return readAgentFile(join(cwd, file));
    } catch {
      unreadable.push(file);
      return {};
    }
  };
  const claude = [read(".claude/settings.json"), read(".claude/settings.local.json")];
  const claudeServers = read(".mcp.json").mcpServers;
  const { mcp_servers: codexServers, ...codex } = read(".codex/config.toml");
  return [
    agentConfig("claude-code", claude, claudeServers),
    agentConfig("codex", [codex, read(".codex/hooks.json")], codexServers),
  ].filter(
    ({ hooks, mcpServers, commands, otherSettings }) =>
      hooks > 0 || mcpServers.length + commands.length + otherSettings.length > 0,
  );
}

function agentConfig(
  agent: ProjectAgentConfig["agent"],
  files: Record<string, unknown>[],
  servers: unknown,
): ProjectAgentConfig {
  const names = new Set(files.flatMap((file) => Object.keys(file)));
  const hooks = files.reduce((count, file) => count + countHooks(file.hooks), 0);
  if (hooks > 0) names.delete("hooks");
  names.delete("$schema");
  return {
    agent,
    hooks,
    mcpServers: Object.keys(record(servers)),
    commands: [...names].filter((name) => AGENT_COMMAND_SETTINGS.has(name)),
    otherSettings: [...names].filter((name) => !AGENT_COMMAND_SETTINGS.has(name)),
  };
}

/** `{ Event: [{ matcher, hooks: [command, …] }, …] }` in both programs. */
function countHooks(events: unknown): number {
  return Object.values(record(events))
    .flatMap((groups) => (Array.isArray(groups) ? groups : []))
    .reduce<number>((count, group) => {
      const { hooks } = record(group);
      return count + (Array.isArray(hooks) ? hooks.length : 1);
    }, 0);
}

/** These programs follow links, so this reads what they would. A missing file is empty. */
function readAgentFile(file: string): Record<string, unknown> {
  let target: string;
  try {
    target = realpathSync(file);
  } catch (error) {
    if (/^ENO(ENT|TDIR)$/.test((error as NodeJS.ErrnoException).code ?? "")) return {};
    throw error;
  }
  const text = readBoundedRegularFile(target, MAX_AGENT_FILE_BYTES).toString("utf8");
  const content: unknown = file.endsWith(".toml") ? parseToml(text) : JSON.parse(text);
  if (record(content) !== content) throw new Error("expected an object");
  return content as Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

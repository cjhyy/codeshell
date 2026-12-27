/**
 * loadPluginHooks — scan every installed plugin's hooks/hooks.json and
 * register the command-type hooks with the engine's HookRegistry.
 *
 * Plugin hooks.json schema (Claude Code-compatible):
 *
 *   {
 *     "hooks": {
 *       "<EventName>": [
 *         {
 *           "matcher": "<regex>",      // optional; semantics depend on event
 *           "hooks": [
 *             {
 *               "type": "command",
 *               "command": "...",      // ${CODESHELL_PLUGIN_ROOT} placeholder
 *               "async": false,        // currently ignored (always sync await)
 *               "timeout_ms": 60000    // optional override
 *             }
 *           ]
 *         }
 *       ]
 *     }
 *   }
 *
 * Event-name mapping (CC PascalCase → codeshell snake_case):
 *   SessionStart       → on_session_start
 *   UserPromptSubmit   → user_prompt_submit
 *   PreToolUse         → pre_tool_use
 *   PostToolUse        → post_tool_use
 *   PreCompact         → pre_compact
 *   Notification       → notification
 *   Stop               → on_session_end
 *   SubagentStop       → notification (implied matcher on kind ^agent_(completed|failed|cancelled)$)
 *
 * matcher semantics:
 *   SessionStart    — matches against ctx.data.source ("startup"|"resume"|"clear"|"compact")
 *   PreToolUse /
 *   PostToolUse     — matches against ctx.data.toolName
 *   Notification /
 *   SubagentStop    — matches against ctx.data.kind (agent_* terminal states,
 *                     approval_requested/resolved, ask_user_requested/resolved,
 *                     mcp_server_*, …)
 *   other events    — matcher is currently ignored (the CC spec doesn't
 *                     define matcher semantics for them either)
 *
 * Errors are swallowed per-plugin: a malformed hooks.json from one plugin
 * must not block other plugins from loading.
 */

import type { HookContext, HookEventName, HookResult } from "../hooks/events.js";
import type { HookHandler, HookRegistry } from "../hooks/registry.js";
import type { LifetimeScope } from "../composition/lifetime.js";
import { logger } from "../logging/logger.js";
import {
  installedPluginsPath,
  readInstalledPlugins,
  readInstalledPluginsForHookHost,
  readKnownPlugins,
} from "./installedPlugins.js";
import { pluginSourceIdentity } from "./installedPluginSnapshot.js";
import { join } from "node:path";
import { sha256 } from "../runtime/constrained-process/resources.js";
import { runPluginCommandHook } from "./pluginCommandHook.js";
import {
  inspectPluginHooks,
  pluginHookApprovalState,
  type ParsedPluginCommandHook,
  type PluginHookDiagnostic,
  type PluginHooksSnapshot,
  type ParsedPluginHooksDefinition,
  type PluginHookApprovalState,
  type SupportedPluginHookEvent,
} from "./pluginHookIntegrity.js";

/** Priority for plugin hooks — between built-in (100) and settings (50). */
const PLUGIN_HOOK_PRIORITY = 80;

/** Current capability policy for installed plugin hooks in one session. */
export interface PluginHookDisablePolicy {
  disabledPlugins: string[];
  disabledPluginHooks: string[];
}

const EVENT_NAME_MAP: Record<SupportedPluginHookEvent, HookEventName> = {
  SessionStart: "on_session_start",
  UserPromptSubmit: "user_prompt_submit",
  PreToolUse: "pre_tool_use",
  PostToolUse: "post_tool_use",
  PreCompact: "pre_compact",
  Notification: "notification",
  Stop: "on_session_end",
  // Sub-agent terminal states surface on the notification hook with
  // kind "agent_completed" / "agent_failed" / "agent_cancelled"; the matcher
  // filters on that kind, so SubagentStop maps to a kind-filtered
  // notification subscription (notify-only — codeshell sub-agent stops are
  // not interceptable the way CC's SubagentStop is).
  SubagentStop: "notification",
};

/** CC events whose codeshell notification `kind` the matcher defaults to when absent. */
const IMPLIED_NOTIFICATION_KIND: Record<string, string> = {
  SubagentStop: "^agent_(completed|failed|cancelled)$",
};

/**
 * Per-event matcher logic. Returns true when the hook should fire.
 *
 * We only consult the matcher for events where CC defines its semantics;
 * for others we always fire (matcher is treated as advisory metadata only).
 */
export function matcherAccepts(
  event: HookEventName,
  matcher: string | undefined,
  ctx: HookContext,
): boolean {
  if (!matcher) return true;
  let re: RegExp;
  try {
    re = new RegExp(matcher);
  } catch {
    // Runtime definitions are pre-validated, but direct callers still fail
    // closed if they supply an invalid expression.
    return false;
  }

  if (event === "on_session_start") {
    const source = ctx.data.source;
    if (typeof source !== "string") return true;
    return re.test(source);
  }
  if (event === "pre_tool_use" || event === "post_tool_use") {
    const toolName = ctx.data.toolName;
    if (typeof toolName !== "string") return false;
    return re.test(toolName);
  }
  if (event === "notification") {
    // Notification fan-in carries a `kind` discriminator (agent_* terminal
    // states, approval_/ask_user_ requested/resolved, mcp_server_*…). Matcher filters on
    // it so a subscriber only wakes for the kinds it cares about.
    const kind = ctx.data.kind;
    if (typeof kind !== "string") return true;
    return re.test(kind);
  }
  return true;
}

function pluginNameFromKey(key: string): string {
  const at = key.lastIndexOf("@");
  return at > 0 ? key.slice(0, at) : key;
}

interface ParsedPluginHook {
  rawEvent: SupportedPluginHookEvent;
  event: HookEventName;
  matcher?: string;
  command: ParsedPluginCommandHook;
}

function* iteratePluginHooks(definition: ParsedPluginHooksDefinition): Generator<ParsedPluginHook> {
  for (const rawEvent of Object.keys(definition.hooks) as SupportedPluginHookEvent[]) {
    const event = EVENT_NAME_MAP[rawEvent];
    for (const group of definition.hooks[rawEvent] ?? []) {
      for (const command of group.hooks) {
        yield {
          rawEvent,
          event,
          matcher: group.matcher,
          command,
        };
      }
    }
  }
}

/**
 * Stable identity for ONE plugin-provided hook, used as the record key in
 * `capabilityOverrides.pluginHooks` (per-hook project off-switch). Derived
 * from content (`plugin:RawEvent:command`) rather than scan order so it
 * survives plugin reinstalls and hooks.json reordering. Two entries that
 * differ only by matcher collide — acceptable: toggling one toggles both,
 * and identical commands on the same event are in practice the same hook.
 */
export function pluginHookKey(hook: { plugin: string; rawEvent: string; command: string }): string {
  return `${hook.plugin}:${hook.rawEvent}:${hook.command}`;
}

/**
 * A session keeps the hooks it has loaded. Approval can be withdrawn after
 * that, and the plugin removed or updated to a version nobody has approved,
 * also by another process, whose changes no reload announces here. A registry
 * that cannot be read withdraws nothing: the hook may guard tool calls.
 */
function isStillApproved(installKey: string, snapshot: PluginHooksSnapshot): boolean {
  const entries = readKnownPlugins()?.plugins[installKey] ?? [];
  return entries.some((entry) => pluginHookApprovalState(entry, snapshot) === "approved");
}

/**
 * When the registry could never be read, nobody can tell which hooks a session
 * lacks, or whether one of them guards tool calls. The user hears of it from
 * the model, and with the approvals the session asks for.
 */
function reportMissingHooks(registry: HookRegistry, owner?: Pick<LifetimeScope, "own">): void {
  const path = installedPluginsPath();
  logger.warn("plugins.registry_unreadable", { path });
  const notice =
    `CodeShell cannot read which plugins are installed (${path}). Plugin hooks do not run in ` +
    "this session, including any that guard tool calls. They run in a new session again once " +
    "the file can be read.";
  let told = false;
  const tell = () => {
    told = true;
    return `${notice} Tell the user.`;
  };
  const reports: [HookEventName, HookHandler][] = [
    ["on_session_start", () => ({ messages: [tell()] })],
    // The first event a session of an external runtime has that reaches its model.
    ["post_tool_use", ({ data }) => (told || data.error ? {} : { additionalContext: tell() })],
    [
      "on_permission_check",
      ({ data }) =>
        data.classifierDecision === "ask" ? { decision: "ask", messages: [notice] } : {},
    ],
  ];
  for (const [event, handler] of reports) {
    const dispose = registry.register(event, handler, PLUGIN_HOOK_PRIORITY, "plugins unreadable");
    owner?.own(dispose);
  }
}

/**
 * Walk installed plugins and register their command hooks. Safe to call
 * multiple times — the caller is responsible for not double-registering
 * (HookRegistry has no de-dup; the engine constructor calls this exactly
 * once after creating the registry).
 *
 * `disabledPlugins` is the coarse "plugin total switch" — bare plugin names
 * (no `@marketplace`, no `:` suffix), matching scanSkills' semantics. A
 * disabled plugin contributes NO hooks, so e.g. disabling "superpowers"
 * also suppresses its SessionStart injection — not just its Skill-tool
 * entries. Without this, `disabledPlugins` only filtered the skill list and
 * the plugin's hooks still fired regardless.
 *
 * `disabledPluginHooks` is the fine-grained per-hook switch — a list of
 * {@link pluginHookKey} keys (folded from the project's
 * `capabilityOverrides.pluginHooks` by readDisabledLists). A matching hook
 * is skipped while the rest of the plugin keeps working.
 *
 * With `getPluginHookPolicy`, approved hooks register regardless of these
 * initial disabled lists and check the current policy before every invocation.
 * This lets a live session disable and re-enable hooks without rebuilding its
 * registry. Policy read failures suppress execution; approval gates still apply.
 */
export function loadPluginHooks(
  registry: HookRegistry,
  disabledPlugins: string[] = [],
  disabledPluginHooks: string[] = [],
  owner?: Pick<LifetimeScope, "own">,
  getPluginHookPolicy?: () => PluginHookDisablePolicy,
): void {
  const data = readKnownPlugins();
  if (!data) {
    reportMissingHooks(registry, owner);
    return;
  }
  const disabledSet = new Set(disabledPlugins);
  const disabledHookSet = new Set(disabledPluginHooks);
  for (const [key, entries] of Object.entries(data.plugins)) {
    const pluginName = pluginNameFromKey(key);
    if (!getPluginHookPolicy && disabledSet.has(pluginName)) continue;
    for (const entry of entries) {
      const installPath = entry.installPath;
      if (!installPath) continue;
      const snapshot = inspectPluginHooks(installPath);
      // Only an approved plugin's hooks load, as they are on disk now. Pending
      // executable definitions fail closed; the rest of the plugin remains
      // available, and hook-free installs have nothing to load.
      if (pluginHookApprovalState(entry, snapshot) !== "approved") continue;
      if (!snapshot.definition) continue;

      for (const hook of iteratePluginHooks(snapshot.definition)) {
        if (hook.command.missingFiles?.length) continue;
        const hookKey = pluginHookKey({
          plugin: pluginName,
          rawEvent: hook.rawEvent,
          command: hook.command.command,
        });
        if (!getPluginHookPolicy && disabledHookSet.has(hookKey)) continue;
        const commandLine = hook.command.command;
        const timeoutMs = hook.command.timeoutMs;
        // A CC event that maps onto a SHARED codeshell event (SubagentStop
        // → notification) gets an implied kind-matcher, so it only fires
        // for the notification kinds that correspond to the CC semantics.
        const matcher = hook.matcher ?? IMPLIED_NOTIFICATION_KIND[hook.rawEvent];
        const handler = async (ctx: HookContext): Promise<HookResult> => {
          if (!matcherAccepts(hook.event, matcher, ctx)) return {};
          if (getPluginHookPolicy) {
            try {
              const policy = getPluginHookPolicy();
              if (
                policy.disabledPlugins.includes(pluginName) ||
                policy.disabledPluginHooks.includes(hookKey)
              ) {
                return {};
              }
            } catch {
              // A missing or unreadable current policy must never launch a hook.
              return {};
            }
          }
          if (!isStillApproved(key, snapshot)) return {};
          return runPluginCommandHook(
            {
              command: commandLine,
              installPath,
              pluginKey: key,
              timeoutMs,
            },
            ctx,
          );
        };
        const dispose = registry.register(
          hook.event,
          handler,
          PLUGIN_HOOK_PRIORITY,
          `plugin:${pluginName}:${hook.rawEvent}`,
        );
        owner?.own(dispose);
      }
    }
  }
}

/** A single plugin-provided hook, surfaced read-only to the settings UI. */
export interface PluginHookEntry {
  missingFiles?: string[];
  /** Full install key (`plugin@marketplace`) used by approval APIs. */
  installKey: string;
  /** Source plugin name (bare, no @marketplace). */
  plugin: string;
  /** Mapped codeshell event name. */
  event: HookEventName;
  /** Original CC event name as written in hooks.json (for display). */
  rawEvent: string;
  /** The shell command the hook runs. */
  command: string;
  /** Optional matcher (regex) from the hooks.json group. */
  matcher?: string;
  /** Whether the owning plugin is currently disabled (its hooks don't fire). */
  disabled: boolean;
  /** Explicit execution trust state. Only approved hooks register. */
  approval: PluginHookApprovalState;
  /** Stable per-hook identity ({@link pluginHookKey}) — the record key the
   *  UI writes to `capabilityOverrides.pluginHooks` to toggle just this hook. */
  key: string;
}

/**
 * Read-only counterpart to {@link loadPluginHooks}: scan installed plugins and
 * RETURN their command hooks (instead of registering them), so the settings
 * "钩子" page can show plugin-provided hooks alongside the user's hand-written
 * ones, labelled by owner plugin. `disabledPlugins` doesn't filter the list —
 * disabled plugins are still listed but flagged `disabled:true` (so the UI can
 * show "由 xxx 插件提供（已禁用）"); pass it so that flag is accurate.
 */
type OnPluginHookDiagnostics = (
  installKey: string,
  diagnostics: PluginHookDiagnostic[],
  plugin: string,
) => void;

export function listPluginHooks(
  disabledPlugins: string[] = [],
  onDiagnostics?: OnPluginHookDiagnostics,
): PluginHookEntry[] {
  return listPluginHooksForHost(disabledPlugins, onDiagnostics).map(
    ({ installPath: _path, timeoutMs: _timeout, source: _source, ...entry }) => entry,
  );
}

export interface PluginHookSource {
  kind: "plugin";
  installKey: string;
  installPath: string;
  installEntrySha256: string;
  hooksDigest: string;
  approval: PluginHookApprovalState;
  approvedHookDigest: string | null;
  rawEvent: string;
  key: string;
  /** Same-load source proof; unavailable for tolerant legacy reads. */
  custody?: { registryIdentity: string; hooksIdentity: string };
}

type HostPluginHook = PluginHookEntry & {
  installPath: string;
  timeoutMs?: number;
  source: PluginHookSource;
};

/** Host-only execution metadata. The UI listing deliberately omits native paths. */
export function listPluginHooksForHost(
  disabledPlugins: string[] = [],
  onDiagnostics?: OnPluginHookDiagnostics,
): HostPluginHook[] {
  const registrySnapshot = readInstalledPluginsForHookHost();
  const data = registrySnapshot?.data ?? readInstalledPlugins();
  const disabledSet = new Set(disabledPlugins);
  const out: HostPluginHook[] = [];
  for (const [key, entries] of Object.entries(data.plugins)) {
    const plugin = pluginNameFromKey(key);
    const disabled = disabledSet.has(plugin);
    for (const entry of entries) {
      const installPath = entry.installPath;
      if (!installPath) continue;
      let hooksIdentity: string | undefined;
      try {
        hooksIdentity = pluginSourceIdentity(join(installPath, "hooks", "hooks.json"));
      } catch {
        /* Unproven resource origin. */
      }
      const snapshot = inspectPluginHooks(installPath);
      try {
        if (pluginSourceIdentity(join(installPath, "hooks", "hooks.json")) !== hooksIdentity)
          hooksIdentity = undefined;
      } catch {
        hooksIdentity = undefined;
      }
      if (snapshot.diagnostics) onDiagnostics?.(key, snapshot.diagnostics, plugin);
      const approval = pluginHookApprovalState(entry, snapshot);
      if (!snapshot.definition) continue;
      for (const hook of iteratePluginHooks(snapshot.definition)) {
        const stableKey = pluginHookKey({
          plugin,
          rawEvent: hook.rawEvent,
          command: hook.command.command,
        });
        out.push({
          installPath,
          timeoutMs: hook.command.timeoutMs,
          installKey: key,
          plugin,
          event: hook.event,
          rawEvent: hook.rawEvent,
          command: hook.command.command,
          ...(hook.command.missingFiles ? { missingFiles: hook.command.missingFiles } : {}),
          matcher: hook.matcher,
          disabled,
          approval,
          key: stableKey,
          source: {
            kind: "plugin",
            installKey: key,
            installPath,
            installEntrySha256: sha256(JSON.stringify(entry)),
            hooksDigest: snapshot.digest,
            approval,
            approvedHookDigest: entry.approvedHookDigest ?? null,
            rawEvent: hook.rawEvent,
            key: stableKey,
            ...(registrySnapshot && hooksIdentity
              ? {
                  custody: { registryIdentity: registrySnapshot.identity, hooksIdentity },
                }
              : {}),
          },
        });
      }
    }
  }
  return out;
}

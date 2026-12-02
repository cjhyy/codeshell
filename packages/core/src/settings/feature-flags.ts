/**
 * Feature Flags — a small, central on/off registry for opt-in or
 * experimental behavior.
 *
 * Design goals:
 *   - One source of truth for flag NAMES + their DEFAULT state, so a flag
 *     can't be checked under a typo (the known set is a const).
 *   - Settings-driven: `settings.featureFlags` is a `{ [name]: boolean }`
 *     overlay over the defaults. Project settings override user settings the
 *     same way every other settings field does (the SettingsManager merge),
 *     so a flag can be flipped per-workspace.
 *   - Forgiving read: `isFeatureEnabled` falls back to the default when a
 *     flag is absent from settings, and ignores unknown flag names from
 *     settings (forward-compat with older binaries).
 *
 * This is the knob layer only — each consumer still has to CHECK its flag.
 * The `/features` command (CLI) reads/writes this same map.
 */

/** Canonical flag names. Add new flags here so checks stay typo-safe. */
export const FEATURE_FLAGS = {
  /** Web search tool availability (also gated by a configured provider). */
  web_search: { default: true, description: "Enable the WebSearch tool" },
  /** The Bash/shell tool. Off → the model cannot run shell commands. */
  shell_tool: { default: true, description: "Enable the Bash/shell tool" },
  /** Fast-output mode for supported models. */
  fast_mode: { default: false, description: "Faster streaming output on supported models" },
  /** Undo system (file-operation backups + /undo). */
  undo: { default: false, description: "Per-session file undo (/undo)" },
  /** Shell snapshot: capture full stdout/stderr of commands. */
  shell_snapshot: { default: false, description: "Capture full command stdout/stderr snapshots" },
  /**
   * Run a session on an EXTERNAL Agent Runtime (Codex / Claude Code) instead of
   * the native Engine.
   *
   * Default ON, which reverses the original §20 decision. The reasoning behind
   * "off" was that the native path must not depend on an external binary — that
   * still holds, and is now enforced by a better mechanism than a flag: the
   * picker only lists a runtime whose binary is actually installed
   * (external-runtime-availability.ts), and every non-prefixed model key still
   * routes to the native Engine. A machine without `codex` sees exactly what it
   * saw before.
   *
   * What the flag actually did in practice was hide the feature from everyone,
   * including the people who installed Codex on purpose: the entries never
   * appeared, with no hint that a setting was responsible. An opt-in nobody can
   * discover is indistinguishable from a missing feature.
   *
   * Turning it off remains the escape hatch — it hides the entries outright.
   */
  external_agent_runtime: {
    default: true,
    description: "Allow a session to run on Codex or Claude Code instead of the native engine",
  },
  /**
   * Expose CodeShell Host Tools to an external runtime. Separate from the flag
   * above so the runtime can be trialled with NO tool surface at all — §20 asks
   * for exactly that split, because the tool bridge is the part that carries the
   * security burden.
   *
   * Also default ON now, for a blunt reason: with it off the runtime has an
   * EMPTY tool surface — no skills, no memory, no file access — which is not a
   * usable Agent Runtime, so shipping that as the default just means the
   * feature appears broken. Every exposed tool still executes through
   * ToolExecutor, so the user's permission rules and the approval dialog apply
   * exactly as they do on the native path.
   */
  external_host_tools: {
    default: true,
    description: "Expose allowlisted CodeShell tools to an external Agent Runtime",
  },
  /**
   * Extract memories when a work segment ends instead of after every run: a
   * closure reads only what was said since the previous one, and only when a
   * person typed something in that stretch
   * (docs/todo/memory-segment-closure-design-20261124.md). Default ON; turning
   * it off restores extraction after every run over the whole transcript window.
   */
  memory_segment_closure: {
    default: true,
    description: "Extract memories when a work segment ends, not after every run",
  },
  /**
   * Optimization Lab (docs/todo/optimization-lab-mvp.md). Default OFF while the
   * experimental capability is being evaluated. Desktop loads its module only
   * when this flag is enabled.
   */
  optimization_lab: {
    default: false,
    description: "Load the experimental Optimization Lab module in Desktop",
  },
  /**
   * Experimental Computer Use spike (docs/todo/computer-runtime-cua-design.md).
   * Desktop main spawns an embedded Cua Driver daemon on macOS and exposes it
   * to sessions as the host-owned `host:cua-driver` MCP server. Default OFF;
   * read from user settings at app start, so toggling needs a restart.
   * The retired computer_use_cua key covered per-app grants only. The wider
   * scope requires explicit opt-in, even in an existing user profile.
   */
  computer_use_cua_global: {
    default: false,
    description:
      "Allow computer control across supported macOS apps without per-app prompts (restart required)",
  },
  /**
   * Native plugins: an installed plugin with a `.codeshell-plugin/plugin.json`
   * (schemaVersion 2) runs its own entry in a process of its own and can add
   * hooks, tools, presets, prompt sections and context. Default ON: only
   * plugins the user approved run. Read when a worker starts, so toggling
   * needs a restart; installing and approving such plugins works either way.
   */
  native_plugins: {
    default: true,
    description:
      "Load approved native plugins in their own processes; off runs none (restart required)",
  },
} as const;

export type FeatureFlagName = keyof typeof FEATURE_FLAGS;

/** The settings overlay shape: a partial map of known flags → boolean. */
export type FeatureFlagOverrides = Partial<Record<FeatureFlagName, boolean>>;

/** All known flag names, for iteration (e.g. the /features listing). */
export function featureFlagNames(): FeatureFlagName[] {
  return Object.keys(FEATURE_FLAGS) as FeatureFlagName[];
}

/** True when `name` is a recognized flag (narrows an arbitrary string). */
export function isKnownFeatureFlag(name: string): name is FeatureFlagName {
  return Object.prototype.hasOwnProperty.call(FEATURE_FLAGS, name);
}

/**
 * Resolve a flag's effective state: the settings overlay value when present
 * and boolean, else the flag's compiled-in default. Unknown names → false
 * (a check for a flag that doesn't exist is never "enabled").
 */
export function isFeatureEnabled(
  overrides: FeatureFlagOverrides | undefined,
  name: FeatureFlagName,
): boolean {
  const override = overrides?.[name];
  if (typeof override === "boolean") return override;
  return FEATURE_FLAGS[name].default;
}

/**
 * Resolve the full effective flag map (defaults merged with overrides).
 * Used by `/features` to show the current state of every flag.
 */
export function resolveFeatureFlags(
  overrides: FeatureFlagOverrides | undefined,
): Record<FeatureFlagName, boolean> {
  const out = {} as Record<FeatureFlagName, boolean>;
  for (const name of featureFlagNames()) {
    out[name] = isFeatureEnabled(overrides, name);
  }
  return out;
}

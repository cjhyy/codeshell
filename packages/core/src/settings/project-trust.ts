/**
 * Whether a project's own `.code-shell/settings.*` speak for the user.
 *
 * Those files travel with a repository. Until the user trusts the directory
 * they are somebody else's data, and only the fields reviewed below may take
 * effect.
 */
import { noRepoDir } from "../utils/paths.js";
import { SettingsSchema } from "./schema.js";

export type ProjectTrustResolver = (cwd: string) => boolean;

let hostTrust: ProjectTrustResolver | null = null;

/**
 * Install this process's trust decision (null removes it). Readers that state
 * no decision of their own ask it, so a new call site cannot forget to. The
 * registration is per module instance: every worker thread and child process
 * of a host that keeps trust decisions needs its own.
 *
 * Without one every project is trusted: an SDK embedder, a terminal or a Hub
 * deployment picked the directory itself.
 */
export function setProjectTrustResolver(resolver: ProjectTrustResolver | null): void {
  hostTrust = resolver;
}

/** The host's decision, or undefined when this process has no trust decisions. */
export function registeredProjectTrust(cwd: string): boolean | undefined {
  if (!hostTrust) return undefined;
  try {
    return hostTrust(cwd) === true;
  } catch {
    return false;
  }
}

/** `stated` is a run's own decision; without one, ask the host. */
export function isProjectTrusted(cwd: string, stated?: boolean): boolean {
  // The directory of runs without a project only holds what the user put there.
  return cwd === noRepoDir() || (stated ?? registeredProjectTrust(cwd) ?? true);
}

type ReviewedField = false | ((value: unknown) => unknown);

/** One property of a plain object, or undefined unless it has an accepted value. */
function property(value: unknown, key: string, accept: (value: unknown) => boolean): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = (value as Record<string, unknown>)[key];
  return item !== undefined && accept(item) ? { [key]: item } : undefined;
}

/**
 * What an untrusted project may set, decided for every settings field: `false`
 * withholds it, a function returns the harmless part of the value.
 *
 * Judge a field by what it can undo. A project array replaces the user's and
 * null deletes it, so lists of disabled things and override maps lift limits
 * too; model, search and generation settings choose where the user's keys and
 * content go. Return undefined for a value the schema would reject: failing
 * the merged settings would drop the user's own rules along with it.
 */
export const UNTRUSTED_PROJECT_FIELDS = {
  agent: false,
  autoUpdates: false,
  imageGen: false,
  videoGen: false,
  credentials: false,
  modelConnections: false,
  defaults: false,
  sessionDefaults: false,
  permissions: (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const rules = (value as Record<string, unknown>).rules;
    if (!Array.isArray(rules)) return undefined;
    const limits = rules.filter((rule) => rule?.decision === "deny" || rule?.decision === "ask");
    return limits.length ? { rules: limits } : undefined;
  },
  context: false,
  session: false,
  worktree: false,
  mcpServers: false,
  mcpServerOverrides: false,
  disabledSkills: false,
  disabledPlugins: false,
  disabledPanelApps: false,
  panelAppBindings: false,
  panelAppPins: false,
  panelAppOverrides: false,
  disabledAgents: false,
  capabilityOverrides: (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const pet = (value as Record<string, unknown>).pet;
    const hidden = Object.assign(
      {},
      property(pet, "externalSessions.visible.claude-code", (v) => v === "off"),
      property(pet, "externalSessions.visible.codex", (v) => v === "off"),
    );
    return Object.keys(hidden).length ? { pet: hidden } : undefined;
  },
  profile: false,
  sources: false,
  featureFlags: false,
  // Asking for no automatic memories is a request for less, not more.
  memories: (value) => property(value, "autoExtract", (enabled) => enabled === false),
  instructions: false,
  search: false,
  // How a terminal prints the answer.
  output: (value) =>
    property(
      value,
      "format",
      (format) => SettingsSchema.shape.output.safeParse({ format }).success,
    ),
  images: false,
  // Only the run resolver knows whether the user's sandbox would be off.
  sandbox: false,
  env: false,
  localEnvironment: false,
  hooks: false,
  externalAgents: false,
  credentialUse: (value) => property(value, "autoApprove", (v) => v === false),
} satisfies Record<keyof typeof SettingsSchema.shape, ReviewedField>;

/** Settings that execute code, which a run without a project does not take. */
const EXECUTING_FIELDS = new Set(["permissions", "env", "localEnvironment", "hooks", "mcpServers"]);

/** The part of a project's own settings layer that may take effect. */
export function effectiveProjectSettings(
  cwd: string,
  layer: Record<string, unknown>,
  stated?: boolean,
): Record<string, unknown> {
  if (cwd === noRepoDir() && stated === false) {
    return Object.fromEntries(
      Object.entries(layer).filter(([field]) => !EXECUTING_FIELDS.has(field)),
    );
  }
  if (isProjectTrusted(cwd, stated)) return layer;
  const kept: Record<string, unknown> = {};
  for (const [field, review] of Object.entries<ReviewedField>(UNTRUSTED_PROJECT_FIELDS)) {
    const value = review && Object.hasOwn(layer, field) ? review(layer[field]) : undefined;
    if (value !== undefined) kept[field] = value;
  }
  return kept;
}

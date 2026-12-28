/**
 * What happens to the part of a settings file that cannot be used.
 *
 * Everything that can be read keeps applying. A limit must not end because the
 * file that holds it was damaged, so its strictest value stands in, or, where no
 * value can, the user is asked first. Any other setting falls back to its default.
 * Either way the problem is reported with the place to repair.
 */
import type { PermissionRule } from "../types.js";
import type { DamagedJson } from "./damaged-json.js";
import { SettingsSchema } from "./schema.js";

export type SettingsLayerName = "managed" | "user" | "project" | "local";

export interface SettingsProblem {
  readonly layer: SettingsLayerName;
  readonly file: string;
  /** The setting with a wrong value, for example `permissions.rules[2].decision`. */
  readonly setting?: string;
  /** Where the text stops being readable. With neither, nothing of the file could be read. */
  readonly at?: { readonly line: number; readonly column: number };
  /** In English, and never with text of the file: it can hold keys. */
  readonly reason: string;
  /** The limits that may have been written there. */
  readonly lost?: LostLimits;
}

export interface LostLimits {
  /** The tool a lost rule was about; `*` when that is not known. */
  readonly tool: string;
  /** Hooks, the sandbox or something switched off: limits that full access has too. */
  readonly guards: boolean;
}

export interface UsableLayer {
  data: Record<string, unknown>;
  problems: SettingsProblem[];
}

const GUARDS =
  "sandbox|hooks|capabilityOverrides|panelAppOverrides|mcpServerOverrides|profile|credentialUse|(?:enabled|disabled|allowed)\\w*";
const GUARD_NAME = new RegExp(`^(?:${GUARDS})$`);
const GUARD_IN_TEXT = new RegExp(`\\b(?:${GUARDS})\\b`);

/** The hook events that can refuse or rewrite something; the others only report. */
const GUARD_EVENTS: readonly unknown[] = [
  "pre_tool_use",
  "on_permission_check",
  "user_prompt_submit",
  "agent_direction_submit",
];

/** Settings whose members are named entries. Half of one would be another one. */
const NAMED_ENTRIES: readonly unknown[] = [
  "mcpServers",
  "mcpServerOverrides",
  "externalAgents",
  "panelAppPins",
];

type Path = readonly (string | number)[];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The strictest value of a limit, or undefined for a setting that has none. */
function strictest(layer: SettingsLayerName, [section, name, entry]: Path): unknown {
  if (section === "permissions") {
    if (name === undefined) return { defaultMode: "default" };
    return name === "defaultMode" ? "default" : undefined;
  }
  if (section === "sandbox") {
    const values = { mode: "auto", network: "deny", profile: "offline-shell" } as const;
    if (name !== undefined) return values[name as keyof typeof values];
    // The only sandbox setting an administrator has is the profile.
    return layer === "managed" ? values : { mode: values.mode, network: values.network };
  }
  if (section === "credentialUse") return name === undefined ? { autoApprove: false } : false;
  if (section === "mcpServers" || section === "mcpServerOverrides")
    return name === undefined ? undefined : { enabled: false };
  if (section === "capabilityOverrides" || section === "panelAppOverrides")
    return (section === "panelAppOverrides" ? name : entry) === undefined ? undefined : "off";
  return undefined;
}

/** The limits that go with `value`, which is about to be dropped. */
function lostWith(path: Path, value: unknown): LostLimits | undefined {
  const [section, name, entry] = path;
  if (section === "permissions") {
    if (!isRecord(value) || entry === undefined) return { tool: "*", guards: false };
    if (value.decision === "allow") return undefined;
    return { tool: typeof value.tool === "string" ? value.tool : "*", guards: false };
  }
  if (section === "sandbox" && name === "writableRoots") return undefined;
  if (section === "hooks" && isRecord(value)) {
    const reportsOnly = typeof value.event === "string" && !GUARD_EVENTS.includes(value.event);
    if (value.disabled === true || reportsOnly) return undefined;
  }
  return path.some((part) => GUARD_NAME.test(String(part)))
    ? { tool: "*", guards: true }
    : undefined;
}

const nameOf = (path: Path): string =>
  path
    .map((part, index) => (typeof part === "number" ? `[${part}]` : index ? `.${part}` : part))
    .join("");

function valueAt(data: unknown, path: Path): { value: unknown } | undefined {
  let value = data;
  for (const part of path) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string | number, unknown>)[part];
  }
  return { value };
}

/** The smallest part of `data` that has to go for this wrong value. */
function entryWith(data: Record<string, unknown>, path: Path): Path {
  const index = path.findIndex((part) => typeof part === "number");
  let entry = NAMED_ENTRIES.includes(path[0])
    ? path.slice(0, 2)
    : index < 0
      ? path
      : path.slice(0, index + 1);
  // A value that is missing, or that has another name in the file.
  while (entry.length > 1 && !valueAt(data, entry)) entry = entry.slice(0, -1);
  return entry;
}

/**
 * The layer without the values its settings do not allow, one by one.
 * `resolve` gives the layer as it takes effect (null removes a setting).
 */
export function withoutWrongValues(
  layer: SettingsLayerName,
  file: string,
  original: Record<string, unknown>,
  resolve: (data: Record<string, unknown>) => Record<string, unknown>,
): UsableLayer {
  const data = structuredClone(original);
  const problems: SettingsProblem[] = [];
  for (;;) {
    const parsed = SettingsSchema.safeParse(resolve(data));
    if (parsed.success) return { data, problems };
    const wrong = new Map<string, { path: Path; setting: string; reason: string }>();
    for (const { path, message } of parsed.error.issues) {
      const entry = entryWith(data, path as Path);
      const key = JSON.stringify(entry);
      if (!wrong.has(key))
        wrong.set(key, { path: entry, setting: nameOf(path as Path), reason: message });
    }
    const found: SettingsProblem[] = [];
    // Backwards, so that no removed item moves the ones still to come.
    for (const { path, setting, reason } of [...wrong.values()].reverse()) {
      const current = valueAt(data, path);
      if (!current) throw parsed.error;
      const parent = valueAt(data, path.slice(0, -1))!.value as Record<string | number, unknown>;
      const last = path.at(-1)!;
      const standIn = strictest(layer, path);
      if (standIn !== undefined) parent[last] = standIn;
      else if (Array.isArray(parent)) parent.splice(Number(last), 1);
      else delete parent[last];
      // The stand-in of a whole section does not say everything the section may have said.
      const lost =
        standIn === undefined || path.length === 1 ? lostWith(path, current.value) : undefined;
      found.unshift({ layer, file, setting, reason, ...(lost && { lost }) });
    }
    problems.push(...found);
  }
}

/**
 * A layer whose file cannot be read as it is. `read` is what could still be made
 * out; without it not even the text is known.
 */
export function damagedLayer(
  layer: SettingsLayerName,
  file: string,
  reason: string,
  read?: { text: string } & Partial<DamagedJson>,
): UsableLayer {
  const data = read?.data ?? {};
  const mayName = (name: RegExp) => !read || !!read.cutOff || name.test(read.text);
  const rules = mayName(/\bpermissions\b/);
  const guards = mayName(GUARD_IN_TEXT);
  if (rules && isRecord(data.permissions ?? {}))
    data.permissions = { ...(strictest(layer, ["permissions"]) as object), ...data.permissions! };
  if (mayName(/\bsandbox\b/)) data.sandbox ??= strictest(layer, ["sandbox"]);
  return {
    data,
    problems: [
      {
        layer,
        file,
        ...(read?.at && { at: read.at }),
        reason,
        ...((rules || guards) && { lost: { tool: "*", guards } }),
      },
    ],
  };
}

/** The file, the place in it and what is wrong there. */
export function describeSettingsProblem({ file, setting, at, reason }: SettingsProblem): string {
  const place = setting ?? (at && `line ${at.line}, column ${at.column}`);
  return `${file}${place ? ` (${place})` : ""}: ${reason}`;
}

type StandInRule = Required<Pick<PermissionRule, "tool" | "reason" | "unreadable">> & {
  decision: "ask";
};

/** The rules that ask in place of limits that could not be read. */
export function standInRules(problems: readonly SettingsProblem[]): StandInRule[] {
  return problems.flatMap((problem) => {
    if (!problem.lost) return [];
    return {
      tool: problem.lost.tool,
      decision: "ask",
      reason: `Limits may be missing until this is repaired. ${describeSettingsProblem(problem)}`,
      unreadable: problem.lost.guards ? "guards" : "rules",
    };
  });
}

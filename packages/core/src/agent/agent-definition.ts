import { parseDocument, parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { SandboxMode } from "../tool-system/sandbox/index.js";
import { MAX_FRONTMATTER_CHARS } from "../utils/frontmatter.js";

/** A reusable sub-agent role, loaded from a Markdown file. */
export interface AgentDefinition {
  /** Unique role key, e.g. "researcher". Matched against Agent({ agent_type }). */
  name: string;
  /** Human-facing summary of when to use this role. */
  description: string;
  /** Optional ModelPool key (e.g. "flash"). Undefined → inherit parent model. */
  model?: string;
  /** Optional turn cap for this role. Undefined → caller/default decides. */
  maxTurns?: number;
  /** Optional tool allowlist. Undefined → inherit parent's full tool set. */
  tools?: string[];
  /**
   * Optional skill allowlist. Undefined → inherit the parent's full skill
   * pool (every non-disabled skill in the project). When set, the sub-agent
   * physically only sees these skills: they're the only ones listed in its
   * system prompt and the only ones it may invoke. Empty array → no skills.
   */
  skills?: string[];
  /** Optional OS shell sandbox mode. Undefined → inherit the parent sandbox. */
  sandbox?: SandboxMode;
  /** Optional MCP server allowlist. Undefined → inherit all; [] → no MCP. */
  mcp?: string[];
  /** Additional frontmatter names preserved by editors. Values stay on disk. */
  additionalFields?: string[];
  /** Markdown body — becomes the child Engine's appendSystemPrompt. */
  systemPrompt: string;
  /** Where this def was loaded from. Runtime-only; never serialized. */
  source?: "project" | "user" | "plugin";
  /**
   * Owning plugin name when source === "plugin" (e.g. "mimi-video"). Runtime-
   * only; never serialized. Used to namespace this agent's bare skill
   * allowlist into `<pluginName>:<skill>` at spawn time, since a plugin's
   * frontmatter references its own skills by bare name (CC convention) but
   * the scanner registers them namespaced. Undefined for project/user agents.
   */
  pluginName?: string;
  /** Absolute path of the file it came from. Runtime-only. */
  filePath?: string;
  /** True when this def shadows a same-named def from a lower-priority dir. */
  override?: boolean;
  /** Sources whose same-named def this one shadows (runtime-only). Drives the
   *  UI "this project overrides your user version" warning (spec §7.2). */
  shadowedSources?: Array<"project" | "user" | "plugin">;
}

interface RawFrontmatter {
  name?: unknown;
  description?: unknown;
  model?: unknown;
  maxTurns?: unknown;
  tools?: unknown;
  skills?: unknown;
  sandbox?: unknown;
  mcp?: unknown;
}

const SANDBOX_MODES: ReadonlySet<string> = new Set(["off", "auto", "seatbelt", "bwrap"]);

function normalizeSandboxMode(value: unknown): SandboxMode | undefined {
  return typeof value === "string" && SANDBOX_MODES.has(value) ? (value as SandboxMode) : undefined;
}

/**
 * Normalize a frontmatter `tools:` / `skills:` value into a string[].
 * Accepts both a YAML list (`[a, b]`) and a comma/whitespace-separated
 * string (`a, b`) — CC-lineage agent files use either form. Returns
 * undefined when the field is absent or not a usable shape, so the caller
 * keeps the "inherit parent" default.
 */
function normalizeNameList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((t): t is string => typeof t === "string");
  }
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return undefined;
}

/**
 * Parse a Markdown agent-definition file (YAML frontmatter + body).
 * Pure: no filesystem access. `sourceName` is only used in error messages.
 */
export function parseAgentDefinition(raw: string, sourceName: string): AgentDefinition {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw.trim());
  if (!match) {
    throw new Error(`${sourceName}: missing YAML frontmatter (expected leading '---' block)`);
  }
  const [, yamlSrc, body] = match;
  if (yamlSrc.length > MAX_FRONTMATTER_CHARS) {
    throw new Error(`${sourceName}: YAML frontmatter exceeds ${MAX_FRONTMATTER_CHARS} characters`);
  }
  let fm: RawFrontmatter;
  try {
    fm = (parseYaml(yamlSrc) ?? {}) as RawFrontmatter;
  } catch (err) {
    throw new Error(`${sourceName}: invalid YAML frontmatter — ${(err as Error).message}`, {
      cause: err,
    });
  }

  if (typeof fm.name !== "string" || fm.name.trim().length === 0) {
    throw new Error(`${sourceName}: frontmatter must include a non-empty 'name'`);
  }
  if (typeof fm.description !== "string" || fm.description.trim().length === 0) {
    throw new Error(`${sourceName}: frontmatter must include a non-empty 'description'`);
  }

  const def: AgentDefinition = {
    name: fm.name.trim(),
    description: fm.description.trim(),
    systemPrompt: body.trim(),
  };
  if (typeof fm.model === "string" && fm.model.trim()) def.model = fm.model.trim();
  if (typeof fm.maxTurns === "number") def.maxTurns = fm.maxTurns;
  const extra = Object.keys(fm).filter(
    (key) =>
      !["name", "description", "model", "maxTurns", "tools", "skills", "sandbox", "mcp"].includes(
        key,
      ),
  );
  if (extra.length) def.additionalFields = extra;
  const tools = normalizeNameList(fm.tools);
  if (tools !== undefined) def.tools = tools;
  const skills = normalizeNameList(fm.skills);
  if (skills !== undefined) def.skills = skills;
  const sandbox = normalizeSandboxMode(fm.sandbox);
  if (sandbox !== undefined) def.sandbox = sandbox;
  const mcp = normalizeNameList(fm.mcp);
  if (mcp !== undefined) def.mcp = mcp;
  return def;
}

/**
 * Serialize an AgentDefinition back to a Markdown file body (YAML
 * frontmatter + system prompt). Inverse of parseAgentDefinition.
 * Optional fields that are unset are omitted entirely so an inheriting
 * role (e.g. model undefined → inherit parent) stays clean on disk.
 * Runtime-only metadata (source/filePath/override) is never written.
 */
export function serializeAgentDefinition(
  def: AgentDefinition,
  edit?: { raw: string; fields?: readonly string[] },
): string {
  if (edit) {
    // A settings form owns only a subset of the definition. Keep other YAML
    // nodes in place, including fields from newer or third-party agents.
    const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(edit.raw.trimStart());
    if (!match) throw new Error("Invalid agent frontmatter");
    const document = parseDocument(match[1]!);
    if (document.errors.length) throw new Error("Invalid agent frontmatter");
    const changed = (key: string) => !edit.fields || edit.fields.includes(key);
    for (const key of ["name", "description", "model", "maxTurns", "tools"] as const) {
      if (!changed(key)) continue;
      const value = def[key];
      if (value === undefined) document.delete(key);
      else document.set(key, value);
    }
    const body = changed("systemPrompt") ? `${def.systemPrompt}\n` : match[2];
    return `---\n${document.toString().trimEnd()}\n---\n${body}`;
  }
  const fm: Record<string, unknown> = {
    name: def.name,
    description: def.description,
  };
  if (def.model !== undefined) fm.model = def.model;
  if (def.maxTurns !== undefined) fm.maxTurns = def.maxTurns;
  if (def.tools !== undefined) fm.tools = def.tools;
  if (def.skills !== undefined) fm.skills = def.skills;
  if (def.sandbox !== undefined) fm.sandbox = def.sandbox;
  if (def.mcp !== undefined) fm.mcp = def.mcp;
  const yaml = stringifyYaml(fm).trimEnd();
  return `---\n${yaml}\n---\n${def.systemPrompt}\n`;
}

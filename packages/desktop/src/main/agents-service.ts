/**
 * Read + write sub-agent role definitions for the Settings panel.
 *
 * The Host reads Core's registry
 * directly (data is "what's on disk"). Listing merges project-level
 * (.code-shell/agents, ships the built-in 4) with user-level
 * (~/.code-shell/agents). Each edit targets the selected scope.
 */

import {
  loadAgentDefinitionsForCwd,
  parseAgentDefinition,
  serializeAgentDefinition,
  SettingsManager,
  type AgentDefinition,
} from "@cjhyy/code-shell-core";
import { computeEffectiveDisabledLists } from "@cjhyy/code-shell-core/internal";
import {
  assertCodeShellMarkdownPath,
  rememberCodeShellMarkdownPath,
  tryRememberCodeShellMarkdownPath,
} from "./safe-read.js";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

// A same-path replacement must not race another save's canonical-path lookup.
// Each gate always resolves, so one failed write cannot poison later saves.
const pendingAgentWrites = new Map<string, Promise<void>>();

export interface AgentSummary {
  name: string;
  description: string;
  model?: string;
  maxTurns?: number;
  tools?: string[];
  skills?: string[];
  sandbox?: string;
  mcp?: string[];
  additionalFields?: string[];
  systemPrompt: string;
  // Mirrors the registry's source union — agents can also come from plugins
  // (pluginAgentDirs). The previous "project" | "user" couldn't hold a
  // plugin-sourced agent and broke the desktop typecheck.
  source: "project" | "user" | "plugin";
  override: boolean;
  /** Sources this def shadows (e.g. ["user"] when a project agent overrides a
   *  same-named user one). Drives the "本项目覆盖" warning in the settings UI. */
  shadowedSources?: Array<"project" | "user" | "plugin">;
  filePath: string;
}

function userAgentsRoot(): string {
  return path.join(os.homedir(), ".code-shell", "agents");
}

function projectAgentsRoot(cwd: string): string {
  if (!cwd || !cwd.trim()) throw new Error("project-scope agent write requires cwd");
  return path.join(cwd, ".code-shell", "agents");
}

/** Resolve the agents dir for a write/delete. Default (no opts) = user dir. */
function agentsRootFor(opts?: { scope?: "user" | "project"; cwd?: string }): string {
  if (opts?.scope === "project") return projectAgentsRoot(opts.cwd ?? "");
  return userAgentsRoot();
}

/**
 * List merged agents (project + user + plugin). Does NOT apply disabledAgents
 * — the UI shows disabled agent ROWS too (with a checkbox), so it needs them
 * all. But it DOES exclude agents from plugins that are disabled in this cwd:
 * a closed plugin isn't used in this project, so its sub-agents shouldn't
 * clutter the list (mirrors the engine, which passes disabledPlugins too).
 */
export function listAgents(cwd: string): AgentSummary[] {
  let disabledPlugins: string[];
  try {
    disabledPlugins = computeEffectiveDisabledLists(
      new SettingsManager(cwd || process.cwd(), "full"),
      cwd || undefined,
    ).disabledPlugins;
  } catch {
    disabledPlugins = [];
  }
  const reg = loadAgentDefinitionsForCwd(cwd, [], disabledPlugins);
  return reg
    .list()
    .filter((d) => !d.filePath || tryRememberCodeShellMarkdownPath(d.filePath))
    .map((d) => ({
      name: d.name,
      description: d.description,
      model: d.model,
      maxTurns: d.maxTurns,
      tools: d.tools,
      skills: d.skills,
      sandbox: d.sandbox,
      mcp: d.mcp,
      additionalFields: d.additionalFields,
      systemPrompt: d.systemPrompt,
      source: d.source ?? "project",
      override: d.override === true,
      shadowedSources: d.shadowedSources,
      filePath: d.filePath ?? "",
    }));
}

export async function readAgentBody(filePath: string): Promise<string> {
  assertCodeShellMarkdownPath(filePath);
  const info = await fs.stat(filePath);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error("agent file is not a bounded regular file");
  }
  return fs.readFile(filePath, "utf8");
}

function agentFilename(name: string): string {
  // Keep the role name in frontmatter separate from its portable filename.
  const stem = name
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M}._-]+/gu, "-")
    .replace(/^[.-]+/u, "")
    .replace(/[.-]+$/u, "");
  if (!stem || Buffer.byteLength(stem) > 240)
    throw new Error("请使用包含文字或数字的较短名称。Use a shorter name with letters or numbers.");
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem);
  return `${reserved ? "_" : ""}${stem}.md`;
}

function assertAgentDefinition(def: AgentDefinition): void {
  if (
    typeof def.name !== "string" ||
    !def.name.trim() ||
    def.name.length > 512 ||
    /[\p{Cc}\p{Cf}]/u.test(def.name) ||
    typeof def.description !== "string" ||
    !def.description.trim() ||
    def.description.length > 4_096 ||
    def.description.includes("\0") ||
    (def.model !== undefined &&
      (typeof def.model !== "string" || def.model.length > 512 || def.model.includes("\0"))) ||
    (def.maxTurns !== undefined &&
      (!Number.isSafeInteger(def.maxTurns) || def.maxTurns < 1 || def.maxTurns > 1_000)) ||
    (def.systemPrompt !== undefined &&
      (typeof def.systemPrompt !== "string" || def.systemPrompt.length > 1024 * 1024)) ||
    (def.tools !== undefined &&
      (!Array.isArray(def.tools) ||
        def.tools.length > 256 ||
        def.tools.some(
          (tool) => typeof tool !== "string" || !tool || tool.length > 512 || tool.includes("\0"),
        )))
  ) {
    throw new Error("invalid or unbounded agent definition");
  }
}

async function safeAgentsRootFor(opts?: {
  scope?: "user" | "project";
  cwd?: string;
}): Promise<string> {
  const root = agentsRootFor(opts);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = await fs.realpath(root);
  if (opts?.scope === "project") {
    const realProject = await fs.realpath(opts.cwd ?? "");
    const rel = path.relative(realProject, realRoot);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("project agents directory escapes the project root");
    }
  }
  return realRoot;
}

type Scope = { scope?: "user" | "project"; cwd?: string };
type AgentEdit = { name: string; filePath: string; fields?: string[] };

async function withAgentDirectory<T>(root: string, work: () => Promise<T>): Promise<T> {
  // A rename spans two names. Serialize creation, replacement, and deletion in
  // the same directory so neither path can be claimed halfway through.
  const previous = pendingAgentWrites.get(root);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  pendingAgentWrites.set(root, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (pendingAgentWrites.get(root) === current) pendingAgentWrites.delete(root);
  }
}

async function listedAgent(edit: AgentEdit, opts: Scope, root: string, allowCopy: boolean) {
  const row = listAgents(opts.scope === "project" ? opts.cwd! : "").find(
    (item) => item.name === edit.name && item.filePath === edit.filePath,
  );
  if (!row)
    throw Error("无法读取原来的子代理文件，请刷新列表。The original agent could not be read.");
  const sameScope = row.source === (opts.scope ?? "user");
  if (!sameScope && !allowCopy) throw Error("Agent does not belong to this scope");
  const file = await fs.realpath(row.filePath);
  const relative = path.relative(root, file);
  if (
    sameScope &&
    (!relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative))
  )
    throw Error("Agent is outside its directory");
  if ((await fs.lstat(row.filePath)).isSymbolicLink()) throw Error("Refusing a linked agent file");
  const info = await fs.stat(file);
  const raw = await readAgentBody(file);
  const parsed = parseAgentDefinition(raw, row.name);
  if (parsed.name !== row.name) throw Error("Agent name changed");
  const assertUnchanged = async () => {
    const current = await fs.lstat(file);
    if (
      !current.isFile() ||
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.ctimeMs !== info.ctimeMs ||
      (await fs.realpath(row.filePath)) !== file
    )
      throw Error("子代理已更改，请重新打开。Agent changed. Reopen it before saving.");
  };
  await assertUnchanged();
  return { file, raw, sameScope, assertUnchanged };
}

async function publishNew(temp: string, target: string): Promise<void> {
  try {
    // Do not rename over a different role, including a case-insensitive alias.
    await fs.link(temp, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let owner = path.basename(target);
    try {
      const info = await fs.lstat(target);
      if (info.isFile() && info.size <= 2 * 1024 * 1024)
        owner = parseAgentDefinition(await fs.readFile(target, "utf8"), owner).name;
    } catch {
      // An unreadable file still reserves its name.
    }
    throw Error(`此文件已由「${owner}」使用。Agent file already in use by ${owner}.`, { cause: error });
  }
}

export async function saveAgent(
  def: AgentDefinition & { edit?: AgentEdit },
  opts: Scope = {},
  commit?: () => Promise<void>,
): Promise<AgentSummary> {
  assertAgentDefinition(def);
  const root = await safeAgentsRootFor(opts);
  return withAgentDirectory(root, async () => {
    const edit = def.edit;
    const original = edit && (await listedAgent(edit, opts, root, true));
    const name = def.name.trim();
    const clean: AgentDefinition = {
      name,
      description: def.description,
      model: def.model || undefined,
      maxTurns: def.maxTurns,
      tools: def.tools,
      systemPrompt: def.systemPrompt ?? "",
    };
    const serialized = serializeAgentDefinition(
      clean,
      original ? { raw: original.raw, fields: edit?.fields } : undefined,
    );
    const parsed = parseAgentDefinition(serialized, name);
    if (parsed.name !== name) throw Error("Agent name does not match the edited fields");
    // A project override copies its source without changing the user or plugin file.
    const prior = original?.sameScope ? original.file : undefined;
    const target =
      prior && edit?.name === name
        ? prior
        : path.join(prior ? path.dirname(prior) : root, agentFilename(name));
    if (prior !== target) {
      const owner = listAgents(opts.scope === "project" ? opts.cwd! : "").find(
        (row) => row.source === (opts.scope ?? "user") && row.name === name,
      );
      if (owner) throw Error(`此名称已由「${owner.name}」使用。Agent name already in use.`);
    }
    const temp = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await commit?.();
      if ((await fs.realpath(agentsRootFor(opts))) !== root) throw Error("Agent directory changed");
      await original?.assertUnchanged();
      if (target === prior) await fs.rename(temp, target);
      else {
        await publishNew(temp, target);
        if (prior) {
          await original!.assertUnchanged();
          await fs.unlink(prior);
        }
      }
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }
    // A new file has two names until cleanup. On macOS, canonicalizing a
    // hard link while both exist can return the temporary name instead.
    rememberCodeShellMarkdownPath(target);
    return { ...parsed, source: opts.scope ?? "user", override: false, filePath: target };
  });
}

export async function deleteAgent(
  name: string,
  opts: Scope & { filePath?: string } = {},
  commit?: () => Promise<void>,
): Promise<void> {
  if (!opts.filePath) throw Error("Agent filePath is required");
  const root = await safeAgentsRootFor(opts);
  await withAgentDirectory(root, async () => {
    const original = await listedAgent({ name, filePath: opts.filePath! }, opts, root, false);
    await commit?.();
    if ((await fs.realpath(agentsRootFor(opts))) !== root) throw Error("Agent directory changed");
    await original.assertUnchanged();
    await fs.unlink(original.file);
  });
}

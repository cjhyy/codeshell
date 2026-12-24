/**
 * Read-only enumeration of installed skills.
 *
 * Host combines Core discovery and effective toggles. This adapter owns
 * renderer path grants, DTOs and local mutation authorization.
 */

import { invalidateSkillCache, userHome } from "@cjhyy/code-shell-core";
import { readSkillInventory } from "@cjhyy/code-shell-host";
import {
  installSkillFromDirectory as installSharedSkillDirectory,
  removeOwnedSkill,
} from "@cjhyy/code-shell-core/internal/skills";
import {
  assertCodeShellMarkdownPath,
  rememberCodeShellMarkdownPath,
  tryRememberCodeShellMarkdownPath,
} from "./safe-read.js";
import { promises as fs } from "node:fs";
import * as path from "node:path";

export interface SkillSummary {
  name: string;
  description: string;
  source: "project" | "user" | "plugin" | "panel-app";
  filePath: string;
  enabled: boolean;
}

export interface InstalledSkill {
  name: string;
  targetDir: string;
  filePath: string;
}

export interface UninstallSkillInput {
  scope: "user" | "project";
  cwd?: string;
  skillName: string;
}

export function listSkills(cwd: string, opts?: { includeDisabled?: boolean }): SkillSummary[] {
  let inventory: ReturnType<typeof readSkillInventory>;
  try {
    inventory = readSkillInventory(cwd);
  } catch {
    return [];
  }
  return inventory.skills
    .filter((skill) => opts?.includeDisabled || skill.enabled)
    .filter((skill) => tryRememberCodeShellMarkdownPath(skill.definition.filePath))
    .map(({ definition: d, enabled }) => ({
      name: d.name,
      description: d.description,
      source: d.source,
      filePath: d.filePath,
      enabled,
    }));
}

export async function readSkillBody(filePath: string): Promise<string> {
  assertCodeShellMarkdownPath(filePath);
  const info = await fs.stat(filePath);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error("skill file is not a bounded regular file");
  }
  return fs.readFile(filePath, "utf8");
}

/**
 * Remove a locally-installed skill. Only honors user and project sources —
 * plugin skills live under externally-managed plugin caches and would
 * grow back on next plugin sync, so deleting them silently would be a
 * lie. Plugin skills should be disabled via `disabledSkills` instead.
 */
export async function uninstallSkill(
  input: UninstallSkillInput,
  beforeCommit?: () => void,
): Promise<void> {
  const skillName = assertSafeSkillName(input.skillName);
  if (input.scope === "project" && !input.cwd) {
    throw new Error("project scope requires cwd");
  }
  const listed = findListedSkill(input.scope, skillName, input.cwd);
  if (!listed) {
    throw new Error(`skill not found: ${skillName}`);
  }
  const skillDir = await safeListedSkillDir(listed.filePath, input.scope, input.cwd);
  removeOwnedSkill(
    path.join(skillDir, "SKILL.md"),
    input.scope === "user" ? [userSkillRoot()] : projectSkillRoots(input.cwd),
    undefined,
    beforeCommit,
  );
}

export async function uninstallListedSkill(
  filePath: string,
  source: "user" | "project" | "plugin" | "panel-app",
  cwd?: string,
): Promise<void> {
  if (source === "plugin" || source === "panel-app") {
    throw new Error("托管 Skill 不能在此处卸载，请禁用或移除对应的插件/Panel App");
  }
  const localSource = source;
  if (!cwd) {
    throw new Error("skills:uninstall legacy path form requires cwd");
  }
  const listed = listSkills(cwd, { includeDisabled: true }).find(
    (skill) =>
      skill.source === localSource && path.resolve(skill.filePath) === path.resolve(filePath),
  );
  if (!listed) {
    throw new Error(`refuse to delete unlisted skill: ${filePath}`);
  }
  const skillDir = await safeListedSkillDir(listed.filePath, localSource, cwd);
  await fs.rm(skillDir, { recursive: true, force: true });
  invalidateSkillCache();
}

function findListedSkill(
  scope: "user" | "project",
  skillName: string,
  cwd?: string,
): SkillSummary | null {
  if (!cwd && scope === "user") {
    return {
      name: skillName,
      description: "",
      source: "user",
      filePath: path.join(userSkillRoot(), skillName, "SKILL.md"),
      enabled: true,
    };
  }
  if (!cwd) return null;
  return (
    listSkills(cwd, { includeDisabled: true }).find(
      (skill) => skill.source === scope && skill.name === skillName,
    ) ?? null
  );
}

async function safeListedSkillDir(
  skillFile: string,
  source: "user" | "project",
  cwd?: string,
): Promise<string> {
  if (!skillFile || path.basename(skillFile) !== "SKILL.md") {
    throw new Error(`invalid skill filePath: ${skillFile}`);
  }
  const fileInfo = await fs.lstat(skillFile);
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error(`refuse to delete skill with unsafe SKILL.md: ${skillFile}`);
  }
  const skillDir = path.dirname(skillFile);
  const dirInfo = await fs.lstat(skillDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`refuse to delete unsafe skill directory: ${skillDir}`);
  }
  const dirReal = await fs.realpath(skillDir);
  const roots = source === "user" ? [userSkillRoot()] : projectSkillRoots(cwd);
  for (const root of roots) {
    const rootReal = await fs.realpath(root).catch(() => null);
    if (!rootReal) continue;
    const rel = path.relative(rootReal, dirReal);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.includes(path.sep)) {
      const fileReal = await fs.realpath(skillFile);
      if (path.dirname(fileReal) === dirReal) return dirReal;
    }
  }
  throw new Error(`refuse to delete: ${skillDir} is outside known skill roots`);
}

function assertSafeSkillName(skillName: string): string {
  if (typeof skillName !== "string") throw new Error("skillName must be a string");
  const name = skillName.trim();
  if (!name || name === "." || name === "..") throw new Error("skillName must be non-empty");
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.includes("..")) {
    throw new Error(`invalid skillName: ${skillName}`);
  }
  return name;
}

function userSkillRoot(): string {
  return path.join(userHome(), ".code-shell", "skills");
}

function projectSkillRoots(cwd?: string): string[] {
  if (!cwd) throw new Error("project scope requires cwd");
  return [path.join(cwd, ".code-shell", "skills"), path.join(cwd, ".agents", "skills")];
}

export async function installSkillFromDirectory(
  sourceDir: string,
  scope: "user" | "project",
  cwd?: string,
  requestedName?: string,
  beforeCommit?: () => void,
): Promise<InstalledSkill> {
  const installed = await installSharedSkillDirectory(
    sourceDir,
    scope,
    cwd,
    requestedName,
    beforeCommit,
  );
  rememberCodeShellMarkdownPath(installed.filePath);
  return installed;
}

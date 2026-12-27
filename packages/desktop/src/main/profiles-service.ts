/**
 * WorkspaceProfile（数字人）的 desktop main 门面。与 capabilities-service
 * 相同的组合方式：直接 import core host API，per-call 建 SettingsManager。
 * 激活/关闭写的是项目 settings（原子事务在 core），worker 经现有 settings
 * 热重载在下一轮生效 —— 无需额外通知通道。
 */
import {
  SessionManager,
  SettingsManager,
  WorkspaceProfileSchema,
  WORKSPACE_PROFILE_NAME_RE,
  invalidateSkillCache,
  planProfileRequirements,
  scanSkills,
  type WorkspaceProfile,
} from "@cjhyy/code-shell-core";
import {
  formatRequirementPlan,
  installSkillRequirement,
  type RequirementPlanSummary,
  type SkillInstallRunner,
} from "./profile-requirements-service.js";
import { probeProfileTools } from "./profile-tool-probe.js";
import {
  parseExternalRuntimeProfileChoice,
  persistedProfileChoice,
  profileChoiceKey,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  activateWorkspaceProfile,
  addHumanRepo,
  deactivateWorkspaceProfile,
  deleteWorkspaceProfile,
  listHumanRepoDetails,
  listWorkspaceProfiles,
  readAllHumanRepoEntries,
  readWorkspaceProfile,
  removeHumanRepo,
  resolveActiveWorkspaceProfile,
  saveWorkspaceProfile,
  type HumanRepoListEntry,
} from "@cjhyy/code-shell-core/internal";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DIGITAL_HUMAN_CATALOG, type DigitalHumanCatalogEntry } from "./digital-human-catalog.js";
import {
  deleteDigitalHumanTeam,
  listDigitalHumanTeams,
  readDigitalHumanTeam,
  saveDigitalHumanTeam,
} from "./digital-human-team-service.js";
import type {
  DigitalHumanProfileExportResult,
  DigitalHumanProfileImportCommitInput,
  DigitalHumanProfileImportCommitResult,
  DigitalHumanProfileImportPreview,
  ReviewedDigitalHumanProfile,
} from "../shared/digital-human-profile-transfer.js";
import { parseDigitalHumanTeam } from "../shared/digital-human-team.js";
import { stageFileSync } from "./staged-file.js";

export const MAX_PROFILE_DEFINITION_IMPORT_BYTES = 256 * 1024;
const PROFILE_IMPORT_REVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PROFILE_IMPORT_REVIEWS = 16;

const reviewedProfileImports = new Map<
  string,
  ReviewedDigitalHumanProfile & { createdAt: number; owner?: string }
>();

function pruneExpiredProfileImportReviews(now = Date.now()): void {
  for (const [token, review] of reviewedProfileImports) {
    if (now - review.createdAt > PROFILE_IMPORT_REVIEW_TTL_MS) {
      reviewedProfileImports.delete(token);
    }
  }
}

function makeRoomForProfileImportReview(): void {
  pruneExpiredProfileImportReviews();
  while (reviewedProfileImports.size >= MAX_PROFILE_IMPORT_REVIEWS) {
    const oldest = reviewedProfileImports.keys().next().value as string | undefined;
    if (!oldest) break;
    reviewedProfileImports.delete(oldest);
  }
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function ensureRegularExportDirectory(path: string): void {
  const existing = lstatIfPresent(path);
  if (!existing) {
    mkdirSync(path, { mode: 0o700 });
    return;
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error("Digital-human repo export path must be a regular directory");
  }
}

function writeExportArtifact(path: string, content: string): void {
  const existing = lstatIfPresent(path);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("Digital-human repo export destination must be a regular file");
  }
  const staged = stageFileSync(`${path}.${process.pid}.${randomUUID()}.tmp`, content, {
    mode: 0o600,
  });
  try {
    staged.publish(path);
  } finally {
    staged.discard();
  }
}

function readBoundedProfileDefinitionFile(filePath: string): Buffer {
  const pathInfo = lstatSync(filePath);
  if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
    throw new Error("Digital-human profile import must be a regular file");
  }
  if (pathInfo.size > MAX_PROFILE_DEFINITION_IMPORT_BYTES) {
    throw new Error(
      `Digital-human profile definition exceeds ${MAX_PROFILE_DEFINITION_IMPORT_BYTES} bytes`,
    );
  }

  let fd: number | undefined;
  try {
    const flags =
      process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
    fd = openSync(filePath, flags);
    const openedInfo = fstatSync(fd);
    if (!openedInfo.isFile()) {
      throw new Error("Digital-human profile import must be a regular file");
    }
    if (openedInfo.dev !== pathInfo.dev || openedInfo.ino !== pathInfo.ino) {
      throw new Error("Digital-human profile import changed while being opened");
    }
    if (openedInfo.size > MAX_PROFILE_DEFINITION_IMPORT_BYTES) {
      throw new Error(
        `Digital-human profile definition exceeds ${MAX_PROFILE_DEFINITION_IMPORT_BYTES} bytes`,
      );
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const remaining = MAX_PROFILE_DEFINITION_IMPORT_BYTES + 1 - total;
      if (remaining <= 0) {
        throw new Error(
          `Digital-human profile definition exceeds ${MAX_PROFILE_DEFINITION_IMPORT_BYTES} bytes`,
        );
      }
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_PROFILE_DEFINITION_IMPORT_BYTES) {
        throw new Error(
          `Digital-human profile definition exceeds ${MAX_PROFILE_DEFINITION_IMPORT_BYTES} bytes`,
        );
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseProfileDefinition(bytes: Buffer, filePath: string): WorkspaceProfile {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf-8"));
  } catch (error) {
    throw new Error(
      `Invalid digital-human profile JSON in "${basename(filePath)}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  try {
    return WorkspaceProfileSchema.parse(value);
  } catch (error) {
    throw new Error(
      `Invalid digital-human profile definition in "${basename(filePath)}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

function capabilityCounts(
  profile: WorkspaceProfile,
): DigitalHumanProfileImportPreview["capabilityCounts"] {
  const plugins = profile.plugins.length;
  const skills = profile.skills.length;
  const mcp = profile.mcp.length;
  const agents = profile.agents.length;
  return { plugins, skills, mcp, agents, total: plugins + skills + mcp + agents };
}

/** Parse and review a local definition without mutating the profile library. */
export function previewProfileDefinitionImport(
  filePath: string,
  owner?: string,
): DigitalHumanProfileImportPreview {
  if (typeof filePath !== "string" || !filePath) {
    throw new Error("Digital-human profile import requires a file path");
  }
  const profile = parseProfileDefinition(readBoundedProfileDefinitionFile(filePath), filePath);
  makeRoomForProfileImportReview();
  const reviewToken = randomUUID();
  reviewedProfileImports.set(reviewToken, {
    profile,
    sourceFileName: basename(filePath),
    createdAt: Date.now(),
    owner,
  });
  return {
    reviewToken,
    sourceFileName: basename(filePath),
    name: profile.name,
    label: profile.label,
    description: profile.description,
    basePreset: profile.basePreset,
    version: profile.version,
    portableMemory: profile.portableMemory,
    capabilityCounts: capabilityCounts(profile),
    alreadyExists: readWorkspaceProfile(profile.name) !== undefined,
  };
}

/** Commit exactly the Schema-normalized snapshot represented by a review token. */
export function importReviewedProfileDefinition(
  input: DigitalHumanProfileImportCommitInput,
  cwd?: string,
  beforeCommit?: () => void,
  owner?: string,
): DigitalHumanProfileImportCommitResult {
  if (!input || typeof input.reviewToken !== "string" || !input.reviewToken) {
    throw new Error("Digital-human profile import requires a review token");
  }
  if (input.overwrite !== undefined && typeof input.overwrite !== "boolean") {
    throw new Error("Digital-human profile import overwrite must be boolean");
  }
  pruneExpiredProfileImportReviews();
  const reviewed = reviewedProfileImports.get(input.reviewToken);
  if (!reviewed || reviewed.owner !== owner) {
    throw new Error("Digital-human profile import review expired; choose the file again");
  }

  const existing = readWorkspaceProfile(reviewed.profile.name);
  if (existing && input.overwrite !== true) {
    return {
      ok: false,
      alreadyExists: true,
      name: reviewed.profile.name,
      label: reviewed.profile.label,
    };
  }
  // Match the editor save path: overwriting the active project default must
  // refresh its persisted capability snapshot, otherwise the new definition
  // is visible in the library while the project keeps running the old Skills.
  saveProfile(importedProfileDefinition(reviewed.profile), cwd, beforeCommit, {
    createOnly: !existing,
    expected: existing,
  });
  reviewedProfileImports.delete(input.reviewToken);
  return { ok: true, name: reviewed.profile.name, label: reviewed.profile.label };
}

/** Write definition JSON only; portable memory content is deliberately excluded. */
export function exportProfileDefinition(
  name: string,
  filePath: string,
  beforeCommit?: () => void,
): Exclude<DigitalHumanProfileExportResult, { canceled: true }> {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) throw new Error("invalid digital-human profile id");
  if (typeof filePath !== "string" || !filePath) {
    throw new Error("Digital-human profile export requires a file path");
  }
  const profile = readWorkspaceProfile(name);
  if (!profile) throw new Error(`Digital human "${name}" is not installed`);

  const parentInfo = lstatSync(dirname(filePath));
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error("Digital-human profile export destination must be a regular directory");
  }
  const existing = lstatIfPresent(filePath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("Digital-human profile export destination must be a regular file");
  }

  const staged = stageFileSync(
    `${filePath}.${process.pid}.${randomUUID()}.tmp`,
    `${JSON.stringify(profile, null, 2)}\n`,
    { mode: 0o600 },
  );
  try {
    beforeCommit?.();
    staged.publish(filePath);
  } finally {
    staged.discard();
  }
  return {
    canceled: false,
    fileName: basename(filePath),
    name: profile.name,
    label: profile.label,
  };
}

/** Test-only reset for the bounded in-memory review cache. */
export function clearProfileImportReviewsForTests(): void {
  reviewedProfileImports.clear();
}

export interface ProfileListEntry {
  name: string;
  label: string;
  description: string | undefined;
  basePreset: string;
  plugins: string[];
  skills: string[];
  mcp: string[];
  agents: string[];
  mainInstruction: string | undefined;
  requires?: WorkspaceProfile["requires"];
  sourceAccess?: WorkspaceProfile["sourceAccess"];
  active: boolean;
  portableMemory: boolean;
  exclusiveCapabilities: boolean;
  version: string | undefined;
  runtime?: WorkspaceProfile["runtime"];
  runtimeHint?: WorkspaceProfile["runtimeHint"];
  permissionCeiling?: WorkspaceProfile["permissionCeiling"];
}

/**
 * An imported or catalog definition may suggest a runtime, but only the local
 * user approves one: the suggestion is kept as an inert hint. The permission
 * ceiling stays, because it can only narrow.
 */
export function importedProfileDefinition<T extends Partial<WorkspaceProfile>>(profile: T): T {
  const { runtime, runtimeHint, ...rest } = profile;
  const hint = runtime ?? runtimeHint;
  return { ...rest, ...(hint ? { runtimeHint: hint } : {}) } as T;
}

export function listProfiles(cwd?: string): ProfileListEntry[] {
  const active = cwd
    ? resolveActiveWorkspaceProfile({ cwd, settings: new SettingsManager(cwd, "full") })?.name
    : undefined;
  return listWorkspaceProfiles().map((profile) => ({
    name: profile.name,
    label: profile.label,
    description: profile.description,
    basePreset: profile.basePreset,
    plugins: profile.plugins,
    skills: profile.skills,
    mcp: profile.mcp,
    agents: profile.agents,
    mainInstruction: profile.mainInstruction,
    ...(profile.requires ? { requires: profile.requires } : {}),
    ...(profile.sourceAccess !== undefined ? { sourceAccess: profile.sourceAccess } : {}),
    active: profile.name === active,
    portableMemory: profile.portableMemory,
    exclusiveCapabilities: profile.exclusiveCapabilities,
    version: profile.version,
    ...(profile.runtime ? { runtime: profile.runtime } : {}),
    ...(profile.runtimeHint ? { runtimeHint: profile.runtimeHint } : {}),
    ...(profile.permissionCeiling ? { permissionCeiling: profile.permissionCeiling } : {}),
  }));
}

export function activateProfile(cwd: string, name: string, beforeCommit?: () => void): void {
  const settings = new SettingsManager(cwd, "full");
  // Only an exclusive profile needs the inventory (to know what to switch off),
  // and scanning costs a disk walk — so skip it for the union default.
  const profile = readWorkspaceProfile(name);
  const installed = profile?.exclusiveCapabilities
    ? { skills: scanSkills(cwd).map((skill) => skill.name) }
    : undefined;
  activateWorkspaceProfile(settings, name, cwd, installed, beforeCommit);
}

export function deactivateProfile(cwd: string, beforeCommit?: () => void): void {
  const settings = new SettingsManager(cwd, "full");
  deactivateWorkspaceProfile(settings, cwd, beforeCommit);
}

/**
 * Rebind one existing work Session to another digital human. UI-only Sessions
 * do not have a core directory until their first run, so absence is a normal
 * `persisted: false` result; the renderer's Session index remains authoritative
 * until Engine materializes it with the same workspaceProfile.
 */
export function setSessionWorkspaceProfile(
  sessionId: string,
  profileName: string,
  beforeCommit?: () => void,
  profileChoice?: unknown,
): { persisted: boolean } {
  if (profileChoice !== undefined) {
    // Three-state choice: validated before any read, never touches the project default.
    const choice = parseExternalRuntimeProfileChoice(profileChoice)!;
    if (choice.kind === "profile" && readWorkspaceProfile(choice.name)?.name !== choice.name) {
      throw new Error(`Digital human "${choice.name}" does not exist`);
    }
    const sessions = new SessionManager();
    const state = sessions.exists(sessionId) ? sessions.readSessionState(sessionId) : null;
    if (!state) return { persisted: false };
    if (state.kind !== undefined && state.kind !== "work") {
      throw new Error(`session kind ${state.kind} cannot bind a workspace profile`);
    }
    if (profileChoiceKey(persistedProfileChoice(state)) === profileChoiceKey(choice)) {
      return { persisted: true };
    }
    sessions.setSessionProfileChoice(sessionId, choice, beforeCommit);
    return { persisted: true };
  }
  // Empty string = unbind. Binding was one-way before: once a Session had a
  // digital human you could only swap it for another, never go back to the
  // plain project default.
  const clearing = profileName === "";
  if (
    !clearing &&
    (!WORKSPACE_PROFILE_NAME_RE.test(profileName) || !readWorkspaceProfile(profileName))
  ) {
    throw new Error(`Digital human "${profileName}" does not exist`);
  }
  const sessions = new SessionManager();
  if (!sessions.exists(sessionId)) return { persisted: false };
  const state = sessions.readSessionState(sessionId);
  if (!state) return { persisted: false };
  sessions.setSessionWorkspaceProfile(sessionId, clearing ? undefined : profileName, beforeCommit);
  return { persisted: true };
}

export type ProfileCatalogEntry = DigitalHumanCatalogEntry & { installed: boolean };

const CATALOG_CATEGORIES = new Set(["product", "design", "engineering", "quality"]);

function normalizeCategory(value: string | undefined): DigitalHumanCatalogEntry["category"] {
  return value && CATALOG_CATEGORIES.has(value)
    ? (value as DigitalHumanCatalogEntry["category"])
    : "product";
}

/**
 * 广场 = 内置目录（现为空）+ 已注册数字人仓库提供的定义。
 *
 * 内置常量保留只为让远程目录接上来时 IPC 契约不变；实际内容全部来自用户添加的
 * 仓库，见 core 的 catalog-store。
 */
export function listProfileCatalog(): ProfileCatalogEntry[] {
  // Use the same isolated reads as the library. Download still requires an
  // exclusive create, even when the existing entry is unreadable.
  const installed = new Set(listWorkspaceProfiles().map((profile) => profile.name));
  const bundled = DIGITAL_HUMAN_CATALOG.map((entry) => ({
    ...entry,
    installed: installed.has(entry.name),
  }));
  const fromRepos = readAllHumanRepoEntries().entries.map((entry) => ({
    ...entry.profile,
    category: normalizeCategory(entry.category),
    tags: entry.tags,
    samplePrompts: [],
    sourceRepo: entry.sourceRepo,
    installed: installed.has(entry.profile.name),
  }));
  return [...bundled, ...fromRepos];
}

export function installCatalogProfile(name: string, beforeCommit?: () => void): void {
  const bundled = DIGITAL_HUMAN_CATALOG.find((candidate) => candidate.name === name);
  if (bundled) {
    const { category: _c, tags: _t, samplePrompts: _s, ...profile } = bundled;
    saveWorkspaceProfile(
      importedProfileDefinition({ ...profile, basePreset: "general" }),
      beforeCommit,
      { createOnly: true },
    );
    return;
  }
  const fromRepo = readAllHumanRepoEntries().entries.find((entry) => entry.profile.name === name);
  if (!fromRepo) throw new Error(`Unknown digital human catalog entry "${name}"`);
  saveWorkspaceProfile(
    importedProfileDefinition({ ...fromRepo.profile, basePreset: "general" }),
    beforeCommit,
    { createOnly: true },
  );
}

/** 添加一个数字人仓库（克隆/更新）。会写磁盘并访问网络。 */
export async function addProfileRepo(repo: string, beforeCommit?: () => void) {
  return addHumanRepo(repo, beforeCommit);
}

export function removeProfileRepo(repo: string, beforeCommit?: () => void): void {
  removeHumanRepo(repo, beforeCommit);
}

export function listProfileRepos(): HumanRepoListEntry[] {
  return listHumanRepoDetails();
}

/**
 * 把选中的数字人导出成**一个可发布的仓库骨架**（humans.json + humans/<name>/
 * profile.json + README），而不是一份裸 JSON。
 *
 * 单个 JSON 只能靠人肉传文件；生成成仓库布局后，`git init && git push` 出去，
 * 别人填 `owner/repo` 就能装——这是「发布给别人用」缺的那一环。
 *
 * 与 exportProfileDefinition 一致：只写定义，绝不包含可移植记忆内容。
 */
export function exportProfileRepo(
  names: string[],
  destDir: string,
  beforeCommit?: () => void,
): { ok: true; written: string[] } {
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error("Digital-human repo export requires at least one profile");
  }
  if (typeof destDir !== "string" || !destDir) {
    throw new Error("Digital-human repo export requires a destination directory");
  }
  const destInfo = lstatSync(destDir);
  if (destInfo.isSymbolicLink() || !destInfo.isDirectory()) {
    throw new Error("Digital-human repo export destination must be a regular directory");
  }

  const profiles: WorkspaceProfile[] = [];
  for (const name of names) {
    if (!WORKSPACE_PROFILE_NAME_RE.test(name)) throw new Error("invalid digital-human profile id");
    const profile = readWorkspaceProfile(name);
    if (!profile) throw new Error(`Digital human "${name}" is not installed`);
    profiles.push(profile);
  }

  const written: string[] = [];
  const humansDir = join(destDir, "humans");
  beforeCommit?.();
  ensureRegularExportDirectory(humansDir);
  for (const profile of profiles) {
    const dir = join(humansDir, profile.name);
    ensureRegularExportDirectory(dir);
    const target = join(dir, "profile.json");
    writeExportArtifact(target, `${JSON.stringify(profile, null, 2)}\n`);
    written.push(target);
  }

  const manifest = {
    name: basename(destDir),
    description: "codeshell digital humans",
    humans: profiles.map((profile) => ({
      name: profile.name,
      label: profile.label,
      ...(profile.description ? { description: profile.description } : {}),
      path: `./humans/${profile.name}`,
    })),
  };
  const manifestPath = join(destDir, "humans.json");
  writeExportArtifact(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  written.push(manifestPath);

  const readmePath = join(destDir, "README.md");
  const readmeInfo = lstatIfPresent(readmePath);
  if (readmeInfo && (readmeInfo.isSymbolicLink() || !readmeInfo.isFile())) {
    throw new Error("Digital-human repo README destination must be a regular file");
  }
  if (!readmeInfo) {
    const rows = profiles.map((p) => `| ${p.label} | \`${p.name}\` |`).join("\n");
    writeExportArtifact(
      readmePath,
      [
        `# ${basename(destDir)}`,
        "",
        "codeshell 数字人仓库。推到 GitHub 后，别人在",
        "**设置 › 数字人 › 数字人仓库** 填 `owner/repo` 即可安装。",
        "",
        "| 数字人 | ID |",
        "| --- | --- |",
        rows,
        "",
        "> 只包含数字人定义，不含任何可移植记忆内容。",
        "",
      ].join("\n"),
    );
    written.push(readmePath);
  }

  return { ok: true, written };
}

export interface ProfileRequirementPreview extends RequirementPlanSummary {
  profileName: string;
  revision: string;
  /** false → 没有要装的东西，UI 可直接跳过确认。 */
  needsInstall: boolean;
}

/**
 * 算出激活某数字人前要补齐的依赖。**只读**：不装任何东西，供 UI 先展示。
 *
 * 已装 skill 由 core scanner 提供（含 `plugin:skill` 命名空间的插件来源），
 * 因此冲突判断与运行时实际可见的集合一致。
 */
export async function previewProfileRequirements(
  name: string,
  cwd: string,
): Promise<ProfileRequirementPreview> {
  return (await profileRequirementReview(name, cwd)).preview;
}

async function profileRequirementReview(name: string, cwd: string) {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) throw new Error("invalid digital-human profile id");
  const profile = readWorkspaceProfile(name);
  if (!profile) throw new Error(`Digital human "${name}" not found`);

  const installedSkills = scanSkills(cwd).map((skill) => ({
    name: skill.name,
    source: skill.source,
  }));
  const probes = await probeProfileTools(profile.requires?.tools.map((tool) => tool.bin) ?? []);
  const plan = planProfileRequirements(profile.requires, {
    installedSkills,
    toolProbe: (bin) => probes.get(bin) ?? { status: "not-found" },
  });
  const summary = formatRequirementPlan(plan);
  // The two operations run in separate workers. Bind approval to the same
  // destination and exact plan, including changes in which Skills are missing.
  const directory = realpathSync(cwd);
  const { dev, ino } = statSync(directory, { bigint: true });
  const revision = createHash("sha256")
    .update(
      JSON.stringify([name, directory, String(dev), String(ino), plan.skillInstalls, summary]),
    )
    .digest("hex");
  return {
    plan,
    preview: { profileName: name, revision, needsInstall: plan.needsInstall, ...summary },
  };
}

/**
 * 按计划安装依赖。调用方必须已经拿到用户确认——本函数会启动子进程克隆远程仓库。
 *
 * 安装后让 skill 缓存失效，否则刚装的 skill 要等缓存过期才可见。
 */
export async function installProfileRequirements(
  name: string,
  cwd: string,
  expectedRevision: string,
  runner?: SkillInstallRunner,
  beforeCommit?: () => void,
): Promise<{ ok: boolean; errors: string[] }> {
  const { preview, plan } = await profileRequirementReview(name, cwd);
  if (preview.revision !== expectedRevision) {
    throw new Error(
      "The Skill installation plan or project changed. Review the requirements again.",
    );
  }
  const errors: string[] = [];
  // The reviewed batch is accepted once, at its first validated installer invocation.
  let accepted = false;
  const accept = () => {
    if (!accepted) {
      beforeCommit?.();
      accepted = true;
    }
  };
  for (const { requirement } of plan.skillInstalls) {
    const result = await installSkillRequirement(requirement, cwd, runner, accept);
    if (!result.ok) errors.push(`${requirement.repo}: ${result.error}`);
  }
  // 新文件落地后必须让扫描缓存过期，否则本轮仍看不到刚装的 skill。
  invalidateSkillCache();

  // A zero exit code is not proof that the requested Skills landed in a root
  // CodeShell can scan. Verify every named Skill this plan actually tried to
  // install before the renderer shows a success toast or starts a Session.
  const expected = new Set(plan.skillInstalls.flatMap(({ missing }) => missing ?? []));
  if (expected.size > 0) {
    const installedAfter = new Set(
      scanSkills(cwd)
        .filter((skill) => skill.source === "project")
        .map((skill) => skill.name),
    );
    const stillMissing = [...expected].filter((skill) => !installedAfter.has(skill));
    if (stillMissing.length > 0) {
      errors.push(`安装命令已结束，但 CodeShell 仍未发现项目 Skill：${stillMissing.join("、")}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Create or atomically update one user-owned digital-human definition.
 *
 * If it is the selected project's default, refresh the persisted capability
 * snapshot too. Prompt and memory fields are resolved live, but project-default
 * Skills otherwise stay frozen at the last activation.
 */
export function saveProfile(
  profile: WorkspaceProfile,
  cwd?: string,
  beforeCommit?: () => void,
  options: { createOnly?: boolean; expected?: WorkspaceProfile } = {},
): void {
  const refreshActiveProject =
    cwd !== undefined &&
    resolveActiveWorkspaceProfile({
      cwd,
      settings: new SettingsManager(cwd, "full"),
    })?.name === profile.name;
  // `basePreset` remains in the on-disk schema for definition compatibility,
  // but it is not authored by a digital human. Normalize every local/imported
  // save so an old or remote value cannot silently change CodeShell's runtime.
  saveWorkspaceProfile({ ...profile, basePreset: "general" }, beforeCommit, options);
  if (refreshActiveProject && cwd) activateProfile(cwd, profile.name);
}

export interface DeleteProfileOptions {
  cwd?: string;
  clearActiveProject?: boolean;
}

export interface ForceDeleteProfileResult {
  /** Session ids that were unbound (the Sessions themselves are kept). */
  unboundSessions: string[];
  /** Teams that kept existing with this member removed. */
  updatedTeams: string[];
  /** Teams deleted because they would fall below the 2-member minimum. */
  removedTeams: string[];
  clearedProjectDefault: boolean;
}

/**
 * 强制删除：先解除所有引用，再删除定义。
 *
 * 常规 deleteProfile 在被会话或团队引用时拒绝执行，这是合理的默认（引用是用户
 * 的真实工作）。但当用户已经确认「就是要删」时，让他逐个去解绑十几个会话是不必要
 * 的苦工——尤其解绑本身是安全操作：会话完整保留，只是回到项目默认。
 *
 * 绝不删除会话本身。团队若因移除成员跌破 schema 的 2 人下限则整体删除（一人团队
 * 无法保存，留着会变成读不出来的坏文件）；lead 被删则一并清空。
 */
export async function forceDeleteProfile(
  name: string,
  options: DeleteProfileOptions = {},
  beforeCommit?: () => void,
): Promise<ForceDeleteProfileResult> {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) throw new Error("invalid digital-human profile id");
  if (!readWorkspaceProfile(name)) {
    return {
      unboundSessions: [],
      updatedTeams: [],
      removedTeams: [],
      clearedProjectDefault: false,
    };
  }

  // Validate every team that would survive before making any changes. In
  // particular, one unreadable teammate must never turn a rewrite into deletion.
  const affectedTeams = listDigitalHumanTeams().filter(
    (team) => (!team.sourceRepo || team.localOverride) && team.members.includes(name),
  );
  for (const team of affectedTeams) {
    if (team.members.length <= 2) continue;
    for (const other of team.members) {
      if (other !== name && readWorkspaceProfile(other)?.name !== other) {
        throw new Error(`Digital human "${other}" does not exist`);
      }
    }
  }

  // Unbind every Session, archived included — a leftover archived binding would
  // still be a dangling reference after the definition is gone.
  const sessions = new SessionManager();
  const unboundSessions: string[] = [];
  for await (const sessionId of sessions.iterateSessionIdsByWorkspaceProfile(name)) {
    // Persistence errors propagate before teams/settings/the definition are
    // changed. A concurrently selected different profile is left untouched.
    if (sessions.clearSessionWorkspaceProfile(sessionId, name, beforeCommit)) {
      unboundSessions.push(sessionId);
    }
  }

  const updatedTeams: string[] = [];
  const removedTeams: string[] = [];
  for (const team of affectedTeams) {
    // Both team writes invoke this guard under their mutation lock. The
    // asynchronous Session scan may have overlapped a change to the roster.
    const guardTeam = () => {
      beforeCommit?.();
      const current = readDigitalHumanTeam(team.id);
      if (JSON.stringify(current) !== JSON.stringify(parseDigitalHumanTeam(team))) {
        throw new Error(`Team "${team.name}" changed during profile deletion`);
      }
    };
    const members = team.members.filter((member) => member !== name);
    if (members.length < 2) {
      deleteDigitalHumanTeam(team.id, guardTeam);
      removedTeams.push(team.name);
      continue;
    }
    const { lead: _previousLead, ...rest } = team;
    saveDigitalHumanTeam(
      {
        ...rest,
        members,
        ...(team.lead && team.lead !== name ? { lead: team.lead } : {}),
      },
      guardTeam,
    );
    updatedTeams.push(team.name);
  }

  let clearedProjectDefault = false;
  if (options.cwd) {
    const settings = new SettingsManager(options.cwd, "full");
    if (resolveActiveWorkspaceProfile({ cwd: options.cwd, settings })?.name === name) {
      deactivateWorkspaceProfile(settings, options.cwd, beforeCommit);
      clearedProjectDefault = true;
    }
  }

  for await (const _sessionId of sessions.iterateSessionIdsByWorkspaceProfile(name)) {
    throw new Error(`Session bindings changed; profile ${name} was preserved`);
  }
  if (
    listDigitalHumanTeams().some(
      (team) => (!team.sourceRepo || team.localOverride) && team.members.includes(name),
    )
  )
    throw new Error(`Team bindings changed during profile deletion`);
  deleteWorkspaceProfile(name, beforeCommit);
  return { unboundSessions, updatedTeams, removedTeams, clearedProjectDefault };
}

/**
 * Remove one library profile without leaving the active project or a team with
 * an immediately dangling reference. Other projects are resolved defensively
 * by core if they still contain an old profile id.
 */
export interface BlockingSession {
  id: string;
  /** 会话标题；未命名会话为 undefined，UI 退回显示 id。 */
  title?: string;
  /** 会话所在工作区，用于区分不同项目里的同名对话。 */
  workspace?: string;
}

export interface ProfileDeletionPreview {
  name: string;
  /** false → 存在硬阻塞，删除必定失败，UI 不该再弹「确认删除」。 */
  canDelete: boolean;
  /** 仍引用该数字人的团队名。 */
  blockingTeams: string[];
  /**
   * 仍绑定该数字人的会话（最多 6 条），带标题与工作区。
   *
   * 只给 id 的话提示等于「仍有 3 个会话」——用户无法据此找到要解绑的是哪几个对话。
   */
  blockingSessions: BlockingSession[];
  /** Total affected by force deletion, including archived Sessions. */
  forceUnbindCount: number;
  /** 是当前项目默认——可恢复，删除时自动解绑，属提示而非阻塞。 */
  isActiveProjectDefault: boolean;
}

/**
 * 删除前的只读预检。
 *
 * deleteProfile 会在被团队或 Session 引用时抛错，但那发生在用户已经点过
 * 「确认删除」之后，且错误是带 Session id 的英文原文——用户既看不懂也无法据此
 * 行动。这里把同样的判断提前，让 UI 在确认框里就说清为什么删不了。
 */
export async function previewProfileDeletion(
  name: string,
  cwd?: string,
): Promise<ProfileDeletionPreview> {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) throw new Error("invalid digital-human profile id");

  const blockingTeams = listDigitalHumanTeams()
    .filter((team) => (!team.sourceRepo || team.localOverride) && team.members.includes(name))
    .map((team) => team.name);
  const sessions = new SessionManager();
  const blockingSessions: BlockingSession[] = sessions
    .findSessionIdsByWorkspaceProfile(name, 6, { includeArchived: false })
    .map((id) => {
      const state = sessions.readSessionState(id) as { title?: unknown; cwd?: unknown } | undefined;
      const title =
        typeof state?.title === "string" && state.title.trim() ? state.title : undefined;
      const workspace = typeof state?.cwd === "string" && state.cwd ? state.cwd : undefined;
      return { id, ...(title ? { title } : {}), ...(workspace ? { workspace } : {}) };
    });

  let isActiveProjectDefault = false;
  if (cwd) {
    try {
      const settings = new SettingsManager(cwd, "full");
      isActiveProjectDefault = resolveActiveWorkspaceProfile({ cwd, settings })?.name === name;
    } catch {
      // 读不到项目 settings 不该让预检失败——它只是少一条提示。
    }
  }

  const canDelete = blockingTeams.length === 0 && blockingSessions.length === 0;
  let forceUnbindCount = 0;
  if (!canDelete) {
    for await (const _id of sessions.iterateSessionIdsByWorkspaceProfile(name)) {
      forceUnbindCount++;
    }
  }
  return {
    name,
    canDelete,
    forceUnbindCount,
    blockingTeams,
    blockingSessions,
    isActiveProjectDefault,
  };
}

export function deleteProfile(
  name: string,
  options: DeleteProfileOptions = {},
  beforeCommit?: () => void,
): void {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) throw new Error("invalid digital-human profile id");
  if (!readWorkspaceProfile(name)) return;

  const referencingTeams = listDigitalHumanTeams().filter(
    (team) => (!team.sourceRepo || team.localOverride) && team.members.includes(name),
  );
  if (referencingTeams.length > 0) {
    throw new Error(
      `Digital human "${name}" is still used by team${
        referencingTeams.length > 1 ? "s" : ""
      }: ${referencingTeams.map((team) => team.name).join(", ")}`,
    );
  }

  const referencingSessions = new SessionManager().findSessionIdsByWorkspaceProfile(name, 6, {
    includeArchived: false,
  });
  if (referencingSessions.length > 0) {
    throw new Error(
      `Digital human "${name}" is still bound to active Session${
        referencingSessions.length > 1 ? "s" : ""
      }: ${referencingSessions.join(", ")}. Archive or delete those Sessions first.`,
    );
  }

  if (options.cwd) {
    const settings = new SettingsManager(options.cwd, "full");
    const active = resolveActiveWorkspaceProfile({ cwd: options.cwd, settings })?.name;
    if (active === name) {
      if (!options.clearActiveProject) {
        throw new Error(`Digital human "${name}" is the active project default`);
      }
      deactivateWorkspaceProfile(settings, options.cwd, beforeCommit);
    }
  }

  deleteWorkspaceProfile(name, beforeCommit);
}

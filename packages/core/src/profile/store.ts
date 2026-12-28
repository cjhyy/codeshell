/**
 * 全局数字人库：~/.code-shell/profiles/<name>/profile.json。
 * 路径一律经 codeShellHome() 解析（CODE_SHELL_HOME / identity dataRoot 生效）。
 * core 不内置任何领域 profile；样例见 docs/examples/workspace-profile-sample.md。
 */
import { readBoundedRegularFile } from "../utils/bounded-file.js";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, opendirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { logger } from "../logging/logger.js";
import { acquireFileLock, replacePrivateFile } from "../utils/file-mutex.js";
import { codeShellHome } from "../utils/paths.js";
import {
  WORKSPACE_PROFILE_NAME_RE,
  WorkspaceProfileSchema,
  type WorkspaceProfile,
  type WorkspaceProfileInput,
} from "./types.js";

const MAX_PROFILE_FILE_BYTES = 256 * 1024;
const MAX_PROFILE_LIBRARY_ENTRIES = 10_000;

export function workspaceProfilesRoot(): string {
  return join(codeShellHome(), "profiles");
}

/** 该数字人的根目录 —— 同时也是它可移植记忆层的 MemoryManager baseDir。 */
export function workspaceProfileDir(name: string): string {
  return join(workspaceProfilesRoot(), name);
}

function isContained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function checkedProfilesRoot(create = false): string | undefined {
  const root = workspaceProfilesRoot();
  let info = lstatIfPresent(root);
  if (!info && create) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    info = lstatSync(root);
  }
  if (!info) return undefined;

  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Invalid workspace profiles root: ${root}`);
  }
  return root;
}

function checkedProfileDirectory(name: string, create = false): string | undefined {
  const root = checkedProfilesRoot(create);
  if (!root) return undefined;

  const dir = join(root, name);
  let info = lstatIfPresent(dir);
  if (!info && create) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    info = lstatSync(dir);
  }
  if (!info) return undefined;

  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Invalid workspace profile directory: ${dir}`);
  }
  if (!isContained(realpathSync(root), realpathSync(dir))) {
    throw new Error(`Workspace profile directory escapes the profiles root: ${dir}`);
  }
  return dir;
}

function checkedProfileFile(name: string): string | undefined {
  const dir = checkedProfileDirectory(name);
  if (!dir) return undefined;

  const path = join(dir, "profile.json");
  const info = lstatIfPresent(path);
  if (!info) return undefined;
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_PROFILE_FILE_BYTES) {
    throw new Error(`Invalid workspace profile file: ${path}`);
  }
  return path;
}

export function readWorkspaceProfile(name: string): WorkspaceProfile | undefined {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) return undefined;
  const path = join(workspaceProfileDir(name), "profile.json");
  try {
    const checkedPath = checkedProfileFile(name);
    if (!checkedPath) return undefined;
    const bytes = readBoundedRegularFile(
      checkedPath,
      MAX_PROFILE_FILE_BYTES,
      "workspace profile file is too large",
    );
    return WorkspaceProfileSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    throw new Error(
      `Invalid workspace profile "${name}" at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function listWorkspaceProfiles(): WorkspaceProfile[] {
  const root = checkedProfilesRoot();
  if (!root) return [];
  const out: WorkspaceProfile[] = [];
  const directory = opendirSync(root);
  let seen = 0;
  try {
    for (;;) {
      const entry = directory.readSync();
      if (!entry) break;
      seen += 1;
      if (seen > MAX_PROFILE_LIBRARY_ENTRIES) {
        throw new Error("Workspace profile library contains too many entries");
      }
      if (!entry.isDirectory()) {
        if (entry.isSymbolicLink()) {
          logger.warn("profile.library_entry_invalid", {
            cat: "profile",
            name: entry.name,
            error: "symbolic links are not allowed",
          });
        }
        continue;
      }
      try {
        const profile = readWorkspaceProfile(entry.name);
        if (profile) out.push(profile);
      } catch (error) {
        logger.warn("profile.library_entry_invalid", {
          cat: "profile",
          name: entry.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    directory.closeSync();
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 原子写（tmp+rename），与 SettingsManager 的写法一致。
 *
 * 接收 `WorkspaceProfileInput`（而不是解析后的 `WorkspaceProfile`）：这个函数
 * 本来就会 `parse()`，所以带 default 的字段由 schema 负责填。用输出类型标注会
 * 让调用方必须手写它们，也会在 schema 新增带 default 的字段时把所有调用方一起
 * 弄红——尽管运行时完全没变。
 */
export function saveWorkspaceProfile(
  profile: WorkspaceProfileInput,
  beforeCommit?: () => void,
  options: { createOnly?: boolean; expected?: WorkspaceProfile } = {},
): void {
  const parsed = WorkspaceProfileSchema.parse(profile);
  const dir = checkedProfileDirectory(parsed.name, true);
  if (!dir) throw new Error(`Could not create workspace profile directory for "${parsed.name}"`);
  const path = join(dir, "profile.json");
  const existing = lstatIfPresent(path);
  if (existing && options.createOnly)
    throw new Error(`Digital human "${parsed.name}" already exists`);
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_PROFILE_FILE_BYTES) {
    throw new Error("workspace profile file is too large");
  }
  // The comparison and publication of an edit must share the same lock.
  // A new entry instead uses exclusive publication to resolve competing creates.
  const release = existing ? acquireFileLock(path) : undefined;
  try {
    const current = existing ? readWorkspaceProfile(parsed.name) : undefined;
    if (
      options.expected &&
      JSON.stringify(current) !== JSON.stringify(WorkspaceProfileSchema.parse(options.expected))
    ) {
      throw new Error(`Digital human "${parsed.name}" changed. Reopen the editor before saving.`);
    }
    // Invalid entries are hidden from the editor. A new profile with the same
    // name must not silently destroy a file that may still be recoverable.
    if (existing && current?.name !== parsed.name) {
      throw new Error(`Invalid workspace profile file: ${path}`);
    }
    replacePrivateFile(
      path,
      `${path}.${process.pid}.${randomUUID()}.tmp`,
      serialized,
      beforeCommit,
      existing ? "private" : "exclusive",
    );
  } finally {
    release?.();
  }
}

/** 删除前再次执行目录 containment 校验；不会跟随 profile 目录 symlink。 */
export function deleteWorkspaceProfile(name: string, beforeCommit?: () => void): boolean {
  if (!WORKSPACE_PROFILE_NAME_RE.test(name)) return false;
  const dir = checkedProfileDirectory(name);
  if (!dir) return false;
  beforeCommit?.();
  rmSync(dir, { recursive: true, force: true });
  return true;
}

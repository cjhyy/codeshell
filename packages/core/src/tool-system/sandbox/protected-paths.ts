import { type Dirent, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CODE_SHELL_DATA_DIRS,
  GIT_CONTROL_DIR,
  GIT_CONTROL_FILES,
  PROTECTED_DIR_NAMES,
  PROTECTED_FILE_NAMES,
} from "../protected-names.js";

/** Told to the model with every refusal, since a tool may only report "not permitted". */
export const PROTECTED_PATHS_HINT =
  " Git config and hooks, CodeShell settings and the settings of agents and editors " +
  "(.code-shell, .claude, .codex, .vscode, .husky, .mcp.json and the like) are always " +
  "read-only here, because they decide what runs outside the sandbox. Do not look for " +
  "another way to change them. If the task needs such a change, give the user the exact " +
  "command to run themselves, or ask them to turn the sandbox off in Settings first.";

/** Git keeps the state of a linked worktree in `.git/worktrees/<name>`. */
const WORKTREE_STATE = /[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/;
/** What ties a linked worktree to its repository. */
const WORKTREE_LINKS = ["config.worktree", "commondir", "gitdir"];

/**
 * The links in `root` when it is the state of a linked worktree. A child that works in
 * one may write the rest of it to commit.
 */
export function worktreeLinks(root: string): string[] {
  return WORKTREE_STATE.test(root) ? WORKTREE_LINKS.map((name) => join(root, name)) : [];
}

/** The Git directories of the submodules checked out in the repository at `root`. */
export function submoduleGitDirs(root: string): string[] {
  const found: string[] = [];
  const pending = [join(root, ".git", "modules")];
  for (let visits = 0; pending.length > 0 && visits < 1_000; visits++) {
    const dir = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some(({ name }) => name === "HEAD")) {
      found.push(dir);
      pending.push(join(dir, "modules"));
    } else {
      // A submodule named `libs/one` lies one level deeper.
      for (const entry of entries) if (entry.isDirectory()) pending.push(join(dir, entry.name));
    }
  }
  return found;
}

const escapeRegex = (text: string): string => text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

/** `name` in every spelling that a default macOS volume takes for the same file. */
function spellings(name: string): string {
  return Array.from(name, (ch) => {
    if (ch === "s") return "([sS]|\u017f)";
    if (ch === "k") return "([kK]|\u212a)";
    return /[a-z]/.test(ch) ? `[${ch}${ch.toUpperCase()}]` : escapeRegex(ch);
  }).join("");
}
const anyOf = (names: readonly string[]): string => `(${names.map(spellings).join("|")})`;

const regex = (pattern: string): string => `(regex ${JSON.stringify(pattern)})`;
const literal = (path: string): string => `(literal ${JSON.stringify(path)})`;
const except = (filter: string, ...exceptions: string[]): string =>
  `(require-all ${filter} ${exceptions.map((other) => `(require-not ${other})`).join(" ")})`;
const deny = (operation: string, filters: string[]): string =>
  filters.length > 0 ? `(deny ${operation}\n  ${filters.join("\n  ")})` : "";

/** What Git reads program names from, below a Git directory. A change goes through `.lock`. */
const GIT_CONTROL =
  `(${anyOf(GIT_CONTROL_FILES)}(\\.${spellings("lock")})?|${spellings("info")}` +
  `|${spellings(GIT_CONTROL_DIR)}(/.*)?)`;

/** Seatbelt rules that keep the protected files below a workspace root as they are. */
function workspaceRules(root: string): string {
  const base = `^${root === "/" ? "" : escapeRegex(root)}/`;
  const anywhere = `${base}(.*/)?`;
  const git = `${anywhere}${spellings(".git")}`;
  // `.git` and `.code-shell` have rules of their own.
  const settings = anyOf(
    [...PROTECTED_DIR_NAMES, ...PROTECTED_FILE_NAMES].filter(
      (name) => name !== ".git" && name !== ".code-shell",
    ),
  );
  // Claude Code keeps worktrees here; they are ordinary checkouts.
  const checkouts = `${anywhere}\\.claude/worktrees`;
  // Packages ship their authors' editor and Git files, and nothing reads them there.
  const packages = regex(`${base}(\\.claude/worktrees/[^/]+/)?([^./][^/]*/)*node_modules/`);
  const links = anyOf(WORKTREE_LINKS);
  return [
    deny("file-write*", [
      except(regex(`${anywhere}${settings}(/.*)?$`), regex(`${checkouts}(/|$)`), packages),
      except(regex(`${checkouts}/[^/]+/(.*/)?${settings}(/.*)?$`), packages),
      regex(`${git}(/${GIT_CONTROL})?$`),
      regex(`${git}/worktrees(/[^/]+(/${links}(\\.lock)?)?)?$`),
      // A branch of a submodule may be called `config`.
      except(regex(`${git}/modules/(.*/)?${GIT_CONTROL}$`), regex(`${git}/modules/.*/refs/`)),
      regex(`${anywhere}${spellings(".code-shell")}(/.*)?$`),
    ]),
    `(allow file-write* ${regex(`${base}\\.code-shell/(${CODE_SHELL_DATA_DIRS.join("|")})(/.*)?$`)})`,
  ].join("\n");
}

/**
 * Seatbelt write rules. The last rule that matches a path decides, so a wider root comes
 * before a narrower one: a path the user lists on its own stays writable even where it
 * would be protected as a part of the workspace.
 */
export function seatbeltWriteRules(
  writableRoots: readonly string[],
  workspaceRoots: readonly string[],
): string {
  const writable = new Set(writableRoots);
  const workspaces = new Set(workspaceRoots);
  const rules: string[] = [];
  /** Moving one of these away would take the files below it out of the rules. */
  const fixed = new Set<string>();
  for (const root of [...new Set([...writable, ...workspaces])].sort(
    (a, b) => a.length - b.length,
  )) {
    if (writable.has(root)) rules.push(`(allow file-write* (subpath ${JSON.stringify(root)}))`);
    if (!workspaces.has(root)) {
      rules.push(
        deny(
          "file-write*",
          worktreeLinks(root).flatMap((path) => [literal(path), literal(`${path}.lock`)]),
        ),
      );
      continue;
    }
    rules.push(workspaceRules(root));
    for (const dir of [root, ...submoduleGitDirs(root)]) {
      for (let path = dir; path !== dirname(path); path = dirname(path)) fixed.add(path);
    }
  }
  rules.push(deny("file-write-unlink", [...fixed].map(literal)));
  return rules.filter(Boolean).join("\n");
}

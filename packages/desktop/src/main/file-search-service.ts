/**
 * File search for the @-mention popover in the composer.
 *
 * Two list strategies, chosen per repo:
 *   1. `git ls-files` when cwd is inside a git repo — respects .gitignore
 *      automatically, fast on huge trees.
 *   2. Recursive `fs.readdir` walk with a small ignore list (node_modules,
 *      .git, dist, build) as a fallback for non-git folders, and for untrusted
 *      ones whose own Git configuration runs programs.
 *
 * The full file list is cached per-cwd for 15 seconds so successive
 * keystrokes after `@` don't re-walk the tree. Matching is a cheap
 * subsequence fuzzy filter scored by match position + filename hit.
 */
import { spawn } from "node:child_process";
import { sep, basename } from "node:path";
import { repositoryGit } from "@cjhyy/code-shell-core/internal";
import { createWorkspaceFileScope } from "@cjhyy/code-shell-host/workspace-files";

export interface FileSearchHit {
  /** Path relative to cwd (forward-slashes). */
  path: string;
  /** Just the basename, for display weight. */
  name: string;
  kind: "file" | "dir";
  size?: number;
  mime?: string;
}

export interface ProjectFileSearchHit extends FileSearchHit {
  rootId: string;
}

export interface ProjectSearchRoot {
  id: string;
  path: string;
}

interface CacheEntry {
  entries: SearchEntry[];
  fetchedAt: number;
}

interface SearchEntry {
  path: string;
  kind: "file" | "dir";
}

const CACHE_TTL_MS = 15_000;
export const MAX_HITS = 30;
const cache = new Map<string, CacheEntry>();

function normalize(p: string): string {
  return sep === "\\" ? p.replace(/\\/g, "/") : p;
}

const GIT_LS_TIMEOUT_MS = 5_000;

async function listViaGit(cwd: string, trusted?: boolean): Promise<SearchEntry[] | null> {
  const list = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const git = await repositoryGit(cwd, list, trusted).catch(() => null);
  if (!git) return null;
  return new Promise((resolve) => {
    const proc = spawn(git.file, git.args, { cwd, env: git.env, windowsHide: true });
    let out = "";
    let settled = false;
    const done = (value: SearchEntry[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    // Without a timeout a hung git (huge repo, FS stall, credential prompt)
    // would leave this Promise pending forever — the @-mention search hangs and
    // the git process leaks. Kill it and fall back to the directory walk.
    const timer = setTimeout(() => {
      proc.kill();
      done(null);
    }, GIT_LS_TIMEOUT_MS);
    // Decode across stream chunks before splitting the unquoted NUL records.
    // Newlines, tabs and surrounding spaces can all be part of a real filename.
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    proc.stderr.on("data", () => {
      /* drained to avoid backpressure */
    });
    proc.on("error", () => done(null));
    proc.on("close", (code) => {
      if (code !== 0) {
        done(null);
        return;
      }
      done(entriesFromGitFiles(out.split("\0").filter((file) => file.length > 0)));
    });
  });
}

function entriesFromGitFiles(files: string[]): SearchEntry[] {
  const out = new Map<string, SearchEntry>();
  for (const file of files) {
    const normalized = normalize(file);
    out.set(normalized, { path: normalized, kind: "file" });
    const parts = normalized.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (dir) out.set(dir, { path: dir, kind: "dir" });
    }
  }
  return [...out.values()];
}

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  ".cache",
  "coverage",
  ".vscode",
  ".idea",
]);
const MAX_WALK_ENTRIES = 20_000;

async function loadFileList(
  cwd: string,
  signal?: AbortSignal,
  trusted?: boolean,
): Promise<SearchEntry[]> {
  signal?.throwIfAborted();
  const now = Date.now();
  const cached = cache.get(cwd);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) return cached.entries;

  const workspace = createWorkspaceFileScope(cwd, { searchOnlyAncestors: true });
  try {
    const root = await workspace.locate("");
    // Git returns index names, including tracked links and missing files. Verify
    // the workspace around that enumeration without dereferencing its results.
    const git = await listViaGit(root.path, trusted);
    signal?.throwIfAborted();
    let entries: SearchEntry[];
    if (git) {
      entries = git;
      await root.verify();
    } else {
      const scanned = await root.scanTree({
        maxEntries: MAX_WALK_ENTRIES,
        signal,
        allowEntry: ({ name, kind }) =>
          !IGNORE_DIRS.has(name) &&
          (kind !== "directory" || !name.startsWith(".") || name === ".env"),
      });
      entries = scanned.map(({ path, kind }) => ({
        path,
        kind: kind === "directory" ? "dir" : "file",
      }));
    }
    signal?.throwIfAborted();
    cache.set(cwd, { entries, fetchedAt: now });
    return entries;
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

/**
 * Subsequence fuzzy match. Returns a score (lower = better) or null.
 * Matches in the basename are preferred over directory hits.
 */
export function fuzzyScore(query: string, candidate: string): number | null {
  if (!query) return candidate.length; // any file ranks by path length when no query
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();

  // Cheap substring win — common case ("App.tsx").
  const idx = c.indexOf(q);
  if (idx !== -1) {
    const base = basename(c);
    const baseIdx = base.indexOf(q);
    // Big bonus when the substring lands in the basename.
    const baseBonus = baseIdx !== -1 ? -200 + baseIdx : 0;
    return idx + candidate.length / 1000 + baseBonus;
  }

  // Fall back to subsequence — every char of q in order in c.
  let ci = 0;
  let last = -1;
  let score = 0;
  for (const ch of q) {
    const found = c.indexOf(ch, ci);
    if (found === -1) return null;
    score += found - last;
    last = found;
    ci = found + 1;
  }
  return score + candidate.length / 1000;
}

/** Search every project root in declaration order, then globally rank the merged result. */
export async function searchProjectFiles(
  roots: readonly ProjectSearchRoot[],
  query: string,
  search: (cwd: string, query: string) => Promise<FileSearchHit[]> = searchFiles,
): Promise<ProjectFileSearchHit[]> {
  const merged = new Map<string, { hit: ProjectFileSearchHit; score: number }>();
  for (const root of roots) {
    const hits = await search(root.path, query);
    for (const hit of hits) {
      const key = `${root.id}\0${hit.path}`;
      if (merged.has(key)) continue;
      const score = fuzzyScore(query.trim(), hit.path);
      if (score === null) continue;
      merged.set(key, {
        hit: { ...hit, rootId: root.id },
        score: score + (hit.kind === "dir" ? -0.05 : 0),
      });
    }
  }
  return [...merged.values()]
    .sort((a, b) => a.score - b.score || a.hit.path.localeCompare(b.hit.path))
    .slice(0, MAX_HITS)
    .map(({ hit }) => hit);
}

/** `trusted` decides for a folder that has no decision of its own to look up. */
export async function searchFiles(
  cwd: string,
  query: string,
  signal?: AbortSignal,
  trusted?: boolean,
): Promise<FileSearchHit[]> {
  if (!cwd || typeof cwd !== "string") return [];
  const entries = await loadFileList(cwd, signal, trusted);
  const q = query.trim();
  const scored: { entry: SearchEntry; score: number }[] = [];
  for (const entry of entries) {
    const s = fuzzyScore(q, entry.path);
    if (s !== null) scored.push({ entry, score: s + (entry.kind === "dir" ? -0.05 : 0) });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, MAX_HITS).map((h) => ({
    path: h.entry.path,
    name: basename(h.entry.path),
    kind: h.entry.kind,
  }));
}

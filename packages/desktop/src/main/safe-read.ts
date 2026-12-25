import { realpathSync } from "node:fs";
import * as path from "node:path";

/**
 * Guard for renderer-supplied file paths handed to readSkillBody/readAgentBody.
 *
 * Those handlers fs.readFile whatever path the renderer sends; legitimate
 * paths always come from listSkills/listAgents. Listing code registers the
 * canonical path here, and read handlers only accept that exact canonical path.
 * This rejects arbitrary `.code-shell/.../*.md` strings, `..` traversal that
 * resolves elsewhere, and stale paths that were never listed.
 */
const listedMarkdownPaths = new Set<string>();

function canonicalCodeShellMarkdownPath(filePath: string): string {
  const resolved = realpathSync(path.resolve(filePath));
  const segments = resolved.split(path.sep);
  // `.agents/skills` is the canonical install location for `npx skills add`;
  // .code-shell/skills/<name> is symlinked to it, so realpathSync resolves the
  // physical path into `.agents`. A project may also keep its skills in
  // `.claude/skills` and link them from `.agents/skills`, to share one copy
  // with Claude Code. Accept any of these root markers. The per-path
  // allowlist below (assert…) is the real gate against arbitrary reads; this
  // segment check only rejects paths that resolve nowhere near a skills dir.
  const hasSharedSkillsRoot = segments.some(
    (segment, index) =>
      (segment === ".agents" || segment === ".claude") && segments[index + 1] === "skills",
  );
  if (!segments.includes(".code-shell") && !hasSharedSkillsRoot) {
    throw new Error(`refusing to read path outside .code-shell: ${filePath}`);
  }
  if (!resolved.toLowerCase().endsWith(".md")) {
    throw new Error(`refusing to read non-markdown file: ${filePath}`);
  }
  return resolved;
}

export function rememberCodeShellMarkdownPath(filePath: string): void {
  listedMarkdownPaths.add(canonicalCodeShellMarkdownPath(filePath));
}

/**
 * For listings: grants reading a found file, or reports false when it is not
 * readable here, so the caller skips that one entry instead of failing the list.
 */
export function tryRememberCodeShellMarkdownPath(filePath: string): boolean {
  try {
    rememberCodeShellMarkdownPath(filePath);
    return true;
  } catch (error) {
    console.warn(`[safe-read] skipped ${filePath}: ${(error as Error).message}`);
    return false;
  }
}

export function assertCodeShellMarkdownPath(filePath: string): void {
  const resolved = canonicalCodeShellMarkdownPath(filePath);
  if (!listedMarkdownPaths.has(resolved)) {
    throw new Error(`refusing to read unlisted markdown path: ${filePath}`);
  }
}

export function _resetCodeShellMarkdownPathAllowlistForTests(): void {
  listedMarkdownPaths.clear();
}

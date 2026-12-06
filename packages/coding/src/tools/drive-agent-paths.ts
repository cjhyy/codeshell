import { existsSync, realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { enforcePathPolicyWithApproval, type ToolContext } from "@cjhyy/code-shell-core/extension";

export async function authorizeDrivePaths(
  paths: readonly string[],
  operation: "read" | "write",
  context?: ToolContext,
): Promise<string | null> {
  for (const target of new Set(paths)) {
    const blocked = await enforcePathPolicyWithApproval(target, operation, context);
    if (blocked) return blocked;
  }
  return null;
}

export function resolveAttachmentPaths(raw: unknown, cwd: string): { paths: string[]; error?: string } {
  if (raw === undefined) return { paths: [] };
  if (!Array.isArray(raw))
    return { paths: [], error: "attachmentPaths must be an array of strings" };
  const cwdReal = realpathSync(cwd);
  const paths: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { paths: [], error: "attachmentPaths must contain only non-empty strings" };
    }
    const candidate = resolve(cwd, item);
    if (!existsSync(candidate)) return { paths: [], error: `attachment path not found: ${item}` };
    const real = realpathSync(candidate);
    const rel = relative(cwdReal, real);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
      return { paths: [], error: `attachment path is outside cwd: ${item}` };
    }
    const info = statSync(real);
    if (!info.isFile()) return { paths: [], error: `attachment path is not a file: ${item}` };
    paths.push(real);
  }
  return { paths };
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function resolveAdditionalReadDirs(
  raw: unknown,
  cwd: string,
  writable: boolean,
): { directories: string[]; error?: string } {
  if (raw === undefined) return { directories: [] };
  if (!Array.isArray(raw)) {
    return { directories: [], error: "additionalReadDirs must be an array of strings" };
  }
  const containmentRoot = realpathSync(cwd);
  const seen = new Set<string>();
  const directories: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return {
        directories: [],
        error: "additionalReadDirs must contain only non-empty strings",
      };
    }
    const candidate = resolve(cwd, item);
    if (!existsSync(candidate)) {
      return { directories: [], error: `additional read directory not found: ${item}` };
    }
    const real = realpathSync(candidate);
    if (!statSync(real).isDirectory()) {
      return { directories: [], error: `additional read path is not a directory: ${item}` };
    }
    if (!isPathInside(containmentRoot, real) && writable) {
      return {
        directories: [],
        error:
          "additionalReadDirs outside cwd require permissionMode:'default'; refusing to widen a writable DriveAgent run",
      };
    }
    if (!seen.has(real)) {
      seen.add(real);
      directories.push(real);
    }
  }
  return { directories };
}

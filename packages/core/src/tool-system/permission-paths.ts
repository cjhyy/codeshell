import { isAbsolute, relative, resolve, sep } from "node:path";
import { canonicalPath } from "../workspace/canonical-key.js";
import type { PermissionRule } from "../types.js";

/** The paths that one file rule must cover, including both sides of a move. */
function targets(tool: string, args: Record<string, unknown>, key: string): string[] | undefined {
  if (tool === "ApplyPatch" && (key === "file_path" || key === "path")) {
    const files: string[] = [];
    for (const line of String(args.patch ?? "").split(/\r?\n/)) {
      const header = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line.trim());
      if (header) files.push(header[1]!);
    }
    return files;
  }
  if (key === "path" && (tool === "Grep" || tool === "Glob")) return [String(args.path ?? ".")];
  if (key === "file_path" && ["Read", "Write", "Edit", "NotebookEdit"].includes(tool))
    return [String(args.file_path ?? "")];
  return undefined;
}

const slash = (path: string) => (sep === "/" ? path : path.replaceAll(sep, "/"));

/** If a restriction itself names a link, compare the real directory as well. */
function literalDirectory(pattern: string): string | undefined {
  const text = pattern.replace(/^\^/, "");
  const prefix = text.split(/[\\^$.*+?()[\]|{}]/, 1)[0]!;
  const end = prefix.lastIndexOf("/");
  return end > 0 ? prefix.slice(0, end) : undefined;
}

/**
 * A grant covers only the resolved destination. Denials and questions also
 * recognise the submitted spelling and any link named in the rule. A relative
 * rule is relative to this Session's workspace, never the process directory.
 */
export function pathRuleMatches(
  rule: PermissionRule,
  tool: string,
  args: Record<string, unknown>,
  key: string,
  pattern: string | RegExp,
  cwd: string,
  match: (pattern: string | RegExp, value: string) => boolean,
): boolean | undefined {
  const files = targets(tool, args, key);
  if (!files) return undefined;
  const granting = rule.decision === "allow";
  const root = canonicalPath(cwd);
  const folder = tool === "Grep" || tool === "Glob";
  const directory = !granting && typeof pattern === "string" ? literalDirectory(pattern) : undefined;
  const matches = (file: string) => {
    if (!file || file.includes("\0")) return !granting;
    const resolved = canonicalPath(resolve(cwd, file));
    const within = relative(root, resolved);
    const paths = new Set([slash(resolved)]);
    if (!isAbsolute(within) && within !== ".." && !within.startsWith(".." + sep))
      paths.add(slash(within || "."));
    if (!granting) {
      paths.add(file);
      paths.add(slash(resolve(cwd, file)));
      if (directory) {
        const suffix = relative(canonicalPath(resolve(cwd, directory)), resolved);
        if (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep))
          paths.add(directory + (suffix ? "/" + slash(suffix) : ""));
      }
    }
    for (const path of paths) {
      if (match(pattern, path) || (folder && match(pattern, path + "/"))) return true;
      if (!granting && typeof pattern === "string" && (process.platform === "darwin" || process.platform === "win32")) {
        if (match(pattern.toLowerCase(), path.toLowerCase())) return true;
      }
    }
    return false;
  };
  return granting ? files.length > 0 && files.every(matches) : files.some(matches);
}

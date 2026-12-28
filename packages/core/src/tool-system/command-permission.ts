import { lstatSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ApprovalResult } from "../types.js";
import { readShellLine } from "./bash-syntax.js";
import { classifyPath } from "./path-policy.js";
import type { SandboxBackend } from "./sandbox/index.js";

/** What a tool call finds around it when it runs. */
export interface CallSetting {
  sandbox?: Pick<SandboxBackend, "missing">;
  cwd?: string;
  workspace?: { roots: readonly { path: string }[] };
}

/** Tools that run a program the model wrote. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "REPL", "PowerShell"]);

/** Would this run a program the user wants sandboxed on a computer that cannot do it? */
export function lacksSandbox(toolName: string, setting?: CallSetting): boolean {
  return setting?.sandbox?.missing === true && COMMAND_TOOLS.has(toolName);
}

/** The answer to an unsandboxed command where nobody can be asked. */
export function unsandboxedRefusal(): ApprovalResult {
  return {
    approved: false,
    failure: "unavailable",
    reason:
      "The sandbox is on in the settings, this computer has none, and nobody can be asked to go without it. " +
      "To run commands here, set up a sandbox or turn it off in the settings",
  };
}

/**
 * Auto may create ordinary files or directories inside an approved root. A
 * shell script, Git operation, copy or move can execute project code, replace
 * existing work or do both. Let the normal approval policy handle those.
 */
export function isWorkspaceCreation(command: string, setting?: CallSetting): boolean {
  if (!setting?.cwd) return false;
  const line = readShellLine(command);
  if (line.known !== "all" || line.statements.length !== 1) return false;
  const commands = line.statements[0]!.commands;
  const call = commands[0];
  if (commands.length !== 1 || !call || call.redirected) return false;
  if (call.words.some((word) => word.variable || word.listed || word.expandsAt >= 0)) return false;
  const [program, ...paths] = call.words.map(({ text }) => text);
  if (program !== "mkdir" && program !== "touch") return false;
  if (program === "mkdir" && paths[0] === "-p") paths.shift();
  if (paths[0] === "--") paths.shift();
  const cwd = setting.cwd;
  const roots = setting.workspace?.roots.map(({ path }) => path) ?? [cwd];
  return (
    paths.length > 0 &&
    paths.every((name) => {
      if (!name || /^[-~]/.test(name) || name.split(sep).includes("..")) return false;
      const target = resolve(cwd, name);
      const root = roots.find((candidate) => {
        const path = relative(candidate, target);
        return path && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
      });
      if (!root) return false;
      if (
        classifyPath(target, { workspaceRoot: cwd, workspaceRoots: roots, operation: "write" })
          .decision !== "allow"
      )
        return false;
      // Even a dangling link must not turn into a write to a different target.
      for (let path = target; path !== resolve(root); path = dirname(path)) {
        try {
          const entry = lstatSync(path, { throwIfNoEntry: false });
          if (entry && (path === target || !entry.isDirectory())) return false;
        } catch {
          return false;
        }
        if (dirname(path) === path) return false;
      }
      return true;
    })
  );
}

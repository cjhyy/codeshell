import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";

/** Verify every fixture CLI launch before Node can create a child process. */
export function registerNativeCli(
  path: string,
  source: string,
  allowedNodeEval?: string,
): () => void {
  const node = realpathSync.native(process.execPath);
  if (basename(node) !== "node" || !source.startsWith("#!" + node + "\n")) {
    throw Error("Unexpected fixture interpreter");
  }
  const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const interpreterDigest = digest(node);
  const original = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    if (
      allowedNodeEval !== undefined &&
      command === node &&
      Array.isArray(args) &&
      args.length === 2 &&
      args[0] === "-e" &&
      args[1] === allowedNodeEval &&
      !options?.shell &&
      digest(node) === interpreterDigest
    )
      return original(command, args, options);
    if (command !== path) throw Error("Unregistered native CLI fixture");
    const stat = lstatSync(command);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o111) === 0 ||
      realpathSync.native(command) !== path ||
      readFileSync(command, "utf8") !== source ||
      realpathSync.native(process.execPath) !== node ||
      digest(node) !== interpreterDigest ||
      !Array.isArray(args) ||
      options?.shell ||
      options?.cwd !== dirname(path)
    ) {
      throw Error("Native CLI fixture launch identity changed");
    }
    return original(command, args, options);
  } as typeof childProcess.spawn;
  syncBuiltinESMExports();
  return () => {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  };
}

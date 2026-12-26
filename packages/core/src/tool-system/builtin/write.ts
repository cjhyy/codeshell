/**
 * Built-in Write file tool.
 */

import { statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ToolDefinition } from "../../types.js";
import type { ToolContext } from "../context.js";
import type { ToolFailure } from "./index.js";
import { fileCache } from "./file-cache.js";
import { isFileOutdated, rememberFile } from "./known-files.js";
import { getFinalWritePathSnapshot, revalidateFinalWritePath } from "../path-policy.js";
import { decodeUserText, writeUserFile } from "../../utils/user-file.js";

export const writeToolDef: ToolDefinition = {
  name: "Write",
  description:
    "Write content to a file. Creates the file if it doesn't exist, " +
    "overwrites if it does. Creates parent directories as needed.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Absolute path to the file to write" },
      content: { type: "string", description: "The content to write to the file" },
    },
    required: ["file_path", "content"],
  },
};

export async function writeTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string | ToolFailure> {
  const rawPath = args.file_path as string;
  const content = args.content as string;
  if (!rawPath) return "Error: file_path is required";
  if (content === undefined) return "Error: content is required";
  const cwd = ctx?.cwd ?? process.cwd();
  const filePath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);

  try {
    const roots = ctx?.workspace?.roots.map((root) => root.path);
    const digest = ctx?.workspace?.rootsDigest;
    const approvedPath = getFinalWritePathSnapshot(args, filePath, cwd, roots, digest);
    const beforeMkdir = revalidateFinalWritePath(filePath, cwd, approvedPath, roots, digest);
    if ("error" in beforeMkdir) return { ok: false, error: beforeMkdir.error };
    await mkdir(dirname(beforeMkdir.resolvedPath), { recursive: true });

    // mkdir may have crossed an existing symlink in a missing parent chain;
    // resolve again immediately before opening the final file.
    const beforeWrite = revalidateFinalWritePath(filePath, cwd, approvedPath, roots, digest);
    if ("error" in beforeWrite) return { ok: false, error: beforeWrite.error };
    const target = beforeWrite.resolvedPath;
    if (statSync(target, { throwIfNoEntry: false })?.isFile()) {
      // Whoever wrote `content` cannot have seen all of a file that is not UTF-8.
      const current = decodeUserText(filePath, await readFile(target));
      if (isFileOutdated(ctx?.sessionId, target, current)) {
        fileCache.invalidate(filePath);
        throw new Error(
          `${filePath} has changed since you last read or wrote it. ` +
            "Nothing was written, to keep that change. Read the file again first.",
        );
      }
    }
    writeUserFile(target, content);
    fileCache.invalidate(filePath);
    rememberFile(ctx?.sessionId, target, content);
    return `Successfully wrote to ${filePath}`;
  } catch (err) {
    return { ok: false, error: `Error writing file: ${(err as Error).message}` };
  }
}

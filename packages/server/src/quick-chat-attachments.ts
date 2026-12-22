import { randomUUID } from "node:crypto";
import { link, lstat, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { creationMount } from "@cjhyy/code-shell-core/internal";
import { isHostQuickChatId } from "@cjhyy/code-shell-host/session-files";

async function markerPath(root: string, id: string) {
  if (!isHostQuickChatId(id) || !/^[A-Za-z0-9_.-]+$/.test(id)) throw Error("Invalid Quick Chat");
  const directory = join(root, id);
  if (!(await lstat(directory)).isDirectory()) throw Error("Invalid Quick Chat directory");
  return join(directory, "attachment-mount.json");
}

// The caller has already verified the live view and its registered workspace.
// Publish the mount before the first write. Concurrent uploads can only agree on
// one directory, and an interrupted write cannot replace the cleanup proof.
export async function bindQuickChatAttachments(id: string, cwd: string, root = sessionsRoot()) {
  const marker = await markerPath(root, id);
  const mount = JSON.stringify({ cwd, identity: creationMount(cwd) });
  const pending = marker + "." + randomUUID();
  await writeFile(pending, mount, { flag: "wx", mode: 0o600 });
  try {
    await link(pending, marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await lstat(marker)).isFile() || (await readFile(marker, "utf8")) !== mount)
      throw Error("Quick Chat workspace changed", { cause: error });
  } finally {
    await unlink(pending);
  }
}

// Called on both last close and startup. Never use a renderer-supplied path
// or follow a manifest entry to remove a file belonging to another Session.
export async function removeQuickChatAttachments(id: string, root: string) {
  if (!isHostQuickChatId(id)) return;
  let mount: string;
  try {
    const marker = await markerPath(root, id);
    if (!(await lstat(marker)).isFile()) throw Error("Invalid Quick Chat attachment mount");
    mount = await readFile(marker, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const { cwd, identity } = JSON.parse(mount);
  if (typeof cwd !== "string" || creationMount(cwd) !== identity)
    throw Error("Quick Chat workspace changed");
  const directory = join(cwd, ".code-shell", "attachments", id);
  try {
    if ((await realpath(directory)) !== directory || !(await lstat(directory)).isDirectory())
      throw Error("Invalid Quick Chat attachment directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await rm(directory, { recursive: true, force: true });
}

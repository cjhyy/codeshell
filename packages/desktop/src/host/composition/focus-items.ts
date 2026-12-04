import {
  constants,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { focusCommand, type FocusItem, type FocusReply } from "../../shared/focus-items.js";
import { claimBusinessCommit } from "./business-calls.js";

const maxBytes = 1024 * 1024;
const maxItems = 256;

function load(file: string): FocusItem[] {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw Error("Invalid Focus store");
    const body = JSON.parse(readFileSync(fd, "utf8"));
    if (body.schema !== 1 || !Array.isArray(body.items) || body.items.length > maxItems)
      throw Error("Invalid Focus store");
    return body.items;
  } finally {
    closeSync(fd);
  }
}

/** Runs on the storage thread. The read, revision check and rename cannot interleave. */
export function storeFocusItems(
  sessionsRoot: string,
  input: unknown,
  permit: Int32Array,
): FocusReply {
  const command = focusCommand(input);
  const file = join(sessionsRoot, ".focus-v1.json");
  const items = load(file);
  if (command.type === "list") return { items: items.sort((a, b) => b.updatedAt - a.updatedAt) };
  let item: FocusItem;
  if (command.type === "create") {
    if (items.length >= maxItems) throw Error("Focus storage is full");
    item = {
      id: randomUUID(),
      title: command.title,
      revision: 1,
      taskKeys: command.taskKeys,
      excludedTaskKeys: [],
      checklist: [],
      completed: false,
      updatedAt: Date.now(),
    };
    items.push(item);
  } else {
    const index = items.findIndex((row) => row.id === command.id);
    const before = items[index];
    if (!before) throw Error("Focus item is unavailable");
    if (before.revision !== command.expectedRevision) return { status: "stale", item: before };
    const attach = new Set(command.attach);
    const detach = new Set(command.detach);
    const taskKeys = [...new Set([...before.taskKeys, ...attach])].filter(
      (key) => !detach.has(key),
    );
    const excludedTaskKeys = [...new Set([...before.excludedTaskKeys, ...detach])].filter(
      (key) => !attach.has(key),
    );
    if (taskKeys.length > 64 || excludedTaskKeys.length > 256)
      throw Error("Focus association limit reached");
    item = {
      ...before,
      title: command.title ?? before.title,
      completed: command.completed ?? before.completed,
      checklist: command.checklist ?? before.checklist,
      taskKeys,
      excludedTaskKeys,
      revision: before.revision + 1,
      updatedAt: Date.now(),
    };
    items[index] = item;
  }
  const data = JSON.stringify({ schema: 1, items });
  if (Buffer.byteLength(data) > maxBytes) throw Error("Focus storage is full");
  const temporary = file + "." + randomUUID();
  try {
    mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, data, { flag: "wx", mode: 0o600, flush: true });
    claimBusinessCommit(permit);
    renameSync(temporary, file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { status: "saved", item };
}

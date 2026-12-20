import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WebContents } from "electron";
import {
  sessionsRoot,
  type BrowserElement,
  type BrowserActivityPage,
} from "@cjhyy/code-shell-core";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserActionRequest } from "../browser-driver/automation-host.js";

const maxItems = 6;
const maxThumbnail = 32_000;
const maxFile = (maxThumbnail + 3_000) * maxItems + 512;
const fileName = "browser-activity.json";
type Entry = BrowserActivityPage & { toolCallId: string };
const active = new Set<string>();
const lastCapture = new Map<string, number>();

function validToolId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !id.includes("\0");
}

async function directory(sessionId: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const path = join(sessionsRoot(), sessionId);
  const stat = await lstat(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) return { path, ino: stat.ino, dev: stat.dev };
}

async function readEntries(path: string): Promise<Entry[]> {
  const file = await open(join(path, fileName), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxFile) return [];
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const data: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    return Array.isArray(data) && data.length <= maxItems
      ? data.filter(
          (entry): entry is Entry =>
            entry &&
            validToolId(entry.toolCallId) &&
            typeof entry.title === "string" &&
            entry.title.length <= 512 &&
            typeof entry.url === "string" &&
            entry.url.length <= 2048 &&
            (entry.thumbnail === undefined ||
              (typeof entry.thumbnail === "string" &&
                entry.thumbnail.length <= maxThumbnail &&
                /^[A-Za-z0-9+/]+={0,2}$/.test(entry.thumbnail))),
        )
      : [];
  } finally {
    await file.close();
  }
}

async function selection(sessionId: string, toolCallIds: readonly string[]) {
  const binding = await directory(sessionId).catch(() => undefined);
  if (!binding) return null;
  const wanted = new Set(toolCallIds.filter(validToolId));
  const entries = await readEntries(binding.path).catch(() => []);
  const ordered = [...entries].reverse();
  const page = ordered.find((entry) => wanted.has(entry.toolCallId));
  if (!page) return null;
  const latest = await directory(sessionId).catch(() => undefined);
  if (latest?.dev !== binding.dev || latest.ino !== binding.ino) return null;
  return { page, ordered, wanted };
}

export async function readBrowserActivityTitle(sessionId: string, toolCallIds: readonly string[]) {
  const selected = await selection(sessionId, toolCallIds);
  return selected?.page.title.trim() || null;
}

export async function readBrowserActivity(sessionId: string, toolCallIds: readonly string[]) {
  const selected = await selection(sessionId, toolCallIds);
  if (!selected) return null;
  const { page, ordered, wanted } = selected;
  const thumbnail = ordered.find(
    (entry) => wanted.has(entry.toolCallId) && entry.url === page.url && entry.thumbnail,
  )?.thumbnail;
  return { title: page.title, url: page.url, thumbnail } satisfies BrowserActivityPage;
}

// Click and scroll replies have no elements. Keep suppressing their previews
// until this target has supplied a fresh, complete observation.
const privateTargets = new WeakSet<WebContents>();
const previewActions = new Set([
  "navigate",
  "snapshot",
  "click",
  "scroll",
  "selectOption",
  "switchTab",
]);

/** A started recording settles after it releases the session for another recording. */
export function recordBrowserActivity(
  sessionId: string,
  request: BrowserActionRequest,
  contents: WebContents | undefined,
  resultJson: string,
  isCurrent: () => boolean,
): Promise<void> | undefined {
  const { activityId } = request;
  if (!contents || contents.isDestroyed() || !previewActions.has(request.action)) return;
  const result = JSON.parse(resultJson);
  if (!result || typeof result !== "object") return;
  if (
    result.needsHuman ||
    result.takeover ||
    result.elements?.some((field: BrowserElement) => field.sensitive || field.requiresHumanInput)
  ) {
    privateTargets.add(contents);
    return;
  }
  if (result.ok === false || (result.detail && request.action === "snapshot")) return;
  if (
    request.action === "snapshot" &&
    !result.dialog &&
    !result.warnings?.length &&
    Array.isArray(result.elements)
  )
    privateTargets.delete(contents);
  if (
    privateTargets.has(contents) ||
    !validToolId(activityId) ||
    active.has(sessionId) ||
    active.size >= 16
  )
    return;
  const original = contents.getURL();
  if (!URL.canParse(original)) return;
  const url = new URL(original);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  const href = url.href.slice(0, 2048);
  const title = contents.getTitle().slice(0, 512);
  active.add(sessionId);
  return (async () => {
    const binding = await directory(sessionId);
    if (!binding) return;
    const { path } = binding;
    const entries = await readEntries(path).catch(() => []);
    const next: Entry = { toolCallId: activityId, title, url: href };
    if (privateTargets.has(contents)) return;
    const now = Date.now();
    if (now - (lastCapture.get(sessionId) ?? 0) >= 850) {
      if (lastCapture.size >= 128) lastCapture.delete(lastCapture.keys().next().value!);
      lastCapture.set(sessionId, now);
      const image = await Promise.race([
        contents.capturePage().catch(() => undefined),
        delay(2000, undefined, { ref: false }),
      ]);
      if (contents.isDestroyed() || contents.getURL() !== original || !isCurrent()) return;
      if (image && !image.isEmpty()) {
        const size = image.getSize();
        const scale = Math.min(1, 304 / size.width, 190 / size.height);
        const jpeg = image
          .resize({
            width: Math.max(1, Math.floor(size.width * scale)),
            height: Math.max(1, Math.floor(size.height * scale)),
          })
          .toJPEG(54)
          .toString("base64");
        if (jpeg.length <= maxThumbnail) next.thumbnail = jpeg;
      }
    }
    if (
      privateTargets.has(contents) ||
      !isCurrent() ||
      contents.isDestroyed() ||
      contents.getURL() !== original
    )
      return;
    const file = join(path, fileName);
    const temporary = join(path, `.${fileName}.${randomUUID()}`);
    try {
      await writeFile(
        temporary,
        JSON.stringify([
          ...entries.filter((entry) => entry.toolCallId !== activityId).slice(1 - maxItems),
          next,
        ]),
        { mode: 0o600, flag: "wx" },
      );
      const latest = await directory(sessionId);
      if (
        latest?.dev === binding.dev &&
        latest.ino === binding.ino &&
        !privateTargets.has(contents) &&
        isCurrent() &&
        !contents.isDestroyed() &&
        contents.getURL() === original
      )
        await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  })()
    .catch(() => {})
    .finally(() => active.delete(sessionId));
}

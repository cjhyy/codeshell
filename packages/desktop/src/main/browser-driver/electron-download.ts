import type { BrowserDownloadReceipt, BrowserResult } from "@cjhyy/code-shell-core";
import type { DownloadItem, Event, WebContents } from "electron";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BrowserActionRequest } from "./automation-host.js";
import { BrowserRequestEnded } from "./input-control.js";

interface Transfer {
  owner: string;
  id: string;
  receipt?: BrowserDownloadReceipt;
  item?: DownloadItem;
  stopMatching?: () => void;
  listeners: Set<() => void>;
}

const transfers = new Map<string, Transfer>();
const matching = new WeakMap<WebContents, Transfer>();
const fallbackOwners = new WeakSet<WebContents>();
const lifetimes = new Map<string, AbortController>();
const scope = new AsyncLocalStorage<{ owner: string; lifetime: AbortSignal; id?: string }>();
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const unknown: BrowserResult = {
  ok: false,
  code: "TARGET_CLOSED",
  detail: "Unknown download in this session.",
};

function wake(entry: Transfer) {
  for (const listener of [...entry.listeners]) listener();
}

function wait(entry: Transfer, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      entry.listeners.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    entry.listeners.add(done);
  });
}

function result(entry: Transfer): BrowserResult {
  if (transfers.get(entry.id) !== entry) return unknown;
  return entry.receipt
    ? { ok: true, download: { ...entry.receipt }, detail: entry.receipt.path }
    : { ok: true, pendingDownload: entry.id };
}

function prune(owner: string) {
  const terminal = [...transfers.values()].filter(
    (entry) => entry.owner === owner && entry.receipt && entry.receipt.state !== "running",
  );
  for (const entry of terminal.slice(0, -50)) transfers.delete(entry.id);
}

/** Only Host-derived session/child/scheduler ownership may select an existing transfer. */
export function withBrowserDownloads(
  owner: string,
  request: BrowserActionRequest,
  action: () => Promise<string>,
): Promise<string> {
  if (request.action !== "downloadStatus") {
    if (request.action !== "click" && request.action !== "download") return action();
    let lifetime = lifetimes.get(owner);
    if (!lifetime) {
      lifetime = new AbortController();
      lifetimes.set(owner, lifetime);
    }
    const id = request.downloadId;
    return scope.run(
      {
        owner,
        lifetime: lifetime.signal,
        id: typeof id === "string" && uuid.test(id) ? id : undefined,
      },
      action,
    );
  }
  return (async () => {
    const entry = request.downloadId && transfers.get(request.downloadId);
    if (!entry || entry.owner !== owner) return JSON.stringify(unknown);
    if (request.cancelDownload === true) {
      entry.stopMatching?.();
      entry.item?.cancel();
    }
    const ms = Number.isFinite(request.timeoutMs)
      ? Math.min(15_000, Math.max(0, request.timeoutMs!))
      : 0;
    if (ms && transfers.has(entry.id) && (!entry.receipt || entry.receipt.state === "running")) {
      await wait(entry, ms);
    }
    return JSON.stringify(result(entry));
  })();
}

/** A stopped run no longer waits for downloads that have not begun. Those under way go on. */
export function stopMatchingBrowserDownloads(owner: string): void {
  for (const entry of transfers.values()) if (entry.owner === owner) entry.stopMatching?.();
}

export function releaseBrowserDownloads(owner: string): void {
  lifetimes.get(owner)?.abort();
  lifetimes.delete(owner);
  for (const entry of transfers.values()) {
    if (entry.owner !== owner) continue;
    transfers.delete(entry.id);
    entry.stopMatching?.();
    entry.item?.cancel();
    wake(entry);
  }
}

function startTransfer(entry: Transfer, item: DownloadItem, directory: string): void {
  const safe = basename(item.getFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  const cleaned = safe.replace(/[. ]+$/, "");
  const filename = !cleaned
    ? "download"
    : /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(cleaned)
      ? "_" + cleaned
      : cleaned;
  mkdirSync(directory, { recursive: true });
  const path = join(mkdtempSync(join(directory, "CodeShell-")), filename);
  const receipt: BrowserDownloadReceipt = {
    id: entry.id,
    filename,
    state: "running",
    receivedBytes: 0,
  };
  entry.receipt = receipt;
  entry.item = item;
  function sample() {
    receipt.receivedBytes = item.getReceivedBytes();
    const size = item.getTotalBytes();
    if (size > 0) receipt.totalBytes = size;
  }
  function finish(state: string) {
    item.removeListener("updated", sample);
    entry.item = undefined;
    receipt.state = state === "cancelled" ? "cancelled" : "failed";
    if (state === "completed") {
      try {
        const file = statSync(path);
        if (file.isFile()) {
          receipt.state = "completed";
          receipt.path = path;
          receipt.receivedBytes = file.size;
        }
      } catch {
        /* Electron may report success after the destination disappeared. */
      }
    }
    if (!receipt.path) {
      for (const owned of [path, path + ".crdownload"]) {
        try {
          unlinkSync(owned);
        } catch {
          /* Chromium may already have removed the partial file. */
        }
      }
      try {
        rmdirSync(dirname(path));
      } catch {
        /* Never remove other directory contents. */
      }
    }
    wake(entry);
    prune(entry.owner);
  }
  try {
    item.setSavePath(path);
    sample();
    item.on("updated", sample);
    item.once("done", (_event, state) => finish(state));
  } catch (error) {
    finish("failed");
    throw error;
  }
}

/** Capture the exact page's Chromium item before returning control to the caller. */
export async function saveBrowserDownload(
  target: WebContents,
  click: () => Promise<void>,
  signal: AbortSignal,
  href: string | undefined,
  required: boolean,
  downloads?: string,
): Promise<BrowserResult> {
  const directory = downloads ?? (await import("electron")).app.getPath("downloads");
  signal.throwIfAborted();
  const context = scope.getStore();
  context?.lifetime.throwIfAborted();
  const owner = context?.owner ?? `webContents:${target.id}`;
  if (!context && !fallbackOwners.has(target)) {
    fallbackOwners.add(target);
    target.once("destroyed", () => releaseBrowserDownloads(owner));
  }
  const id = context?.id ?? randomUUID();
  if (transfers.has(id)) throw new Error("Download operation already exists.");
  const entry: Transfer = { owner, id, listeners: new Set() };
  const session = target.session;
  matching.get(target)?.stopMatching?.();
  transfers.set(id, entry);
  matching.set(target, entry);
  const detach = () => {
    clearTimeout(timer);
    session.removeListener("will-download", onDownload);
    target.removeListener("destroyed", abandon);
    signal.removeEventListener("abort", stop);
    if (matching.get(target) === entry) matching.delete(target);
    entry.stopMatching = undefined;
  };
  const abandon = () => {
    detach();
    transfers.delete(id);
    wake(entry);
  };
  const stop = () => {
    // The click may already be out. Its download is followed after the tool call, until a Stop.
    if (!(signal.reason instanceof BrowserRequestEnded)) abandon();
  };
  const onDownload = (_event: Event, item: DownloadItem, sender: WebContents) => {
    if (sender !== target || (href && item.getURL() !== href && !item.getURLChain().includes(href)))
      return;
    detach();
    try {
      startTransfer(entry, item, directory);
    } catch {
      entry.receipt ??= { id, filename: "download", state: "failed", receivedBytes: 0 };
      item.cancel();
      prune(owner);
    }
    wake(entry);
  };
  const timer = setTimeout(abandon, required ? 45_000 : href ? 8_000 : 1_000);
  entry.stopMatching = abandon;
  session.on("will-download", onDownload);
  target.once("destroyed", abandon);
  signal.addEventListener("abort", stop, { once: true });
  try {
    await click();
    if (!entry.receipt && transfers.has(id)) await wait(entry, required ? 45_000 : 100);
    if (required && !entry.receipt)
      throw new Error("No download started. Check the page before retrying.");
    if (entry.receipt?.state === "running") await wait(entry, 300);
    return transfers.has(id) ? result(entry) : { ok: true };
  } catch (error) {
    entry.stopMatching?.();
    throw error;
  }
}

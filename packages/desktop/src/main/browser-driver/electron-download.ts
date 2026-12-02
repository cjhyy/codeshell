import type { DownloadItem, Event, WebContents } from "electron";
import { mkdtempSync, statSync } from "node:fs";
import { basename, join } from "node:path";

/** Subscribe before clicking. Several tabs, even from different sessions, may share a partition. */
export async function saveBrowserDownload(
  target: WebContents,
  click: () => Promise<void>,
  signal: AbortSignal,
  href?: string,
): Promise<string> {
  const { app } = await import("electron");
  signal.throwIfAborted();
  const session = target.session;
  let item: DownloadItem | undefined;
  let finished = false;
  let savedPath: string | undefined;
  let resolve!: (path: string) => void;
  let reject!: (error: Error) => void;
  const receipt = new Promise<string>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const onDone = (_event: Event, state: string) => {
    finished = true;
    try {
      if (state !== "completed" || !savedPath || !statSync(savedPath).isFile())
        throw new Error(`Download ${state}. Check the page before retrying.`);
      resolve(savedPath);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const onDownload = (_event: Event, candidate: DownloadItem, sender: WebContents) => {
    if (sender !== target || item || signal.aborted) return;
    if (href && !candidate.getURLChain().includes(href) && candidate.getURL() !== href) return;
    item = candidate;
    try {
      const directory = mkdtempSync(join(app.getPath("downloads"), "CodeShell-"));
      const filename = basename(candidate.getFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
      savedPath = join(directory, filename && !/^\.+$/.test(filename) ? filename : "download");
      item.setSavePath(savedPath);
      item.once("done", onDone);
    } catch (error) {
      item.cancel();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const cancel = () => reject(new Error("Download stopped. Check the page before retrying."));
  const timer = setTimeout(cancel, 45_000);
  signal.addEventListener("abort", cancel, { once: true });
  session.on("will-download", onDownload);
  try {
    const [path] = await Promise.all([receipt, click()]);
    return path;
  } finally {
    clearTimeout(timer);
    session.removeListener("will-download", onDownload);
    signal.removeEventListener("abort", cancel);
    item?.removeListener("done", onDone);
    if (item && !finished) item.cancel();
  }
}

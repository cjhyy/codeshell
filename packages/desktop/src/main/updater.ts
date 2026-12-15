/**
 * Auto-update via electron-updater.
 *
 * Update feed URL comes from the env var CODESHELL_UPDATE_FEED at
 * launch time, or falls back to the `publish` block in package.json
 * (when present) that `electron-builder` writes for you on `dist`.
 *
 * If neither is configured, electron-updater cannot discover the
 * update feed and reports a configuration error.
 *
 * Lifecycle events fan out to all known BrowserWindows via the
 * channel `updater:status`. The renderer can subscribe through
 * `window.codeshell.onUpdaterStatus`.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, app } from "electron";
import { autoUpdater } from "electron-updater";
import { dlog } from "./desktop-logger.js";
import { updaterFeedDecision } from "./updater-feed.js";
import { macSignatureNeedsManualInstall, releaseUrlForVersion } from "./updater-signature.js";
import {
  isNoUpdateManifestError,
  isReadOnlyInstallError,
  isUpdateFeedConnectivityError,
} from "./updater-error-classify.js";

type ManualInstallReason = "mac-signature" | "mac-readonly-volume";

export type UpdaterStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available"; version: string }
  | {
      kind: "manual-required";
      version: string;
      url: string;
      message: string;
      reason: ManualInstallReason;
    }
  | { kind: "not-available"; version: string }
  | { kind: "downloading"; percent: number; transferred: number; total: number }
  | { kind: "downloaded"; version: string }
  | { kind: "installing"; version: string }
  | { kind: "error"; message: string; reason?: "github-unreachable" };

let lastStatus: UpdaterStatus = { kind: "idle" };
let configured = false;
let loggedProgress = -1;
let macManualInstallRequired: boolean | undefined;
let downloadInFlight: symbol | undefined;
let activeDownloadVersion: string | null = null;
let downloadedVersion: string | null = null;
let installInFlight = false;
let githubUpdateSource = true;
let availabilityGeneration = 0;

function broadcast(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    w.webContents.send("updater:status", lastStatus);
  }
}

function set(status: UpdaterStatus): void {
  // Any newer lifecycle state supersedes a pending asynchronous signature
  // probe, including checking/error states that do not carry a version.
  availabilityGeneration++;
  lastStatus = status;
  // Only log forward 10% milestones, even if the provider repeats or revises
  // its estimate. Every lifecycle transition and every UI sample still flows.
  const milestone =
    status.kind === "downloading" ? Math.min(10, Math.floor(status.percent / 10)) : -1;
  if (status.kind !== "downloading" || milestone > loggedProgress) {
    loggedProgress = milestone;
    dlog("main", "updater.status", status);
  }
  broadcast();
}

function isGithubUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "github.com" || hostname.endsWith(".github.com");
  } catch {
    return false;
  }
}

function updaterErrorStatus(message: string): UpdaterStatus {
  const mentionsGithub = /(?:github\.com|githubusercontent\.com)/i.test(message);
  return {
    kind: "error",
    message,
    ...((githubUpdateSource || mentionsGithub) && isUpdateFeedConnectivityError(message)
      ? { reason: "github-unreachable" as const }
      : {}),
  };
}

function handleUpdaterError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (isReadOnlyInstallError(message)) {
    const version =
      versionFromStatus(lastStatus) ??
      downloadedVersion ??
      activeDownloadVersion ??
      app.getVersion();
    downloadInFlight = undefined;
    activeDownloadVersion = null;
    installInFlight = false;
    set(manualRequiredStatus(version, "mac-readonly-volume"));
    return;
  }
  if (!downloadInFlight && !installInFlight && lastStatus.kind === "downloaded") return;
  // electron-updater emits error and then rejects checkForUpdates(). Both
  // paths must apply the same policy, including a genuinely missing manifest.
  if (!downloadInFlight && !installInFlight && isNoUpdateManifestError(message)) {
    dlog("main", "updater.no_manifest", { message });
    set({ kind: "not-available", version: app.getVersion() });
    return;
  }
  downloadInFlight = undefined;
  activeDownloadVersion = null;
  installInFlight = false;
  set(updaterErrorStatus(message));
}

function macAppBundlePath(): string {
  const packagedAppPath = app.getAppPath();
  const appBundleMarker = ".app/";
  const appBundleIndex = packagedAppPath.indexOf(appBundleMarker);
  return appBundleIndex >= 0
    ? packagedAppPath.slice(0, appBundleIndex + ".app".length)
    : app.getPath("exe");
}

async function macManualInstallReason(): Promise<ManualInstallReason | null> {
  if (process.platform !== "darwin") return null;
  if (!app.isPackaged) return null;
  if (process.env.CODESHELL_FORCE_MAC_AUTO_UPDATE === "1") return null;

  const appPath = macAppBundlePath();
  const downloadsPath = app.getPath("downloads");
  if (
    appPath.startsWith("/Volumes/") ||
    appPath.includes("/AppTranslocation/") ||
    (downloadsPath && appPath.startsWith(`${downloadsPath}/`))
  ) {
    dlog("main", "updater.mac_manual.location", { appPath });
    return "mac-readonly-volume";
  }

  if (macManualInstallRequired !== undefined) {
    return macManualInstallRequired ? "mac-signature" : null;
  }

  const inspect = (args: string[]) =>
    new Promise<{ stdout: string; stderr: string; status?: number; error?: Error }>((resolve) => {
      execFile(
        "codesign",
        args,
        { encoding: "utf8", timeout: 10_000, maxBuffer: 256 * 1024 },
        (error, stdout, stderr) => {
          resolve({ stdout, stderr, ...(error ? { error } : { status: 0 }) });
        },
      );
    });
  const [detail, requirement] = await Promise.all([
    inspect(["-dv", "--verbose=4", appPath]),
    inspect(["-d", "-r-", appPath]),
  ]);
  const text = [
    detail.stdout ?? "",
    detail.stderr ?? "",
    requirement.stdout ?? "",
    requirement.stderr ?? "",
  ].join("\n");
  if (!text.trim()) {
    dlog("main", "updater.mac_signature.unknown", {
      status: detail.status ?? null,
      error: detail.error?.message,
    });
    macManualInstallRequired = false;
    return null;
  }

  macManualInstallRequired = macSignatureNeedsManualInstall(text);
  dlog("main", "updater.mac_signature.detected", {
    manualInstallRequired: macManualInstallRequired,
  });
  return macManualInstallRequired ? "mac-signature" : null;
}

function manualRequiredStatus(version: string, reason: ManualInstallReason): UpdaterStatus {
  return {
    kind: "manual-required",
    version,
    url: releaseUrlForVersion(version),
    reason,
    message:
      reason === "mac-readonly-volume"
        ? "The app is running from a read-only or translocated location. Move it to Applications, or download and install the release manually."
        : "This app’s signing identity requires a manual update. Download the DMG for your Mac and replace the copy in Applications.",
  };
}

async function availableStatus(version: string): Promise<UpdaterStatus> {
  const reason = await macManualInstallReason();
  return reason ? manualRequiredStatus(version, reason) : { kind: "available", version };
}

function versionFromStatus(status: UpdaterStatus): string | null {
  switch (status.kind) {
    case "available":
    case "manual-required":
    case "not-available":
    case "downloaded":
    case "installing":
      return status.version;
    default:
      return null;
  }
}

export function getLastStatus(): UpdaterStatus {
  return lastStatus;
}

export function initUpdater(): void {
  if (configured) return;
  configured = true;

  // Don't auto-update during dev or unpackaged runs — there's no
  // installer to swap and the channel makes no sense.
  if (!app.isPackaged) {
    dlog("main", "updater.skip.not_packaged", {});
    return;
  }

  const feed = process.env.CODESHELL_UPDATE_FEED;
  const feedDecision = updaterFeedDecision(
    feed,
    existsSync(join(process.resourcesPath, "app-update.yml")),
  );
  // The packaged fallback feed is the GitHub provider declared in package.json.
  // An explicit generic feed only gets GitHub-specific quiet-error treatment
  // when it actually points at GitHub.
  githubUpdateSource = feed ? isGithubUrl(feed) : true;
  if (feedDecision.config) {
    try {
      autoUpdater.setFeedURL(feedDecision.config);
      dlog("main", `updater.feed.${feedDecision.source}`, feedDecision.config);
    } catch (e) {
      dlog("main", "updater.feed.error", { message: (e as Error).message });
      set(updaterErrorStatus((e as Error).message));
      return;
    }
  }
  // New packages always include app-update.yml as an extra resource. Keep this
  // fallback for legacy or malformed packages so checking still reaches the
  // same public GitHub provider instead of failing immediately with ENOENT.

  autoUpdater.allowPrerelease = app.getVersion().includes("-");

  // Manual-update policy: only CHECK + notify automatically. The user decides
  // when to download (downloadUpdate) and when to install (quitAndInstall) —
  // no silent background download, no install-on-quit.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on("checking-for-update", () => {
    if (
      downloadInFlight ||
      installInFlight ||
      lastStatus.kind === "downloaded" ||
      lastStatus.kind === "installing"
    )
      return;
    set({ kind: "checking" });
  });
  autoUpdater.on("update-available", (info) => {
    const generation = ++availabilityGeneration;
    const version = String((info as { version?: string }).version ?? "");
    if (downloadInFlight || installInFlight) return;
    if (version && downloadedVersion === version) {
      set({ kind: "downloaded", version });
      return;
    }
    if (lastStatus.kind === "downloaded" || lastStatus.kind === "installing") return;
    void availableStatus(version)
      .then((status) => {
        if (
          generation !== availabilityGeneration ||
          downloadInFlight ||
          installInFlight ||
          lastStatus.kind === "downloaded" ||
          lastStatus.kind === "installing"
        )
          return;
        set(status);
      })
      .catch((error) => {
        if (generation === availabilityGeneration) handleUpdaterError(error);
      });
  });
  autoUpdater.on("update-not-available", (info) => {
    availabilityGeneration++;
    if (
      downloadInFlight ||
      installInFlight ||
      lastStatus.kind === "downloaded" ||
      lastStatus.kind === "installing"
    )
      return;
    set({ kind: "not-available", version: String((info as { version?: string }).version ?? "") });
  });
  autoUpdater.on("download-progress", (p) => {
    if (!downloadInFlight) return;
    set({
      kind: "downloading",
      percent: Math.round(p.percent),
      transferred: p.transferred,
      total: p.total,
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    const version = String((info as { version?: string }).version ?? activeDownloadVersion ?? "");
    downloadInFlight = undefined;
    activeDownloadVersion = null;
    downloadedVersion = version || downloadedVersion;
    set({ kind: "downloaded", version });
  });
  autoUpdater.on("error", handleUpdaterError);

  // First check shortly after launch; then every 6h. Track the handles and
  // clear them on quit so the periodic check doesn't keep firing (or hold a
  // reference) during shutdown. unref() also keeps them from blocking exit.
  const firstCheck = setTimeout(() => void checkForUpdate(), 30_000);
  const periodic = setInterval(() => void checkForUpdate(), 6 * 60 * 60 * 1000);
  firstCheck.unref?.();
  periodic.unref?.();
  app.on("before-quit", () => {
    clearTimeout(firstCheck);
    clearInterval(periodic);
  });
}

export async function checkForUpdate(): Promise<void> {
  if (!app.isPackaged) {
    set({ kind: "error", message: "auto-update only runs in packaged builds" });
    return;
  }
  if (
    downloadInFlight ||
    installInFlight ||
    lastStatus.kind === "downloading" ||
    lastStatus.kind === "downloaded" ||
    lastStatus.kind === "installing"
  )
    return;
  try {
    await autoUpdater.checkForUpdates();
  } catch (e) {
    handleUpdaterError(e);
  }
}

/** User-triggered download (autoDownload is off). Only meaningful once an
 *  update is available; electron-updater emits download-progress → downloaded. */
export async function downloadUpdate(): Promise<void> {
  if (!app.isPackaged) {
    set({ kind: "error", message: "auto-update only runs in packaged builds" });
    return;
  }
  if (
    downloadInFlight ||
    installInFlight ||
    lastStatus.kind === "downloading" ||
    lastStatus.kind === "downloaded" ||
    lastStatus.kind === "installing"
  )
    return;
  if (lastStatus.kind !== "available") return;
  const attempt = Symbol();
  downloadInFlight = attempt;
  activeDownloadVersion = lastStatus.version;
  try {
    set({ kind: "downloading", percent: 0, transferred: 0, total: 0 });
    await autoUpdater.downloadUpdate();
  } catch (e) {
    // The error event may already have ended this attempt and allowed a retry.
    if (downloadInFlight === attempt) handleUpdaterError(e);
  }
}

export function quitAndInstall(): void {
  if (lastStatus.kind !== "downloaded") return;
  if (installInFlight) return;
  installInFlight = true;
  const version = lastStatus.version;
  set({ kind: "installing", version });
  setImmediate(() => {
    try {
      autoUpdater.quitAndInstall(false, true);
    } catch (e) {
      installInFlight = false;
      set({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** A blocked native quit must leave the downloaded update retryable. */
export function cancelPendingUpdateInstall(): void {
  if (!installInFlight) return;
  installInFlight = false;
  if (lastStatus.kind === "installing") set({ kind: "downloaded", version: lastStatus.version });
}

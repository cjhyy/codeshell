import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { assertSafePanelAppId } from "./paths.js";
import { codeShellHome } from "../utils/paths.js";
import { mutateJsonFile, readBoundedJsonFile } from "../utils/file-mutex.js";

/** No shell source, arguments or project-supplied executable paths are persisted. */
export interface PanelStartupSelection {
  appId: string;
  version: string;
  approval: string;
}

const limit = 2048;

// A CLI approval copied between stores cannot become a desktop auto-launch.
export function desktopConsoleSelection(selection: PanelStartupSelection): PanelStartupSelection {
  return {
    ...selection,
    approval: createHash("sha256")
      .update(JSON.stringify(["desktop", selection.approval]))
      .digest("hex"),
  };
}

/** Display only. Desktop and the terminal both copy a single literal path
 * for a POSIX shell (PowerShell on Windows). Never sanitize into a different
 * path or fall back to running in the current directory. */
export function quotePanelConsolePath(path: string, platform = process.platform) {
  if (
    !isAbsolute(path) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
    (platform === "win32" && /[\u2018-\u201f]/u.test(path))
  )
    return undefined;
  return "'" + path.replaceAll("'", platform === "win32" ? "''" : "'\\''") + "'";
}

export async function panelWorkspaceIdentity(workspace: string) {
  const info = await stat(workspace, { bigint: true });
  if (!info.isDirectory()) throw new Error("Select a project directory.");
  return [info.dev, info.ino].join(":");
}

function preferenceFile(workspace: string, desktopAppId?: string) {
  if (desktopAppId !== undefined) {
    assertSafePanelAppId(desktopAppId);
    const key = createHash("sha256")
      .update(JSON.stringify([workspace, desktopAppId]))
      .digest("hex");
    return join(codeShellHome(), "panel-desktop-terminals", key + ".json");
  }
  const name = createHash("sha256").update(workspace).digest("hex");
  return join(codeShellHome(), "panel-console-startup", name + ".json");
}

function checkOwner(path: string, directory: boolean) {
  const info = lstatSync(path);
  if (
    !(directory ? info.isDirectory() : info.isFile()) ||
    (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))
  )
    throw new Error("Unsafe Panel startup preference.");
}

// A menu preference never contains executable approval. Older clients reject
// this separate format and fall back to chat.
type StartupChoice = PanelStartupSelection | "menu";

export function readPanelStartup(
  workspace: string,
  desktopAppId?: string,
): StartupChoice | undefined {
  const state = readPanelStartupState(workspace, desktopAppId);
  if (state && state !== "menu" && "invalidRevision" in state)
    throw new Error("Invalid Panel startup preference.");
  return state ?? undefined;
}

// Settings may clear a corrupt preference the user has seen. Treat neither
// unreadable files nor unsafe ownership as recoverable settings.
type StartupState = StartupChoice | { invalidRevision: string } | null;

function startupState(raw?: string, desktopAppId?: string): StartupState {
  if (raw === undefined) return null;
  try {
    const selection = parseSelection(raw);
    if (desktopAppId && selection && (selection === "menu" || selection.appId !== desktopAppId))
      throw new Error("Invalid desktop console preference");
    return selection ?? null;
  } catch {
    return { invalidRevision: createHash("sha256").update(raw).digest("hex") };
  }
}

export function readPanelStartupState(workspace: string, desktopAppId?: string): StartupState {
  const file = preferenceFile(workspace, desktopAppId);
  try {
    checkOwner(dirname(file), true);
    checkOwner(file, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return startupState(readBoundedJsonFile(file, limit), desktopAppId);
}

function parseSelection(raw?: string): StartupChoice | undefined {
  if (raw === undefined) return;
  const value = JSON.parse(raw);
  if (value === null) return;
  if (value?.format === 2 && value.mode === "menu" && Object.keys(value).length === 2)
    return "menu";
  if (
    value?.format !== 1 ||
    typeof value.appId !== "string" ||
    typeof value.version !== "string" ||
    !/^[a-zA-Z0-9.+-]{1,128}$/.test(value.version) ||
    typeof value.approval !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.approval)
  )
    throw new Error("Invalid Panel startup preference.");
  assertSafePanelAppId(value.appId);
  return { appId: value.appId, version: value.version, approval: value.approval };
}

export function writePanelStartup(
  workspace: string,
  selection: StartupChoice | null,
  expected?: StartupState,
  desktopAppId?: string,
) {
  if (desktopAppId && selection && (selection === "menu" || selection.appId !== desktopAppId))
    throw new Error("PANEL_STARTUP_INVALID");
  if (expected && expected !== "menu" && "invalidRevision" in expected && selection !== null)
    throw new Error("PANEL_STARTUP_INVALID");
  const file = preferenceFile(workspace, desktopAppId);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  checkOwner(dirname(file), true);
  mutateJsonFile<StartupState>(file, {
    maxBytes: limit,
    mode: 0o600,
    parse: (raw) => {
      if (expected === undefined) return null;
      if (raw !== undefined) checkOwner(file, false);
      return startupState(raw, desktopAppId);
    },
    serialize: (value) =>
      JSON.stringify(
        value === "menu" ? { format: 2, mode: "menu" } : value && { format: 1, ...value },
      ) + "\n",
    mutation: (current) => {
      if (expected !== undefined && JSON.stringify(current) !== JSON.stringify(expected))
        throw new Error("PANEL_STARTUP_CONFLICT");
      if (selection && selection !== "menu")
        parseSelection(JSON.stringify({ format: 1, ...selection }));
      return { value: selection };
    },
  });
}

export function panelStartupApproval(
  workspace: string,
  root: string,
  identity: string,
  appId: string,
  version: string,
  digest: string,
) {
  return createHash("sha256")
    .update(JSON.stringify([workspace, root, identity, appId, version, digest]))
    .digest("hex");
}

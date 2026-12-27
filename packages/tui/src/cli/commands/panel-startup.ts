import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertSafePanelAppId, codeShellHome } from "@cjhyy/code-shell-core";
import { mutateJsonFile, readBoundedJsonFile } from "@cjhyy/code-shell-core/internal";

/** No shell source, arguments or project-supplied executable paths are persisted. */
export interface PanelStartupSelection {
  appId: string;
  version: string;
  approval: string;
}

const limit = 2048;

function preferenceFile(workspace: string) {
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

export function readPanelStartup(workspace: string): PanelStartupSelection | undefined {
  const file = preferenceFile(workspace);
  try {
    checkOwner(dirname(file), true);
    checkOwner(file, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const raw = readBoundedJsonFile(file, limit);
  if (raw === undefined) return;
  const value = JSON.parse(raw);
  if (value === null) return;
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

export function writePanelStartup(workspace: string, selection: PanelStartupSelection | null) {
  const file = preferenceFile(workspace);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  checkOwner(dirname(file), true);
  mutateJsonFile(file, {
    maxBytes: limit,
    mode: 0o600,
    parse: () => null as PanelStartupSelection | null,
    serialize: (value) => JSON.stringify(value && { format: 1, ...value }) + "\n",
    mutation: () => ({ value: selection }),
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

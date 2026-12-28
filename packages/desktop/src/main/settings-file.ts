import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { readBoundedJsonFile } from "@cjhyy/code-shell-core/internal";

// Match the settings layer and recovery budget in Core. A file we publish
// must fit on its next load, including indentation and the final newline.
export const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;

export function checkProjectSettingsDirectory(file: string): void {
  const directory = dirname(file);
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error(`Expected a settings directory: ${directory}`);
}

export function readSettingsJson(file: string, project = false): string | undefined {
  if (project) checkProjectSettingsDirectory(file);
  return readBoundedJsonFile(file, MAX_SETTINGS_BYTES);
}

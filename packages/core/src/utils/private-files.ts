/** Files in a project's .code-shell that belong to one person, not to the repository. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeUserFile } from "./user-file.js";

/** The server narrows a rule that hid the whole directory to the same content. */
const RULE = "/credentials.json\n/settings.local.json\n";

/** To be called before saving one of them. A rule that is there already is left alone. */
export function ignorePrivateFiles(codeShellDir: string): void {
  const path = join(codeShellDir, ".gitignore");
  try {
    if (!existsSync(path)) writeUserFile(path, RULE);
  } catch {
    // Saving the file itself matters more.
  }
}

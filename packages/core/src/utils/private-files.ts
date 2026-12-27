/** Files in a project's .code-shell that belong to one person, not to the repository. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** The server narrows a rule that hid the whole directory to the same content. */
const RULE = "/credentials.json\n/settings.local.json\n";

/** To be called before saving one of them. A rule that is there already is left alone. */
export function ignorePrivateFiles(codeShellDir: string): void {
  const path = join(codeShellDir, ".gitignore");
  try {
    writeFileSync(path, RULE, { flag: "wx" });
  } catch {
    // Saving the file itself matters more.
  }
}

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";

export function resolveNoRepoCwd(): string {
  const dir = join(codeShellHome(), "no-repo");
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* best-effort */
  }
  return dir;
}

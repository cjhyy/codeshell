import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome } from "../utils/paths.js";

/** Working directory of a Session that belongs to no project. */
export function resolveNoRepoCwd(): string {
  const dir = join(codeShellHome(), "no-repo");
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* best-effort */
  }
  return dir;
}

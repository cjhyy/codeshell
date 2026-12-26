import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseProcessMark,
  processMarkStatus,
  readProcessMark,
} from "@cjhyy/code-shell-core/internal";
import { processLimits } from "./process-state.js";

const SEALED_ROOTS = ["panel-app-sealed", "panel-sealed"];
const SEALED_DIRECTORY = /^(?:connections|originals)-[a-zA-Z0-9]{6}$/;
const OWNER_FILE = "owner.json";

/** A private directory for one launch argument. It records the Host that has to remove it. */
export async function createSealedDirectory(
  root: string,
  kind: "connections" | "originals",
): Promise<string> {
  const owner = await readProcessMark();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, `${kind}-`));
  try {
    await writeFile(join(directory, OWNER_FILE), JSON.stringify(owner), {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

async function isAbandoned(directory: string): Promise<boolean> {
  const info = await lstat(directory);
  if (!info.isDirectory()) return false;
  const owner = await readFile(join(directory, OWNER_FILE), "utf8")
    .then((text) => parseProcessMark(JSON.parse(text)))
    .catch(() => undefined);
  const status = owner ? processMarkStatus(owner) : "unknown";
  // Older versions recorded no owner. No program may run longer than this.
  if (status === "unknown") return Date.now() - info.mtimeMs > processLimits.maxLifetimeMs;
  return status === "dead";
}

/**
 * A killed Host cannot remove what it had handed to its programs, so the next one
 * does when it starts. What a live Host still uses is kept. This never rejects:
 * whatever cannot be removed is left for the next start.
 */
export async function removeAbandonedSealedFiles(dataDir: string): Promise<void> {
  for (const root of SEALED_ROOTS.map((name) => join(dataDir, name))) {
    for (const name of await readdir(root).catch(() => [])) {
      if (!SEALED_DIRECTORY.test(name)) continue;
      const directory = join(root, name);
      try {
        if (await isAbandoned(directory)) await rm(directory, { recursive: true, force: true });
      } catch {
        // Go on with the others.
      }
    }
  }
}

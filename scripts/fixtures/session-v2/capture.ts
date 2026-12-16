/**
 * Manual, offline capture. Both locations are mandatory. Use a new output
 * directory under an existing parent, outside all checkouts and inputs. Supply
 * physical paths (no symbolic links). Run against a stable directory tree.
 * bun --no-env-file --no-install scripts/fixtures/session-v2/capture.ts --root <sessions> --out <new-dir>
 */
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readCommitted, readRuntime } from "./journal.js";
import { candidates, Pool } from "./select.js";
import { scenes, validatePool, verifyBytes } from "./validate.js";

function directory(path: string) {
  const parent = dirname(path);
  if (parent !== path) directory(parent);
  if (!lstatSync(path).isDirectory()) throw new Error();
  return path;
}
function locations(args: string[]) {
  if (args.length !== 4 || !args[1] || !args[3]) throw new Error();
  const flags = new Map([
    [args[0], args[1]],
    [args[2], args[3]],
  ]);
  if (!flags.has("--root") || !flags.has("--out")) throw new Error();
  const root = realpathSync.native(directory(resolve(flags.get("--root")!)));
  const out = resolve(flags.get("--out")!);
  const parent = directory(dirname(out));
  const input = lstatSync(root);
  const repo = lstatSync(resolve(import.meta.dirname, "../../.."));
  // Compare filesystem identities, including on case-insensitive volumes.
  for (let path = parent; ; path = dirname(path)) {
    const stat = lstatSync(path);
    if (
      (stat.dev === input.dev && stat.ino === input.ino) ||
      (stat.dev === repo.dev && stat.ino === repo.ino) ||
      lstatSync(join(path, ".git"), { throwIfNoEntry: false })
    )
      throw new Error();
    if (path === dirname(path)) break;
  }
  if (!basename(out) || lstatSync(out, { throwIfNoEntry: false })) throw new Error();
  return { root, out };
}

function capture(args: string[]) {
  const { root } = locations(args);
  const pool = new Pool();
  let accepted = 0,
    skipped = 0;
  const dir = opendirSync(root);
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (!entry.isDirectory()) {
        if (entry.isSymbolicLink()) skipped++;
        continue;
      }
      try {
        const runtime = readRuntime(root, entry.name);
        const pending = candidates(runtime);
        readCommitted(root, entry.name, pending.receive);
        if (readRuntime(root, entry.name) !== runtime) throw new Error();
        pool.merge(pending.finish());
        accepted++;
      } catch {
        skipped++;
      }
    }
  } finally {
    dir.closeSync();
  }
  const samples = pool.samples();
  if (samples.length) publish(args, samples);
  const found = samples.flatMap((sample) => sample.scenes);
  return {
    accepted,
    skipped,
    oversized: pool.oversized,
    samples: samples.length,
    found,
    missing: scenes.filter((s) => !found.includes(s)),
  };
}

// Verify the exact bytes before creating even the destination directory.
export function publish(args: string[], pool: unknown) {
  const bytes = Buffer.from(JSON.stringify(validatePool(pool)) + "\n");
  verifyBytes(bytes);
  const { out } = locations(args);
  mkdirSync(out, { mode: 0o700 });
  const stat = lstatSync(directory(out));
  if ((stat.mode & 0o777) !== 0o700) throw new Error();
  const fd = openSync(
    join(out, "pool.json"),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o600 || lstatSync(out).ino !== stat.ino)
      throw new Error();
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

if (import.meta.main) {
  try {
    const report = capture(process.argv.slice(2));
    console.log(JSON.stringify(report));
    if (!report.samples) process.exitCode = 1;
  } catch {
    console.error("capture failed");
    process.exitCode = 1;
  }
}

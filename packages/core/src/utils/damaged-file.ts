import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFileAtomic } from "./file-mutex.js";

/**
 * A file was read, but its content cannot be used. The file itself is untouched.
 * `copy` holds its exact bytes; while it is undefined nothing may replace the file.
 * `reason` is shown to people and logged, so it must not quote the file.
 *
 * Only `name` and `message` survive the storage thread, so both identify the
 * problem on their own.
 */
export class DamagedFileError extends Error {
  override readonly name = "DamagedFileError";

  constructor(
    readonly file: string,
    reason: string,
    readonly copy?: string,
  ) {
    super(
      `${file} is damaged: ${reason}. It was left unchanged` +
        (copy ? `, with a copy at ${copy}` : "") +
        ". Repair or move it, then try again.",
    );
  }
}

/**
 * Keep the exact bytes of a damaged file beside it, as `<file>.corrupt-<time>`.
 * Finding the same content again reuses its copy.
 */
export function keepDamagedFile(file: string, reason: string): DamagedFileError {
  try {
    return new DamagedFileError(file, reason, copyBeside(file));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return new DamagedFileError(file, `${reason}, and no copy could be made (${code ?? message})`);
  }
}

function copyBeside(file: string): string {
  const bytes = readFileSync(file);
  const name = `${file}.corrupt-${Math.trunc(statSync(file).mtimeMs)}`;
  for (let attempt = 0; ; attempt++) {
    const copy = attempt ? `${name}-${attempt}` : name;
    const kept = () => existsSync(copy) && readFileSync(copy).equals(bytes);
    if (kept()) return copy;
    try {
      writeFileAtomic(copy, bytes, { mode: 0o600, exclusive: true, createParent: false });
      return copy;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (kept()) return copy;
    }
  }
}

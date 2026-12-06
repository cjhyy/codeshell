import { randomBytes, randomUUID } from "node:crypto";
import { linkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Transcript } from "../session/transcript.js";
import { readBoundedJsonFile } from "../utils/file-mutex.js";

const KEY_FILE = "prompt-cache-diagnostics.key";
const encodedKey = /^[0-9a-f]{64}$/u;
const keys = new WeakMap<Transcript, Uint8Array>();

function readKey(file: string): Uint8Array | undefined {
  const contents = readBoundedJsonFile(file, 64);
  if (contents === undefined) return undefined;
  if (!encodedKey.test(contents)) throw new Error("Invalid prompt cache diagnostics key");
  return Buffer.from(contents, "hex");
}

/** Fingerprints can be compared within a Session, including after reopening it. */
export function sessionPromptDiagnosticKey(transcript: Transcript): Uint8Array {
  const previous = keys.get(transcript);
  if (previous) return previous;

  let key = randomBytes(32);
  if (transcript.isPersistent?.()) {
    const file = join(dirname(transcript.getFilePath()), KEY_FILE);
    try {
      const persisted = readKey(file);
      if (persisted) {
        key = Buffer.from(persisted);
      } else {
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temporary, key.toString("hex"), { mode: 0o600, flag: "wx" });
          try {
            linkSync(temporary, file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            const winner = readKey(file);
            if (winner) key = Buffer.from(winner);
          }
        } finally {
          rmSync(temporary, { force: true });
        }
      }
    } catch {
      // A missing directory or untrusted key cannot block a run. Keep the
      // diagnostic key in memory and leave the Session directory untouched.
    }
  }
  keys.set(transcript, key);
  return key;
}

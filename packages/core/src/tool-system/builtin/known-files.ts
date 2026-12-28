/**
 * What each session knows of the files it read or wrote, so that Write can tell
 * when somebody else changed one since.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

/** Beyond this many files the oldest are forgotten, and count as never read. */
const MAX_FILES = 10_000;

/** A hash of the whole text for each session and file, the oldest first. */
const knownFiles = new Map<string, string>();

export interface FileEdit {
  path: string;
  /** Where the file was before, if the edit moved it. */
  from?: string;
  /** The whole text before the edit, or undefined if the edit created the file. */
  before?: string;
  after: string;
}

/** The session has read the file, or has written all of it. */
export function rememberFile(sessionId: string | undefined, path: string, text: string): void {
  if (!sessionId) return;
  const key = fileKey(sessionId, path);
  knownFiles.delete(key);
  knownFiles.set(key, hashText(text));
  if (knownFiles.size > MAX_FILES) knownFiles.delete(knownFiles.keys().next().value!);
}

/**
 * The session has edited a file. It knows the new text only if it knew the old
 * one, or a change by somebody else would pass for one that it has seen.
 */
export function rememberFileEdit(sessionId: string | undefined, edit: FileEdit): void {
  const { path, from = path, before, after } = edit;
  if (before === undefined || isKnownText(sessionId, from, before))
    rememberFile(sessionId, path, after);
}

/** Whether the file now holds another text than the session last saw there. */
export function isFileOutdated(sessionId: string | undefined, path: string, text: string): boolean {
  return isKnownText(sessionId, path, text) === false;
}

/** Undefined if the session has not seen the file at all. */
function isKnownText(
  sessionId: string | undefined,
  path: string,
  text: string,
): boolean | undefined {
  const known = sessionId ? knownFiles.get(fileKey(sessionId, path)) : undefined;
  return known === undefined ? undefined : known === hashText(text);
}

function fileKey(sessionId: string, path: string): string {
  let real = path;
  try {
    real = realpathSync.native(path);
  } catch {
    // The edit moved it away, and named it by its real path.
  }
  return `${sessionId}\0${real}`;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

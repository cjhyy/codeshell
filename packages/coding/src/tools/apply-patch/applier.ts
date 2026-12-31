// Atomic patch applier — dry-runs all hunks, then commits all-or-nothing.
//
// This deliberately diverges from codex-rs/apply-patch which applies hunks
// one-by-one and leaves partial changes on disk if a later hunk fails (see
// fixture 015_failure_after_partial_success_leaves_changes for codex's
// behavior). We treat the patch as a transaction: either every hunk applies
// or none do. Set `allowPartialOnCommit` to mimic codex semantics for the
// rare case where you want it.
//
// Algorithm uses code adapted from codex-rs/apply-patch/src/lib.rs (Apache-2.0)
// for the chunk-replacement phase (compute_replacements, apply_replacements).

import { chmod, mkdir, open, unlink } from "node:fs/promises";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import {
  decodeUserText,
  editText,
  toLf,
  writeUserFile,
  type FileEdit,
} from "@cjhyy/code-shell-core/extension";
import { Hunk, PlannedFileChange, UpdateFileChunk } from "./types.js";
import { seekSequence } from "./seek-sequence.js";

export interface ApplyPatchOptions {
  /** Working directory for resolving relative paths in the patch. */
  cwd: string;
  /** Immutable roots authorized for this run. Relative patch paths still resolve from cwd. */
  workspaceRoots?: readonly string[];
  /**
   * If true, skip the snapshot/rollback safety net and apply each planned
   * change one at a time, leaving partial work on disk if a later write
   * fails. Mostly useful for codex-parity testing. Default: false.
   */
  allowPartialOnCommit?: boolean;
}

export interface ApplyPatchResult {
  added: string[];
  modified: string[];
  deleted: string[];
  /** The text of every file that was written, before and after. */
  edits: FileEdit[];
}

/**
 * Plan and commit the patch atomically.
 *
 * Phase 1 (plan): walk every hunk, compute the resulting file content in
 * memory. Throws if any hunk cannot be applied; nothing is written.
 *
 * Phase 2 (commit): write all planned changes. If any write fails, restore
 * from the in-memory snapshot captured in phase 1 and rethrow.
 */
export async function applyPatch(
  hunks: Hunk[],
  options: ApplyPatchOptions,
): Promise<ApplyPatchResult> {
  if (hunks.length === 0) {
    throw new Error("No files were modified.");
  }

  const planned = await planHunks(hunks, options.cwd, options.workspaceRoots ?? [options.cwd]);
  return commitPlanned(planned, !!options.allowPartialOnCommit);
}

// ─── Phase 1: planning ────────────────────────────────────────────

interface FileSnapshot {
  content: Buffer;
  mode: number;
}

interface PlannedChangeWithSnapshot extends PlannedFileChange {
  /** Original bytes and permissions captured during planning, or null if absent. */
  original: FileSnapshot | null;
  /** A moved file inherits its source permissions, even when overwriting a target. */
  newMode?: number;
}

/** Where a path named by the patch leads. */
interface PatchTarget {
  /** The directory entry itself, which is what a delete removes. */
  entry: string;
  /** The file it stands for, symbolic links resolved, which is what a write changes. */
  file: string;
}

interface PlannedSet {
  /** In the order in which they are written. */
  changes: PlannedChangeWithSnapshot[];
  /** For summarising at the end. */
  added: string[];
  modified: string[];
  deleted: string[];
  edits: FileEdit[];
}

async function planHunks(
  hunks: Hunk[],
  cwd: string,
  workspaceRoots: readonly string[],
): Promise<PlannedSet> {
  const set: PlannedSet = {
    changes: [],
    added: [],
    modified: [],
    deleted: [],
    edits: [],
  };
  const referenced = new Set<string>();

  function schedule(target: PatchTarget, change: Omit<PlannedChangeWithSnapshot, "path">): void {
    const path = change.newContent === null ? target.entry : target.file;
    for (const name of new Set([target.entry, path])) {
      if (referenced.has(name)) {
        throw new Error(
          `Patch references ${name} more than once. Combine the operations into a single hunk.`,
        );
      }
      referenced.add(name);
    }
    set.changes.push({ path, ...change });
  }

  for (const hunk of hunks) {
    const original = hunk.path;
    const source = resolveAgainst(original, cwd, workspaceRoots);
    const sourcePath = source.entry;

    if (hunk.kind === "add") {
      if (existsSync(sourcePath)) {
        throw new Error(
          `Failed to add file: ${sourcePath} already exists. Change it with "*** Update File".`,
        );
      }
      schedule(source, { newContent: hunk.contents, original: null });
      set.edits.push({ path: source.file, after: hunk.contents });
      set.added.push(original);
      continue;
    }

    if (hunk.kind === "delete") {
      const snapshot = await readSnapshotIfExists(sourcePath);
      if (!snapshot) throw new Error(`Failed to delete file: ${sourcePath} not found`);
      schedule(source, { newContent: null, original: snapshot });
      set.deleted.push(original);
      continue;
    }

    // Update (with optional rename).
    const snapshot = await readSnapshotIfExists(sourcePath);
    if (!snapshot) {
      throw new Error(`Failed to update file: ${sourcePath} does not exist`);
    }
    // The undecoded snapshot is preserved for rollback, so that a restore writes
    // back the exact bytes.
    const originalText = decodeUserText(sourcePath, snapshot.content);
    const newText = applyChunksToText(originalText, hunk.chunks, sourcePath);
    let written = source;

    if (hunk.movePath !== undefined) {
      const dest = resolveAgainst(hunk.movePath, cwd, workspaceRoots);
      if (dest.entry === sourcePath) {
        // Rename to self → degenerate update.
        schedule(source, { newContent: newText, original: snapshot });
      } else {
        if (existsSync(dest.entry)) {
          throw new Error(`Failed to move file: ${dest.entry} already exists.`);
        }
        schedule(source, { newContent: null, original: snapshot });
        schedule(dest, { newContent: newText, original: null, newMode: snapshot.mode });
        written = dest;
      }
      set.modified.push(original);
    } else {
      schedule(source, { newContent: newText, original: snapshot });
      set.modified.push(original);
    }
    set.edits.push({
      path: written.file,
      from: source.file,
      before: originalText,
      after: newText,
    });
  }

  return set;
}

/** Apply the chunk list to a file's text and return the new text. */
function applyChunksToText(
  original: string,
  chunks: UpdateFileChunk[],
  pathForError: string,
): string {
  // The model writes LF, so lines are matched in LF form. The changes are then
  // made in the original text, which keeps the rest of the file as it is.
  const text = toLf(original);
  // split('\n') leaves an empty trailing element when the file ends with \n;
  // drop it so line indices match standard diff semantics.
  const lines = text.split("\n");
  const terminated = lines[lines.length - 1] === "";
  if (terminated) lines.pop();

  // Each replacement: [startIndex, oldLen, newLines]
  const replacements: Array<[number, number, string[]]> = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    const previousEnd = lineIndex;
    if (chunk.changeContext !== undefined) {
      const found = seekSequence(lines, [chunk.changeContext], lineIndex, false);
      if (found === null) {
        throw new Error(`Failed to find context '${chunk.changeContext}' in ${pathForError}`);
      }
      lineIndex = found + 1;
    }

    if (chunk.oldLines.length === 0) {
      // Pure addition — append at end. Mirrors codex behavior: even when the
      // chunk has a `@@ <context>` anchor, pure additions are inserted at
      // EOF rather than near the anchor. Models should include at least one
      // `-` or ` ` line if they want positional insertion.
      const insertionIdx =
        lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
      replacements.push([insertionIdx, 0, [...chunk.newLines]]);
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(lines, pattern, lineIndex, chunk.isEndOfFile);

    if (found === null && pattern.length > 0 && pattern[pattern.length - 1] === "") {
      // Retry without trailing empty sentinel that represents the file's final newline.
      pattern = pattern.slice(0, -1);
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === "") {
        newSlice = newSlice.slice(0, -1);
      }
      found = seekSequence(lines, pattern, lineIndex, chunk.isEndOfFile);
    }

    if (found === null) {
      throw new Error(
        `Failed to find expected lines in ${pathForError}:\n${chunk.oldLines.join("\n")}`,
      );
    }

    // EOF matching may seek backwards. Check the entire matched span
    // before splitting it at the context lines.
    if (pattern.length && found < previousEnd) {
      throw new Error(`Two chunks change the same lines in ${pathForError}`);
    }
    // Only replace runs of +/- lines. Even a fuzzy match must preserve
    // every context byte, including mixed line endings inside one chunk.
    let oldStart = 0;
    let newStart = 0;
    for (const [oldIndex, newIndex] of chunk.context) {
      if (oldIndex >= pattern.length || newIndex >= newSlice.length) break;
      if (oldIndex > oldStart || newIndex > newStart) {
        replacements.push([
          found + oldStart,
          oldIndex - oldStart,
          newSlice.slice(newStart, newIndex),
        ]);
      }
      oldStart = oldIndex + 1;
      newStart = newIndex + 1;
    }
    if (oldStart < pattern.length || newStart < newSlice.length) {
      replacements.push([found + oldStart, pattern.length - oldStart, newSlice.slice(newStart)]);
    }
    lineIndex = found + pattern.length;
  }

  // Where each line starts, and where the last one ends.
  const offsets = [0];
  for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length + 1);

  replacements.sort((a, b) => a[0] - b[0]);
  let done = 0;
  const edits = replacements.map(([start, oldLen, newLines]) => {
    if (start < done && oldLen > 0) {
      throw new Error(`Two chunks change the same lines in ${pathForError}`);
    }
    // An addition goes before a blank last line, unless a chunk replaced that line.
    const first = Math.max(start, done);
    done = first + oldLen;
    const text = newLines.map((line) => line + "\n").join("");
    return { start: offsets[first], end: offsets[done], text };
  });
  // A missing final newline belongs to the last line. Only supply one
  // when replacing that line or appending to it.
  if (!terminated && done === lines.length) {
    original = editText(original, [{ start: text.length, end: text.length, text: "\n" }]);
  }
  return editText(original, edits);
}

// ─── Phase 2: commit ──────────────────────────────────────────────

async function commitPlanned(set: PlannedSet, allowPartial: boolean): Promise<ApplyPatchResult> {
  if (allowPartial) {
    for (const change of set.changes) {
      await writeChange(change);
    }
    return { added: set.added, modified: set.modified, deleted: set.deleted, edits: set.edits };
  }

  // The failing change itself needs no roll-back: a write or an unlink that
  // fails leaves its file as it was. The earlier ones get back the bytes and
  // permissions captured during planning, without re-reading.
  const applied: PlannedChangeWithSnapshot[] = [];
  try {
    for (const change of set.changes) {
      await writeChange(change);
      applied.push(change);
    }
  } catch (err) {
    const left: string[] = [];
    for (const { path, original } of applied.reverse()) {
      try {
        if (original) await restoreSnapshot(path, original);
        // File did not exist before we wrote it — remove our write.
        else if (existsSync(path)) await unlink(path);
      } catch (restoreError) {
        left.push(`  ${path} (${(restoreError as Error).message})`);
      }
    }
    if (left.length === 0) throw err;
    throw new Error(
      `${(err as Error).message}\nThe patch was partly applied, because these files could not be ` +
        `put back:\n${left.join("\n")}`,
      { cause: err },
    );
  }

  return { added: set.added, modified: set.modified, deleted: set.deleted, edits: set.edits };
}

async function restoreSnapshot(path: string, snapshot: FileSnapshot): Promise<void> {
  // A move may have made an existing target read-only, which a write respects.
  const mode = existsSync(path) ? statSync(path).mode & 0o7777 : undefined;
  const readOnly = mode !== undefined && !(mode & 0o200);
  if (readOnly) await chmod(path, mode | 0o200);
  try {
    writeUserFile(path, snapshot.content, { mode: snapshot.mode });
  } catch (error) {
    if (readOnly) await chmod(path, mode);
    throw error;
  }
}

async function writeChange(change: PlannedChangeWithSnapshot): Promise<void> {
  if (change.newContent === null) {
    if (existsSync(change.path)) await unlink(change.path);
    return;
  }
  if (change.original === null && existsSync(change.path)) {
    throw new Error(`${change.path} was created while the patch was being applied`);
  }
  const parent = dirname(change.path);
  if (!existsSync(parent)) {
    await mkdir(parent, { recursive: true });
  }
  writeUserFile(change.path, change.newContent, { mode: change.newMode });
}

// ─── helpers ──────────────────────────────────────────────────────

/**
 * Resolve a patch-relative (or absolute) path against cwd, then HARD-ENFORCE
 * that the result stays inside cwd.
 *
 * This is the applier's own containment guard, independent of the executor-level
 * pathPolicy. apply-patch is reachable with the path gate bypassed (e.g.
 * bypassPermissions, or a direct call), so the last line of defense lives here.
 *
 * Containment is checked against the REAL paths: we realpath cwd and walk the
 * target up to its nearest existing ancestor and realpath that. This defeats a
 * symlink planted inside cwd that points outside — a plain string `resolve()`
 * would look contained while the write follows the link out.
 */
function resolveAgainst(p: string, cwd: string, workspaceRoots: readonly string[]): PatchTarget {
  const resolved = isAbsolute(p) ? p : resolve(cwd, p);
  const realTarget = nearestRealPath(resolved);
  const realRoots = workspaceRoots.map(nearestRealPath);
  if (!realRoots.some((root) => isInside(realTarget, root))) {
    throw new Error(
      `Refusing to apply patch outside the workspace roots: "${p}" resolves to "${realTarget}".`,
    );
  }
  return { entry: resolved, file: realTarget };
}

/**
 * Realpath the nearest existing ancestor of `abs`, then re-attach the
 * not-yet-existing trailing segments. Mirrors path-policy.safeRealpath so
 * symlinked ancestors are resolved even when the leaf doesn't exist yet.
 */
function nearestRealPath(abs: string): string {
  let candidate = abs;
  const segments: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = realpathSync(candidate);
      if (segments.length === 0) return real;
      return resolve(real, ...segments.reverse());
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return abs;
      segments.push(candidate.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      candidate = parent;
    }
  }
  return abs;
}

function isInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const p = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(p);
}

async function readSnapshotIfExists(path: string): Promise<FileSnapshot | null> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  try {
    const stats = await file.stat();
    if (stats.isDirectory()) throw new Error(`Cannot apply patch to directory: ${path}`);
    return { content: await file.readFile(), mode: stats.mode & 0o7777 };
  } finally {
    await file.close();
  }
}

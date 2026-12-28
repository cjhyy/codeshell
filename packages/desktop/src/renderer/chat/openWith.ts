import type { OpenPathResult } from "../../shared/open-path";
import type { ExternalFileOrigin } from "../types";

/**
 * Shared "open with" actions for a file reference. Centralizes the three ways
 * the desktop app opens a path so file cards, diffs, the file panel, and
 * assistant file links all behave identically (TODO 2.2/2.3). Thin wrappers
 * over `window.codeshell.*` — kept in one place so callers don't each
 * re-implement the openPath / revealInFinder / openInEditor calls.
 */

export interface OpenTarget {
  /** File path — absolute, or relative to `cwd`. May carry a `:line` suffix. */
  path: string;
  /** Workspace dir used to resolve a relative path. */
  cwd?: string | null;
  reference?: ExternalFileOrigin;
  line?: number;
}

/** Open in the OS default application; a file that may run is only shown in its folder. */
export function openDefault(t: OpenTarget): Promise<OpenPathResult> {
  return window.codeshell.openPath(t.path, t.cwd ?? undefined);
}

/** Open a document in the OS default application, and a file that may run in the Files panel. */
export async function openDocument(t: OpenTarget): Promise<void> {
  const result = await window.codeshell.openPath(t.path, t.cwd ?? undefined, { inApp: true });
  if (result === "in-app") openInternalPanel(t);
}

/**
 * Open in the in-app Files panel (App listens for `codeshell:open-file`,
 * surfaces the dock + Files panel, and reveals the file). This is the default
 * for a plain click on any file reference — assistant links, file-change card
 * rows, etc. — so clicking a path stays inside the app instead of handing off
 * to the OS default app. The `:line` suffix is preserved for the panel.
 */
export function openInternalPanel(t: OpenTarget): void {
  window.dispatchEvent(
    new CustomEvent("codeshell:open-file", {
      detail: {
        path: t.path,
        cwd: t.cwd ?? null,
        ...(t.line ? { line: t.line } : {}),
        ...(t.reference ? { reference: t.reference } : {}),
      },
    }),
  );
}

/**
 * Click contract shared by every clickable file reference: a plain click opens
 * the in-app Files panel. ⌘/Ctrl-click asks the system to open documents
 * and reveals potential programs in their folder. Used by
 * assistant path links (Markdown) and file-change card rows so they behave
 * identically (#13). Markdown supplies its resolved absolute target so a
 * worktree link never falls back to the main process working directory.
 */
export function openFileTarget(
  e: { metaKey: boolean; ctrlKey: boolean; preventDefault(): void },
  opts: OpenTarget & { absolutePath?: string },
): void {
  e.preventDefault();
  const { path, cwd, line, absolutePath, reference } = opts;
  if ((e.metaKey || e.ctrlKey) && reference?.ref?.presence !== "missing") {
    const target = absolutePath ?? path;
    const arg = line ? `${target}:${line}` : target;
    if (absolutePath)
      void window.codeshell.openPath(arg, undefined, { requireFile: true }).catch(() => {});
    else void openDefault({ path: arg, cwd });
  } else {
    openInternalPanel({ path, cwd, reference, line });
  }
}

/** Reveal the file in Finder / Explorer. */
export async function revealInFolder(t: OpenTarget): Promise<void> {
  // revealInFinder resolves a relative path (against cwd) and strips any :line
  // suffix in main, then just reveals it. Do NOT route through openPath — that
  // would *open* the file in its default app as a side effect (the "在文件夹中显示
  // 反而打开了文件" bug).
  await window.codeshell.revealInFinder(t.path, t.cwd ?? undefined);
}

/**
 * Open in the configured external editor. Resolves to the editor command, or
 * falls back to `openDocument` when no editor is on PATH (so the action never
 * silently no-ops).
 */
export async function openInEditor(t: OpenTarget): Promise<void> {
  try {
    await window.codeshell.openInEditor(t.path, t.cwd ?? undefined);
  } catch {
    await openDocument(t);
  }
}

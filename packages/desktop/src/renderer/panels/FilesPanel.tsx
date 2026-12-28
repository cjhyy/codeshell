import type { ExternalFileOrigin } from "../types";
import { FilePreviewContent, type FilePreviewReader } from "./FilePreviewContent";
import type { FileRevealRequest } from "../chat/fileReveal";
import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  ChevronDown,
  File as FileIcon,
  Folder,
  PanelLeftClose,
  RefreshCw,
} from "lucide-react";
import type { FsEntry, FileContent } from "../../preload/types";
import { Input } from "@/components/ui/input";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Markdown } from "../Markdown";
import { FileCodeView } from "../code-view/FileCodeView";
import { OpenWithMenu } from "../chat/OpenWithMenu";
import { MoreHorizontal, Paperclip } from "lucide-react";
import { CODESHELL_PATH_DND_MIME } from "../chat/attachments";
import { useT, type TFunction } from "../i18n/I18nProvider";
import type { TrackedProject } from "../projects";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { nativeBasename, nativeDirname } from "../nativePath";
import { htmlPreviewPartition, isHtmlPreviewPath } from "../../shared/html-preview";
import { fileUrlForPath, openLocalPreview, type LocalPage } from "../browser/localPage";
import { OfflinePageNotice } from "../browser/OfflinePageNotice";

/** localStorage key persisting whether the file tree is shown ("1") or hidden ("0"). */
const TREE_OPEN_KEY = "codeshell.filesPanel.treeOpen";

/** Image extensions we render as an inline preview (via data URL). */
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"]);
/** SVG is text but we can render it directly as an image too. */
const SVG_EXT = "svg";

/** Strip a trailing slash (but keep the root "/"). */
function noTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function joinPath(base: string, child: string): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${sep}${child.replace(/^\.\//, "")}`;
}

/**
 * Resolve a path from a chat link to an absolute path inside `root`. Accepts
 * either an already-absolute path or one relative to root. Returns null if the
 * result escapes the workspace root — those use a single-file preview without
 * the tree. Handles POSIX and Windows
 * absolute paths; no `..` normalization beyond the containment check, mirroring
 * the main-side resolveWithin guard.
 */
function resolveUnderRoot(root: string, path: string): string | null {
  const r = noTrailingSlash(root);
  const abs = isAbsolutePath(path) ? noTrailingSlash(path) : joinPath(r, path);
  const prefix = /[\\/]$/.test(r) ? r : r.includes("\\") ? `${r}\\` : `${r}/`;
  if (abs !== r && !abs.startsWith(prefix)) return null;
  if (/[\\/]\.\.[\\/]/.test(abs) || /[\\/]\.\.$/.test(abs)) return null;
  return abs;
}

/** Every ancestor directory of `file` between `root` and the file (inclusive of
 *  root, exclusive of the file itself) — the dirs a lazy tree must open to
 *  reveal the file. */
function ancestorDirs(root: string, file: string): Set<string> {
  const r = noTrailingSlash(root);
  const rel = noTrailingSlash(file)
    .slice(r.length)
    .replace(/^[\\/]+/, "");
  const parts = rel.split(/[\\/]/).slice(0, -1); // drop the filename
  const dirs = new Set<string>([r]);
  let acc = r;
  for (const part of parts) {
    acc = joinPath(acc, part);
    dirs.add(acc);
  }
  return dirs;
}

function sameStringSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

interface Props {
  /** Workspace root; null when no project is active. */
  cwd: string | null;
  project?: TrackedProject | null;
  engineSessionId?: string;
  sessionMainRootId?: string;
  /** Attach an image file to the composer by absolute path (TODO 2.1). */
  onAttachImage?: (absPath: string) => void;
  /** A chat path-link asked to reveal this file; nonce re-fires on re-click. */
  revealFile?: FileRevealRequest;
  /** Report back once we've actually revealed a request, so the parent marks it
   *  consumed (a later manually-opened tab then won't replay it). */
  onRevealConsumed?: (nonce: number) => void;
}

interface FileSystemReader extends FilePreviewReader {
  readDir: (root: string, dir: string) => Promise<FsEntry[]>;
  readFile: (root: string, path: string) => Promise<FileContent>;
  readImage: (root: string, path: string) => Promise<string | null>;
}

const UNAVAILABLE_FILE_SYSTEM: FileSystemReader = {
  readDir: async () => [],
  readFile: async () => {
    throw new Error("project or Session file authority is required");
  },
  readImage: (root, path) => window.codeshell.readImageDataUrl(path, { cwd: root }),
};

// Explicitly opened local files do not grant directory or project access.
const LOCAL_FILE_SYSTEM: FileSystemReader = {
  readDir: async () => [],
  readFile: async (_root, path) => window.codeshell.readLocalFilePreview(path),
  readImage: async (_root, path) =>
    (await window.codeshell.readLocalFilePreview(path)).imageDataUrl ?? null,
};

const FileSystemContext = React.createContext<FileSystemReader>(UNAVAILABLE_FILE_SYSTEM);

/**
 * File-browser panel, modeled on Codex's fs RPC tree: lazy directory
 * expansion (fs:readDir per level) + a capped text preview (fs:readFile).
 */
export function FilesPanel({
  cwd: workspaceCwd,
  project,
  engineSessionId,
  sessionMainRootId,
  onAttachImage,
  revealFile,
  onRevealConsumed,
}: Props) {
  const { t } = useT();
  // Only a Session's bound main root may take the workspace path (it can be a
  // worktree of that root). Without a binding, e.g. a summary fork before its
  // first run, pick the registered root at the workspace path and keep every
  // root's own path, so an id is never paired with another root's folder.
  const unboundWorkspaceRootId =
    !sessionMainRootId && workspaceCwd
      ? project?.roots.find((root) => root.path === workspaceCwd)?.id
      : undefined;
  const mainRootId = sessionMainRootId ?? unboundWorkspaceRootId ?? project?.primaryRootId;
  const rootOptions = useMemo(() => {
    if (!project || !mainRootId) return [];
    const primary = project.roots.find((root) => root.id === mainRootId);
    const mainPath = sessionMainRootId ? workspaceCwd : null;
    return [
      ...(primary
        ? [{ ...primary, path: mainPath ?? primary.path }]
        : workspaceCwd
          ? [{ id: mainRootId, path: workspaceCwd, name: project.name, addedAt: 0 }]
          : []),
      ...project.roots.filter((root) => root.id !== mainRootId),
    ];
  }, [project, mainRootId, sessionMainRootId, workspaceCwd]);
  const defaultRootId = mainRootId ?? null;
  const rootSelectionKey = JSON.stringify([
    project?.id,
    project?.primaryRootId,
    sessionMainRootId,
    workspaceCwd,
  ]);
  const [rootSelection, setRootSelection] = useState({ key: rootSelectionKey, id: defaultRootId });
  // Resolve the new workspace's default root during render. Waiting for the
  // reset effect would let a simultaneous file request be consumed against the
  // previous secondary root, then cleared when the default root takes over.
  const selectedRootId = rootSelection.key === rootSelectionKey ? rootSelection.id : defaultRootId;
  const setSelectedRootId = React.useCallback(
    (id: string) => {
      setRootSelection({ key: rootSelectionKey, id });
    },
    [rootSelectionKey],
  );
  useEffect(() => {
    setRootSelection({ key: rootSelectionKey, id: defaultRootId });
  }, [rootSelectionKey, defaultRootId]);
  const activeRoot =
    rootOptions.find((root) => root.id === selectedRootId) ?? rootOptions[0] ?? null;
  const cwd = activeRoot?.path ?? null;
  const fileSystem = useMemo<FileSystemReader>(() => {
    if (engineSessionId && sessionMainRootId && activeRoot) {
      return {
        ...(typeof window.codeshell.readSessionFileVersion === "function"
          ? {
              readVersion: (_root, ref) =>
                window.codeshell.readSessionFileVersion(engineSessionId, activeRoot.id, ref),
            }
          : {}),
        // The Session authorizes its managed worktree, which is not a project root.
        readImage: (root, path) =>
          window.codeshell.readImageDataUrl(path, { cwd: root, sessionId: engineSessionId }),
        readDir: (_root, dir) =>
          window.codeshell.readSessionDir(engineSessionId, activeRoot.id, dir),
        readFile: (_root, path) =>
          window.codeshell.readSessionFileContent(engineSessionId, activeRoot.id, path),
      };
    }
    if (!project || !activeRoot) return UNAVAILABLE_FILE_SYSTEM;
    return {
      ...(typeof window.codeshell.readProjectFileVersion === "function"
        ? {
            readVersion: (_root, ref) =>
              window.codeshell.readProjectFileVersion(project.id, activeRoot.id, ref),
          }
        : {}),
      readImage: UNAVAILABLE_FILE_SYSTEM.readImage,
      readDir: (_root, dir) => window.codeshell.readProjectDir(project.id, activeRoot.id, dir),
      readFile: (_root, path) =>
        window.codeshell.readProjectFileContent(project.id, activeRoot.id, path),
    };
  }, [activeRoot, engineSessionId, project, sessionMainRootId]);
  const rootIdentity = JSON.stringify([engineSessionId, project?.id, activeRoot?.id, cwd]);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedReference, setSelectedReference] = useState<{
    path: string;
    root: string;
    reference: ExternalFileOrigin;
  } | null>(null);
  const [filter, setFilter] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Show/hide the file tree — persisted so hiding it sticks across panel
  // switches, session changes, and app restarts (it used to reset to shown
  // every remount). Default shown when no preference is stored.
  const [treeOpen, setTreeOpen] = useState<boolean>(
    () => localStorage.getItem(TREE_OPEN_KEY) !== "0",
  );
  useEffect(() => {
    localStorage.setItem(TREE_OPEN_KEY, treeOpen ? "1" : "0");
  }, [treeOpen]);
  // Set of directory paths the tree should force-open so a deep file revealed
  // by a chat path-link is visible. Replaced each request; DirNode reads it.
  const [revealDirs, setRevealDirs] = useState<Set<string>>(() => new Set());
  // Bumped to force a re-read of the previewed file + the tree. Driven by the
  // manual refresh button and by `codeshell:files-changed` (fired when an AI
  // turn completes), so an edit to the open file shows without re-selecting.
  const [reloadNonce, setReloadNonce] = useState(0);
  const previousRootRef = useRef(rootIdentity);
  // `selected` is only meaningful for the exact workspace identity in which
  // it was chosen. A nested worktree path is also lexically contained by its
  // main repository, so a path-prefix check cannot distinguish the two.
  const selectedRootRef = useRef(rootIdentity);
  const selectedForCurrentRoot = selectedRootRef.current === rootIdentity ? selected : null;
  const revealDirsForCurrentRoot =
    previousRootRef.current === rootIdentity ? revealDirs : new Set<string>();
  const lastRevealNonceRef = useRef<number | null>(null);
  const revealPath = revealFile
    ? isAbsolutePath(revealFile.path)
      ? revealFile.path
      : revealFile.cwd || cwd || workspaceCwd
        ? joinPath((revealFile.cwd || cwd || workspaceCwd)!, revealFile.path)
        : null
    : null;
  const externalPreview =
    !!selectedForCurrentRoot && (!cwd || !resolveUnderRoot(cwd, selectedForCurrentRoot));
  const previewFileSystem = useMemo<FileSystemReader>(() => {
    if (!externalPreview) return fileSystem;
    const ref =
      selectedReference?.path === selectedForCurrentRoot && selectedReference.root === rootIdentity
        ? selectedReference.reference.ref?.contentRef
        : undefined;
    if (typeof ref?.repositoryId !== "string" || !/^[a-f0-9]{64}$/.test(ref.repositoryId))
      return LOCAL_FILE_SYSTEM;
    // A sibling worktree's live path stays a local preview. Its Git version is
    // read through the already authorized main root, independently of the tree
    // selection; main still verifies repository identity and subdirectory scope.
    if (
      engineSessionId &&
      sessionMainRootId &&
      typeof window.codeshell.readSessionFileVersion === "function"
    ) {
      return {
        ...LOCAL_FILE_SYSTEM,
        readVersion: (_root, reference) =>
          window.codeshell.readSessionFileVersion(engineSessionId, sessionMainRootId, reference),
      };
    }
    if (
      project &&
      mainRootId &&
      project.roots.some((root) => root.id === mainRootId) &&
      typeof window.codeshell.readProjectFileVersion === "function"
    ) {
      return {
        ...LOCAL_FILE_SYSTEM,
        readVersion: (_root, reference) =>
          window.codeshell.readProjectFileVersion(project.id, mainRootId, reference),
      };
    }
    return LOCAL_FILE_SYSTEM;
  }, [
    externalPreview,
    fileSystem,
    selectedReference,
    selectedForCurrentRoot,
    rootIdentity,
    engineSessionId,
    sessionMainRootId,
    project,
    mainRootId,
  ]);
  const pendingExternalPreview =
    !!revealFile &&
    !revealFile.consumed &&
    !!revealPath &&
    !rootOptions.some((root) => resolveUnderRoot(root.path, revealPath));
  const treeAvailable = !!cwd && !externalPreview && !pendingExternalPreview;

  useEffect(() => {
    if (previousRootRef.current === rootIdentity) return;
    previousRootRef.current = rootIdentity;
    selectedRootRef.current = rootIdentity;
    setSelected(null);
    setSelectedReference(null);
    setPreviewOpen(false);
    setFilter("");
    setRevealDirs(new Set());
    setReloadNonce((n) => n + 1);
  }, [rootIdentity]);

  useEffect(() => {
    const onChanged = (): void => setReloadNonce((n) => n + 1);
    window.addEventListener("codeshell:files-changed", onChanged);
    return () => window.removeEventListener("codeshell:files-changed", onChanged);
  }, []);

  // A chat answer's path link was clicked: App focused this panel and handed us
  // the file. Select the absolute path; only project files reveal ancestors in
  // the tree. An external path can be previewed even without an active project.
  //
  // `revealFile.consumed` (set by App after a path-link open is delivered)
  // marks a request as already-handled. A manually opened Files tab (+ menu)
  // mounts with the LAST path-link's revealFile lingering on the shared prop;
  // because that request is `consumed`, the new tab ignores it and starts empty
  // instead of jumping to the last-revealed file. A genuine path-link click
  // sends a fresh (un-consumed) request, which still reveals — including into a
  // brand-new tab opened by that same click.
  useEffect(() => {
    if (
      !revealFile ||
      revealFile.consumed ||
      !revealPath ||
      lastRevealNonceRef.current === revealFile.nonce
    )
      return;
    const containingRoot = rootOptions.find((root) => resolveUnderRoot(root.path, revealPath));
    if (containingRoot && containingRoot.id !== activeRoot?.id) {
      setSelectedRootId(containingRoot.id);
      return;
    }
    const abs = cwd ? resolveUnderRoot(cwd, revealPath) : null;
    lastRevealNonceRef.current = revealFile.nonce;
    selectedRootRef.current = rootIdentity;
    setSelected(abs ?? revealPath);
    setSelectedReference(
      revealFile.reference
        ? { path: abs ?? revealPath, root: rootIdentity, reference: revealFile.reference }
        : null,
    );
    setPreviewOpen(true);
    setRevealDirs(cwd && abs ? ancestorDirs(cwd, abs) : new Set());
    setReloadNonce((n) => n + 1);
    // Tell the parent we handled this nonce. Consuming AFTER the reveal (rather
    // than on a setTimeout in App) is what fixes the "click once opens an empty
    // tab, click again to see the file" race: when this same click also created
    // the Files tab, this effect runs on the freshly-mounted panel and reveals
    // immediately — the request is only marked consumed once that has happened.
    onRevealConsumed?.(revealFile.nonce);
  }, [
    activeRoot?.id,
    cwd,
    onRevealConsumed,
    revealFile,
    revealPath,
    rootOptions,
    rootIdentity,
    setSelectedRootId,
  ]);

  useEffect(() => {
    if (!treeOpen || !selectedForCurrentRoot || !cwd) return;
    const abs = resolveUnderRoot(cwd, selectedForCurrentRoot);
    if (!abs) return;
    const dirs = ancestorDirs(cwd, abs);
    setRevealDirs((prev) => (sameStringSet(prev, dirs) ? prev : dirs));
  }, [cwd, selectedForCurrentRoot, treeOpen]);

  useEffect(() => {
    if (!previewOpen) return;
    const back = panelRef.current?.querySelector<HTMLButtonElement>("[data-files-back]");
    // The CSS container query owns the layout. Only the single-column preview
    // needs a focus handoff; a wide panel keeps focus on its visible file row.
    if (back?.getClientRects?.().length) back.focus({ preventScroll: true });
  }, [previewOpen, selectedForCurrentRoot]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === "undefined") return;
    let lastFocused = panel.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : null;
    const rememberFocus = (event: FocusEvent) => {
      if (event.target === document.body) return;
      lastFocused =
        event.target instanceof HTMLElement && panel.contains(event.target) ? event.target : null;
    };
    const forgetOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.contains(event.target)) lastFocused = null;
    };
    const observer = new ResizeObserver(() => {
      // Hiding a focused tree row can return focus to body before this callback.
      // Remember only panel focus, so resizing never steals focus from other UI.
      const active = document.activeElement;
      const focused = panel.contains(active)
        ? (active as HTMLElement)
        : active === document.body
          ? lastFocused
          : null;
      if (!focused || !panel.contains(focused) || focused.getClientRects().length) return;
      const back = panel.querySelector<HTMLButtonElement>("[data-files-back]");
      const row = Array.from(panel.querySelectorAll<HTMLButtonElement>("[data-files-path]")).find(
        (element) => element.dataset.filesPath === selectedForCurrentRoot,
      );
      const filterInput = panel.querySelector<HTMLInputElement>("input");
      [back, row, filterInput].find((element) => element?.getClientRects().length)?.focus();
    });
    document.addEventListener("focusin", rememberFocus);
    document.addEventListener("pointerdown", forgetOutsidePointer, { passive: true });
    observer.observe(panel);
    return () => {
      document.removeEventListener("focusin", rememberFocus);
      document.removeEventListener("pointerdown", forgetOutsidePointer);
      observer.disconnect();
    };
  }, [cwd, pendingExternalPreview, previewOpen, selectedForCurrentRoot, treeOpen]);

  if (!cwd && !selectedForCurrentRoot && !pendingExternalPreview) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
        {t("panels.common.selectProjectFirst")}
      </div>
    );
  }

  return (
    <FileSystemContext.Provider value={previewFileSystem}>
      <div ref={panelRef} className="@container/files-panel flex min-h-0 min-w-0 flex-1">
        {treeAvailable && treeOpen && cwd && (
          <div
            className={cn(
              "flex w-72 min-w-0 max-w-[65%] shrink-0 flex-col border-r border-border @max-[640px]/files-panel:w-full @max-[640px]/files-panel:max-w-none @max-[640px]/files-panel:border-r-0",
              previewOpen && "@max-[640px]/files-panel:hidden",
            )}
          >
            <div className="shrink-0 border-b border-border p-2">
              {rootOptions.length > 1 && (
                <SimpleSelect
                  size="sm"
                  className="mb-2"
                  ariaLabel={t("panels.files.rootPicker")}
                  icon={<Folder size={14} />}
                  value={activeRoot?.id ?? ""}
                  onChange={setSelectedRootId}
                  triggerProps={{ title: activeRoot?.path, "data-files-root-select": true }}
                  options={rootOptions.map((root) => ({
                    value: root.id,
                    label: `${root.name || root.path.split(/[\\/]/).filter(Boolean).at(-1) || root.path}${
                      root.id === project?.primaryRootId
                        ? ` · ${t("panels.files.primaryRoot")}`
                        : ""
                    }`,
                    description: root.path,
                    textValue: root.name || root.path,
                  }))}
                />
              )}
              <div className="flex min-w-0 items-center gap-1">
                <Input
                  value={filter}
                  aria-label={t("panels.files.filterPlaceholder")}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={t("panels.files.filterPlaceholder")}
                  className="h-8 min-w-0 flex-1"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="hidden size-8 shrink-0 @max-[640px]/files-panel:inline-flex"
                  aria-label={t("panels.common.refresh")}
                  title={t("panels.files.refreshTitle")}
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  <RefreshCw className="size-4" aria-hidden />
                </Button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto py-1">
              <DirNode
                key={`${project?.id}:${engineSessionId}:${activeRoot?.id}:${cwd}`}
                root={cwd}
                dir={cwd}
                depth={0}
                selected={selectedForCurrentRoot}
                onSelect={(path) => {
                  selectedRootRef.current = rootIdentity;
                  setSelected(path);
                  setSelectedReference(null);
                  setPreviewOpen(true);
                }}
                filter={filter.trim().toLowerCase()}
                onAttachImage={onAttachImage}
                revealDirs={revealDirsForCurrentRoot}
                reloadNonce={reloadNonce}
              />
            </div>
          </div>
        )}
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            treeAvailable && treeOpen && !previewOpen && "@max-[640px]/files-panel:hidden",
          )}
        >
          <div className="flex shrink-0 items-center border-b border-border px-1 py-1">
            {treeAvailable && (
              <button
                type="button"
                aria-label={treeOpen ? t("panels.files.hideTree") : t("panels.files.showTree")}
                title={treeOpen ? t("panels.files.hideTree") : t("panels.files.showTree")}
                className={cn(
                  "rounded-md p-1 text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  treeOpen && "@max-[640px]/files-panel:hidden",
                )}
                onClick={() => {
                  setTreeOpen((v) => !v);
                  setPreviewOpen(false);
                }}
              >
                <PanelLeftClose className={treeOpen ? "h-4 w-4" : "h-4 w-4 rotate-180"} />
              </button>
            )}
            {treeAvailable && treeOpen && previewOpen && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="hidden h-7 gap-1.5 px-2 @max-[640px]/files-panel:inline-flex"
                data-files-back
                onClick={() => {
                  setPreviewOpen(false);
                  requestAnimationFrame(() => {
                    const row = Array.from(
                      panelRef.current?.querySelectorAll<HTMLButtonElement>("[data-files-path]") ??
                        [],
                    ).find((element) => element.dataset.filesPath === selectedForCurrentRoot);
                    (row ?? panelRef.current?.querySelector<HTMLInputElement>("input"))?.focus();
                  });
                }}
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                {t("panels.files.backToFiles")}
              </Button>
            )}
            <div className="flex-1" />
            <button
              type="button"
              aria-label={t("panels.common.refresh")}
              title={t("panels.files.refreshTitle")}
              className="rounded-md p-1 text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            {selectedForCurrentRoot ? (
              <FileViewer
                key={`${cwd}\0${selectedForCurrentRoot}\0${JSON.stringify(selectedReference)}`}
                reference={
                  selectedReference?.path === selectedForCurrentRoot &&
                  selectedReference?.root === rootIdentity
                    ? selectedReference.reference
                    : undefined
                }
                root={cwd ?? ""}
                path={selectedForCurrentRoot}
                reloadNonce={reloadNonce}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-1 text-muted-foreground">
                <Folder className="h-7 w-7" />
                <div className="text-sm font-medium text-foreground">
                  {t("panels.files.openFile")}
                </div>
                <div className="text-xs">{t("panels.files.openFileHint")}</div>
              </div>
            )}
          </div>
        </div>
      </div>
    </FileSystemContext.Provider>
  );
}

function DirNode({
  root,
  dir,
  depth,
  selected,
  onSelect,
  filter,
  onAttachImage,
  revealDirs,
  reloadNonce,
}: {
  root: string;
  dir: string;
  depth: number;
  selected: string | null;
  onSelect: (p: string) => void;
  filter: string;
  onAttachImage?: (absPath: string) => void;
  /** Directories to force-open (so a chat-linked deep file is revealed). */
  revealDirs: Set<string>;
  /** Bumped to re-read this directory (AI added/removed files, manual refresh). */
  reloadNonce: number;
}) {
  const { t } = useT();
  const fileSystem = React.useContext(FileSystemContext);
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [retryNonce, setRetryNonce] = useState(0);
  // Top level auto-expands; deeper levels expand on click.
  const [open, setOpen] = useState<Set<string>>(new Set());

  // Force-open child dirs on the path to a revealed file. Merges (never closes
  // what the user opened by hand) and re-runs whenever a new reveal request
  // arrives — the recursion then propagates down to the target's folder.
  useEffect(() => {
    if (revealDirs.size === 0) return;
    setOpen((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const d of revealDirs) {
        // Only open dirs that are direct children of THIS node's dir.
        if (
          d.startsWith(`${dir}/`) &&
          d.slice(dir.length + 1).indexOf("/") === -1 &&
          !next.has(d)
        ) {
          next.add(d);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [revealDirs, dir]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fileSystem
      .readDir(root, dir)
      .then((e) => {
        if (!cancelled) setEntries(e);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dir, fileSystem, reloadNonce, retryNonce, root]);

  if (error)
    return (
      <div className="m-2 rounded-lg border border-status-err/25 bg-status-err/5 p-3 text-xs">
        <p role="alert" className="break-words font-medium text-status-err">
          {t("panels.files.directoryReadFailed")}
        </p>
        <p className="mt-1 break-words leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {error}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2 h-7"
          onClick={() => setRetryNonce((n) => n + 1)}
        >
          {t("panels.files.retryDirectory")}
        </Button>
      </div>
    );
  if (!entries)
    return (
      <div role="status" className="px-3 py-2 text-xs text-muted-foreground">
        {t("panels.common.loading")}
      </div>
    );

  // When filtering, match by name on BOTH files and directories. We can't do
  // ancestor-aware filtering with lazy per-level loads, so a directory only
  // survives if its own name matches — this keeps the filter meaningful
  // instead of showing every directory regardless of the query.
  const visible = filter ? entries.filter((e) => e.name.toLowerCase().includes(filter)) : entries;

  if (visible.length === 0)
    return (
      <p role="status" className="px-3 py-3 text-xs leading-5 text-muted-foreground">
        {t(
          loading
            ? "panels.common.loading"
            : filter
              ? "panels.files.noMatches"
              : "panels.files.emptyDirectory",
        )}
      </p>
    );

  return (
    <div aria-busy={loading}>
      {loading && (
        <p role="status" className="px-3 py-1 text-xs text-muted-foreground">
          {t("panels.common.loading")}
        </p>
      )}
      {visible.map((e) => {
        const isOpen = open.has(e.path);
        const pad = { paddingLeft: `${8 + depth * 14}px` };
        if (e.isDirectory) {
          return (
            <div key={e.path}>
              <button
                type="button"
                style={pad}
                // Folders are draggable too — dropping one inserts an `@dir`
                // reference so the model knows to look at that directory (TODO
                // 2.1). Folders can't be image attachments, only path refs.
                draggable={!!onAttachImage}
                aria-expanded={isOpen}
                title={e.name}
                onDragStart={(ev) => {
                  ev.dataTransfer.setData(CODESHELL_PATH_DND_MIME, e.path);
                  ev.dataTransfer.effectAllowed = "copy";
                }}
                className="flex w-full items-center gap-1 py-1 pr-2 text-left text-sm text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() =>
                  setOpen((prev) => {
                    const next = new Set(prev);
                    if (next.has(e.path)) next.delete(e.path);
                    else next.add(e.path);
                    return next;
                  })
                }
              >
                {isOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{e.name}</span>
              </button>
              {isOpen && (
                <DirNode
                  root={root}
                  dir={e.path}
                  depth={depth + 1}
                  selected={selected}
                  onSelect={onSelect}
                  filter={filter}
                  onAttachImage={onAttachImage}
                  revealDirs={revealDirs}
                  reloadNonce={reloadNonce}
                />
              )}
            </div>
          );
        }
        const isSelected = selected === e.path;
        return (
          <FileRow
            key={e.path}
            entry={e}
            root={root}
            pad={pad}
            isSelected={isSelected}
            onSelect={onSelect}
            onAttachImage={onAttachImage}
            t={t}
          />
        );
      })}
    </div>
  );
}

/** A single file row. Scrolls itself into view only when it *becomes* selected
 * (via useEffect keyed on isSelected) — an inline ref callback would re-run on
 * every re-render (e.g. the periodic `reloadNonce` refresh), which caused the
 * tree to keep snapping back to the selected file while the user scrolled. */
function FileRow({
  entry: e,
  root,
  pad,
  isSelected,
  onSelect,
  onAttachImage,
  t,
}: {
  entry: FsEntry;
  root: string;
  pad: React.CSSProperties;
  isSelected: boolean;
  onSelect: (path: string) => void;
  onAttachImage?: (path: string) => void;
  t: TFunction;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const fileExt = (e.name.split(".").pop() ?? "").toLowerCase();
  const isImageFile = IMAGE_EXT.has(fileExt);

  useEffect(() => {
    if (isSelected) ref.current?.scrollIntoView({ block: "nearest" });
  }, [isSelected]);

  return (
    <div className="relative flex items-center" data-file-row>
      <button
        type="button"
        ref={ref}
        data-files-path={e.path}
        aria-current={isSelected ? "true" : undefined}
        title={e.name}
        style={pad}
        // Every file row is draggable onto the composer (TODO 2.1). The
        // drag payload is the absolute path under a custom MIME so the
        // composer can tell an internal file-panel drag from an OS file
        // drop. The composer decides what to do: image → attach as image,
        // any other file → insert an `@path` reference into the draft.
        draggable={!!onAttachImage}
        onDragStart={(ev) => {
          ev.dataTransfer.setData(CODESHELL_PATH_DND_MIME, e.path);
          ev.dataTransfer.effectAllowed = "copy";
        }}
        className={`flex w-full items-center gap-1 py-1 ${
          isImageFile && onAttachImage ? "pr-16" : "pr-9"
        } text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
          isSelected ? "bg-accent text-accent-foreground" : "text-foreground"
        }`}
        onClick={() => onSelect(e.path)}
      >
        <span className="w-3.5 shrink-0" />
        <FileIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{e.name}</span>
      </button>
      {/* Image files: one-click attach to the composer (TODO 2.1). Carries
                the absolute path so the chip + wire payload reference the file. */}
      {isImageFile && onAttachImage && (
        <button
          type="button"
          title={t("panels.files.addToComposer")}
          aria-label={t("panels.files.addToComposer")}
          className="cs-file-action absolute right-8 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onAttachImage(e.path)}
        >
          <Paperclip className="h-3.5 w-3.5" />
        </button>
      )}
      {/* e.path is absolute; cwd not needed but harmless. */}
      <OpenWithMenu path={e.path} cwd={root} align="end">
        <button
          type="button"
          title={t("panels.common.openWith")}
          aria-label={t("panels.common.openWith")}
          className="cs-file-action absolute right-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </OpenWithMenu>
    </div>
  );
}

/** Larger Markdown documents open as source; rendering them is still one click away. */
const LARGE_MARKDOWN_CHARS = 512 * 1024;

const FileViewer = memo(function FileViewer({
  root,
  path,
  reloadNonce,
  reference,
}: {
  root: string;
  path: string;
  reloadNonce: number;
  reference?: ExternalFileOrigin;
}) {
  const { t } = useT();
  const fileSystem = React.useContext(FileSystemContext);
  const ext = useMemo(() => (path.split(".").pop() ?? "").toLowerCase(), [path]);
  const name = nativeBasename(path, window.codeshell.platform);
  const isImage = IMAGE_EXT.has(ext) || ext === SVG_EXT;
  const isMarkdown = ext === "md" || ext === "markdown";
  // Like Codex's workspace HTML preview: a page renders by default, source is a toggle.
  const isHtml = isHtmlPreviewPath(path);
  // Markdown renders rich by default; switch to 源码 to get per-line comments.
  // (Rich preview has no addressable lines, so commenting needs source mode.)
  // A very large document opens as source until the user asks for preview.
  const [mdChoice, setMdChoice] = useState<"preview" | "source" | null>(null);
  const [mdLarge, setMdLarge] = useState(false);
  const mdSource = mdChoice ? mdChoice === "source" : mdLarge;
  const [htmlUnavailable, setHtmlUnavailable] = useState(false);
  const htmlSource = mdChoice === "source" || htmlUnavailable;
  // Reset to the automatic choice when switching to a different file.
  useEffect(() => {
    setMdChoice(null);
    setMdLarge(false);
    setHtmlUnavailable(false);
  }, [path]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <FileIcon className="h-4 w-4 text-muted-foreground" />
        <span className="truncate text-sm font-medium text-foreground">{name}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{path}</span>
        {(isMarkdown || (isHtml && !htmlUnavailable)) && (
          <PreviewSourceToggle
            source={isHtml ? htmlSource : mdSource}
            onToggle={(source) => setMdChoice(source ? "source" : "preview")}
          />
        )}
        {isHtml && !reference && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 shrink-0 px-1.5 text-xs text-muted-foreground"
            data-file-open-in-browser
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent("codeshell:open-url", {
                  detail: {
                    url: fileUrlForPath(isAbsolutePath(path) ? path : joinPath(root, path)),
                  },
                }),
              )
            }
          >
            {t("panels.files.openInBrowser")}
          </Button>
        )}
      </div>
      <FilePreviewContent
        root={root}
        path={path}
        reloadNonce={reloadNonce}
        reference={reference}
        reader={fileSystem}
        onContent={(content) =>
          setMdLarge(
            isMarkdown &&
              typeof content.text === "string" &&
              content.text.length > LARGE_MARKDOWN_CHARS,
          )
        }
        renderCurrent={(content) => {
          if (isImage)
            return (
              <ImagePreview
                root={root}
                path={path}
                reloadNonce={reloadNonce}
                initialSource={
                  "imageDataUrl" in content && typeof content.imageDataUrl === "string"
                    ? content.imageDataUrl
                    : undefined
                }
              />
            );
          if (isHtml && !htmlSource)
            return (
              <HtmlPagePreview
                key={path}
                root={root}
                path={path}
                reloadNonce={reloadNonce}
                onUnavailable={() => setHtmlUnavailable(true)}
              />
            );
          if (content.text === null)
            return (
              <div className="p-4 text-sm text-muted-foreground">
                {content.reason === "too-large"
                  ? t("panels.files.tooLarge")
                  : t("panels.files.binary")}
              </div>
            );
          if (isMarkdown && !mdSource)
            return (
              <div className="p-4" data-file-markdown>
                <Markdown text={content.text} cwd={mdBaseDir(root, path)} document />
              </div>
            );
          return (
            <>
              {isHtml && htmlUnavailable && (
                <div
                  className="shrink-0 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
                  role="status"
                >
                  {t("panels.files.htmlPreviewUnavailable")}
                </div>
              )}
              {isMarkdown && mdChoice === null && mdLarge && (
                <div
                  className="shrink-0 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
                  role="status"
                >
                  {t("panels.files.largeMarkdownSource")}
                </div>
              )}
              <FileCodeView path={path} text={content.text} />
            </>
          );
        }}
      />
    </div>
  );
});

function PreviewSourceToggle({
  source,
  onToggle,
}: {
  source: boolean;
  onToggle(source: boolean): void;
}) {
  const { t } = useT();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-6 shrink-0 px-1.5 text-xs text-muted-foreground"
      data-file-view-toggle
      onClick={() => onToggle(!source)}
      title={
        source ? t("panels.files.previewToggleToPreview") : t("panels.files.previewToggleToSource")
      }
    >
      {source ? t("panels.files.preview") : t("panels.files.source")}
    </Button>
  );
}

/**
 * Render a local .html page in an isolated <webview>. Main mints a per-page
 * `cshtml://` origin that serves only the page's own directory; the guest has
 * no preload, so page scripts never see `window.codeshell`. Web links the page
 * follows open in the browser panel, like web links in chat.
 */
function HtmlPagePreview({
  root,
  path,
  reloadNonce,
  onUnavailable,
}: {
  root: string;
  path: string;
  reloadNonce: number;
  onUnavailable(): void;
}) {
  const { t } = useT();
  const [page, setPage] = useState<LocalPage | null>(null);
  /** The person's answer for as long as this file stays open. */
  const [allowNetwork, setAllowNetwork] = useState(false);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const absolute = isAbsolutePath(path) ? path : joinPath(root, path);
  useEffect(() => {
    let cancelled = false;
    setPage(null);
    // A new origin per load: refresh re-reads the page and its resources.
    void openLocalPreview(absolute, allowNetwork).then((opened) => {
      if (cancelled) return;
      if (opened) setPage(opened);
      else onUnavailableRef.current();
    });
    return () => {
      cancelled = true;
    };
  }, [absolute, allowNetwork, reloadNonce]);
  const src = page?.src;
  useEffect(() => {
    if (!src) return;
    return window.codeshell.onHtmlPreviewOpenUrl?.(({ preview, url }) => {
      if (!sameHtmlPreviewOrigin(preview, src)) return;
      window.dispatchEvent(new CustomEvent("codeshell:open-url", { detail: { url } }));
    });
  }, [src]);
  if (!page)
    return <div className="p-4 text-sm text-muted-foreground">{t("panels.common.loading")}</div>;
  return (
    <>
      {page.offline && <OfflinePageNotice onAllow={() => setAllowNetwork(true)} />}
      <webview
        key={page.src}
        src={page.src}
        partition={htmlPreviewPartition(page.offline)}
        data-file-html-preview
        className="flex min-h-0 w-full flex-1 bg-white"
      />
    </>
  );
}

function sameHtmlPreviewOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

/** Render an image file by reading it as a data URL through main. */
function ImagePreview({
  root,
  path,
  reloadNonce,
  initialSource,
}: {
  root: string;
  path: string;
  reloadNonce: number;
  initialSource?: string;
}) {
  const { t } = useT();
  const fileSystem = React.useContext(FileSystemContext);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (initialSource) {
      setSrc(initialSource);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setSrc(null);
    setFailed(false);
    void fileSystem
      .readImage(root, path)
      .then((url) => {
        if (cancelled) return;
        if (url) setSrc(url);
        else setFailed(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [fileSystem, root, path, reloadNonce, initialSource]);

  if (failed)
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {t("panels.files.cannotPreviewImage")}
      </div>
    );
  if (!src)
    return <div className="p-4 text-sm text-muted-foreground">{t("panels.common.loading")}</div>;
  return (
    <div className="flex h-full items-center justify-center p-4">
      {/* checkerboard-free neutral bg; image scaled to fit */}
      <img src={src} alt={path} className="max-h-full max-w-full object-contain" />
    </div>
  );
}

/** Render a text file: markdown rendered, code syntax-highlighted, else plain. */
/**
 * Absolute directory of a previewed file, used as `cwd` for the Markdown
 * renderer so relative image paths in the doc resolve. `path` may be absolute
 * or relative to `root`; strip the last segment to get the containing dir.
 */
function mdBaseDir(root: string, path: string): string {
  const abs = isAbsolutePath(path) ? path : joinPath(root, path);
  return nativeDirname(abs, window.codeshell.platform);
}

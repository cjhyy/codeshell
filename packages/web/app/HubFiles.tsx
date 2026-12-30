import { currentWorkbenchText, useWorkbenchLanguage } from "./workbench-i18n.js";
import React from "react";
import { WorkbenchIcon } from "./workbench-icons.js";
import { api, ApiError } from "./auth.js";
import { apiUrl, getApiProject } from "./api-context.js";
import { useRefusedAddress } from "./useRefusedAddress.js";
import type { WorkbenchFileLocation } from "./useWorkbenchNavigation.js";
import "./hub-library.css";

interface FileEntry {
  name: string;
  path: string;
  kind: "directory" | "file";
  size: number;
  modifiedAt: number;
}
interface DirectoryView {
  path: string;
  files: FileEntry[];
  truncated: boolean;
}
interface FileView {
  path: string;
  name: string;
  size: number;
  kind: "text" | "image" | "binary";
  mime?: string;
  content?: string;
  truncated?: boolean;
}

export function workspaceFileUrl(path: string, inline = false): string {
  return apiUrl(
    `/api/v1/files/content?path=${encodeURIComponent(path)}${inline ? "&inline=true" : ""}`,
  );
}

const HTML_PREVIEW_ASSETS = "/api/v1/files/html-preview/";

export function isHtmlPagePath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/**
 * A rendered .html page. The host mints a short-lived capability URL scoped to
 * the page's directory and answers it with a CSP sandbox, so the page runs as
 * an opaque origin: no app cookies, storage or API access, even if opened
 * directly. Like Codex's workspace HTML preview, source stays one click away.
 */
function HtmlPagePreview({ path, onUnavailable }: { path: string; onUnavailable(): void }) {
  const { translate } = useWorkbenchLanguage();
  const [src, setSrc] = React.useState<string | null>(null);
  const [addressRefused, setAddressRefused] = React.useState(false);
  const frame = React.useRef<HTMLIFrameElement>(null);
  useRefusedAddress(frame, true, () => setAddressRefused(true));
  const onUnavailableRef = React.useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  React.useEffect(() => {
    const controller = new AbortController();
    setSrc(null);
    void api<{ url?: unknown }>(`/api/v1/files/html-preview?path=${encodeURIComponent(path)}`, {
      signal: controller.signal,
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (typeof value.url !== "string" || !value.url.startsWith(HTML_PREVIEW_ASSETS))
          throw new Error("invalid preview");
        // Capability URLs carry no workspace query; a project host needs only its prefix.
        const project = getApiProject();
        setSrc(`${project ? `/p/${project}` : ""}${value.url}`);
      })
      .catch(() => {
        if (!controller.signal.aborted) onUnavailableRef.current();
      });
    return () => controller.abort();
  }, [path]);
  if (!src)
    return (
      <p className="library-empty" role="status">
        {translate("manageOpeningPage")}
      </p>
    );
  return (
    <>
      {addressRefused ? (
        <p className="library-hint" role="status">
          {translate("managePageAddressRefused")}
        </p>
      ) : null}
      <iframe
        key={src}
        ref={frame}
        className="file-html-frame"
        src={src}
        title={path}
        sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
        referrerPolicy="no-referrer"
        data-file-html-preview=""
      />
    </>
  );
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function HubFiles({
  initialPath,
  openVersion = 0,
  onAuthLost,
  location,
  onNavigate,
  onBack,
}: {
  initialPath?: string;
  openVersion?: number;
  onAuthLost: () => void;
  location?: WorkbenchFileLocation;
  onNavigate?: (location: WorkbenchFileLocation, replace?: boolean) => void;
  onBack?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const [folder, setFolder] = React.useState("");
  const [directory, setDirectory] = React.useState<{
    target: string;
    value: DirectoryView;
  } | null>(null);
  const [preview, setPreview] = React.useState<FileView | null>(null);
  const [previewPath, setPreviewPath] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [directoryError, setDirectoryError] = React.useState("");
  const [previewError, setPreviewError] = React.useState("");
  // .html opens as a rendered page; "source" or an unavailable host shows text.
  const [htmlSource, setHtmlSource] = React.useState(false);
  const [htmlUnavailable, setHtmlUnavailable] = React.useState(false);
  const [reload, setReload] = React.useState(0);
  const [query, setQuery] = React.useState("");
  const directoryRequest = React.useRef<AbortController | null>(null);
  const previewRequest = React.useRef<AbortController | null>(null);
  const libraryRef = React.useRef<HTMLElement>(null);
  const directoryRef = React.useRef<HTMLDivElement>(null);
  const previewRef = React.useRef<HTMLElement>(null);
  const returnFocus = React.useRef<HTMLElement | null>(null);
  const directoryScroll = React.useRef(0);
  const focusDirectory = React.useRef(false);
  const focusPreview = React.useRef(false);
  const restoreDirectory = React.useRef(false);
  const callback = React.useRef(onAuthLost);
  const navigation = React.useRef(onNavigate);
  navigation.current = onNavigate;
  const appliedLocation = React.useRef<string | undefined>(undefined);
  const locationKey = (value: WorkbenchFileLocation) => JSON.stringify(value);
  const recordLocation = (value: WorkbenchFileLocation, replace = false) => {
    appliedLocation.current = locationKey(value);
    navigation.current?.(value, replace);
  };
  callback.current = onAuthLost;
  const report = React.useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) {
      callback.current();
      return currentWorkbenchText("manageFileAuthExpired");
    }
    return cause instanceof Error ? cause.message : currentWorkbenchText("manageFileReadFailed");
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    directoryRequest.current = controller;
    setLoading(true);
    setDirectory(null);
    setDirectoryError("");
    void api<DirectoryView>(`/api/v1/files?path=${encodeURIComponent(folder)}`, {
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) setDirectory({ target: folder, value });
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setDirectoryError(report(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [folder, reload, report]);

  const changeDirectory = React.useCallback((path: string) => {
    directoryRequest.current?.abort();
    setDirectory(null);
    setDirectoryError("");
    setLoading(true);
    setFolder(path);
    returnFocus.current = null;
    directoryScroll.current = 0;
    // Clicking the current breadcrumb is also a retry of that exact directory.
    setReload((value) => value + 1);
    setQuery("");
    focusDirectory.current = true;
  }, []);
  const changeFolder = React.useCallback(
    (path: string) => {
      previewRequest.current?.abort();
      setPreviewLoading(false);
      setPreview(null);
      setPreviewPath(null);
      setPreviewError("");
      restoreDirectory.current = false;
      focusPreview.current = false;
      changeDirectory(path);
    },
    [changeDirectory],
  );

  const openFile = React.useCallback(
    (path: string, reveal = false, trigger?: HTMLElement) => {
      if (reveal) {
        returnFocus.current = null;
        directoryScroll.current = 0;
      }
      if (trigger) {
        returnFocus.current = trigger;
        directoryScroll.current = libraryRef.current?.scrollTop ?? 0;
      }
      focusDirectory.current = false;
      focusPreview.current = true;
      restoreDirectory.current = false;
      previewRequest.current?.abort();
      const controller = new AbortController();
      previewRequest.current = controller;
      setPreview(null);
      setPreviewPath(path);
      setHtmlSource(false);
      setHtmlUnavailable(false);
      setPreviewLoading(true);
      setPreviewError("");
      void api<FileView>(`${workspaceFileUrl(path)}&preview=true`, { signal: controller.signal })
        .then((value) => {
          if (controller.signal.aborted) return;
          // The host accepts absolute workspace links and returns a canonical
          // relative path. Breadcrumbs and selection must use that saved target.
          if (reveal) {
            const parent = value.path.split("/").slice(0, -1).join("/");
            changeDirectory(parent);
            focusDirectory.current = false;
            recordLocation({ folder: parent, path: value.path }, true);
          }
          setPreviewPath(value.path);
          setPreview(value);
        })
        .catch((cause) => {
          if (!controller.signal.aborted) setPreviewError(report(cause));
        })
        .finally(() => {
          if (!controller.signal.aborted) setPreviewLoading(false);
        });
    },
    [changeDirectory, report],
  );
  React.useEffect(() => {
    if (initialPath) openFile(initialPath, true);
  }, [initialPath, openVersion, openFile]);
  React.useEffect(() => () => previewRequest.current?.abort(), []);

  const closePreview = () => {
    previewRequest.current?.abort();
    setPreviewLoading(false);
    setPreview(null);
    setPreviewPath(null);
    setPreviewError("");
    restoreDirectory.current = true;
  };
  React.useEffect(() => {
    if (!location || appliedLocation.current === locationKey(location)) return;
    appliedLocation.current = locationKey(location);
    if (location.folder !== folder) changeFolder(location.folder);
    if (location.path) openFile(location.path, location.reveal);
    else closePreview();
  }, [location, folder, changeFolder, openFile]);
  const navigateFolder = (path: string) => {
    recordLocation({ folder: path });
    changeFolder(path);
  };
  const navigateFile = (path: string, trigger: HTMLElement) => {
    recordLocation({ folder, path });
    openFile(path, false, trigger);
  };
  const returnToDirectory = () => {
    if (onBack) onBack();
    else closePreview();
  };
  React.useLayoutEffect(() => {
    if (previewPath !== null && focusPreview.current) {
      focusPreview.current = false;
      previewRef.current?.focus({ preventScroll: true });
      previewRef.current?.scrollIntoView({ block: "start" });
    } else if (previewPath === null && restoreDirectory.current) {
      restoreDirectory.current = false;
      if (libraryRef.current) libraryRef.current.scrollTop = directoryScroll.current;
      const trigger = returnFocus.current;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      else directoryRef.current?.focus({ preventScroll: true });
    }
  }, [previewPath, previewLoading]);
  React.useLayoutEffect(() => {
    if (!loading && focusDirectory.current && previewPath === null) {
      focusDirectory.current = false;
      directoryRef.current?.focus({ preventScroll: true });
    }
  }, [loading, previewPath]);

  const currentDirectory = directory?.target === folder ? directory.value : null;
  const files =
    currentDirectory?.files.filter((entry) =>
      entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    ) ?? [];
  return (
    <section ref={libraryRef} className="hub-library hub-files" aria-labelledby="hub-files-heading">
      <header className="library-heading">
        <div>
          <h1 id="hub-files-heading">{translate("workspaceFiles")}</h1>
          <p>{translate("manageWorkspaceFilesDescription")}</p>
        </div>
        <button
          className="library-button"
          onClick={() => {
            directoryRequest.current?.abort();
            setReload((value) => value + 1);
            if (previewPath !== null) openFile(previewPath);
          }}
        >
          {translate("manageRefresh")}
        </button>
      </header>
      <nav className="file-breadcrumbs" aria-label={translate("manageFileLocation")}>
        <button aria-current={!folder ? "location" : undefined} onClick={() => navigateFolder("")}>
          {translate("manageWorkspace")}
        </button>
        {folder
          .split("/")
          .filter(Boolean)
          .map((name, index, segments) => (
            <React.Fragment key={index}>
              <span aria-hidden="true">/</span>
              <button
                aria-current={index === segments.length - 1 ? "location" : undefined}
                onClick={() => navigateFolder(segments.slice(0, index + 1).join("/"))}
              >
                {name}
              </button>
            </React.Fragment>
          ))}
      </nav>
      <div className={`file-columns${previewPath !== null ? " has-preview" : ""}`}>
        <div
          ref={directoryRef}
          className="file-directory"
          tabIndex={-1}
          role="region"
          aria-label={translate("manageFolderName", { 0: folder || translate("manageWorkspace") })}
        >
          <label className="library-search">
            <span className="sr-only">{translate("manageFilterFolder")}</span>
            <input
              type="search"
              placeholder={translate("manageFilterFolderPlaceholder")}
              value={query}
              disabled={!currentDirectory}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="file-entries" aria-busy={loading}>
            {loading ? (
              <p className="library-empty" role="status">
                {translate("manageLoadingFiles")}
              </p>
            ) : directoryError ? (
              <div className="library-error file-read-error" role="alert">
                <strong>
                  {translate("manageFolderUnreadable", {
                    0: folder || translate("manageWorkspace"),
                  })}
                </strong>
                <p>{directoryError}</p>
                <button
                  className="library-button"
                  onClick={() => {
                    focusDirectory.current = true;
                    setReload((value) => value + 1);
                  }}
                >
                  {translate("manageReloadFolder")}
                </button>
              </div>
            ) : files.length === 0 ? (
              <p className="library-empty">
                {query ? translate("manageNoMatchingFiles") : translate("manageEmptyFolder")}
              </p>
            ) : (
              files.map((entry) => (
                <button
                  key={entry.path}
                  className={`file-entry${previewPath === entry.path ? " selected" : ""}`}
                  aria-current={previewPath === entry.path ? "true" : undefined}
                  onClick={(event) =>
                    entry.kind === "directory"
                      ? navigateFolder(entry.path)
                      : navigateFile(entry.path, event.currentTarget)
                  }
                >
                  <span className="file-glyph" aria-hidden="true">
                    <WorkbenchIcon name={entry.kind === "directory" ? "folder" : "documents"} />
                  </span>
                  <span className="file-entry-name">{entry.name}</span>
                  <span className="file-entry-size">
                    {entry.kind === "directory" ? translate("manageFolder") : fileSize(entry.size)}
                  </span>
                </button>
              ))
            )}
          </div>
          {currentDirectory?.truncated ? (
            <p className="library-hint">{translate("manageFileListLimit")}</p>
          ) : null}
        </div>
        {previewPath !== null ? (
          <article
            ref={previewRef}
            className="file-preview"
            aria-label={translate("manageFilePreviewName", { 0: previewPath })}
            aria-busy={previewLoading}
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                returnToDirectory();
              }
            }}
          >
            <header>
              <div>
                <strong>{preview?.name ?? previewPath.split("/").at(-1)}</strong>
                {preview ? <span>{fileSize(preview.size)}</span> : null}
              </div>
              <div className="library-actions">
                {preview && isHtmlPagePath(preview.path) && !htmlUnavailable ? (
                  <button
                    className="library-button"
                    aria-pressed={htmlSource}
                    data-file-view-toggle=""
                    onClick={() => setHtmlSource((value) => !value)}
                  >
                    {htmlSource ? translate("managePage") : translate("managePageSource")}
                  </button>
                ) : null}
                {preview ? (
                  <a className="library-button" href={workspaceFileUrl(preview.path)} download>
                    {translate("manageDownload")}
                  </a>
                ) : null}
                <button className="library-button" onClick={returnToDirectory}>
                  <span className="file-back-label">{translate("manageReturnToFileList")}</span>
                  <span className="file-close-label">{translate("manageClosePreview")}</span>
                </button>
              </div>
            </header>
            {previewLoading ? (
              <p className="library-empty" role="status">
                {translate("manageLoadingContents")}
              </p>
            ) : previewError ? (
              <div className="library-error file-read-error" role="alert">
                <strong>{translate("manageFilePreviewFailed", { 0: previewPath })}</strong>
                <p>{previewError}</p>
                <button className="library-button" onClick={() => openFile(previewPath)}>
                  {translate("manageReloadFile")}
                </button>
              </div>
            ) : preview && isHtmlPagePath(preview.path) && !htmlSource && !htmlUnavailable ? (
              <HtmlPagePreview path={preview.path} onUnavailable={() => setHtmlUnavailable(true)} />
            ) : preview?.kind === "text" ? (
              <>
                {htmlUnavailable && isHtmlPagePath(preview.path) ? (
                  <p className="library-hint" role="status">
                    {translate("manageHtmlSourceFallback")}
                  </p>
                ) : null}
                <pre tabIndex={0}>{preview.content}</pre>
                {preview.truncated ? (
                  <p className="library-hint">{translate("manageFilePreviewLimit")}</p>
                ) : null}
              </>
            ) : preview?.kind === "image" ? (
              <img
                src={workspaceFileUrl(preview.path, true)}
                alt={preview.name}
                onError={() => setPreviewError(translate("manageImageDownloadFallback"))}
              />
            ) : (
              <div className="library-empty">{translate("manageFileDownloadFallback")}</div>
            )}
          </article>
        ) : null}
      </div>
    </section>
  );
}

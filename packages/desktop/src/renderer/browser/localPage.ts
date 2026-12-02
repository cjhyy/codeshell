import { HTML_PREVIEW_SCHEME, isHtmlPreviewPath } from "../../shared/html-preview";

/**
 * Local .html pages open as ordinary browser-panel tabs. The guest loads the
 * page from its own `cshtml://<token>/` origin (isolated partition, scoped to
 * the page's directory); everything the user and the agent see — address bar,
 * element-pick anchors, markers — names the page by its `file://` address, which
 * stays the same when the page is reopened under a fresh token.
 */

export interface LocalPage {
  /** Absolute directory the page's preview origin serves. */
  root: string;
}

export function isAbsoluteLocalPath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** Absolute path of a file reference, or null when a relative one has no base. */
export function resolveLocalPath(path: string, cwd?: string | null): string | null {
  if (isAbsoluteLocalPath(path)) return path;
  if (!cwd) return null;
  const sep = cwd.includes("\\") ? "\\" : "/";
  return `${cwd.replace(/[\\/]+$/, "")}${sep}${path.replace(/^\.[\\/]/, "")}`;
}

function parentOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut <= 0 ? path.slice(0, cut + 1) || "/" : path.slice(0, cut);
}

export function localPageForPath(absolutePath: string): LocalPage {
  return { root: parentOf(absolutePath) };
}

/** `file://` address for an absolute path (POSIX or Windows). */
export function fileUrlForPath(absolutePath: string): string {
  const slashed = absolutePath.replace(/\\/g, "/");
  const rooted = slashed.startsWith("/") ? slashed : `/${slashed}`;
  return `file://${rooted
    .split("/")
    .map((part, index) =>
      index === 1 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part),
    )
    .join("/")}`;
}

/** Absolute path of a `file://` .html address; null for anything else. */
export function localHtmlPathFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "file:" || (parsed.host && parsed.host !== "localhost")) return null;
    let path = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1).replace(/\//g, "\\");
    return isHtmlPreviewPath(path) ? path : null;
  } catch {
    return null;
  }
}

/** Typed or linked local page: a `file://` .html address or an absolute .html path. */
export function localHtmlPathFromInput(raw: string): string | null {
  const value = raw.trim();
  if (/^file:/i.test(value)) return localHtmlPathFromUrl(value);
  return isAbsoluteLocalPath(value) && isHtmlPreviewPath(value) ? value : null;
}

export function isLocalPageUrl(url: string): boolean {
  return url.startsWith(`${HTML_PREVIEW_SCHEME}:`);
}

/**
 * The address a tab shows and anchors record: a local page's `file://` path,
 * or the loaded URL unchanged for anything else.
 */
export function pageAddress(tab: { url: string; local?: LocalPage }): string {
  if (!tab.local || !isLocalPageUrl(tab.url)) return tab.url;
  try {
    const parsed = new URL(tab.url);
    const relative = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
    const sep = tab.local.root.includes("\\") ? "\\" : "/";
    const path = `${tab.local.root.replace(/[\\/]+$/, "")}${sep}${relative.split("/").join(sep)}`;
    return `${fileUrlForPath(path)}${parsed.search}${parsed.hash}`;
  } catch {
    return tab.url;
  }
}

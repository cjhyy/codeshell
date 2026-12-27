/**
 * Rendered previews of local `.html` files (Files panel). Main serves each
 * explicitly opened page from its own `cshtml://<token>/` origin, scoped to the
 * page's directory, inside an in-memory partition with no preload — the page
 * never reaches `window.codeshell`, the app renderer or other previews.
 */
export const HTML_PREVIEW_SCHEME = "cshtml";
/** Not `persist:` — preview pages keep no cookies or storage across restarts. */
export const HTML_PREVIEW_PARTITION = "codeshell-html-preview";
/** Where a page runs that may not use the network: Main lets no request out of it. */
export const HTML_PREVIEW_OFFLINE_PARTITION = "codeshell-html-preview-offline";

export function htmlPreviewPartition(offline: boolean): string {
  return offline ? HTML_PREVIEW_OFFLINE_PARTITION : HTML_PREVIEW_PARTITION;
}

export function isHtmlPreviewPartition(partition: string | undefined): boolean {
  return partition === HTML_PREVIEW_PARTITION || partition === HTML_PREVIEW_OFFLINE_PARTITION;
}

export function isHtmlPreviewPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

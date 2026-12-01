/**
 * Rendered previews of local `.html` files (Files panel). Main serves each
 * explicitly opened page from its own `cshtml://<token>/` origin, scoped to the
 * page's directory, inside an in-memory partition with no preload — the page
 * never reaches `window.codeshell`, the app renderer or other previews.
 */
export const HTML_PREVIEW_SCHEME = "cshtml";
/** Not `persist:` — preview pages keep no cookies or storage across restarts. */
export const HTML_PREVIEW_PARTITION = "codeshell-html-preview";

export function isHtmlPreviewPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

import type { SessionTurn } from "@cjhyy/code-shell-core/session-v2";

export type SourceRow = {
  url: string;
  /** The page's title, or its site when it has none. */
  title: string;
  site: string;
  /** What the generic site icon shows. Icons are never fetched: that would tell
   * somebody which pages were read. */
  letter: string;
};

/** The pages a turn and its sub-agents found or opened, as every client lists them. */
export function sourceRows(sources: SessionTurn["sources"]): SourceRow[] {
  return (sources ?? []).map(({ url, title }) => {
    // The fold wrote the address with `URL`, so its third part is the host.
    const host = url.split("/")[2]!.replace(/:\d+$/, "");
    const site = host.startsWith("www.") ? host.slice(4) : host;
    return { url, title: title ?? site, site, letter: site.slice(0, 1).toUpperCase() };
  });
}

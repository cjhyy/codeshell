/** Desktop adapter for the shared host-side session title registry. */
import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import { createSessionTitlesStore } from "@cjhyy/code-shell-server/storage";

function createDesktopStore(file?: string | null) {
  return createSessionTitlesStore(file ?? join(codeShellHome(), "desktop", "session-titles.json"), {
    strictMutations: true,
  });
}

let store = createDesktopStore();

/** Test-only isolation hook. */
export function __setSessionTitlesFileForTest(next: string | null): void {
  store = createDesktopStore(next);
}
export const listTitles = () => store.listTitles();
export const setTitle = (id: string, title: string, beforeCommit?: () => void) =>
  store.setTitle(id, title, { beforeCommit });

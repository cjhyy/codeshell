export interface FileMention {
  path: string;
  kind: "directory" | "file";
}
interface DirectoryPage {
  entries: FileMention[];
  examined: number;
  truncated: boolean;
}

/** Prefer a typed directory. A bare name searches a bounded breadth-first slice of the workspace. */
export async function searchFileMentions(
  query: string,
  list: (folder: string, budget: number) => Promise<DirectoryPage>,
  active: () => boolean,
) {
  const slash = query.lastIndexOf("/");
  const folder = slash < 0 ? "" : query.slice(0, slash);
  const term = query.slice(slash + 1).toLowerCase();
  const recursive = slash < 0 && term.length >= 2;
  const pending = [folder];
  const generated = new Set(["dist", "build", "out", "coverage", ".cache", ".next", ".turbo"]);
  const matches: { entry: FileMention; rank: number }[] = [];
  let remaining = 4096;
  let truncated = false;
  for (let i = 0; i < pending.length && active(); ++i) {
    if (i >= 48 || !remaining) {
      truncated = true;
      break;
    }
    const page = await list(pending[i]!, Math.min(remaining, 1024));
    remaining -= page.examined;
    truncated ||= page.truncated;
    for (const entry of page.entries) {
      const name = entry.path.slice(entry.path.lastIndexOf("/") + 1).toLowerCase();
      if (recursive && entry.kind === "directory" && !generated.has(name)) {
        if (pending.length < 48) pending.push(entry.path);
        else truncated = true;
      }
      if (name.includes(term)) {
        const rank = name === term ? 0 : name.startsWith(term) ? 1 : 2;
        matches.push({ entry, rank });
      }
    }
  }
  matches.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.entry.path.length - b.entry.path.length ||
      a.entry.path.localeCompare(b.entry.path),
  );
  return {
    files: matches.slice(0, 12).map(({ entry: { path, kind } }) => ({ path, kind })),
    truncated: truncated || matches.length > 12,
  };
}

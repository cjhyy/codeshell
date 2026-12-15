// Test only. The `node:fs` view handed to the private copy of the Seatbelt
// module that acp-system-files.ts loads. Everything is the real file system
// except `lstatSync`, `realpathSync` and `openSync` of the presented paths.
import fs from "node:fs";

export * from "node:fs";

const copies = new Map<string, string>();
let visible = false;

/** Present `path` as a canonical root-owned file whose bytes are those of `copy`. */
export function present(path: string, copy: string) {
  copies.set(path, copy);
}

export function setVisible(next: boolean) {
  const before = visible;
  visible = next;
  return before;
}

function copyOf(path: unknown) {
  return visible && typeof path === "string" ? copies.get(path) : undefined;
}

export const lstatSync = ((path: fs.PathLike, ...rest: unknown[]) => {
  const copy = copyOf(path);
  if (!copy) return (fs.lstatSync as any)(path, ...rest);
  // System files belong to root; the temporary copy belongs to the test user.
  return Object.assign((fs.lstatSync as any)(copy, ...rest), { uid: 0, gid: 0 });
}) as typeof fs.lstatSync;

export const realpathSync = Object.assign(
  (path: fs.PathLike, ...rest: unknown[]) =>
    copyOf(path) ? path : (fs.realpathSync as any)(path, ...rest),
  { native: fs.realpathSync.native },
) as typeof fs.realpathSync;

export const openSync = ((path: fs.PathLike, ...rest: unknown[]) =>
  (fs.openSync as any)(copyOf(path) ?? path, ...rest)) as typeof fs.openSync;

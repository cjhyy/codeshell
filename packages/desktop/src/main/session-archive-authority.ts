type ArchiveState = ReturnType<
  import("@cjhyy/code-shell-host/session-v2").SessionV2Directory["archiveState"]
>;
let lookup: ((id: string) => Promise<ArchiveState>) | undefined;

// Main and the utility process share the same storage owner.
export function setSessionArchiveAuthority(read: NonNullable<typeof lookup>) {
  lookup = read;
}
export async function sessionArchiveTime(id: string, legacy?: number) {
  const state = await lookup?.(id);
  return state?.registered ? state.archivedAt : legacy;
}

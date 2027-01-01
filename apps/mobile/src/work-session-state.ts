import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { PhoneMessageKey } from "./phone-messages";

/** The selected work Session as the phone reader reports it. */
export type WorkSelection = NonNullable<NonNullable<RemoteApp["workSessionRead"]>["selection"]>;

/** Input goes to an opened Session, or to one this device just created. */
export function workWritable(selection?: WorkSelection) {
  return selection?.phase === "ready" || selection?.phase === "fresh";
}

/** Running per the Session's own structured status, else its newest turn. */
export function workRunning(selection?: WorkSelection) {
  const session = selection?.phase === "ready" ? selection.session : undefined;
  if (!session) return false;
  const state = session.status?.runState;
  if (state) return state === "running" || state === "waiting";
  return session.turns.at(-1)?.status === "inProgress";
}

type DirectoryRow = NonNullable<RemoteApp["workSessionRead"]>["sessions"][number];

/**
 * The next turn's model from the Session's own directory row: its setting,
 * else the value in effect. `effective` is reported separately when the two
 * differ, so the button keeps both.
 */
export function workModelEcho(row?: Pick<DirectoryRow, "settings" | "effective">) {
  const choice = row?.settings.model;
  const effective = row?.effective.model;
  return {
    model: choice ?? effective,
    // Only from the same row, and only when it was set for this very model.
    effort:
      row?.settings.effort ??
      (choice === undefined || choice === effective ? row?.effective.effort : undefined),
    effective:
      choice !== undefined && effective !== undefined && choice !== effective
        ? effective
        : undefined,
  };
}

const blocked = {
  upgrade: "incompatibleVersions",
  denied: "historyAccessEnded",
  delisted: "workSessionDelisted",
  unregistered: "workSessionUnregistered",
  disconnected: "historyOffline",
} as const satisfies Partial<Record<WorkSelection["phase"], PhoneMessageKey>>;

export type WorkScreen =
  | { kind: "loading" }
  | { kind: "notice"; message: PhoneMessageKey; retry: boolean }
  | { kind: "turns" };

/**
 * What the transcript area shows for a selection (B-15). Loading, a failed
 * read (with a retry), a Session that is not registered, one created here
 * and awaiting its first message, and an opened Session are distinct: only
 * a Session this device just created invites a first message.
 */
export function workScreen(selection?: WorkSelection): WorkScreen {
  const phase = selection?.phase ?? "loading";
  const state = selection?.session;
  if (phase === "loading" && state?.visibleItems?.length) return { kind: "turns" };
  if (phase === "loading" || (phase === "ready" && (!state || state.phase === "loading")))
    return { kind: "loading" };
  if (phase === "error") return { kind: "notice", message: "workSessionFailed", retry: true };
  if (phase === "fresh") return { kind: "notice", message: "startWithMessage", retry: false };
  if (phase !== "ready") return { kind: "notice", message: blocked[phase], retry: false };
  return { kind: "turns" };
}

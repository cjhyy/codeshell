import type { SessionClient, SessionView } from "@cjhyy/code-shell-session-client";

/** A tab can disappear while either the grant or the first history page is in flight.
 * Release just this view. The Host decides whether it was the last viewer. */
export async function openPanelQuickChat(
  client: SessionClient,
  parent: { projectId: string; sessionId: string },
  current: () => boolean,
) {
  const handle = await client.openQuickChat(parent);
  if (handle.kind === "unsupported") return handle;
  let attached = false;
  try {
    if (!current()) return;
    const view = await handle.watch();
    if (!current()) return;
    const sessionId = view.state.session?.sessionId;
    if (!sessionId) throw Error("Quick Chat unavailable");
    attached = true;
    return { kind: "open" as const, client, handle, view, sessionId };
  } finally {
    if (!attached) await handle.close();
  }
}

export type QuickChatPanelView = Extract<
  Awaited<ReturnType<typeof openPanelQuickChat>>,
  { kind: "open" }
>;

export function quickChatRunId(view: SessionView) {
  const { turns, optimistic } = view.state;
  const last = turns.at(-1);
  if (last?.status === "inProgress") return last.turnId;
  for (let i = optimistic.length - 1; i >= 0; i--) {
    const input = optimistic[i]!;
    if (input.status === "accepted" && !turns.some((turn) => turn.turnId === input.turnId))
      return input.turnId;
  }
  return undefined;
}

// A receipt can precede the first visible turn. Do not keep a fast, already
// completed turn busy just because its acceptance arrived last.
export function quickChatBusy(view: SessionView) {
  return (
    !!quickChatRunId(view) || view.state.optimistic.some((input) => input.status === "sending")
  );
}

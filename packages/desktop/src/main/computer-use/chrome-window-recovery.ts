/** A Chrome window may be focused but covered by another window of the
 * same process. A failed ownership check must not turn into a blind replay,
 * foreground input or a click on another copy of the same AX tab strip. */
type Row = Record<string, unknown>;
const row = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : undefined;

export class ChromeWindowRecovery {
  private readonly refused = new Map<string, number>();
  // The proxy forwards exactly one request at a time. Retain no page data,
  // element tokens or typed values.
  private pending?: {
    id: string | number;
    name: string;
    key: string;
    pid: number;
    windowId: number;
  };

  sent(
    call:
      | { id: string | number; name: string; args: Row; sessionIds: readonly string[] }
      | undefined,
    apps: ReadonlyMap<number, string>,
  ) {
    this.pending = undefined;
    if (!call) return;
    const { pid, window_id: windowId } = call.args;
    if (
      typeof pid !== "number" ||
      typeof windowId !== "number" ||
      apps.get(pid) !== "chrome" ||
      !["run_steps", "click", "set_value", "bring_to_front"].includes(call.name)
    )
      return;
    const key = JSON.stringify([call.sessionIds.at(-1) ?? "", pid, windowId]);
    this.pending = { id: call.id, name: call.name, key, pid, windowId };
  }

  useMenu(root: string, response: Row) {
    const state = row(row(response.result)?.structuredContent);
    if (!state) return false;
    const until = this.refused.get(JSON.stringify([root, state.pid, state.window_id]));
    return until !== undefined && until > Date.now();
  }

  received(response: Row) {
    const pending = this.pending;
    if (!pending || response.id !== pending.id) return;
    this.pending = undefined;
    const result = row(response.result);
    const state = row(result?.structuredContent);
    if (!result || !state || result.isError !== true) return;
    let code = state.code;
    let tool = pending.name;
    if (pending.name === "run_steps") {
      if (state.failed_step !== 0 || !Array.isArray(state.steps)) return;
      const failed = row(state.steps[0]);
      const window = row(row(failed?.target)?.window);
      if (
        failed?.ok !== false ||
        failed.phase !== "action" ||
        window?.pid !== pending.pid ||
        window.window_id !== pending.windowId ||
        typeof failed.tool !== "string"
      )
        return;
      code = failed.code;
      tool = failed.tool;
    }
    const focus = code === "bring_to_front_exact_window_unverified" && tool === "bring_to_front";
    if (!focus && code !== "element_outside_target_window") return;
    // Give later work a fresh chance after the window is uncovered or reused.
    this.refused.delete(pending.key);
    this.refused.set(pending.key, Date.now() + 5 * 60_000);
    if (this.refused.size > 64) this.refused.delete(this.refused.keys().next().value!);
    const hint =
      "Chrome could not verify this window. Do not retry the token, raise another window or replay the batch. " +
      "Re-read this exact pid and window_id. For a native tab, inspect Chrome's Tab menu and use invoke_menu only for a unique match, then verify the selected tab. " +
      "For URL navigation only, send background Cmd+L to the verified window, observe that its address bar is focused before typing the URL, then verify the page. Never use this to enter credentials or fill a web form. If uncertain, ask the user to uncover the target.";
    return {
      ...response,
      result: {
        ...result,
        structuredContent: { ...state, recovery_hint: hint },
        content: [
          ...(Array.isArray(result.content) ? result.content : []),
          { type: "text", text: hint },
        ],
      },
    };
  }
}

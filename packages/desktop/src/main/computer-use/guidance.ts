/**
 * How to drive CodeShell's computer-use driver, in the tools' own short names.
 * Native Sessions receive it as the `host:cua-driver` server's instructions
 * (Core adds the exact registered names); external CLIs through
 * EXTERNAL_COMPUTER_USE_INSTRUCTIONS.
 */
export const COMPUTER_USE_DRIVER_TOOLS =
  "list_windows, list_apps, launch_app, get_window_state, click, set_value, type_text, press_key, run_steps, …";

export const COMPUTER_USE_DRIVER_USAGE =
  "For the user's Chrome, list_windows first and read the relevant existing window with " +
  "get_window_state(pid, window_id, browser_tab_search), using a title fragment or an empty string. " +
  "Follow selection_hint for an inactive match, verify the selected page, and open any needed new tab in that same regular window. " +
  "Read the window with get_window_state before acting and " +
  "confirm the result with a final observation. Use run_steps with observe:{} to combine " +
  "known actions and their window read. Prefer element-based background input, which " +
  "preserves focus and the user's pointer. Use set_value to replace a web field. For visible typing " +
  "or a search that reacts to each key, use one background type_text call on the observed field " +
  "with the whole string and a positive delay_ms. Verify the page response. The user enables " +
  "computer control in Settings. The host enforces application restrictions and the user can stop " +
  "input at any time. A tool result may carry notes for the app you are driving and " +
  "tool descriptions carry CodeShell's input policy: follow both. If a call returns " +
  "computer_input_refused, follow its guidance and do not retry the same action; when " +
  "the user stopped computer control, stop and report what is left.";

/** The instructions a native worker shows with the `host:cua-driver` tools. */
export const NATIVE_COMPUTER_USE_INSTRUCTIONS =
  "Computer use controls the user's own apps and browser windows on macOS through CodeShell's own driver " +
  `(${COMPUTER_USE_DRIVER_TOOLS}). ` +
  COMPUTER_USE_DRIVER_USAGE;

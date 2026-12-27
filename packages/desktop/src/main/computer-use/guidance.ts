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
  "confirm the result with a final observation. The user likes to watch the work. launch_app opens an " +
  "application in front and returns its windows; go on with those instead of listing them again. Before the first " +
  "input to a window that was already open, call bring_to_front once with its pid and window_id. Work in the background " +
  "instead (launch_app with background:true, no bring_to_front) when the user asks for that, or when nobody is watching, as in a scheduled task. If the user " +
  "switches to another window afterwards, continue in the background and do not bring yours back, unless " +
  "they ask or an action works only in front. Leave the finished window where it is. " +
  "While the user watches, work the visible controls as a person would: click the button, menu or field, and keep " +
  "shortcuts for what has no control in the window. " +
  "Use run_steps with observe:{} to combine " +
  "known actions and their window read. Address controls by element even in front, which " +
  "leaves the user's pointer alone. Use set_value to replace a web field. For visible typing " +
  "or a search that reacts to each key, use one type_text call on the observed field " +
  "with the whole string and a positive delay_ms. Verify the page response. The user enables " +
  "computer control in Settings. The host enforces application restrictions and the user can stop " +
  "input at any time. When the user asks the on-screen character itself to do something, such as playing " +
  "ball or dancing, call perform; that needs no window. A tool result may carry notes for the app you are driving and " +
  "tool descriptions carry CodeShell's input policy: follow both. If a call returns " +
  "computer_input_refused, follow its guidance and do not retry the same action; when " +
  "the user stopped computer control, stop and report what is left.";

/** The instructions a native worker shows with the `host:cua-driver` tools. */
export const NATIVE_COMPUTER_USE_INSTRUCTIONS =
  "Computer use controls the user's own apps and browser windows on macOS through CodeShell's own driver " +
  `(${COMPUTER_USE_DRIVER_TOOLS}). ` +
  COMPUTER_USE_DRIVER_USAGE;

/** Environment every embedded Cua Driver process gets. CodeShell pins and
 * updates the driver itself, so the driver neither reports usage nor checks
 * for updates. Imported by the CUA proxy, so no dependencies. */
export const CUA_DRIVER_ENV: Readonly<Record<string, string>> = {
  CUA_DRIVER_EMBEDDED: "1",
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
  DO_NOT_TRACK: "1",
  CUA_DRIVER_RS_UPDATE_CHECK: "false",
};

/** The driver version CodeShell pins (resources/cua-driver.lock.json). Native
 * contracts this code derives from the driver are verified against it. */
export const PINNED_CUA_DRIVER_VERSION = "0.73.7";

/** Arguments CodeShell itself puts into driver calls, besides the model's own.
 * The driver refuses a call with an argument it does not know, so the build
 * checks these against the driver it ships: an upgrade that drops one stops
 * there instead of breaking computer use. */
export const CUA_DRIVER_CONTRACT: Readonly<Record<string, readonly string[]>> = {
  get_window_state: [
    "pid",
    "window_id",
    "session",
    "timeout_ms",
    "include_screenshot",
    "tree_format",
    "query",
    "max_depth",
    "max_elements",
  ],
  list_windows: ["on_screen_only"],
  run_steps: ["pid", "window_id", "steps", "observe", "delay_ms"],
  type_text: ["pid", "window_id", "delay_ms"],
};

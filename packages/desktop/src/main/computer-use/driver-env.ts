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
export const PINNED_CUA_DRIVER_VERSION = "0.66.0";

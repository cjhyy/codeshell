import { createRuntimeLaunchResolver } from "./external-runtime-launch.js";
import { injectLoginShellPathAtStartup } from "./login-shell-path.js";

/** A GUI app inherits no shell PATH, so a missing CLI re-reads the login shell once. */
export function createDesktopRuntimeLaunchResolver(
  options: Parameters<typeof createRuntimeLaunchResolver>[0] = {},
) {
  return createRuntimeLaunchResolver({
    refreshEnvironment: ({ env, timeoutMs, log }) =>
      injectLoginShellPathAtStartup({ env, timeoutMs, phase: "runtime-retry", log }),
    ...options,
  });
}

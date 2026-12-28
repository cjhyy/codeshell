import type { WorkspaceProfile } from "@cjhyy/code-shell-core";
import type { RendererConfigurationTarget } from "./renderer-configuration-authority.js";
import {
  assertProfileRuntimeReachable,
  type RuntimeDirectoryEntry,
} from "../shared/profile-runtime-bases.js";
import type { ProfileRuntimePreference } from "@cjhyy/code-shell-core/browser/session";

export interface ProfileSaveHost {
  callBusiness(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
}

/**
 * profiles:save on the Host side. A runtime preference is re-checked against
 * the Host's current approved runtime directory immediately before the write:
 * a base approved when the user opened the editor but revoked since is refused
 * and nothing is written.
 */
export async function saveProfileThroughHost(
  host: ProfileSaveHost,
  profile: Record<string, unknown>,
  target: RendererConfigurationTarget | null,
  signal: AbortSignal,
  searchPath: string,
  expected: WorkspaceProfile | null = null,
): Promise<unknown> {
  const runtime = profile.runtime as ProfileRuntimePreference | undefined;
  if (runtime !== undefined) {
    const directory = (await host.callBusiness(
      "external-runtime/models",
      { searchPath, includeLocal: true },
      signal,
    )) as RuntimeDirectoryEntry[];
    signal.throwIfAborted();
    assertProfileRuntimeReachable(runtime, directory);
  }
  return host.callBusiness(
    "profiles/save",
    { profile: profile as unknown as WorkspaceProfile, target, expected },
    signal,
  );
}

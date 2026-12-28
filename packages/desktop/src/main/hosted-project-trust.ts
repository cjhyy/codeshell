import type {
  CallShellBusiness,
  ShellBusinessOperations,
} from "../shared/shell-business-contracts.js";
import { claimBusinessCommit } from "../host/composition/business-calls.js";
import type { RegisteredSessions } from "./hosted-project-registry.js";
import { getProjectStore } from "./project-store.js";
import { requireRendererProjectPath } from "./renderer-project-path.js";
import { holdProjectTrust, setTrust, type TrustLevel } from "@cjhyy/code-shell-host/project-trust";

export async function writeHostedProjectTrust(
  {
    input,
    permit,
  }: {
    input: ShellBusinessOperations["trust/set"]["input"];
    permit: Int32Array;
  },
  sessions: RegisteredSessions,
) {
  const path = await requireRendererProjectPath(input.path);
  await setTrust(path, input.level, () => claimBusinessCommit(permit));
  // After the commit: failing to name them must not leave the folder trusted.
  const root = input.level === "untrusted" && getProjectStore().registeredRootSync(path);
  return { revoked: root ? sessions(root.projectId, root.rootId) : [] };
}

/** Publish only the worker's committed state to synchronous Native grant checks.
 * A read queued on the same serial writer also settles a change whose caller
 * left after the atomic permit was consumed but before its reply arrived. */
export async function updateHostedProjectTrust(
  call: CallShellBusiness,
  path: string,
  level: TrustLevel,
  signal: AbortSignal,
) {
  const release = holdProjectTrust(path, level);
  let confirmed: TrustLevel | "unknown" = "unknown";
  try {
    await call("trust/set", { path, level }, signal);
  } finally {
    try {
      confirmed = await call("trust/readProjection", path);
    } finally {
      release(confirmed);
    }
  }
}

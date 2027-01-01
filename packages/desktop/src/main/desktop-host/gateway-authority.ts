import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import { HostRevokedError } from "./authority.js";

function read(path: string, fallback: unknown) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
}
// Both files are atomically replaced by the local Host or Main. Failed reads
// fail the operation rather than turning a transient error into a revocation.
export function gatewayAccess(userData = join(process.argv[2], "..")) {
  const state = read(join(codeShellHome(), "desktop", "gateway-access.json"), undefined);
  if (!state) return [];
  const removed = read(join(userData, "mobile-remote", "devices.removed-authorizations.json"), []);
  const [, account] = JSON.parse(state.binding);
  if (!Array.isArray(removed) || !Array.isArray(state.access) || typeof account !== "string")
    throw new HostRevokedError();
  return (
    state.access as {
      localId: string;
      deviceId: string;
      authorizationId: string;
      expiresAt: number;
    }[]
  )
    .filter((a) => a.expiresAt > Date.now() && !removed.includes(a.authorizationId))
    .map((a) => ({
      localId: a.localId,
      principal: "mobile:account:" + account + "/device:" + a.deviceId,
      grant: a.authorizationId,
    }));
}
export function gatewayAuthority(deviceId: string) {
  if (!deviceId.startsWith("gw.")) {
    const rows = read(join(process.argv[2], "..", "mobile-remote", "devices.json"), []);
    const pair = rows.find((r: { id: string }) => r.id === deviceId);
    if (!pair?.gatewayAuthorization) return;
    const active = gatewayAccess().find((a) => a.grant === pair.gatewayAuthorization);
    if (!active || pair.revokedAt) throw new HostRevokedError();
    return active;
  }
  const row = gatewayAccess().find((r) => r.localId === deviceId);
  if (!row) throw new HostRevokedError();
  return row;
}

export function mobileDeviceGrant(deviceId: string, assertCurrent: () => void) {
  const identity = gatewayAuthority(deviceId);
  return {
    key: "mobile:" + deviceId,
    dispatchId: "mobile:" + deviceId,
    principal: identity?.principal ?? "mobile:" + deviceId,
    queueGrant: identity?.grant,
    assertGrant: identity
      ? () => {
          if (gatewayAuthority(deviceId)?.grant !== identity.grant) throw new HostRevokedError();
        }
      : undefined,
    assertCurrent() {
      assertCurrent();
      if (identity && gatewayAuthority(deviceId)?.grant !== identity.grant)
        throw new HostRevokedError();
    },
  };
}

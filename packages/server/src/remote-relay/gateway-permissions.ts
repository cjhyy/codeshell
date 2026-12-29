import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { acquireFileLock } from "@cjhyy/code-shell-core/internal";
import { isRelayHostId } from "./protocol.js";

export type Permission = {
  name?: string;
  localId: string;
  deviceId: string;
  authorizationId: string;
  expiresAt: number;
};
const lifetime = 90 * 86400000;
type State = { binding: string; revision: number; access: Permission[] };
export class GatewayPermissions {
  private path: string;
  constructor(
    directory: string,
    private binding: string,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, "gateway-access.json");
  }
  sync(
    revision: number,
    active: Set<string>,
    change?: { name?: string; localId?: string; deviceId: string; authorizationId?: string },
    now = Date.now(),
  ) {
    const unlock = acquireFileLock(this.path);
    try {
      let saved: State | undefined;
      try {
        saved = JSON.parse(readFileSync(this.path, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (saved?.binding === this.binding && saved.revision > revision)
        throw Error("Device revision rollback");
      const access: Permission[] = [];
      for (const row of saved?.binding === this.binding ? saved.access : []) {
        if (
          typeof row.localId !== "string" ||
          !isRelayHostId(row.deviceId) ||
          !isRelayHostId(row.authorizationId) ||
          !Number.isSafeInteger(row.expiresAt) ||
          access.some((v) => v.deviceId === row.deviceId)
        )
          throw Error("Invalid device permission");
        if (
          active.has(row.deviceId) &&
          row.deviceId !== change?.deviceId &&
          row.expiresAt > now &&
          row.expiresAt <= now + lifetime
        )
          access.push(row);
      }
      if (change?.authorizationId) {
        if (
          !change.localId ||
          !active.has(change.deviceId) ||
          !isRelayHostId(change.authorizationId)
        )
          throw Error("Invalid device permission");
        access.push({
          name: change.name,
          localId: change.localId,
          deviceId: change.deviceId,
          authorizationId: change.authorizationId,
          expiresAt: now + lifetime,
        });
      }
      const temp = this.path + "." + randomUUID();
      try {
        writeFileSync(temp, JSON.stringify({ binding: this.binding, revision, access }), {
          flag: "wx",
          mode: 0o600,
        });
        renameSync(temp, this.path);
      } finally {
        rmSync(temp, { force: true });
      }
      return access;
    } finally {
      unlock();
    }
  }
}

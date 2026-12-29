import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GatewayPermissions } from "./gateway-permissions.js";
test("confirmations survive restart but not revocation, expiry, credential replacement or corrupt files", () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-grants-"));
  try {
    const open = (key = "binding") => new GatewayPermissions(dir, key);
    const id = randomUUID(),
      active = new Set([id]),
      grant = { deviceId: id, localId: "gw.id", authorizationId: randomUUID() };
    const a = open().sync(1, active, grant, 1);
    expect(open().sync(1, active, undefined, 2)).toEqual(a);
    expect(open().sync(1, active, undefined, 1 + 90 * 86400000)).toEqual([]);
    open().sync(1, active, grant);
    expect(open().sync(2, new Set())).toEqual([]);
    expect(() => open().sync(1, active)).toThrow();
    open().sync(3, active, grant);
    expect(open("replaced").sync(1, active)).toEqual([]);
    writeFileSync(join(dir, "gateway-access.json"), "broken");
    expect(() => open().sync(1, active)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

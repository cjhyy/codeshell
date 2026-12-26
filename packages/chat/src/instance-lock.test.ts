import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, uptime } from "node:os";
import { dirname, join } from "node:path";
import { acquireGatewayInstanceLock, GatewayAlreadyRunningError } from "./instance-lock.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("gateway instance lock", () => {
  test("allows exactly one live CLI/Desktop owner and releases only its own token", () => {
    const path = lockPath();
    const first = acquireGatewayInstanceLock(path, "first");
    expect(() => acquireGatewayInstanceLock(path, "second")).toThrow(GatewayAlreadyRunningError);
    expect(JSON.parse(readFileSync(path, "utf-8")).owner).toBe("first");
    first.release();

    const second = acquireGatewayInstanceLock(path, "second");
    expect(JSON.parse(readFileSync(path, "utf-8")).owner).toBe("second");
    second.release();
  });

  test("reclaims a well-formed stale process lock but fails closed on corrupt state", () => {
    const path = lockPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        pid: 2_147_483_647,
        owner: "dead",
        token: "00000000-0000-4000-8000-000000000000",
        startedAt: 1,
      }),
    );
    const lease = acquireGatewayInstanceLock(path, "replacement");
    lease.release();

    writeFileSync(path, "not-json");
    expect(() => acquireGatewayInstanceLock(path, "unsafe-replacement")).toThrow(
      GatewayAlreadyRunningError,
    );
  });

  test("a lock left by an earlier process that had this pid does not block a restart", () => {
    const path = lockPath();
    writeLock(path, { pid: process.pid, startedAt: Date.now() - 3_600_000 });
    const lease = acquireGatewayInstanceLock(path, "restarted");
    expect(JSON.parse(readFileSync(path, "utf-8")).owner).toBe("restarted");
    // The new lock belongs to this running process, so it still excludes others.
    expect(() => acquireGatewayInstanceLock(path, "second")).toThrow(GatewayAlreadyRunningError);
    lease.release();
  });

  test("a lock from before the last boot is reclaimed; a later one names its unproven owner", () => {
    const path = lockPath();
    const bootedAt = Date.now() - uptime() * 1_000;
    writeLock(path, { pid: process.ppid, startedAt: bootedAt - 60_000 });
    acquireGatewayInstanceLock(path, "after boot").release();

    writeLock(path, { pid: process.ppid, startedAt: Date.now() });
    expect(() => acquireGatewayInstanceLock(path, "second")).toThrow(
      new RegExp(`无法确认.*earlier.*${process.ppid}`),
    );
    expect(JSON.parse(readFileSync(path, "utf-8")).owner).toBe("earlier");
  });

  test("a lock that a killed owner never finished writing does not block a restart", () => {
    const path = lockPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    // Its owner may be writing it at this moment.
    expect(() => acquireGatewayInstanceLock(path, "second")).toThrow(GatewayAlreadyRunningError);
    const earlier = new Date(Date.now() - 120_000);
    utimesSync(path, earlier, earlier);
    acquireGatewayInstanceLock(path, "restarted").release();
  });

  test("a host can supply its own process check and stores what that check needs", () => {
    const path = lockPath();
    const seen: unknown[] = [];
    let status: "alive" | "dead" | "unknown" = "alive";
    const processes = {
      current: () => ({ pid: process.pid, at: 1_000, start: "kernel:7" }),
      status: (owner: unknown) => {
        seen.push(owner);
        return status;
      },
    };
    acquireGatewayInstanceLock(path, "first", processes);
    expect(JSON.parse(readFileSync(path, "utf-8"))).toMatchObject({
      pid: process.pid,
      startedAt: 1_000,
      start: "kernel:7",
    });
    expect(() => acquireGatewayInstanceLock(path, "second", processes)).toThrow("已由 first 运行");
    status = "unknown";
    expect(() => acquireGatewayInstanceLock(path, "second", processes)).toThrow("无法确认");
    status = "dead";
    const second = acquireGatewayInstanceLock(path, "second", processes);
    expect(seen.at(-1)).toEqual({ pid: process.pid, at: 1_000, start: "kernel:7" });
    second.release();
  });

  test("fails closed on linked and oversized lock files", () => {
    const path = lockPath();
    const outside = `${path}.outside`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      outside,
      JSON.stringify({
        version: 1,
        pid: 2_147_483_647,
        owner: "dead",
        token: "00000000-0000-4000-8000-000000000000",
        startedAt: 1,
      }),
    );
    symlinkSync(outside, path);
    expect(() => acquireGatewayInstanceLock(path, "replacement")).toThrow(
      GatewayAlreadyRunningError,
    );
    expect(JSON.parse(readFileSync(outside, "utf8")).owner).toBe("dead");

    rmSync(path);
    writeFileSync(path, "x".repeat(64 * 1024 + 1));
    expect(() => acquireGatewayInstanceLock(path, "replacement")).toThrow(
      GatewayAlreadyRunningError,
    );
  });

  test("rejects linked parents and invalid owner labels", () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-gateway-lock-parent-"));
    roots.push(root);
    const outside = join(root, "outside");
    const linked = join(root, "linked");
    mkdirSync(outside);
    symlinkSync(outside, linked);
    expect(() => acquireGatewayInstanceLock(join(linked, "gateway.lock"), "owner")).toThrow(
      /real directory/,
    );
    expect(() => acquireGatewayInstanceLock(join(root, "gateway.lock"), "x\nforged")).toThrow(
      /owner is invalid/,
    );
  });
});

function writeLock(path: string, fields: { pid: number; startedAt: number }): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      owner: "earlier",
      token: "00000000-0000-4000-8000-000000000000",
      ...fields,
    }),
  );
}

function lockPath(): string {
  const root = mkdtempSync(join(tmpdir(), "codeshell-gateway-lock-"));
  roots.push(root);
  return join(root, "state", "gateway.lock");
}

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);
const executables = ["/usr/sbin/lsof", "/usr/bin/lsof"];

function processSocketInventory(): string | undefined {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  return executables.find(existsSync);
}

export function supportsOwnedServiceReadiness(): boolean {
  return processSocketInventory() !== undefined;
}

export function isServicePort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

async function listenerOwners(
  pgid: number,
  port: number,
  signal: AbortSignal,
): Promise<Set<string>> {
  const executable = processSocketInventory();
  if (!executable || signal.aborted) return new Set();
  try {
    const { stdout } = await run(
      executable,
      ["-nP", "-a", "-g", String(pgid), `-i4TCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-Fpn"],
      {
        signal,
        timeout: 500,
        maxBuffer: 16_384,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      },
    );
    const owners = new Set<string>();
    let pid: string | undefined;
    for (const line of stdout.split("\n")) {
      if (/^p[1-9][0-9]*$/.test(line)) pid = line.slice(1);
      if (pid && (line === `n127.0.0.1:${port}` || line === `n*:${port}`)) owners.add(pid);
    }
    return owners;
  } catch {
    return new Set();
  }
}

function acceptsConnection(port: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, signal });
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.setTimeout(150);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** Require the same owned listener before and after a real loopback connection. */
export async function verifyOwnedService(
  pgid: number,
  port: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || !isServicePort(port)) return false;
  const before = await listenerOwners(pgid, port, signal);
  if (!before.size || !(await acceptsConnection(port, signal))) return false;
  const after = await listenerOwners(pgid, port, signal);
  return !signal.aborted && [...before].some((pid) => after.has(pid));
}

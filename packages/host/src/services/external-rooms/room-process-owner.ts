import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { processMarkStatus, type ProcessMark } from "@cjhyy/code-shell-core/internal";
import {
  releaseStdioAfterExit,
  setRoomProcessReadiness,
  stopRoomProcess,
  stopRoomProcessAndWait,
  waitForRoomProcessSpawn,
} from "./room-process-stop.js";

export type RoomProcessLauncher = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;
function remove(path: string) {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
/** The files hold a bare pid. A process that started after one was written is not the one meant. */
function recordedProcess(path: string): ProcessMark | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    return Number.isSafeInteger(pid) && pid > 1 ? { pid, at: statSync(path).mtimeMs } : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
const hasEnded = (recorded: ProcessMark | undefined) =>
  recorded !== undefined && processMarkStatus(recorded) === "dead";
function canReclaim(path: string) {
  const child = recordedProcess(path + ".child");
  if (child === undefined) {
    // The child waits on a pipe. Without the published child pid the old
    // launcher could not have given it permission to exec.
    return hasEnded(recordedProcess(path));
  }
  if (!hasEnded(child)) return false;
  if (process.platform === "win32" && existsSync(path + ".executing"))
    return hasEnded(recordedProcess(path + ".physical"));
  return true;
}
function clearClaim(path: string) {
  // Filenames are unique per attempt; concurrent reclaimers cannot touch a successor.
  remove(path);
  for (const suffix of [".child", ".executing", ".physical"]) remove(path + suffix);
}
export function roomProcessCwd(cwd: SpawnOptions["cwd"]): string {
  if (typeof cwd === "string") return cwd;
  return cwd ? fileURLToPath(cwd) : process.cwd();
}
function executable(command: string, options: SpawnOptions) {
  const cwd = roomProcessCwd(options.cwd);
  const paths = command.includes("/")
    ? [resolve(cwd, command)]
    : (options.env?.PATH ?? process.env.PATH ?? "")
        .split(delimiter)
        .map((dir) => resolve(cwd, dir, command));
  for (const path of paths)
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      /* Continue PATH lookup. */
    }
  throw Error(`未找到可执行命令 "${command}"。`);
}
// Fixed program and separate argv. No commands, file paths or user input are
// interpolated into shell source. exec preserves the lease's exact child pid.
const posixGate = 'IFS= read -r permit <&3 && [ "$permit" = go ] || exit 1; exec 3<&-; exec "$@"';
// Windows has no execve. Keep a guard and publish the real CLI pid before
// reporting startup. A lost parent closes IPC; the guard retires its child.
const windowsGate = String.raw`
const {spawn}=require("node:child_process");
const fs=require("node:fs");
const paths=JSON.parse(process.env.CODESHELL_ROOM_OWNER_FILES);
const env={...process.env};
delete env.CODESHELL_ROOM_OWNER_FILES;
delete env.ELECTRON_RUN_AS_NODE;
let cli;
process.on("disconnect",()=>{if(cli)cli.kill();else process.exit(1);});
process.on("message",msg=>{
  if(msg==="stop"){if(cli)cli.kill();else process.exit(0);return;}
  if(cli)return;
  if(msg!=="go")process.exit(1);
  for(const file of paths)fs.writeFileSync(file+".executing","1",{flag:"wx"});
  cli=spawn(process.argv[1],process.argv.slice(2),{env,stdio:"inherit",windowsHide:true});
  if(cli.pid)for(const file of paths)fs.writeFileSync(file+".physical",String(cli.pid),{flag:"wx"});
  cli.once("spawn",()=>{if(process.connected)process.send("started");});
  cli.once("error",error=>{
    if(process.connected)process.send({error:error.message});
    for(const file of paths)fs.rmSync(file+".executing",{force:true});
    process.exitCode=1;if(process.connected)process.disconnect();
  });
  cli.once("exit",code=>{process.exit(code??1);});
});
`;

/** A verified ownership conflict before a CLI child was launched. */
export class RoomWriterOccupiedError extends Error {
  constructor(
    message = "此房间的上一个 CLI 进程尚未确认退出。请在原窗口继续，或等它退出后再手动发送。",
  ) {
    super(message);
    this.name = "RoomWriterOccupiedError";
  }
}

function ownerScopes(directory: string, identities: string[]) {
  return [...new Set(identities)].map((key) =>
    join(directory, createHash("sha256").update(key).digest("hex")),
  );
}

function assertScopeAvailable(directory: string, own?: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory)) {
    if (!entry.endsWith(".owner")) continue;
    const prior = join(directory, entry);
    if (prior === own || !existsSync(prior)) continue;
    if (!canReclaim(prior)) throw new RoomWriterOccupiedError();
    // Only the atomic launch path has published its own competing claim.
    if (own) clearClaim(prior);
  }
}

/** Read-only preflight. The launcher still competes for the same claims atomically. */
export function assertRoomProcessAvailable(directory: string, identities: string[]): void {
  for (const scope of ownerScopes(directory, identities)) assertScopeAvailable(scope);
}

const processClaims = new WeakMap<ChildProcess, string[]>();

function publishClaim(
  dir: string,
  token: string,
  claims: string[],
  child?: ChildProcess,
  exclusive = true,
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const own = join(dir, token + ".owner");
  const temp = join(dir, token + ".tmp");
  writeFileSync(temp, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    if (child?.pid) {
      // A child that already runs must be recorded before the claim becomes visible.
      writeFileSync(own + ".child", String(child.pid), { flag: "wx", mode: 0o600 });
      if (process.platform === "win32") {
        const guard = processClaims.get(child)?.[0];
        const physical = guard && recordedProcess(guard + ".physical");
        if (!physical) throw Error("Cannot verify the room CLI process");
        writeFileSync(own + ".executing", "1", { flag: "wx", mode: 0o600 });
        writeFileSync(own + ".physical", String(physical.pid), { flag: "wx", mode: 0o600 });
      }
    }
    linkSync(temp, own);
    if (exclusive) assertScopeAvailable(dir, own);
    claims.push(own);
  } catch (error) {
    clearClaim(own);
    throw error;
  } finally {
    remove(temp);
  }
}

export function attachRoomProcessClaim(child: ChildProcess, directory: string, identity: string) {
  const claims = processClaims.get(child);
  if (!claims || !child.pid) throw Error("Cannot verify the room CLI process");
  const [scope] = ownerScopes(directory, [identity]);
  if (claims.some((file) => dirname(file) === scope)) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    // A short-lived legacy exec can report its ID while stdout drains after exit.
    // Check the scope atomically, then discard the claim for the exited process.
    const ended: string[] = [];
    publishClaim(scope!, randomUUID(), ended);
    clearClaim(ended[0]!);
    return;
  }
  publishClaim(scope!, randomUUID(), claims, child);
}

export function assertRoomProcessClaim(child: ChildProcess, directory: string, identity: string) {
  const [scope] = ownerScopes(directory, [identity]);
  if (
    child.exitCode !== null ||
    child.signalCode !== null ||
    !processClaims.get(child)?.some((file) => dirname(file) === scope && existsSync(file))
  )
    throw new RoomWriterOccupiedError();
}

/** A newly confirmed identity must belong to the same, still live gated process.
 * Unlike legacy transcript recovery, a drained line after exit is not a bind. */
export function bindLiveRoomProcessClaim(child: ChildProcess, directory: string, identity: string) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    throw new RoomWriterOccupiedError("无法确认原生会话所属的进程仍在运行。");
  attachRoomProcessClaim(child, directory, identity);
  assertRoomProcessClaim(child, directory, identity);
}

/** A claim is visible before it competes, so concurrent launches may both
 * back off but never both run. Its pid is durable before the CLI is released. */
export function roomProcessLauncher(
  directory: string,
  identities: string[],
  additional?: { directory: string; identities: string[] },
  trackBeforeBinding = false,
): RoomProcessLauncher {
  const scopes = new Set(ownerScopes(directory, identities));
  if (additional)
    for (const scope of ownerScopes(additional.directory, additional.identities)) scopes.add(scope);
  return (command, args, options) => {
    const windows = process.platform === "win32";
    const path = windows ? command : executable(command, options);
    const token = randomUUID(),
      claims: string[] = [];
    const release = () => {
      for (const path of claims) clearClaim(path);
    };
    let child: ChildProcess;
    try {
      // A non-exclusive PID record lets the Host claim the confirmed thread
      // later without making unrelated thread/start calls contend.
      if (trackBeforeBinding)
        publishClaim(join(directory, "provisional"), token, claims, undefined, false);
      for (const dir of scopes) publishClaim(dir, token, claims);
      child = windows
        ? spawn(process.execPath, ["-e", windowsGate, "--", path, ...args], {
            ...options,
            env: {
              ...options.env,
              ELECTRON_RUN_AS_NODE: "1",
              CODESHELL_ROOM_OWNER_FILES: JSON.stringify(claims),
            },
            stdio: ["pipe", "pipe", "pipe", "ipc"],
          })
        : spawn("/bin/sh", ["-c", posixGate, "codeshell-room", path, ...args], {
            ...options,
            stdio: ["pipe", "pipe", "pipe", "pipe"],
          });
    } catch (error) {
      release();
      throw error;
    }
    processClaims.set(child, claims);
    const done = () => {
      for (const path of claims)
        try {
          if (!windows || !existsSync(path + ".executing") || canReclaim(path)) clearClaim(path);
        } catch {
          /* The next owner can reclaim a proven exit. */
        }
    };
    child.once("error", () => {
      if (child.pid === undefined) done();
    });
    child.once("exit", done);
    if (child.pid === undefined) return child;
    try {
      for (const file of claims)
        writeFileSync(file + ".child", String(child.pid), { flag: "wx", mode: 0o600 });
      if (windows) {
        const started = new Promise<void>((resolve, reject) => {
          const message = (msg: unknown) => {
            if (msg === "started") resolve();
            else reject(Error("房间 CLI 未能启动。"));
          };
          child.once("message", message);
          child.once("exit", () => {
            child.off("message", message);
            reject(Error("房间 CLI 启动时已结束。"));
          });
          child.once("error", reject);
        });
        setRoomProcessReadiness(child, started);
        child.send!("go");
      } else {
        const gate = child.stdio[3] as Writable;
        gate.on("error", () => {
          /* The guard already exited. */
        });
        gate.end("go\n");
      }
    } catch (error) {
      stopRoomProcess(child);
      throw error;
    }
    return child;
  };
}

/** Process operations shared with the native room adapters at composition. */
export function roomProcessTransport(launch: RoomProcessLauncher = spawn) {
  return {
    launch,
    waitForSpawn: waitForRoomProcessSpawn,
    releaseStdioAfterExit,
    stop: stopRoomProcess,
    stopAndWait: stopRoomProcessAndWait,
  };
}

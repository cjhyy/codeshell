/** This proxy's connection to the driver's daemon: the `mcp` child it speaks to.
 *
 * The pinned child works on one request at a time and reads nothing meanwhile,
 * a cancellation included. What does end a request is the loss of its child:
 * the daemon then refuses every step that has not begun. The next child gets
 * the client's own handshake, and never a request the lost one had. */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { askDriver } from "./companion-window-tracker.js";
import { cuaWireParts, write, type WirePart } from "./wire-parts.js";

const RETRY_MS = 250;
/** Longer than the host needs to start the daemon again. */
const RECONNECT_FOR_MS = 20_000;
const HANDSHAKE_MS = 5_000;
/** Connections in a row that may end before anything was sent over them. */
const MAX_UNUSED = 5;
/** What outlives its connection by this much ends with the driver itself. */
const SETTLE_MS = 1_500;
/** The host needs up to 4 s to end a driver that ignores its signals. */
const REPLACE_MS = 10_000;

const SESSIONS = { method: "sessions_list" };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class DriverLink {
  private child!: ChildProcessByStdio<Writable, Readable, Readable>;
  private parts!: AsyncGenerator<WirePart>;
  private exit!: Promise<number>;
  /** The client's handshake, as it sent it. */
  private initialize?: Buffer;
  private initialized?: Buffer;
  private closing = false;
  private connected = true;
  private unused = 0;
  private connection = Promise.withResolvers<boolean>();
  private readonly finished = Promise.withResolvers<number>();
  /** The last child's exit code, once no other will follow. */
  readonly over = this.finished.promise;

  constructor(
    private readonly driver: string,
    private readonly socket: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    this.open();
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Whether a request sent now reaches a child. */
  get up(): boolean {
    return this.connected;
  }

  /** Waits while a lost child is replaced. False once there is no next one. */
  ready(): Promise<boolean> {
    return this.connected ? Promise.resolve(true) : this.connection.promise;
  }

  /** A broken pipe is no error here: `read` finds out that the child is gone. */
  send(bytes: Buffer, method?: unknown): Promise<void> {
    this.unused = 0;
    if (method === "initialize") this.initialize = bytes;
    else if (method === "notifications/initialized") this.initialized = bytes;
    return write(this.child.stdin, bytes).catch(() => {});
  }

  /** What the driver writes, from one child to the next. `lost` settles the
   * request that was under way before another child takes over. */
  async *read(lost: () => Promise<void>): AsyncGenerator<WirePart> {
    try {
      while (this.unused++ < MAX_UNUSED) {
        // A child that dies while it writes leaves half a line.
        for await (const part of this.parts)
          if (!part.inspect || part.bytes.at(-1) === 10) yield part;
        this.disconnect();
        if (this.closing || !this.initialize || !this.initialized) return;
        await lost();
        if (!(await this.reconnect(this.initialize, this.initialized))) return;
        this.connected = true;
        this.connection.resolve(true);
      }
    } finally {
      this.disconnect();
      this.connection.resolve(false);
      void this.exit.then(this.finished.resolve);
    }
  }

  /** Ends the request under way, and with it the child that works on it. */
  drop(): void {
    this.child.kill("SIGKILL");
  }

  /** No request follows; the child exits by itself. */
  end(): void {
    this.closing = true;
    this.child.stdin.end();
  }

  stop(): void {
    this.closing = true;
    this.child.kill("SIGTERM");
  }

  private open(): void {
    const child = spawn(this.driver, ["mcp", "--embedded", "--socket", this.socket], {
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // Without a listener the `error` of a broken pipe would be thrown as uncaught.
    child.stdin.on("error", () => {});
    child.stderr.pipe(process.stderr, { end: false });
    this.exit = new Promise((resolve) => {
      child.once("error", () => resolve(1));
      child.once("close", (code) => resolve(code ?? 1));
    });
    this.child = child;
    this.parts = cuaWireParts(child.stdout);
  }

  private disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    this.connection = Promise.withResolvers();
  }

  private async reconnect(initialize: Buffer, initialized: Buffer): Promise<boolean> {
    const until = Date.now() + RECONNECT_FOR_MS;
    for (; !this.closing && Date.now() < until; await sleep(RETRY_MS)) {
      if ((await askDriver(this.socket, SESSIONS)) === "no daemon") continue;
      this.open();
      const slow = setTimeout(() => this.drop(), HANDSHAKE_MS);
      await write(this.child.stdin, initialize).catch(() => {});
      // The client had this answer long ago.
      const answered = !(await this.parts.next()).done;
      clearTimeout(slow);
      if (!answered) continue;
      await write(this.child.stdin, initialized).catch(() => {});
      return true;
    }
    return false;
  }
}

/** Waits until nothing that a lost connection began is still going on; `stuck`
 * hears of a driver that has to be ended for that. */
export async function driverSettled(socket: string, stuck: () => void): Promise<void> {
  if (await settledWithin(socket, SETTLE_MS)) return;
  stuck();
  await settledWithin(socket, REPLACE_MS);
}

/** The daemon lists the session of a lost connection as ending until its last
 * action has returned. */
async function settledWithin(socket: string, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  do {
    // First, too: the daemon needs a moment to see that a connection is gone.
    await sleep(100);
    const listed = await askDriver(socket, SESSIONS);
    if (listed === "no daemon") return true;
    const sessions = listed?.sessions;
    if (Array.isArray(sessions) && !sessions.some((session) => session?.state === "ending"))
      return true;
  } while (Date.now() < until);
  return false;
}

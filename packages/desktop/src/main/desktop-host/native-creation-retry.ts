import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Creation } from "./session-creation.js";

export type NativeRetryScope = {
  sessionId: string;
  projectId: string;
  registered: boolean;
  revalidate(): Promise<void>;
  trusted: boolean;
};

export type NativeRetryContext = {
  directory: string;
  hostId(): Promise<string>;
  authorize(scope: { sessionId: string; projectId: string }): Promise<{
    mainRoot: string;
    rootId?: string | null;
    assertCurrent(): void;
  }>;
};

type Receipt = { hostId: string; mount: string; input: Creation };

function privateEntry(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 65536) ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  )
    throw new Error("Invalid Host creation storage");
  return true;
}

/** Private Host storage, separate from both the Session and the directory
 * transaction. A Session can supply neither the admission nor its signature.
 * Address one admitted id only. No enumeration or startup reconciliation. */
export class NativeCreationRetry {
  constructor(readonly context: NativeRetryContext) {}

  private file(sessionId: string) {
    return join(this.context.directory, createHash("sha256").update(sessionId).digest("hex"));
  }

  private sign(body: string, create: boolean) {
    const path = join(this.context.directory, "key");
    if (!privateEntry(path)) {
      if (!create) return;
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx", flush: true });
    }
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error("Invalid Host creation key");
    return createHmac("sha256", key).update(body).digest("hex");
  }

  save(receipt: Receipt) {
    const { directory } = this.context;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    privateEntry(directory, true);
    const path = this.file(receipt.input.sessionId);
    const body = JSON.stringify(receipt);
    const data = this.sign(body, true) + "\n" + body;
    // The output event and the final drain can report the same creation.
    if (privateEntry(path) && readFileSync(path, "utf8") === data)
      return this.handle(path, data, receipt);
    const temp = join(directory, randomUUID());
    try {
      writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    return this.handle(path, data, receipt);
  }

  read(sessionId: string) {
    const path = this.file(sessionId);
    if (!privateEntry(this.context.directory, true) || !privateEntry(path)) return;
    const data = readFileSync(path, "utf8");
    const body = data.slice(65);
    if (data[64] === "\n" && data.slice(0, 64) === this.sign(body, false)) {
      const receipt: Receipt = JSON.parse(body);
      if (receipt.input.sessionId === sessionId) return this.handle(path, data, receipt);
    }
    rmSync(path, { force: true });
  }

  private handle(path: string, data: string, receipt: Receipt) {
    return {
      ...receipt,
      // A delayed reply must not retire another incarnation's evidence.
      clear() {
        if (privateEntry(path) && readFileSync(path, "utf8") === data) rmSync(path);
      },
    };
  }
}

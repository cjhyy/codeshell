import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  parseCloudSandboxFork,
  validCloudForkRepository,
  type CloudSandboxFork,
} from "../account/cloud-sandbox-fork.js";
import type { OneShotGitHubConfig } from "./one-shot-github.js";
import type { OneShotSchedule } from "./one-shot-scheduler.js";
import type { OneShotRepositoryLease } from "./one-shot-git.js";
import { ProjectRegistryError } from "./control-error.js";
import { readBoundedFile } from "../panels/bounded-file-read.js";
import {
  assertStaged,
  discardStaged,
  stagedIdentity,
  type StagedIdentity,
} from "../panels/staged-file.js";

const taskIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const namespaceLabel = "io.codeshell.one-shot.installation";
const maxJournalBytes = 512 * 1024;
/**
 * Receipt files are read with this bound. The largest legitimate receipt is a
 * 512 KiB journal whose every byte is a one-character model token: redaction
 * turns it into "[redacted]", and a one-character git credential matching its
 * "d" redacts that again, 28 bytes per journal byte (14 MiB). JSON escapes
 * add at most 6 bytes per character, so 16 MiB keeps every existing receipt.
 */
const maxReceiptBytes = 16 * 1024 * 1024;

const states = ["running", "succeeded", "failed", "cancelled"] as const;
type State = (typeof states)[number];
interface TaskReceipt {
  id: string;
  state: State;
  startedAt: number;
  finishedAt?: number;
  journal?: string;
  cleanupPending?: true;
}
interface StoredReceipt extends TaskReceipt {
  requestHash: string;
}
function publicReceipt({ requestHash: _private, ...receipt }: StoredReceipt): TaskReceipt {
  return receipt;
}
/** The task has a record that no longer says what happened. It may have run, so its ID stays taken. */
class DamagedReceiptError extends ProjectRegistryError {
  constructor() {
    super(409, "The record of that task is damaged");
  }
}
/** Where recovery keeps a damaged record. */
const damagedFile = (file: string) => `${file}.damaged`;
const unlessMissing = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== "ENOENT") throw error;
};

export interface OneShotTaskConfig {
  /** Pin the operator-built runner image by digest or local image ID. */
  image: string;
  /** Set only for an operator-managed network with a service-specific egress allowlist. */
  network?: string;
  /** Explicit installation owners permitted to start tasks. */
  owners: readonly string[];
  github?: OneShotGitHubConfig;
  schedules?: readonly OneShotSchedule[];
  /** A trusted operator broker grants a task-scoped, short-lived model credential. */
  issueModelLease?: (
    identity: {
      owner: string;
      id: string;
      repository?: string;
      source?: Pick<CloudSandboxFork, "ref" | "commit">;
    },
    signal: AbortSignal,
  ) => Promise<{ name: string; token: string; baseUrl: string; git?: OneShotRepositoryLease }>;
  /** Test seam. Every production Docker call uses an argv array. */
  command?: typeof docker;
}

function docker(args: string[], signal: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "docker",
      args,
      {
        signal,
        killSignal: "SIGKILL",
        encoding: "utf8",
        maxBuffer: maxJournalBytes,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error && !(args[0] === "start" && typeof error.code === "number"))
          reject(new Error("Task container operation failed"));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export class OneShotTasks {
  private readonly active = new Map<
    string,
    {
      owner: string;
      sessionId?: string;
      controller: AbortController;
      result: Promise<TaskReceipt>;
    }
  >();
  private readonly starting = new Set<string>();
  private closed = false;

  constructor(
    private readonly dir: string,
    private readonly installation: string,
    private readonly config: OneShotTaskConfig,
  ) {
    if (
      !/^(?:sha256:[a-f0-9]{64}|[\w./:-]+@sha256:[a-f0-9]{64})$/.test(config.image) ||
      (config.network !== undefined &&
        (!/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(config.network) ||
          ["host", "bridge", "docker_gwbridge", "default"].includes(config.network)))
    )
      throw new Error("One-shot tasks require a pinned image and an isolated Docker network");
    if (config.schedules?.length && !config.issueModelLease)
      throw new Error("Scheduled one-shot tasks require task-scoped model credentials");
  }

  allowed(owner: string): boolean {
    return this.config.owners.includes(owner);
  }

  async list(owner: string): Promise<TaskReceipt[]> {
    if (!this.allowed(owner)) throw new ProjectRegistryError(403, "Task access is unavailable");
    let files: string[];
    try {
      files = await readdir(this.ownerDir(owner));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const skipUnavailable = (error: unknown): undefined => {
      if (error instanceof ProjectRegistryError && error.status === 409) return undefined;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ELOOP") return undefined;
      throw error;
    };
    const filesByTime: { path: string; changedAt: number }[] = [];
    // Recovery may move one record while we enumerate the others. Do not
    // follow a link or open a special file to decide which tasks are recent.
    for (let i = 0; i < files.length; i += 32) {
      await Promise.all(
        files.slice(i, i + 32).map(async (file) => {
          if (!file.endsWith(".json") || !taskIdPattern.test(file.slice(0, -5))) return;
          const path = join(this.ownerDir(owner), file);
          const info = await lstat(path).catch(skipUnavailable);
          if (info?.isFile()) filesByTime.push({ path, changedAt: info.mtimeMs });
        }),
      );
    }
    filesByTime.sort((a, b) => b.changedAt - a.changedAt || a.path.localeCompare(b.path));
    const recent = await Promise.all(
      filesByTime.slice(0, 20).map(({ path }) => this.read(path).catch(skipUnavailable)),
    );
    return recent
      .filter((item): item is StoredReceipt => Boolean(item))
      .map(({ journal: _journal, ...receipt }) => publicReceipt(receipt));
  }

  private ownerDir(owner: string): string {
    return join(this.dir, createHash("sha256").update(owner).digest("hex"));
  }

  private name(owner: string, id: string): string {
    return (
      "cs-task-" +
      createHash("sha256")
        .update(JSON.stringify([this.installation, owner, id]))
        .digest("hex")
        .slice(0, 48)
    );
  }

  private command(args: string[], timeout: number, signal?: AbortSignal, input?: string) {
    const deadline = AbortSignal.timeout(timeout);
    return (this.config.command ?? docker)(
      args,
      signal ? AbortSignal.any([deadline, signal]) : deadline,
      input,
    );
  }

  private async removeContainer(name: string): Promise<void> {
    const found = await this.command(
      [
        "ps",
        "-a",
        "--filter",
        "label=" + namespaceLabel + "=" + this.installation,
        "--filter",
        "name=^/" + name + "$",
        "--format",
        "{{.ID}}",
      ],
      10_000,
    );
    const id = found.trim();
    if (!id) return;
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error("Invalid task container identity");
    await this.command(["rm", "-fv", id], 20_000);
  }

  /** Publishes a receipt through a staging file this call created, checked by identity. */
  private async write(file: string, receipt: StoredReceipt): Promise<void> {
    const text = JSON.stringify(receipt);
    if (Buffer.byteLength(text) > maxReceiptBytes)
      throw new Error("Task receipt exceeds its limit");
    const temp = file + "." + randomUUID() + ".tmp";
    const handle = await open(temp, "wx", 0o600);
    let identity: StagedIdentity | undefined;
    let published = false;
    try {
      let failure: { error: unknown } | undefined;
      try {
        identity = stagedIdentity(await handle.stat());
        await handle.writeFile(text);
        // Otherwise a power loss can leave an incomplete file in place of the receipt.
        await handle.sync();
      } catch (error) {
        failure = { error };
      }
      await handle.close().catch((error: unknown) => {
        failure ??= { error };
      });
      if (failure) throw failure.error;
      await assertStaged(temp, identity!);
      await rename(temp, file);
      published = true;
      // Sync the rename on platforms that permit directory file descriptors.
      const directory = await open(dirname(file), "r").catch(() => null);
      if (directory) {
        await directory.sync().catch(() => {});
        await directory.close();
      }
    } finally {
      if (!published) await discardStaged(temp, identity);
    }
  }

  private async read(file: string): Promise<StoredReceipt | undefined> {
    const before = await lstat(file).catch(unlessMissing);
    if (!before) {
      if (await lstat(damagedFile(file)).catch(unlessMissing)) throw new DamagedReceiptError();
      return undefined;
    }
    if (!before.isFile()) throw new ProjectRegistryError(409, "Task record is not a file");
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || before.ino !== info.ino || before.dev !== info.dev)
        throw new ProjectRegistryError(409, "Task record changed while opening");
      const bytes =
        info.size <= maxReceiptBytes
          ? await readBoundedFile(handle, maxReceiptBytes)
          : undefined;
      if (!bytes) throw new DamagedReceiptError();
      let receipt: StoredReceipt | undefined;
      try {
        receipt = JSON.parse(bytes.toString("utf8"));
      } catch {
        /* rejected below */
      }
      if (receipt?.id !== basename(file, ".json") || !states.includes(receipt.state))
        throw new DamagedReceiptError();
      return receipt;
    } finally {
      await handle.close();
    }
  }

  /** Complete interrupted cleanup before admitting new requests after a restart. */
  async recover(): Promise<void> {
    const names = await this.command(
      [
        "ps",
        "-a",
        "--filter",
        "label=" + namespaceLabel + "=" + this.installation,
        "--format",
        "{{.Names}}",
      ],
      10_000,
    );
    for (const name of names.trim().split("\n").filter(Boolean)) {
      if (!/^cs-task-[a-f0-9]{48}$/.test(name)) throw new Error("Invalid stale task container");
      await this.removeContainer(name);
    }
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // One record or directory must not keep the service, and every project with it, from starting.
    const skip = (file: string) => (error: NodeJS.ErrnoException) => {
      const reason = error.code ?? error.message;
      console.error("[one-shot] task records could not be recovered.", { file, reason });
      return [];
    };
    for (const owner of await readdir(this.dir, { withFileTypes: true })) {
      if (!owner.isDirectory() || !/^[a-f0-9]{64}$/.test(owner.name)) continue;
      const path = join(this.dir, owner.name);
      for (const file of await readdir(path).catch(skip(owner.name))) {
        if (!file.endsWith(".json") || !taskIdPattern.test(file.slice(0, -5))) continue;
        await this.recoverReceipt(join(path, file)).catch(skip(file));
      }
    }
  }

  private async recoverReceipt(file: string): Promise<void> {
    const receipt = await this.read(file).catch(async (error: unknown) => {
      if (!(error instanceof DamagedReceiptError)) throw error;
      await rename(file, damagedFile(file));
      console.error("[one-shot] a damaged task record was set aside.", {
        file: basename(damagedFile(file)),
      });
      return undefined;
    });
    if (receipt?.state !== "running" && !receipt?.cleanupPending) return;
    await this.write(file, {
      ...receipt,
      state: receipt.state === "running" ? "failed" : receipt.state,
      finishedAt: receipt.finishedAt ?? Date.now(),
      cleanupPending: undefined,
    });
  }

  private file(owner: string, id: string): string {
    if (!taskIdPattern.test(id)) throw new ProjectRegistryError(400, "Invalid task identity");
    return join(this.ownerDir(owner), id + ".json");
  }

  async get(owner: string, id: string): Promise<TaskReceipt> {
    if (!this.allowed(owner)) throw new ProjectRegistryError(404, "Task not found");
    const receipt = await this.read(this.file(owner, id));
    if (!receipt) throw new ProjectRegistryError(404, "Task not found");
    return publicReceipt(receipt);
  }

  async start(
    owner: string,
    id: string,
    body: Record<string, unknown>,
    assertAuthority: () => Promise<void>,
    sessionId?: string,
  ): Promise<TaskReceipt> {
    if (!this.allowed(owner))
      throw new ProjectRegistryError(403, "Task execution is unavailable for this account");
    const file = this.file(owner, id);
    const { prompt, context, repository, fork } = body;
    if (
      Object.keys(body).some((key) => !["prompt", "context", "repository", "fork"].includes(key)) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 6000 ||
      (context !== undefined && (typeof context !== "string" || context.length > 2000)) ||
      (repository !== undefined &&
        (typeof repository !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,128}$/.test(repository) ||
          repository.includes("..") ||
          repository.includes("//") ||
          !this.config.issueModelLease))
    )
      throw new ProjectRegistryError(400, "Invalid task input");
    let source: CloudSandboxFork | undefined;
    if (fork !== undefined) {
      if (!validCloudForkRepository(repository) || typeof context !== "string" || !context.trim())
        throw new ProjectRegistryError(
          400,
          "A sandbox fork requires a repository and a handoff summary",
        );
      try {
        source = parseCloudSandboxFork(fork);
      } catch {
        throw new ProjectRegistryError(400, "Invalid sandbox fork source");
      }
    }
    if (this.closed) throw new ProjectRegistryError(503, "Task service is stopping");
    const key = this.name(owner, id);
    const requestHash = createHash("sha256")
      .update(JSON.stringify(source ? [prompt, context, repository, source] : [prompt, context, repository]))
      .digest("hex");
    if (this.starting.has(key)) throw new ProjectRegistryError(409, "Task is starting");
    this.starting.add(key);
    try {
      const previous = await this.read(file);
      if (previous) {
        if (previous.requestHash !== requestHash)
          throw new ProjectRegistryError(409, "That task ID already identifies another request");
        return publicReceipt(previous);
      }
      await assertAuthority();
      if (this.closed) throw new ProjectRegistryError(503, "Task service is stopping");
      if (this.active.size >= 4 || [...this.active.values()].some((task) => task.owner === owner))
        throw new ProjectRegistryError(429, "Task capacity is exhausted");
      const controller = new AbortController();
      const receipt: StoredReceipt = { id, state: "running", startedAt: Date.now(), requestHash };
      const persisted = mkdir(dirname(file), { recursive: true, mode: 0o700 }).then(() =>
        this.write(file, receipt),
      );
      const result = persisted.then(async () => {
        try {
          await assertAuthority();
        } catch {
          controller.abort();
        }
        return this.run(
          key,
          file,
          receipt,
          { owner, id, prompt, context, repository, fork: source },
          controller.signal,
        );
      });
      this.active.set(key, {
        owner,
        sessionId: source ? undefined : sessionId,
        controller,
        result,
      });
      void result.finally(() => this.active.delete(key)).catch(() => {});
      await persisted;
      return publicReceipt(receipt);
    } finally {
      this.starting.delete(key);
    }
  }

  private async run(
    name: string,
    file: string,
    receipt: StoredReceipt,
    task: {
      owner: string;
      id: string;
      prompt: string;
      context: unknown;
      repository?: string;
      fork?: CloudSandboxFork;
    },
    signal: AbortSignal,
  ): Promise<TaskReceipt> {
    let journal: string | undefined;
    let state: State = "failed";
    let cleanupPending: true | undefined;
    let containerId: string | undefined;
    let creating = false;
    try {
      signal.throwIfAborted();
      const leaseSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const model = await this.config.issueModelLease?.(
        {
          owner: task.owner,
          id: task.id,
          repository: task.repository,
          ...(task.fork ? { source: { ref: task.fork.ref, commit: task.fork.commit } } : {}),
        },
        leaseSignal,
      );
      if (task.repository && !model?.git) throw new Error("The repository grant was not issued");
      signal.throwIfAborted();
      // Creating and attaching are separate so cancellation never races an
      // unconfirmed creation RPC. Startup recovery reaps interrupted control processes.
      creating = true;
      const created = await this.command(
        [
          "create",
          "-i",
          "--pull=never",
          "--name",
          name,
          "--label",
          namespaceLabel + "=" + this.installation,
          "--network",
          this.config.network ?? "none",
          "--user",
          "1000:1000",
          "--read-only",
          "--cap-drop=ALL",
          "--security-opt",
          "no-new-privileges",
          "--pids-limit",
          "100",
          "--memory",
          "1g",
          "--memory-swap",
          "1g",
          "--cpus",
          "1",
          "--no-healthcheck",
          "--log-driver",
          "none",
          "--tmpfs",
          "/data:rw,nosuid,nodev,size=64m,uid=1000,gid=1000",
          "--tmpfs",
          "/workspace:rw,nosuid,nodev,size=256m,uid=1000,gid=1000",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,size=32m,mode=1777",
          this.config.image,
        ],
        30_000,
      );
      const id = created.trim();
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid task container identity");
      containerId = id;
      signal.throwIfAborted();
      const input = JSON.stringify({
        id: task.id,
        prompt: task.prompt,
        context: task.context,
        fork: task.fork,
        model,
      });
      journal = await this.command(["start", "-ai", containerId], 20 * 60_000, signal, input);
      // The one-time lease may not be copied from runner output into the permanent journal.
      if (model?.token) journal = journal.split(model.token).join("[redacted]");
      const gitCredential = model?.git?.authorization.split(" ")[1];
      if (gitCredential) journal = journal.split(gitCredential).join("[redacted]");
      const exitCode = await this.command(
        ["inspect", "--format", "{{.State.ExitCode}}", containerId],
        10_000,
      );
      if (exitCode.trim() === "0") state = "succeeded";
    } catch {
      state = signal.aborted ? "cancelled" : "failed";
    } finally {
      if (signal.aborted && state !== "succeeded") state = "cancelled";
      try {
        if (containerId) await this.command(["rm", "-fv", containerId], 20_000);
        else if (creating) await this.removeContainer(name);
      } catch {
        cleanupPending = true;
      }
    }
    const final: StoredReceipt = {
      ...receipt,
      state,
      finishedAt: Date.now(),
      journal,
      cleanupPending,
    };
    await this.write(file, final);
    return publicReceipt(final);
  }

  async cancel(owner: string, id: string): Promise<TaskReceipt> {
    if (!this.allowed(owner)) throw new ProjectRegistryError(404, "Task not found");
    const file = this.file(owner, id);
    const key = this.name(owner, id);
    const task = this.active.get(key);
    if (!task && this.starting.has(key)) throw new ProjectRegistryError(409, "Task is starting");
    if (task) {
      task.controller.abort();
      return task.result;
    }
    const receipt = await this.read(file);
    if (!receipt) throw new ProjectRegistryError(404, "Task not found");
    if (receipt.cleanupPending) {
      await this.removeContainer(key);
      receipt.cleanupPending = undefined;
      await this.write(file, receipt);
    }
    return publicReceipt(receipt);
  }

  revokeSession(sessionId: string): void {
    for (const task of this.active.values()) {
      if (task.sessionId === sessionId) task.controller.abort();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const task of this.active.values()) task.controller.abort();
    // A receipt that cannot be written is settled by the next start.
    await Promise.allSettled([...this.active.values()].map((task) => task.result));
  }
}

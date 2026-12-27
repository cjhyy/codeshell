import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  constants,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isDiskFull, ProjectRegistryError } from "./control-error.js";
import { acquireProjectControllerLock, type ProjectControllerLock } from "./lock.js";
import type { ProjectRuntimeRecord } from "./types.js";
import {
  CLOUD_ADOPTION_PENDING,
  isCloudAccountBinding,
  isCloudAccountOrigin,
  isCloudMultiAccountConfiguration,
  type CloudAccountBinding,
  type CloudMultiAccountConfiguration,
} from "./account-binding.js";

export { ProjectRegistryError } from "./control-error.js";

export type ProjectStatus = "stopped" | "starting" | "running" | "stopping" | "error";
export interface StoredProject extends ProjectRuntimeRecord {
  name: string;
  status: ProjectStatus;
  createdAt: number;
  updatedAt: number;
  error?: string;
}
export interface ProjectView {
  id: string;
  name: string;
  status: ProjectStatus;
  generation: number;
  createdAt: number;
  updatedAt: number;
  error?: string;
}
interface LegacyOwner {
  id: string;
  username: string;
}
interface AccountOwner {
  id: string;
  accountOrigin: string;
  accountId: string;
}
interface RegistryData {
  version: 1 | 2 | 3;
  installationId: string;
  owners: Array<LegacyOwner | AccountOwner>;
  projects: StoredProject[];
  accountBinding?: CloudAccountBinding;
  multiAccount?: CloudMultiAccountConfiguration;
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const STATUSES = new Set(["stopped", "starting", "running", "stopping", "error"]);
const MAX_STORE_BYTES = 512 * 1024;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function privateFileBytes(file: string, maximum = MAX_STORE_BYTES): Buffer {
  const entry = lstatSync(file);
  if (
    !entry.isFile() ||
    entry.isSymbolicLink() ||
    entry.nlink !== 1 ||
    entry.size > maximum ||
    entry.mode & 0o077
  )
    throw new Error("Project registry file must be a bounded private regular file.");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.ino !== entry.ino ||
      opened.dev !== entry.dev ||
      opened.nlink !== 1 ||
      opened.size > maximum
    )
      throw new Error("Project registry file changed while opening it.");
    const bytes = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, size);
      if (!count) break;
      size += count;
    }
    if (size > maximum) throw new Error("Project registry file is too large.");
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

/** The control plane owns identifiers and credentials; callers receive explicit public views. */
export class ProjectRegistry {
  private readonly directory: string;
  private readonly file: string;
  private readonly marker: string;
  private data!: RegistryData;
  private readonly controllerLock: ProjectControllerLock;
  private diskDigest: string | undefined;
  private markerEstablished = false;
  /** Projects whose status is not on disk yet; `saveError` says why saving it failed. */
  private readonly unsaved = new Set<string>();
  private saveError: string | undefined;

  constructor(
    dataDir: string,
    private readonly now = Date.now,
    private readonly io: {
      rename?: typeof renameSync;
      fsync?: typeof fsyncSync;
      offlineAccountAdoption?: boolean;
      /** Explicit startup policy; never inferred from the first authenticated user. */
      multiAccountOrigin?: string;
    } = {},
  ) {
    if (
      this.io.multiAccountOrigin !== undefined &&
      (!isCloudAccountOrigin(this.io.multiAccountOrigin) || this.io.offlineAccountAdoption)
    )
      throw new Error("Multi-account Cloud requires one explicit canonical Account origin.");
    if (
      this.io.multiAccountOrigin &&
      lstatSync(join(resolve(dataDir), "hub"), { throwIfNoEntry: false })
    )
      throw new Error(
        "Multi-account Cloud requires a fresh installation without legacy Hub authority.",
      );
    this.directory = resolve(dataDir, "project-control");
    const existed = existsSync(this.directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const directory = lstatSync(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error("Project registry must be a private directory");
    chmodSync(this.directory, 0o700);
    this.file = join(this.directory, "registry.json");
    this.marker = join(this.directory, "initialized");
    this.controllerLock = acquireProjectControllerLock(this.directory);
    try {
      if (!this.io.offlineAccountAdoption) {
        try {
          lstatSync(join(this.directory, CLOUD_ADOPTION_PENDING));
          throw new Error(
            "Cloud account adoption is incomplete; retry its explicit offline transaction.",
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (existsSync(this.marker)) {
        if (privateFileBytes(this.marker, 16).toString() !== "1\n")
          throw new Error("Project initialization marker is corrupt.");
        this.markerEstablished = true;
      }
      if (existsSync(this.file)) {
        const bytes = privateFileBytes(this.file);
        this.data = JSON.parse(bytes.toString("utf8"));
        this.validate();
        this.requireConfiguredMode();
        this.diskDigest = digest(bytes);
      } else {
        if (existsSync(this.marker) || existed)
          throw new Error(
            "Project registry is missing; restore the existing registry before starting",
          );
        this.data = {
          version: this.io.multiAccountOrigin ? 3 : 1,
          installationId: randomUUID(),
          owners: [],
          projects: [],
          ...(this.io.multiAccountOrigin
            ? {
                multiAccount: {
                  accountOrigin: this.io.multiAccountOrigin,
                  managementEpoch: randomUUID(),
                },
              }
            : {}),
        };
        this.write();
      }
      if (!this.markerEstablished) {
        writeFileSync(this.marker, "1\n", { mode: 0o600, flag: "wx" });
        this.markerEstablished = true;
      }
    } catch (error) {
      this.controllerLock.release();
      throw error;
    }
  }

  /** Release the single-controller lease on shutdown or startup failure. */
  close(): void {
    this.retrySave();
    this.controllerLock.release();
  }

  /** Offline restore only: new Docker namespace, same project credentials for restored data volumes. */
  renewInstallationForRestore(): void {
    if (this.all().some((project) => project.status !== "stopped"))
      throw new Error("Stop all projects before restoring an installation.");
    const next = structuredClone(this.data);
    next.installationId = randomUUID();
    if (next.accountBinding) next.accountBinding.managementEpoch = randomUUID();
    if (next.multiAccount) next.multiAccount.managementEpoch = randomUUID();
    for (const project of next.projects) {
      if (project.generation > 0) project.generation += 1;
      project.updatedAt = Math.max(project.updatedAt, this.now());
      delete project.error;
    }
    this.write(next);
    this.data = next;
  }

  get installationId(): string {
    this.assertStorage();
    return this.data.installationId;
  }

  get accountBinding(): CloudAccountBinding | undefined {
    this.assertStorage();
    return this.data.accountBinding && { ...this.data.accountBinding };
  }

  get multiAccount(): CloudMultiAccountConfiguration | undefined {
    this.assertStorage();
    return this.data.multiAccount && { ...this.data.multiAccount };
  }

  /** Called only after trusted authority verification, never with browser-selected identity. */
  ensureAccountOwner(accountOrigin: string, accountId: string): string {
    this.assertStorage();
    if (
      this.data.version !== 3 ||
      accountOrigin !== this.data.multiAccount?.accountOrigin ||
      typeof accountId !== "string" ||
      !UUID.test(accountId)
    )
      throw new ProjectRegistryError(403, "此账号没有工作台权限。");
    const existing = this.data.owners.find(
      (owner) =>
        "accountId" in owner &&
        owner.accountOrigin === accountOrigin &&
        owner.accountId === accountId,
    );
    if (existing) return existing.id;
    if (this.data.owners.length >= 128)
      throw new ProjectRegistryError(429, "工作台账号数量已达到上限。");
    const next = structuredClone(this.data),
      ownerId = randomUUID();
    next.owners.push({ id: ownerId, accountOrigin, accountId });
    this.write(next);
    this.data = next;
    return ownerId;
  }

  private requireConfiguredMode(): void {
    if (this.data.version === 3) {
      if (this.io.multiAccountOrigin !== this.data.multiAccount?.accountOrigin)
        throw new Error(
          "Multi-account Cloud requires its configured Account origin; automatic mode adoption is refused.",
        );
    } else if (this.io.multiAccountOrigin !== undefined) {
      throw new Error(
        "Multi-account Cloud requires a fresh installation; legacy adoption is refused.",
      );
    }
  }

  /** Offline migration only; the caller must durably preserve source evidence first. */
  bindAccount(binding: CloudAccountBinding): void {
    this.assertStorage();
    if (
      this.data.version !== 1 ||
      this.data.accountBinding !== undefined ||
      !isCloudAccountBinding(binding) ||
      this.data.owners.length !== 1 ||
      this.data.owners[0]!.id !== binding.ownerId ||
      this.data.projects.some((project) => project.status !== "stopped")
    )
      throw new Error("Cloud adoption requires one explicit legacy owner and stopped projects.");
    const next = structuredClone(this.data);
    // The real historical registry rejects version 2. Unknown metadata alone
    // cannot prevent an old controller from continuing its username authority.
    next.version = 2;
    next.accountBinding = { ...binding };
    this.write(next);
    this.data = next;
  }

  private validate(data = this.data): void {
    if (
      !data ||
      ![1, 2, 3].includes(data.version) ||
      !UUID.test(data.installationId) ||
      !Array.isArray(data.owners) ||
      !Array.isArray(data.projects) ||
      data.owners.length > 128 ||
      data.projects.length > 128
    )
      throw new Error("Project registry is corrupt; restore its backup");
    if (
      (data.version !== 3 && data.multiAccount !== undefined) ||
      (data.version === 1 && data.accountBinding !== undefined) ||
      (data.version === 2 &&
        (!isCloudAccountBinding(data.accountBinding) ||
          data.owners.length !== 1 ||
          data.owners[0]?.id !== data.accountBinding.ownerId)) ||
      (data.version === 3 &&
        (data.accountBinding !== undefined ||
          !isCloudMultiAccountConfiguration(data.multiAccount) ||
          typeof data.installationId !== "string" ||
          Object.keys(data).sort().join() !==
            "installationId,multiAccount,owners,projects,version"))
    )
      throw new Error("Cloud account ownership is missing or corrupt; restore its backup.");
    const owners = new Set<string>();
    const names = new Set<string>();
    for (const owner of data.owners) {
      if (data.version === 3) {
        if (
          !owner ||
          typeof owner.id !== "string" ||
          !UUID.test(owner.id) ||
          owners.has(owner.id) ||
          !("accountId" in owner) ||
          Object.keys(owner).sort().join() !== "accountId,accountOrigin,id" ||
          owner.accountOrigin !== data.multiAccount!.accountOrigin ||
          typeof owner.accountId !== "string" ||
          !UUID.test(owner.accountId) ||
          names.has(owner.accountId)
        )
          throw new Error("Project account owner registry is corrupt");
        owners.add(owner.id);
        names.add(owner.accountId);
        continue;
      }
      if (
        !owner ||
        !("username" in owner) ||
        !UUID.test(owner.id) ||
        typeof owner.username !== "string" ||
        !owner.username.trim() ||
        owner.username.length > 64 ||
        owner.username.trim() !== owner.username ||
        /[\x00-\x1f\x7f]/.test(owner.username) ||
        owners.has(owner.id) ||
        names.has(owner.username)
      )
        throw new Error("Project owner registry is corrupt");
      owners.add(owner.id);
      names.add(owner.username);
    }
    const ids = new Set<string>();
    for (const project of data.projects) {
      if (
        data.version === 3 &&
        (!project ||
          typeof project.id !== "string" ||
          typeof project.ownerId !== "string" ||
          typeof project.runtimePassword !== "string" ||
          Object.keys(project).sort().join() !==
            [
              "id",
              "ownerId",
              "generation",
              "runtimeUsername",
              "runtimePassword",
              "name",
              "status",
              "createdAt",
              "updatedAt",
              ...(project.error === undefined ? [] : ["error"]),
            ]
              .sort()
              .join())
      )
        throw new Error("Project account runtime registry is corrupt");
      if (
        !project ||
        !UUID.test(project.id) ||
        ids.has(project.id) ||
        !owners.has(project.ownerId) ||
        typeof project.name !== "string" ||
        !project.name.trim() ||
        project.name.length > 80 ||
        project.name.trim() !== project.name ||
        /[\x00-\x1f\x7f]/.test(project.name) ||
        !STATUSES.has(project.status) ||
        !Number.isSafeInteger(project.generation) ||
        project.generation < 0 ||
        project.runtimeUsername !== "project-runtime" ||
        !TOKEN.test(project.runtimePassword) ||
        !Number.isSafeInteger(project.createdAt) ||
        project.createdAt < 0 ||
        !Number.isSafeInteger(project.updatedAt) ||
        project.updatedAt < project.createdAt ||
        (project.error !== undefined &&
          (typeof project.error !== "string" || project.error.length > 1000))
      )
        throw new Error("Project registry entry is corrupt");
      ids.add(project.id);
    }
  }

  private assertStorage(): void {
    this.controllerLock.assertHeld();
    if (this.markerEstablished && privateFileBytes(this.marker, 16).toString() !== "1\n")
      throw new Error("Project initialization marker changed.");
    if (this.diskDigest !== undefined) {
      if (digest(privateFileBytes(this.file)) !== this.diskDigest)
        throw new Error("Project registry changed while the controller was running.");
    } else if (existsSync(this.file)) throw new Error("Unexpected existing project registry.");
  }

  private write(next = this.data): void {
    this.validate(next);
    this.assertStorage();
    const bytes = Buffer.from(JSON.stringify(next, null, 2) + "\n");
    if (bytes.length > MAX_STORE_BYTES) throw new Error("Project registry is too large.");
    const file = join(this.directory, `.registry-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      writeFileSync(fd, bytes);
      (this.io.fsync ?? fsyncSync)(fd);
      closeSync(fd);
      fd = undefined;
      this.assertStorage();
      (this.io.rename ?? renameSync)(file, this.file);
      this.diskDigest = digest(bytes);
      const directory = openSync(this.directory, constants.O_RDONLY);
      try {
        (this.io.fsync ?? fsyncSync)(directory);
      } finally {
        closeSync(directory);
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(file, { force: true });
    }
    this.unsaved.clear();
    this.saveError = undefined;
  }

  all(): StoredProject[] {
    this.assertStorage();
    return this.known();
  }

  /** Projects from memory, so that a damaged file cannot keep their runtimes from being stopped. */
  known(): StoredProject[] {
    this.controllerLock.assertNotLost();
    return this.data.projects.map((item) => ({ ...item }));
  }

  /** What the user sees, including why the latest status is not saved yet. */
  view(project: StoredProject): ProjectView {
    const view = projectView(project);
    if (!this.saveError || !this.unsaved.has(project.id)) return view;
    return { ...view, error: [view.error, this.saveError].filter(Boolean).join(" ") };
  }

  list(username: string): ProjectView[] {
    this.retrySave();
    this.assertStorage();
    this.requireLegacy();
    const owner = this.data.owners.find((item) => "username" in item && item.username === username);
    return this.data.projects
      .filter((item) => item.ownerId === owner?.id)
      .map((item) => this.view(item));
  }

  get(username: string, id: string): StoredProject {
    this.assertStorage();
    this.requireLegacy();
    const owner = this.data.owners.find((item) => "username" in item && item.username === username);
    const project = this.data.projects.find((item) => item.id === id && item.ownerId === owner?.id);
    if (!project) throw new ProjectRegistryError(404, "找不到这个项目。");
    return { ...project };
  }

  create(username: string, name: unknown): StoredProject {
    this.assertStorage();
    this.requireLegacy();
    return this.createForOwner(username, name);
  }

  listAccount(ownerId: string): ProjectView[] {
    this.retrySave();
    this.requireAccountOwner(ownerId);
    return this.data.projects
      .filter((item) => item.ownerId === ownerId)
      .map((item) => this.view(item));
  }

  getAccount(ownerId: string, id: string): StoredProject {
    this.requireAccountOwner(ownerId);
    const project = this.data.projects.find((item) => item.id === id && item.ownerId === ownerId);
    if (!project) throw new ProjectRegistryError(404, "找不到这个项目。");
    return { ...project };
  }

  createAccount(ownerId: string, name: unknown): StoredProject {
    this.requireAccountOwner(ownerId);
    if (this.data.version === 3) return this.createForAccountOwner(ownerId, name);
    // This username is internal legacy metadata, never the Account display name.
    return this.createForOwner((this.data.owners[0]! as LegacyOwner).username, name);
  }

  private requireLegacy(): void {
    if (this.data.version !== 1)
      throw new ProjectRegistryError(403, "此 Cloud 已采用明确的账号归属，请通过云账号管理。");
  }

  private requireAccountOwner(ownerId: string): void {
    this.assertStorage();
    if (
      (this.data.version === 2 && this.data.accountBinding?.ownerId === ownerId) ||
      (this.data.version === 3 && this.data.owners.some((owner) => owner.id === ownerId))
    )
      return;
    throw new ProjectRegistryError(403, "此账号没有 Cloud 管理权限。");
  }

  private createForOwner(username: string, name: unknown): StoredProject {
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.trim().length > 80 ||
      /[\x00-\x1f\x7f]/.test(name)
    )
      throw new ProjectRegistryError(400, "请输入 1 至 80 个字符的项目名称。");
    if (
      typeof username !== "string" ||
      !username ||
      username.trim() !== username ||
      username.length > 64 ||
      /[\x00-\x1f\x7f]/.test(username)
    )
      throw new ProjectRegistryError(401, "请先登录。");
    if (this.data.projects.length >= 32)
      throw new ProjectRegistryError(429, "项目数量已达到上限（32 个）。");
    const next = structuredClone(this.data);
    let owner = next.owners.find((item) => "username" in item && item.username === username);
    if (!owner) {
      owner = { id: randomUUID(), username };
      next.owners.push(owner);
    }
    const timestamp = this.now();
    const project: StoredProject = {
      id: randomUUID(),
      ownerId: owner.id,
      name: name.trim(),
      status: "stopped",
      generation: 0,
      runtimeUsername: "project-runtime",
      runtimePassword: randomBytes(32).toString("base64url"),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    next.projects.push(project);
    this.write(next);
    this.data = next;
    return { ...project };
  }

  private createForAccountOwner(ownerId: string, name: unknown): StoredProject {
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.trim().length > 80 ||
      /[\x00-\x1f\x7f]/.test(name)
    )
      throw new ProjectRegistryError(400, "请输入 1 至 80 个字符的项目名称。");
    if (this.data.projects.length >= 128)
      throw new ProjectRegistryError(429, "工作台项目数量已达到上限（128 个）。");
    const next = structuredClone(this.data),
      timestamp = this.now(),
      project: StoredProject = {
        id: randomUUID(),
        ownerId,
        name: name.trim(),
        status: "stopped",
        generation: 0,
        runtimeUsername: "project-runtime",
        runtimePassword: randomBytes(32).toString("base64url"),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    next.projects.push(project);
    this.write(next);
    this.data = next;
    return { ...project };
  }

  /** Saved before it takes effect. A generation must be on disk before a runtime may use it. */
  update(
    id: string,
    patch: { status: ProjectStatus; generation?: number; error?: string },
  ): StoredProject {
    this.assertStorage();
    const { data, project } = this.patched(id, patch);
    this.write(data);
    this.data = data;
    return { ...project };
  }

  /**
   * Take over what a runtime is already doing. This is true whether or not it can be written
   * down, so it needs no disk: `save` or the next successful write brings the file up to date.
   */
  observe(id: string, patch: { status: ProjectStatus; error?: string }): StoredProject {
    this.controllerLock.assertNotLost();
    const { data, project } = this.patched(id, patch);
    this.data = data;
    this.unsaved.add(id);
    return { ...project };
  }

  /** Write the observed statuses. A failure is shown with the projects and retried when listing. */
  save(): void {
    try {
      this.write();
    } catch (error) {
      if (!this.saveError)
        console.error("[project-control] project status could not be saved.", {
          reason: (error as NodeJS.ErrnoException).code ?? (error as Error).message,
        });
      this.saveError = isDiskFull(error)
        ? "服务器磁盘已满，状态暂未保存。清理空间后会自动保存。"
        : "状态暂未保存，请检查服务器能否写入数据目录。";
    }
  }

  private retrySave(): void {
    if (this.saveError) this.save();
  }

  private patched(
    id: string,
    patch: { status: ProjectStatus; generation?: number; error?: string },
  ): { data: RegistryData; project: StoredProject } {
    const index = this.data.projects.findIndex((item) => item.id === id);
    if (index === -1) throw new ProjectRegistryError(404, "找不到这个项目。");
    const previous = this.data.projects[index]!;
    const next: StoredProject = {
      ...previous,
      status: patch.status,
      updatedAt: Math.max(previous.updatedAt, this.now()),
      ...(patch.generation !== undefined ? { generation: patch.generation } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
    };
    if (patch.error === undefined) delete next.error;
    if (next.generation < previous.generation || !Number.isSafeInteger(next.generation))
      throw new Error("Project generation cannot move backwards");
    const data = structuredClone(this.data);
    data.projects[index] = next;
    return { data, project: next };
  }
}

export function projectView(project: StoredProject): ProjectView {
  const error = project.error?.split(project.runtimePassword).join("[redacted]");
  return {
    id: project.id,
    name: project.name,
    status: project.status,
    generation: project.generation,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    ...(error ? { error } : {}),
  };
}

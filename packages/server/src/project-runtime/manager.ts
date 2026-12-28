import type { ProjectControlSession } from "./control-authority.js";
import { LoginsUnreadableError } from "./control-error.js";
import {
  ProjectRegistry,
  ProjectRegistryError,
  type ProjectStatus,
  type ProjectView,
  type StoredProject,
} from "./registry.js";
import type {
  ProjectRuntimeConnection,
  ProjectRuntimeProvider,
  ProjectRuntimeStatus,
} from "./types.js";

export interface ProjectManagerOptions {
  registry: ProjectRegistry;
  provider: ProjectRuntimeProvider;
  publicOrigin(): string;
  isSessionActive(session: ProjectControlSession): boolean;
  revokeProject(id: string): Promise<void>;
  /** Called once the provider has confirmed that this generation no longer runs. */
  runtimeStopped?(id: string, generation: number): void;
  revalidateSession?(session: ProjectControlSession): Promise<void>;
  maxRunning?: number;
  maxRunningPerOwner?: number;
  maxProjectsPerOwner?: number;
  /** Clock seam for Docker observations; authorization is never cached. */
  now?: () => number;
}

const UNCONFIRMED_STOP = "项目尚未确认停止，请检查 Docker 后重试。";
const START_FAILED = "项目未能启动。请检查 Docker 和项目镜像后重试。";
const RUNTIME_OFFLINE = "运行环境已离线，请重新启动项目。";

/** Lifecycle and ownership live outside the project; all actual work runs inside it. */
export class ProjectManager {
  private readonly starts = new Map<string, Promise<ProjectView>>();
  private readonly stops = new Map<string, Promise<ProjectView>>();
  private readonly targets = new Map<string, ProjectRuntimeConnection>();
  private readonly stopRevisions = new Map<string, number>();
  private readonly statusChecks = new Map<
    string,
    {
      generation: number;
      url: string;
      expiresAt: number;
      promise: Promise<ProjectRuntimeStatus>;
    }
  >();
  private closed = false;
  private closing: Promise<void> | undefined;

  constructor(private readonly options: ProjectManagerOptions) {
    if (
      !Number.isSafeInteger(options.maxRunning ?? 4) ||
      (options.maxRunning ?? 4) < 1 ||
      (options.maxRunning ?? 4) > 32
    )
      throw new Error("Project running limit must be between 1 and 32.");
    for (const [name, value, maximum] of [
      ["running per owner", options.maxRunningPerOwner ?? 2, 32],
      ["projects per owner", options.maxProjectsPerOwner ?? 16, 128],
    ] as const)
      if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
        throw new Error(`Project ${name} limit must be between 1 and ${maximum}.`);
  }

  private authorize(session: ProjectControlSession): void {
    if (this.closed) throw new ProjectRegistryError(503, "项目服务正在关闭。");
    if (!this.options.isSessionActive(session))
      throw new ProjectRegistryError(401, "登录已过期，请重新登录。");
  }

  private ownedProject(session: ProjectControlSession, id: string): StoredProject {
    return "kind" in session
      ? this.options.registry.getAccount(session.ownerId, id)
      : this.options.registry.get(session.username, id);
  }

  private async authorizeContinuous(session: ProjectControlSession): Promise<void> {
    this.authorize(session);
    await this.options.revalidateSession?.(session);
    this.authorize(session);
  }

  async reconcile(): Promise<void> {
    this.statusChecks.clear();
    // Never adopt a previous controller's approvals or device credentials after a crash.
    for (const project of this.options.registry.all()) {
      if (project.generation === 0) continue;
      try {
        await this.options.provider.stop(project);
        this.settle(project.id, { status: "stopped" });
      } catch {
        this.settle(project.id, {
          status: "error",
          error: "无法确认旧运行环境已停止。请检查 Docker 后重试停止项目。",
        });
      }
    }
  }

  list(session: ProjectControlSession): ProjectView[] {
    this.authorize(session);
    return "kind" in session
      ? this.options.registry.listAccount(session.ownerId)
      : this.options.registry.list(session.username);
  }

  get(session: ProjectControlSession, id: string): ProjectView {
    this.authorize(session);
    return this.options.registry.view(this.ownedProject(session, id));
  }

  create(session: ProjectControlSession, name: unknown): ProjectView {
    this.authorize(session);
    if (
      this.options.registry.multiAccount &&
      "kind" in session &&
      this.options.registry.listAccount(session.ownerId).length >=
        (this.options.maxProjectsPerOwner ?? 16)
    )
      throw new ProjectRegistryError(
        429,
        `每个账号最多创建 ${this.options.maxProjectsPerOwner ?? 16} 个项目。`,
      );
    return this.options.registry.view(
      "kind" in session
        ? this.options.registry.createAccount(session.ownerId, name)
        : this.options.registry.create(session.username, name),
    );
  }

  async start(session: ProjectControlSession, id: string): Promise<ProjectView> {
    this.authorize(session);
    this.ownedProject(session, id);
    const revision = this.stopRevisions.get(id) ?? 0;
    const authorizeStart = () => {
      this.authorize(session);
      if ((this.stopRevisions.get(id) ?? 0) !== revision)
        throw new ProjectRegistryError(409, "项目启动已取消。");
    };
    for (;;) {
      if (this.options.revalidateSession) await this.authorizeContinuous(session);
      authorizeStart();
      // In "error" the last runtime may still be running with logins that could not be ended.
      // Only its confirmed stop ends them, so a new generation always waits for that. Another
      // stop may begin during each wait, and would later record this start as stopped.
      const stopping =
        this.stops.get(id) ??
        (this.ownedProject(session, id).status === "error" ? this.beginStop(id) : undefined);
      if (!stopping) break;
      if ((await stopping).status !== "stopped")
        throw new ProjectRegistryError(503, UNCONFIRMED_STOP);
    }
    const existing = this.starts.get(id);
    if (existing) {
      const result = await existing;
      if (this.options.revalidateSession) await this.authorizeContinuous(session);
      authorizeStart();
      return result;
    }
    const project = this.ownedProject(session, id);
    if (project.status === "running") {
      await this.resolveTarget(session, id);
      return this.get(session, id);
    }
    const count = this.options.registry
      .all()
      .filter(
        (item) =>
          item.id !== id &&
          ["running", "starting", "stopping", "error"].includes(item.status) &&
          item.generation > 0,
      ).length;
    if (count >= (this.options.maxRunning ?? 4))
      throw new ProjectRegistryError(
        429,
        `最多同时运行 ${this.options.maxRunning ?? 4} 个项目，请先停止其他项目。`,
      );
    if (this.options.registry.multiAccount) {
      const ownerCount = this.options.registry
        .all()
        .filter(
          (item) =>
            item.ownerId === project.ownerId &&
            item.id !== id &&
            ["running", "starting", "stopping", "error"].includes(item.status) &&
            item.generation > 0,
        ).length;
      if (ownerCount >= (this.options.maxRunningPerOwner ?? 2))
        throw new ProjectRegistryError(
          429,
          `每个账号最多同时运行 ${this.options.maxRunningPerOwner ?? 2} 个项目。`,
        );
    }
    this.statusChecks.delete(id);
    const record = this.options.registry.update(id, {
      status: "starting",
      generation: project.generation + 1,
    });
    const operation = (async () => {
      try {
        await this.options.revokeProject(id).catch(() => {});
        if (this.options.revalidateSession) await this.authorizeContinuous(session);
        authorizeStart();
        if (this.ownedProject(session, id).status !== "starting")
          throw new ProjectRegistryError(409, "项目启动已取消。");
        const target = await this.options.provider.ensure(record, {
          publicOrigin: this.options.publicOrigin(),
        });
        if (this.options.revalidateSession) await this.authorizeContinuous(session);
        authorizeStart();
        const current = this.ownedProject(session, id);
        if (current.status !== "starting" || current.generation !== record.generation)
          throw new ProjectRegistryError(409, "项目启动已取消。");
        if (target.generation !== record.generation) throw new Error("Runtime generation mismatch");
        this.targets.set(id, target);
        return this.settle(id, { status: "running" });
      } catch (error) {
        this.statusChecks.delete(id);
        this.targets.delete(id);
        let stopped = true;
        try {
          await this.options.provider.stop(record);
        } catch {
          stopped = false;
        }
        const current = this.options.registry.known().find((item) => item.id === id);
        if (current?.generation === record.generation && current.status === "starting") {
          this.settle(id, {
            status: stopped ? "stopped" : "error",
            error: error instanceof LoginsUnreadableError ? error.message : START_FAILED,
          });
        }
        if (error instanceof ProjectRegistryError) throw error;
        throw new ProjectRegistryError(503, START_FAILED);
      } finally {
        this.starts.delete(id);
      }
    })();
    this.starts.set(id, operation);
    return operation;
  }

  async stop(session: ProjectControlSession, id: string): Promise<ProjectView> {
    this.authorize(session);
    this.ownedProject(session, id);
    this.stopRevisions.set(id, (this.stopRevisions.get(id) ?? 0) + 1);
    if (this.options.revalidateSession) await this.authorizeContinuous(session);
    const result = await this.beginStop(id);
    if (this.options.revalidateSession) await this.authorizeContinuous(session);
    this.authorize(session);
    return result;
  }

  private beginStop(id: string): Promise<ProjectView> {
    const existing = this.stops.get(id);
    if (existing) return existing;
    const operation = this.stopProject(id);
    this.stops.set(id, operation);
    void operation
      .finally(() => {
        if (this.stops.get(id) === operation) this.stops.delete(id);
      })
      .catch(() => {});
    return operation;
  }

  private async stopProject(id: string): Promise<ProjectView> {
    this.statusChecks.delete(id);
    const record = this.options.registry.observe(id, { status: "stopping" });
    this.targets.delete(id);
    // The proxy closes streams before trying the inner logout request. A failed
    // network logout must never prevent termination of the actual task runtime.
    await this.options.revokeProject(id).catch(() => {});
    try {
      await this.options.provider.stop(record);
      this.options.runtimeStopped?.(id, record.generation);
      await this.starts.get(id)?.catch(() => {});
      return this.settle(id, { status: "stopped" });
    } catch {
      return this.settle(id, { status: "error", error: UNCONFIRMED_STOP });
    }
  }

  /** The runtime decides its status. A disk that cannot record it must not undo or block it. */
  private settle(id: string, patch: { status: ProjectStatus; error?: string }): ProjectView {
    const { registry } = this.options;
    const project = registry.observe(id, patch);
    registry.save();
    return registry.view(project);
  }

  async resolveTarget(
    session: ProjectControlSession,
    id: string,
  ): Promise<ProjectRuntimeConnection> {
    if (this.options.revalidateSession) await this.authorizeContinuous(session);
    this.authorize(session);
    const record = this.ownedProject(session, id);
    const target = this.targets.get(id);
    if (record.status !== "running" || !target || target.generation !== record.generation)
      throw new ProjectRegistryError(409, "项目尚未运行，请先启动项目。");
    // The provider checks labels and the loopback binding, not just a remembered port.
    const state = await this.observeRuntime(record, target);
    if (this.options.revalidateSession) await this.authorizeContinuous(session);
    this.authorize(session);
    const current = this.ownedProject(session, id);
    if (current.status !== "running" || current.generation !== target.generation)
      throw new ProjectRegistryError(409, "项目已停止或重新启动，请重新进入。");
    if (state.state !== "running" || state.url !== target.url) {
      this.statusChecks.delete(id);
      this.targets.delete(id);
      this.settle(id, { status: "error", error: RUNTIME_OFFLINE });
      throw new ProjectRegistryError(503, RUNTIME_OFFLINE);
    }
    return { ...target };
  }

  private observeRuntime(
    record: StoredProject,
    target: ProjectRuntimeConnection,
  ): Promise<ProjectRuntimeStatus> {
    const now = this.options.now ?? Date.now;
    const cached = this.statusChecks.get(record.id);
    if (
      cached &&
      cached.generation === record.generation &&
      cached.url === target.url &&
      cached.expiresAt > now()
    )
      return cached.promise;
    const entry = {
      generation: record.generation,
      url: target.url,
      // Pending checks share their provider deadline; completed checks live 2s.
      expiresAt: Infinity,
      promise: Promise.resolve<ProjectRuntimeStatus>({ state: "missing" }),
    };
    entry.promise = this.options.provider.status(record).then(
      (state) => {
        if (this.statusChecks.get(record.id) === entry) entry.expiresAt = now() + 2000;
        return state;
      },
      (error) => {
        if (this.statusChecks.get(record.id) === entry) this.statusChecks.delete(record.id);
        throw error;
      },
    );
    this.statusChecks.set(record.id, entry);
    return entry.promise;
  }

  /** Stop the affected runtime without relying on its already-revoked outer session. */
  async stopAfterRevocationFailure(id: string): Promise<void> {
    const result = await this.beginStop(id);
    if (result.status !== "stopped")
      throw new ProjectRegistryError(503, "项目尚未确认停止，请检查 Docker。");
  }

  /** Stop every runtime; rejects unless all of them are confirmed to have stopped. */
  async stopAll(): Promise<void> {
    const results = await Promise.allSettled(
      this.options.registry
        .known()
        .filter((project) => project.generation > 0 && project.status !== "stopped")
        .map((project) => this.beginStop(project.id)),
    );
    if (results.some((result) => result.status === "rejected" || result.value.status !== "stopped"))
      throw new ProjectRegistryError(503, "部分项目尚未确认停止，请检查 Docker。");
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.statusChecks.clear();
    return (this.closing = (async () => {
      try {
        await this.stopAll();
      } finally {
        await this.options.provider.close();
      }
    })());
  }
}

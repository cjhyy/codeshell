import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  codeShellHome,
  SessionManager,
  type MigrateSessionMainRootResult,
  type SessionWorkspace,
} from "@cjhyy/code-shell-core";
import {
  canonicalKey,
  createWorkspaceContext,
  mutateJsonFile,
  type WorkspaceContext,
} from "@cjhyy/code-shell-core/internal";
import { resolveProjectRoot } from "@cjhyy/code-shell-capability-coding/git";
import { reportStateTrouble } from "@cjhyy/code-shell-pet/host";
import { dlog } from "./desktop-logger.js";
import {
  getSessionCwdIndex,
  type SessionCwdIndex,
  type SessionCwdIndexEntry,
} from "./session-cwd-index.js";
import {
  backfillProjectRootIdentity,
  captureProjectRootIdentity,
  requireMountedProjectRoot,
  storedProjectRootIdentityKey,
  storedProjectRootPathKey,
  validateMountedProjectRoot,
  type MountedProjectRootValidation,
} from "./mounted-project-root.js";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PROJECTS = 5_000;
const MAX_ROOTS_PER_PROJECT = 256;
const MAX_PATH_LENGTH = 32_768;
const MAX_NAME_LENGTH = 1_024;

export type ProjectId = string;
export type ProjectRootId = string;

export interface LocalProjectRoot {
  id: ProjectRootId;
  path: string;
  /** Registration-time realpath identity. Optional only while old V2 data is quarantined. */
  canonicalIdentity?: string;
  name: string;
  addedAt: number;
}

export interface LocalProject {
  id: ProjectId;
  name: string;
  displayName?: string;
  roots: LocalProjectRoot[];
  primaryRootId: ProjectRootId;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number;
  deletedAt?: number;
  revision: number;
}

export interface LocalProjectRegistryV2 {
  version: 2;
  projects: LocalProject[];
  /**
   * Rows that cannot be used: this build does not understand them, or an id or a folder of theirs
   * is claimed twice. Nobody sees them, and every write keeps them. A row among `projects` wins
   * over these, and one of these returns as soon as nothing is wrong with it.
   */
  quarantined: unknown[];
}

export type ProjectResolveSource = "disk-rebuild" | "automation-import" | "live";

export type ProjectCwdResolution =
  | { projectId: ProjectId; rootId: ProjectRootId; created: boolean }
  | { noRepo: true }
  | null;

interface RecentProjectRecord {
  path: string;
  name: string;
  lastOpenedAt: number;
  pinned?: boolean;
  deletedAt?: number;
}

interface ProjectStoreOptions {
  file?: string;
  recentsFile?: string;
  migrationMarkerFile?: string;
  sessionIndex?: SessionCwdIndex;
  sessionManager?: SessionManager;
  noRepoPath?: string;
  randomUUID?: () => string;
  now?: () => number;
  resolveProjectRoot?: (cwd: string) => string;
}

export interface AddedProjectRoot {
  project: LocalProject;
  folded?: { picked: string; root: string };
}

export interface ProjectRunResolution {
  project: LocalProject;
  mainRoot: LocalProjectRoot;
  cwd: string;
  workspaceContext: WorkspaceContext;
}

export interface MigratedSessionMainRoot {
  sessionId: string;
  projectId: ProjectId;
  previousMainRootId: ProjectRootId;
  targetRootId: ProjectRootId;
  mainRoot: string;
  workspace: SessionWorkspace;
}

export interface ProjectMigrationTarget {
  sessionId: string;
  projectId: ProjectId;
  mainRootId: ProjectRootId;
  mainRoot: string;
  workspaceContext: WorkspaceContext;
}

export interface MigrateSessionMainRootOptions {
  beforeOwnerRequest?: (target: ProjectMigrationTarget) => void;
  beforeOfflineCommit?: () => void;
  /** Prove resident ownership or fence a not-resident durable fallback. */
  owner?: {
    migrate: (input: ProjectMigrationTarget) => Promise<MigrateSessionMainRootResult>;
    complete: (input: { sessionId: string; ownershipToken: string }) => Promise<void>;
  };
}

export class ProjectStore {
  private readonly file: string;
  private readonly recentsFile: string;
  private readonly migrationMarkerFile: string;
  private readonly sessionIndex: SessionCwdIndex;
  private readonly sessionManager: SessionManager;
  private readonly noRepoPath: string;
  private readonly makeId: () => string;
  private readonly now: () => number;
  private readonly foldProjectRoot: (cwd: string) => string;
  private initialized = false;
  private readonly migratingRoots = new Map<string, number>();
  private readonly listeners = new Set<(projects: LocalProject[]) => void>();

  constructor(options: ProjectStoreOptions = {}) {
    const desktopDir = join(codeShellHome(), "desktop");
    this.file = options.file ?? join(desktopDir, "projects.json");
    this.recentsFile = options.recentsFile ?? join(desktopDir, "recents.json");
    this.migrationMarkerFile =
      options.migrationMarkerFile ?? join(desktopDir, "projects-v2-migration.json");
    this.sessionIndex = options.sessionIndex ?? getSessionCwdIndex();
    this.sessionManager = options.sessionManager ?? new SessionManager();
    this.noRepoPath = options.noRepoPath ?? join(codeShellHome(), "no-repo");
    this.makeId = options.randomUUID ?? randomUUID;
    this.now = options.now ?? Date.now;
    this.foldProjectRoot = options.resolveProjectRoot ?? resolveProjectRoot;
  }

  async list(options: { includeDeleted?: boolean } = {}): Promise<LocalProject[]> {
    this.ensureInitialized();
    const projects = readRegistryFile(this.file).projects;
    return cloneProjects(
      options.includeDeleted
        ? projects
        : projects.filter((project) => project.deletedAt === undefined),
    );
  }

  onChanged(listener: (projects: LocalProject[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sessionMainRoots(projectId: string): Promise<Record<string, string[]>> {
    const project = (await this.list()).find((candidate) => candidate.id === projectId);
    if (!project) throw new Error("project not found");
    await this.sessionIndex.ensureLoaded();
    const result: Record<string, string[]> = {};
    for (const entry of this.sessionIndex.confirmedEntries()) {
      if (this.sessionManager.readSessionArchivedAt(entry.sessionId) !== undefined) continue;
      let rootId: string | undefined;
      if (entry.projectId === projectId && entry.mainRootId) {
        rootId = entry.mainRootId;
      } else if (!entry.projectId) {
        const cwdKey = canonicalKey(entry.cwd);
        rootId = project.roots.find((root) => storedProjectRootIdentityKey(root) === cwdKey)?.id;
      }
      if (rootId) (result[rootId] ??= []).push(entry.sessionId);
    }
    return result;
  }

  /** Register a path selected by Main's native picker, including explicit tombstone restoration. */
  async createFromPath(pickedPath: string, commit?: () => void): Promise<LocalProject> {
    const registered = await this.registerFromPath(pickedPath, true, commit);
    if (!registered) throw new Error("picker-authorized project registration failed");
    return registered.project;
  }

  private async registerFromPath(
    pickedPath: string,
    restoreTombstone: boolean,
    commit?: () => void,
  ): Promise<{ project: LocalProject; created: boolean } | null> {
    const root = this.resolvePickedRoot(pickedPath);
    let changed = false;
    let createdNew = false;
    const project = this.mutate((registry) => {
      const existing = findRoot(registry.projects, root.path);
      if (existing) {
        if (existing.project.deletedAt !== undefined) {
          if (!restoreTombstone) return null;
          const timestamp = this.now();
          delete existing.project.deletedAt;
          existing.project.updatedAt = timestamp;
          existing.project.lastOpenedAt = timestamp;
          existing.project.revision += 1;
          changed = true;
        }
        return existing.project;
      }
      if (registry.projects.length >= MAX_PROJECTS) throw new Error("project registry is full");
      const timestamp = this.now();
      const rootId = this.makeId();
      const newProject: LocalProject = {
        id: this.makeId(),
        name: root.name,
        roots: [
          {
            id: rootId,
            path: root.path,
            canonicalIdentity: root.canonicalIdentity,
            name: root.name,
            addedAt: timestamp,
          },
        ],
        primaryRootId: rootId,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastOpenedAt: timestamp,
        revision: 1,
      };
      registry.projects.push(newProject);
      changed = true;
      createdNew = true;
      return newProject;
    }, commit);
    if (changed) await this.didChange();
    return project ? { project: cloneProject(project), created: createdNew } : null;
  }

  async addRoot(
    projectId: string,
    pickedPath: string,
    commit?: () => void,
  ): Promise<AddedProjectRoot> {
    const root = this.resolvePickedRoot(pickedPath);
    const picked = resolve(pickedPath);
    const project = this.mutate((registry) => {
      const target = requireLiveProject(registry, projectId);
      if (target.roots.length >= MAX_ROOTS_PER_PROJECT)
        throw new Error("project has too many roots");

      const sameProject = target.roots.find((candidate) => mountKeys(candidate).includes(root.key));
      if (sameProject)
        throw new Error(`folder is already mounted in this project: ${sameProject.path}`);
      if (
        target.roots.some((candidate) =>
          mountKeys(candidate).some((key) => identityKeysOverlap(key, root.key)),
        )
      ) {
        throw new Error("project roots must not overlap");
      }
      const duplicate = findRoot(
        registry.projects.filter((candidate) => candidate.id !== projectId),
        root.path,
      );
      if (duplicate) throw new Error("folder already belongs to another project");

      const timestamp = this.now();
      target.roots.push({
        id: this.makeId(),
        path: root.path,
        canonicalIdentity: root.canonicalIdentity,
        name: root.name,
        addedAt: timestamp,
      });
      touchProject(target, timestamp);
      return target;
    }, commit);
    await this.didChange();
    return {
      project: cloneProject(project),
      ...(canonicalKey(picked) !== root.key ? { folded: { picked, root: root.path } } : {}),
    };
  }

  async removeRoot(
    projectId: string,
    rootId: string,
    commit?: () => void,
    observedSessions?: { path: string; ids: string[] },
  ): Promise<LocalProject> {
    await this.sessionIndex.ensureLoaded();
    const current = await this.requireLive(projectId);
    const removedRoot = current.roots.find((root) => root.id === rootId);
    if (!removedRoot) throw new Error("project root not found");
    const removedKey = canonicalKey(removedRoot.path);
    if (observedSessions && canonicalKey(observedSessions.path) !== removedKey)
      throw new Error("project root changed during removal");
    const candidates = this.sessionIndex.confirmedIdsForProjectRoot(
      projectId,
      rootId,
      removedRoot.path,
    );
    const affected = [...new Set([...candidates, ...(observedSessions?.ids ?? [])])].filter(
      (id) => {
        const state = this.sessionManager.readSessionState(id);
        if (typeof state?.archivedAt === "number") return false;
        // A confirmed process-local Session can have no durable state in the Host.
        return (
          !state ||
          (state.project
            ? state.project.projectId === projectId && state.project.mainRootId === rootId
            : canonicalKey(state.cwd) === removedKey)
        );
      },
    );
    if (affected.length > 0) {
      throw new Error(`folder is the main root for sessions: ${affected.join(", ")}`);
    }
    const project = this.mutate((registry) => {
      const target = requireLiveProject(registry, projectId);
      if (this.migratingRoots.has(`${projectId}\0${rootId}`)) {
        throw new Error("folder is the target of an in-progress Session migration");
      }
      if (target.roots.length === 1) throw new Error("a project must retain at least one root");
      if (target.primaryRootId === rootId) throw new Error("cannot remove the primary root");
      const index = target.roots.findIndex((root) => root.id === rootId);
      if (index < 0) throw new Error("project root not found");
      target.roots.splice(index, 1);
      touchProject(target, this.now());
      return target;
    }, commit);
    await this.didChange();
    return cloneProject(project);
  }

  /**
   * Main-authoritative Session root migration. The renderer supplies only the
   * opaque Session and target-root ids; project identity and paths are resolved
   * from durable Session state plus this registry.
   */
  async migrateSessionMainRoot(
    sessionId: string,
    targetRootId: string,
    options: MigrateSessionMainRootOptions = {},
  ): Promise<MigratedSessionMainRoot> {
    await this.sessionIndex.ensureLoaded();
    const state = this.sessionManager.readSessionState(sessionId);
    if (!state) throw new Error(`unknown or corrupt Session: ${sessionId}`);
    const binding = state.project;
    if (!binding?.projectId || !binding.mainRootId) {
      throw new Error("Session is not bound to a project root");
    }
    // Validate and reserve in one synchronous segment so a queued root removal
    // cannot invalidate a snapshot returned across an await.
    this.ensureInitialized();
    const project = requireLiveProject(readRegistryFile(this.file), binding.projectId);
    const target = project.roots.find((root) => root.id === targetRootId);
    if (!target) throw new Error("migration target root not found in the same project");
    requireMountedProjectRoot(target);

    const reservation = `${project.id}\0${target.id}`;
    this.migratingRoots.set(reservation, (this.migratingRoots.get(reservation) ?? 0) + 1);
    try {
      let from = state.workspace ?? ({ root: state.cwd, kind: "main" } as const);
      const workspace: SessionWorkspace = { root: target.path, kind: "main" };
      const commit = {
        sessionId,
        projectId: project.id,
        mainRootId: target.id,
        mainRoot: target.path,
        // A repair moves the Session off a folder that may be missing; that
        // folder must not have to exist for the repair to proceed.
        workspaceContext: workspaceContextFor(project, target, target.path, {
          omitMissingSecondaries: true,
        }),
      };

      if (options.owner) {
        options.beforeOwnerRequest?.(commit);
        let ownership: MigrateSessionMainRootResult;
        try {
          ownership = await options.owner.migrate(commit);
        } catch (error) {
          // A worker response can be lost after its atomic rename. Re-read the
          // commit point: a fully matching state is success and can safely finish
          // the recoverable index/handoff projections; anything else is failure.
          if (
            !sessionRootMigrationMatches(this.sessionManager.readSessionState(sessionId), commit)
          ) {
            throw error;
          }
          ownership = { status: "migrated", workspace };
        }

        if (ownership.status === "failed") {
          throw new Error(ownership.error || "live Session owner failed the root migration");
        }
        if (ownership.status === "migrated") {
          if (
            !sessionRootMigrationMatches(this.sessionManager.readSessionState(sessionId), commit)
          ) {
            throw new Error("live Session owner did not commit the root migration");
          }
        } else {
          if (!ownership.ownershipToken) {
            throw new Error("worker returned an invalid non-resident migration claim");
          }
          try {
            // `not-resident` is an authorization, not an assumption. Re-read all
            // durable authority and root availability after acquiring the worker
            // fence, then commit only the exact revision that was validated.
            const durable = this.sessionManager.readSessionState(sessionId);
            if (!durable) throw new Error(`unknown or corrupt Session: ${sessionId}`);
            if (
              durable.project?.projectId !== binding.projectId ||
              durable.project.mainRootId !== binding.mainRootId
            ) {
              throw new Error("Session root authority changed during migration");
            }
            const durableProject = await this.requireLive(binding.projectId);
            const durableTarget = durableProject.roots.find((root) => root.id === targetRootId);
            if (
              !durableTarget ||
              canonicalKey(durableTarget.path) !== canonicalKey(commit.mainRoot)
            ) {
              throw new Error("migration target root changed during migration");
            }
            requireMountedProjectRoot(durableTarget);
            from = durable.workspace ?? ({ root: durable.cwd, kind: "main" } as const);
            this.sessionManager.migrateSessionMainRootIfRevision(
              sessionId,
              { projectId: durableProject.id, mainRootId: durableTarget.id },
              durableTarget.path,
              durable.stateRevision,
              options.beforeOfflineCommit,
            );
          } finally {
            try {
              await options.owner.complete({
                sessionId,
                ownershipToken: ownership.ownershipToken,
              });
            } catch (error) {
              // state.json remains the commit point. A lost release response must
              // not skip deterministic index/handoff repair. The matching Main
              // fence is released in AgentBridge's finally path; a worker-only
              // fence dies with that worker process.
              dlog("main", "project_store.session_root_migration_claim_release_failed", {
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          if (
            !sessionRootMigrationMatches(this.sessionManager.readSessionState(sessionId), commit)
          ) {
            throw new Error("durable Session migration did not reach the requested root");
          }
        }
      } else {
        this.sessionManager.migrateSessionMainRoot(
          sessionId,
          { projectId: project.id, mainRootId: target.id },
          target.path,
        );
      }

      // state.json is the commit point. These projections are deterministic and
      // replayable: a process restart rebuilds the index from that same state.
      this.sessionIndex.upsert(sessionId, {
        cwd: target.path,
        workspaceRoot: target.path,
        projectId: project.id,
        mainRootId: target.id,
      });
      this.sessionManager.recordWorkspaceHandoff(sessionId, from, workspace);
      return {
        sessionId,
        projectId: project.id,
        previousMainRootId: binding.mainRootId,
        targetRootId: target.id,
        mainRoot: target.path,
        workspace,
      };
    } finally {
      const remaining = this.migratingRoots.get(reservation)! - 1;
      if (remaining) this.migratingRoots.set(reservation, remaining);
      else this.migratingRoots.delete(reservation);
    }
  }

  async setPrimary(projectId: string, rootId: string, commit?: () => void): Promise<LocalProject> {
    const project = this.mutate((registry) => {
      const target = requireLiveProject(registry, projectId);
      const primary = target.roots.find((root) => root.id === rootId);
      if (!primary) throw new Error("project root not found");
      requireMountedProjectRoot(primary);
      if (target.primaryRootId !== rootId) {
        target.primaryRootId = rootId;
        touchProject(target, this.now());
      }
      return target;
    }, commit);
    await this.didChange();
    return cloneProject(project);
  }

  async rename(projectId: string, name: string, commit?: () => void): Promise<LocalProject> {
    const normalized = checkedName(name);
    const project = this.mutate((registry) => {
      const target = requireLiveProject(registry, projectId);
      if (target.name !== normalized) {
        target.name = normalized;
        target.displayName = normalized;
        touchProject(target, this.now());
      }
      return target;
    }, commit);
    await this.didChange();
    return cloneProject(project);
  }

  async setPinned(projectId: string, pinned: boolean, commit?: () => void): Promise<LocalProject> {
    if (typeof pinned !== "boolean") throw new Error("invalid pinned state");
    const project = this.mutate((registry) => {
      const target = requireLiveProject(registry, projectId);
      target.pinned = pinned || undefined;
      touchProject(target, this.now());
      return target;
    }, commit);
    await this.didChange();
    return cloneProject(project);
  }

  async remove(projectId: string, commit?: () => void): Promise<void> {
    if ([...this.migratingRoots.keys()].some((key) => key.startsWith(`${projectId}\0`))) {
      throw new Error("project has an in-progress Session migration");
    }
    this.mutate((registry) => {
      const target = requireLiveProject(registry, projectId);
      const timestamp = this.now();
      target.deletedAt = timestamp;
      touchProject(target, timestamp);
      return target;
    }, commit);
    await this.didChange();
  }

  async resolveProjectForCwd(
    cwd: string,
    source: ProjectResolveSource = "live",
  ): Promise<ProjectCwdResolution> {
    const [resolved] = await this.resolveProjectForCwdBatch([cwd], source);
    return resolved ?? null;
  }

  async resolveProjectForCwdBatch(
    cwds: readonly string[],
    _source: ProjectResolveSource = "live",
    restoreHistorical = (cwd: string) => this.restoreHistoricalCwd(cwd),
  ): Promise<ProjectCwdResolution[]> {
    this.ensureInitialized();
    const registry = readRegistryFile(this.file);
    const noRepoKey = canonicalKey(this.noRepoPath);
    const normalized = cwds.map((cwd) => checkedComparablePath(cwd));
    const results: ProjectCwdResolution[] = [];

    for (const candidate of normalized) {
      const found = findRoot(registry.projects, candidate.path);
      if (found) {
        results.push(
          found.project.deletedAt === undefined &&
            validateMountedProjectRoot(found.root).status === "ok"
            ? { projectId: found.project.id, rootId: found.root.id, created: false }
            : null,
        );
      } else if (candidate.key === noRepoKey) {
        results.push({ noRepo: true });
      } else {
        results.push(await restoreHistorical(candidate.path));
      }
    }
    return results;
  }

  /** Restore an unregistered legacy project only with a persisted Session witness. */
  async restoreHistoricalCwd(
    cwd: string,
    commit?: () => void,
    indexedIds?: readonly string[],
  ): Promise<ProjectCwdResolution> {
    const candidate = checkedComparablePath(cwd);
    const registeredRoot = this.validateRegisteredRootPathSync(candidate.path);
    if (registeredRoot && registeredRoot.status !== "ok") return null;
    const witness = await this.sessionIndex.findPersistedCwdWitness(candidate.path, indexedIds);
    if (!witness) return null;
    const registered = await this.registerFromPath(candidate.path, false, () => {
      const latest = this.sessionIndex.refreshSync(witness);
      if (!latest || canonicalKey(latest.cwd) !== candidate.key) {
        throw new Error("Persisted Session workspace changed during project recovery");
      }
      commit?.();
    });
    return registered
      ? {
          projectId: registered.project.id,
          rootId: registered.project.primaryRootId,
          created: registered.created,
        }
      : null;
  }

  isLegacyMigrationComplete(): boolean {
    return existsSync(this.migrationMarkerFile);
  }

  /** Register a legacy path only when the same migration call's native picker proves it. */
  async authorizeLegacyMigration(
    expectedPath: string,
    pickedPath: string,
  ): Promise<LocalProject | null> {
    if (this.isLegacyMigrationComplete()) {
      throw new Error("legacy project migration is complete");
    }
    const expected = this.resolvePickedRoot(expectedPath);
    const picked = this.resolvePickedRoot(pickedPath);
    if (expected.key !== picked.key) return null;
    return this.createFromPath(picked.path);
  }

  async completeLegacyMigration(): Promise<void> {
    if (this.isLegacyMigrationComplete()) {
      throw new Error("legacy project migration is complete");
    }
    mutateJsonFile<{ completed: true }>(this.migrationMarkerFile, {
      parse: (raw) => {
        if (raw === undefined) return { completed: true };
        const parsed = JSON.parse(raw) as { completed?: unknown };
        if (parsed.completed !== true) throw new Error("invalid project migration marker");
        return { completed: true };
      },
      serialize: (value) => `${JSON.stringify(value)}\n`,
      mutation: (value) => ({ value }),
      mode: 0o600,
      maxBytes: 1_024,
    });
  }

  async get(projectId: string): Promise<LocalProject | undefined> {
    return (await this.list({ includeDeleted: true })).find((project) => project.id === projectId);
  }

  async requireLive(projectId: string): Promise<LocalProject> {
    const project = await this.get(projectId);
    if (!project || project.deletedAt !== undefined) throw new Error("project not found");
    return project;
  }

  resolveRunProjectSync(
    projectId: string,
    sessionId: string,
    session: SessionCwdIndexEntry | undefined,
    requestedRootId?: string,
  ): ProjectRunResolution {
    this.ensureInitialized();
    const registry = readRegistryFile(this.file);
    const project = registry.projects.find(
      (candidate) => candidate.id === projectId && candidate.deletedAt === undefined,
    );
    if (!project) {
      if (session?.projectId === projectId) {
        throw new Error("Session root status root_removed: bound project is unavailable");
      }
      throw new Error("project not found");
    }
    if (session && session.sessionId !== sessionId) {
      throw new Error("resolved Session entry does not match the requested session");
    }
    let mainRoot: LocalProjectRoot | undefined;
    let cwd: string;
    if (!session) {
      mainRoot = project.roots.find(
        (root) => root.id === (requestedRootId ?? project.primaryRootId),
      );
      if (!mainRoot) throw new Error("project root not found");
      cwd = mainRoot?.path ?? "";
    } else if (session.projectId || session.mainRootId) {
      if (session.projectId !== projectId || !session.mainRootId) {
        throw new Error("session project binding does not match the requested project");
      }
      mainRoot = project.roots.find((root) => root.id === session.mainRootId);
      cwd = session.workspaceRoot ?? session.cwd;
    } else {
      mainRoot = project.roots.find(
        (root) => canonicalKey(root.path) === canonicalKey(session.cwd),
      );
      cwd = session.workspaceRoot ?? session.cwd;
    }
    if (!mainRoot) {
      throw new Error("Session root status root_removed: main root is not mounted in the project");
    }
    if (requestedRootId && requestedRootId !== mainRoot.id) {
      throw new Error("requested root does not match persisted Session authority");
    }
    const mainRootValidation = validateMountedProjectRoot(mainRoot);
    if (mainRootValidation.status !== "ok") {
      throw new Error(
        `Session root status ${mainRootValidation.status}: ${mainRootValidation.message}`,
      );
    }
    return {
      project: cloneProject(project),
      mainRoot: { ...mainRoot },
      cwd,
      workspaceContext: workspaceContextFor(project, mainRoot, cwd),
    };
  }

  /** Resolve an opaque project/root pair without accepting a caller-supplied path. */
  resolveProjectRootByIdSync(projectId: string, rootId?: string): ProjectRunResolution {
    this.ensureInitialized();
    const registry = readRegistryFile(this.file);
    const project = registry.projects.find(
      (candidate) => candidate.id === projectId && candidate.deletedAt === undefined,
    );
    if (!project) throw new Error("project not found");
    const mainRoot = project.roots.find((root) => root.id === (rootId ?? project.primaryRootId));
    if (!mainRoot) throw new Error("project root not found");
    requireMountedProjectRoot(mainRoot);
    return {
      project: cloneProject(project),
      mainRoot: { ...mainRoot },
      cwd: mainRoot.path,
      workspaceContext: workspaceContextFor(project, mainRoot, mainRoot.path),
    };
  }

  private findMountedRoot(cwd: string) {
    this.ensureInitialized();
    const registry = readRegistryFile(this.file);
    const found = findRoot(registry.projects, cwd);
    if (
      !found ||
      found.project.deletedAt !== undefined ||
      validateMountedProjectRoot(found.root).status !== "ok"
    ) {
      return undefined;
    }
    return found;
  }

  /** Which project owns this mounted root, whatever became of its other folders. */
  registeredRootSync(cwd: string): { projectId: string; rootId: string } | undefined {
    const found = this.findMountedRoot(cwd);
    return found && { projectId: found.project.id, rootId: found.root.id };
  }

  /** Exact mounted-root lookup used by Main's origin-sensitive run decision table. */
  resolveExactRootSync(cwd: string): ProjectRunResolution | undefined {
    const found = this.findMountedRoot(cwd);
    if (!found) return undefined;
    return {
      project: cloneProject(found.project),
      mainRoot: { ...found.root },
      cwd: found.root.path,
      workspaceContext: workspaceContextFor(found.project, found.root, found.root.path),
    };
  }

  /**
   * Check whether a persisted path still names the registered mount stored at
   * that exact spelling. This deliberately does not realpath the lookup key:
   * doing so would turn a retargeted symlink into the attacker's destination.
   */
  validateRegisteredRootPathSync(cwd: string): MountedProjectRootValidation | undefined {
    this.ensureInitialized();
    if (!validAbsolutePath(cwd)) return undefined;
    const pathKey = storedProjectRootPathKey(cwd);
    const registry = readRegistryFile(this.file);
    for (const project of registry.projects) {
      const root = project.roots.find(
        (candidate) => storedProjectRootPathKey(candidate.path) === pathKey,
      );
      if (root) return validateMountedProjectRoot(root);
    }
    return undefined;
  }

  isNoRepoCwd(cwd: string): boolean {
    return cwd === this.noRepoPath || canonicalKey(cwd) === canonicalKey(this.noRepoPath);
  }

  private resolvePickedRoot(pickedPath: string): {
    path: string;
    canonicalIdentity: string;
    key: string;
    name: string;
  } {
    if (!validAbsolutePath(pickedPath) || !existsDirectory(pickedPath)) {
      throw new Error("project root must be an existing absolute directory");
    }
    const folded = this.foldProjectRoot(realpathSync(resolve(pickedPath)));
    if (!existsDirectory(folded)) throw new Error("resolved project root must exist");
    const captured = captureProjectRootIdentity(realpathSync(resolve(folded)));
    return {
      path: captured.path,
      canonicalIdentity: captured.canonicalIdentity,
      key: canonicalKey(captured.canonicalIdentity),
      name: basename(captured.path) || captured.path,
    };
  }

  private ensureInitialized(): void {
    if (this.initialized && existsSync(this.file)) return;
    let created = false;
    let migratedIdentities = false;
    mutateJsonFile<LocalProjectRegistryV2>(this.file, {
      parse: (raw) => {
        if (raw !== undefined) {
          const registry = parseRegistryText(raw, this.file);
          migratedIdentities = backfillRegistryRootIdentities(registry);
          return registry;
        }
        created = true;
        return this.migrateRecents();
      },
      serialize: serializeRegistry,
      mutation: (registry) => ({ value: created || migratedIdentities ? registry : undefined }),
      mode: 0o600,
      maxBytes: MAX_FILE_BYTES,
    });
    this.initialized = true;
    if (created) this.projectRecents(readRegistryFile(this.file));
  }

  private migrateRecents(): LocalProjectRegistryV2 {
    const recents = readRecentsSafely(this.recentsFile);
    const projects: LocalProject[] = [];
    const seen = new Set<string>();
    for (const recent of recents.slice(0, MAX_PROJECTS)) {
      const storedPath = resolve(recent.path);
      const canonicalIdentity = backfillProjectRootIdentity({ path: storedPath });
      const path = canonicalIdentity ?? storedPath;
      const key = storedProjectRootIdentityKey({ path, canonicalIdentity });
      if (seen.has(key)) continue;
      seen.add(key);
      const rootId = this.makeId();
      projects.push({
        id: this.makeId(),
        name: recent.name,
        roots: [
          {
            id: rootId,
            path,
            ...(canonicalIdentity ? { canonicalIdentity } : {}),
            name: basename(path) || recent.name,
            addedAt: recent.lastOpenedAt,
          },
        ],
        primaryRootId: rootId,
        ...(recent.pinned === true ? { pinned: true } : {}),
        createdAt: recent.lastOpenedAt,
        updatedAt: recent.lastOpenedAt,
        lastOpenedAt: recent.lastOpenedAt,
        ...(recent.deletedAt !== undefined ? { deletedAt: recent.deletedAt } : {}),
        revision: 1,
      });
    }
    return { version: 2, projects, quarantined: [] };
  }

  private mutate<T>(mutation: (registry: LocalProjectRegistryV2) => T, commit?: () => void): T {
    this.ensureInitialized();
    const result = mutateJsonFile<LocalProjectRegistryV2, T>(this.file, {
      parse: (raw) => {
        if (raw === undefined) throw new Error("project registry disappeared during mutation");
        return parseRegistryText(raw, this.file);
      },
      serialize: serializeRegistry,
      mutation: (registry) => {
        const result = mutation(registry);
        commit?.();
        return { value: registry, result };
      },
      mode: 0o600,
      maxBytes: MAX_FILE_BYTES,
    });
    if (result === undefined) throw new Error("project mutation did not produce a result");
    this.projectRecents(readRegistryFile(this.file));
    return result;
  }

  private projectRecents(registry: LocalProjectRegistryV2): void {
    // v6 rollback window: for one release cycle, old builds can reopen V2
    // projects through recents.json. This is output-only; ensureInitialized()
    // imports recents solely when projects.json does not exist.
    const projected = registry.projects.map((project) => {
      const primary = project.roots.find((root) => root.id === project.primaryRootId)!;
      return {
        path: primary.path,
        name: project.name,
        lastOpenedAt: project.lastOpenedAt,
        ...(project.pinned === true ? { pinned: true } : {}),
        ...(project.deletedAt !== undefined ? { deletedAt: project.deletedAt } : {}),
      };
    });
    try {
      mutateJsonFile<RecentProjectRecord[]>(this.recentsFile, {
        parse: (raw) => {
          if (raw === undefined) return [];
          const parsed = JSON.parse(raw) as unknown;
          if (!Array.isArray(parsed)) throw new Error("recent registry root must be an array");
          return [];
        },
        serialize: (value) => `${JSON.stringify(value, null, 2)}\n`,
        mutation: () => ({ value: projected }),
        mode: 0o600,
        maxBytes: MAX_FILE_BYTES,
      });
    } catch (error) {
      dlog("main", "project_store.recents_projection_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async didChange(): Promise<void> {
    if (this.listeners.size === 0) return;
    const projects = await this.list();
    for (const listener of this.listeners) listener(projects);
  }
}

function workspaceContextFor(
  project: LocalProject,
  mainRoot: LocalProjectRoot,
  runtimeMainPath: string,
  options: { omitMissingSecondaries?: boolean } = {},
): WorkspaceContext {
  // Missing (never replaced) secondary folders can be left out when asked:
  // nothing can be read there, and a replaced folder still fails closed.
  const roots = project.roots.filter(
    (root) =>
      !options.omitMissingSecondaries ||
      root.id === mainRoot.id ||
      validateMountedProjectRoot(root).status !== "dir_missing",
  );
  const mountedPaths = new Map(
    roots.map((root) => [root.id, requireMountedProjectRoot(root)] as const),
  );
  return createWorkspaceContext({
    projectId: project.id,
    projectRevision: project.revision,
    sessionMainRootId: mainRoot.id,
    roots: roots.map((root) => ({
      id: root.id,
      path: root.id === mainRoot.id ? runtimeMainPath : mountedPaths.get(root.id)!,
      role: root.id === mainRoot.id ? ("primary" as const) : ("secondary" as const),
    })),
  });
}

function sessionRootMigrationMatches(
  state:
    | {
        cwd: string;
        project?: { projectId: string; mainRootId: string };
        workspace?: SessionWorkspace;
      }
    | undefined,
  commit: { projectId: string; mainRootId: string; mainRoot: string },
): boolean {
  return Boolean(
    state &&
    state.project?.projectId === commit.projectId &&
    state.project.mainRootId === commit.mainRootId &&
    canonicalKey(state.cwd) === canonicalKey(commit.mainRoot) &&
    state.workspace?.kind === "main" &&
    canonicalKey(state.workspace.root) === canonicalKey(commit.mainRoot),
  );
}

function parseRegistryText(raw: string, file: string): LocalProjectRegistryV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Project registry JSON parse failed at ${file}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("project registry top-level value must be an object");
  }
  const envelope = parsed as { version?: unknown; projects?: unknown; quarantined?: unknown };
  if (envelope.version !== 2 || !Array.isArray(envelope.projects)) {
    throw new Error("project registry must use version 2");
  }
  const registry: LocalProjectRegistryV2 = { version: 2, projects: [], quarantined: [] };
  admitRows(registry, envelope.projects);
  if (Array.isArray(envelope.quarantined)) admitRows(registry, envelope.quarantined);
  if (registry.quarantined.length > 0) {
    reportStateTrouble(
      { file, kind: "skipped" },
      new Error(`${registry.quarantined.length} project registry entries cannot be used`),
    );
  }
  return registry;
}

/** Add what `rows` hold to the projects, unless a row conflicts with those or with another one. */
function admitRows(registry: LocalProjectRegistryV2, rows: readonly unknown[]): void {
  const admitted = new Map<LocalProject, unknown>();
  for (const row of rows) {
    const full = registry.projects.length + admitted.size >= MAX_PROJECTS;
    const project = full ? undefined : parseProject(row);
    if (project) admitted.set(project, row);
    else registry.quarantined.push(row);
  }
  const conflicts = conflictingProjects([...registry.projects, ...admitted.keys()]);
  for (const [project, row] of admitted) {
    if (conflicts.has(project)) registry.quarantined.push(row);
    else registry.projects.push(project);
  }
}

function backfillRegistryRootIdentities(registry: LocalProjectRegistryV2): boolean {
  let changed = false;
  for (const project of registry.projects) {
    for (const root of project.roots) {
      if (root.canonicalIdentity) continue;
      const canonicalIdentity = backfillProjectRootIdentity(root);
      if (!canonicalIdentity) continue;
      root.canonicalIdentity = canonicalIdentity;
      changed = true;
    }
  }
  // Kept as they are now: without the identity they would look free of conflicts again.
  const conflicts = conflictingProjects(registry.projects);
  if (conflicts.size > 0) {
    registry.projects = registry.projects.filter((project) => !conflicts.has(project));
    registry.quarantined.push(...conflicts);
    changed = true;
  }
  return changed;
}

function conflictingProjects(projects: readonly LocalProject[]): Set<LocalProject> {
  const conflicts = new Set<LocalProject>();
  const projectIdOwners = new Map<string, LocalProject>();
  const rootIdOwners = new Map<string, LocalProject>();
  const rootPathOwners = new Map<string, LocalProject>();

  const recordOwner = (
    owners: Map<string, LocalProject>,
    key: string,
    project: LocalProject,
  ): void => {
    const owner = owners.get(key);
    if (owner === undefined) {
      owners.set(key, project);
      return;
    }
    conflicts.add(owner);
    conflicts.add(project);
  };

  for (const project of projects) {
    recordOwner(projectIdOwners, project.id, project);
    for (const root of project.roots) {
      recordOwner(rootIdOwners, root.id, project);
      recordOwner(rootPathOwners, storedProjectRootIdentityKey(root), project);
    }
  }

  return conflicts;
}

/** Folders of a project that this build cannot read. They are written back with it. */
const unreadRoots = new WeakMap<LocalProject, unknown[]>();

function parseProject(value: unknown): LocalProject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (!validId(item.id) || !validName(item.name) || !Array.isArray(item.roots)) return undefined;
  const roots: LocalProjectRoot[] = [];
  const unread: unknown[] = [];
  for (const row of item.roots) {
    const root = roots.length < MAX_ROOTS_PER_PROJECT ? parseRoot(row) : undefined;
    if (root) roots.push(root);
    else unread.push(row);
  }
  if (roots.length === 0 || !validId(item.primaryRootId)) return undefined;
  if (!roots.some((root) => root.id === item.primaryRootId)) return undefined;
  if (
    !validTimestamp(item.createdAt) ||
    !validTimestamp(item.updatedAt) ||
    !validTimestamp(item.lastOpenedAt) ||
    !validRevision(item.revision)
  ) {
    return undefined;
  }
  if (item.displayName !== undefined && !validName(item.displayName)) return undefined;
  if (item.pinned !== undefined && typeof item.pinned !== "boolean") return undefined;
  if (item.deletedAt !== undefined && !validTimestamp(item.deletedAt)) return undefined;
  const keys = roots.map(storedProjectRootIdentityKey);
  if (new Set(keys).size !== keys.length) return undefined;
  if (
    roots.some((root, index) =>
      roots.some(
        (other, j) =>
          index !== j &&
          identityKeysOverlap(
            storedProjectRootIdentityKey(root),
            storedProjectRootIdentityKey(other),
          ),
      ),
    )
  ) {
    return undefined;
  }
  const project: LocalProject = {
    id: item.id,
    name: item.name.trim(),
    ...(typeof item.displayName === "string" ? { displayName: item.displayName.trim() } : {}),
    roots,
    primaryRootId: item.primaryRootId,
    ...(item.pinned === true ? { pinned: true } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lastOpenedAt: item.lastOpenedAt,
    ...(typeof item.deletedAt === "number" ? { deletedAt: item.deletedAt } : {}),
    revision: item.revision,
  };
  if (unread.length > 0) unreadRoots.set(project, unread);
  return project;
}

function parseRoot(value: unknown): LocalProjectRoot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (!validId(item.id) || !validAbsolutePath(item.path) || !validName(item.name)) return undefined;
  if (item.canonicalIdentity !== undefined && !validAbsolutePath(item.canonicalIdentity)) {
    return undefined;
  }
  if (!validTimestamp(item.addedAt)) return undefined;
  return {
    id: item.id,
    path: item.path,
    ...(typeof item.canonicalIdentity === "string"
      ? { canonicalIdentity: item.canonicalIdentity }
      : {}),
    name: item.name.trim(),
    addedAt: item.addedAt,
  };
}

function readRegistryFile(file: string): LocalProjectRegistryV2 {
  return parseRegistryText(readBoundedRegularFile(file), file);
}

function readBoundedRegularFile(file: string): string {
  const info = lstatSync(file);
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_FILE_BYTES) {
    throw new Error(`project registry is not a bounded regular file: ${file}`);
  }
  const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > MAX_FILE_BYTES) {
      throw new Error(`project registry is not a bounded regular file: ${file}`);
    }
    // Accept growth up to the limit but never read the file to EOF.
    const text = readDescriptorTextWithin(descriptor, opened.size, MAX_FILE_BYTES);
    if (text === undefined) {
      throw new Error(`project registry is not a bounded regular file: ${file}`);
    }
    return text;
  } finally {
    closeSync(descriptor);
  }
}

/** Read the observed size plus one probe byte, then at most the remaining budget. */
function readDescriptorTextWithin(
  descriptor: number,
  observedSize: number,
  maxBytes: number,
): string | undefined {
  const fill = (buffer: Buffer): number => {
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    return offset;
  };
  const first = Buffer.allocUnsafe(observedSize + 1);
  const count = fill(first);
  if (count < first.length) return first.toString("utf8", 0, count);
  if (count > maxBytes) return undefined;
  const tail = Buffer.allocUnsafe(maxBytes + 1 - count);
  const extra = fill(tail);
  if (extra === tail.length) return undefined;
  return Buffer.concat([first, tail.subarray(0, extra)]).toString("utf8");
}

function readRecentsSafely(file: string): RecentProjectRecord[] {
  try {
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readBoundedRegularFile(file)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseRecent)
      .filter((entry): entry is RecentProjectRecord => entry !== undefined);
  } catch (error) {
    // They are imported once, so a file that cannot be opened right now is not an empty one.
    const { errno, code } = error as NodeJS.ErrnoException;
    if (typeof errno === "number" && code !== "ENOENT") throw error;
    return [];
  }
}

function parseRecent(value: unknown): RecentProjectRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (
    !validAbsolutePath(item.path) ||
    !validName(item.name) ||
    !validTimestamp(item.lastOpenedAt)
  ) {
    return undefined;
  }
  if (item.pinned !== undefined && typeof item.pinned !== "boolean") return undefined;
  if (item.deletedAt !== undefined && !validTimestamp(item.deletedAt)) return undefined;
  return {
    path: item.path,
    name: item.name.trim(),
    lastOpenedAt: item.lastOpenedAt,
    ...(item.pinned === true ? { pinned: true } : {}),
    ...(typeof item.deletedAt === "number" ? { deletedAt: item.deletedAt } : {}),
  };
}

function serializeRegistry({ version, projects, quarantined }: LocalProjectRegistryV2): string {
  const registry = {
    version,
    projects: projects.map((project) => ({
      ...project,
      roots: [...project.roots, ...(unreadRoots.get(project) ?? [])],
    })),
    ...(quarantined.length > 0 ? { quarantined } : {}),
  };
  return `${JSON.stringify(registry, null, 2)}\n`;
}

function requireLiveProject(registry: LocalProjectRegistryV2, projectId: string): LocalProject {
  const project = registry.projects.find(
    (candidate) => candidate.id === projectId && candidate.deletedAt === undefined,
  );
  if (!project) throw new Error("project not found");
  return project;
}

function findRoot(
  projects: readonly LocalProject[],
  cwd: string,
): { project: LocalProject; root: LocalProjectRoot } | undefined {
  const key = canonicalKey(cwd);
  for (const project of projects) {
    const root = project.roots.find((candidate) => storedProjectRootIdentityKey(candidate) === key);
    if (root) return { project, root };
  }
  return undefined;
}

function checkedComparablePath(cwd: string): { path: string; key: string } {
  if (!validAbsolutePath(cwd)) throw new Error("cwd must be an absolute path");
  const path = resolve(cwd);
  return { path, key: canonicalKey(path) };
}

/** Where a folder was when it was added, which the registry is read by, and where it leads now. */
function mountKeys(root: LocalProjectRoot): string[] {
  return [storedProjectRootIdentityKey(root), canonicalKey(root.path)];
}

function identityKeysOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const aToB = relative(a, b);
  const bToA = relative(b, a);
  return isContainedRelative(aToB) || isContainedRelative(bToA);
}

function isContainedRelative(value: string): boolean {
  return (
    value !== "" &&
    !value.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    value !== ".." &&
    !isAbsolute(value)
  );
}

function touchProject(project: LocalProject, timestamp: number): void {
  project.updatedAt = timestamp;
  project.lastOpenedAt = timestamp;
  project.revision += 1;
}

function checkedName(name: string): string {
  if (!validName(name)) throw new Error("invalid project name");
  return name.trim();
}

function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Boolean(value.trim()) &&
    value.length <= MAX_NAME_LENGTH &&
    !/[\0\r\n]/u.test(value)
  );
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value)
  );
}

function validAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    !value.includes("\0") &&
    isAbsolute(value)
  );
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function existsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function cloneProject(project: LocalProject): LocalProject {
  return { ...project, roots: project.roots.map((root) => ({ ...root })) };
}

function cloneProjects(projects: readonly LocalProject[]): LocalProject[] {
  return projects.map(cloneProject);
}

let defaultStore: ProjectStore | undefined;

export function getProjectStore(): ProjectStore {
  defaultStore ??= new ProjectStore();
  return defaultStore;
}

export function __resetProjectStoreForTest(): void {
  defaultStore = undefined;
}

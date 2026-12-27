import {
  backgroundJobRegistry,
  canonicalKey,
  RepositoryProgramsError,
} from "@cjhyy/code-shell-core/internal";
import { buildReviewPrompt, findMainWorktreeRoot } from "@cjhyy/code-shell-capability-coding/git";
import type {
  ReviewAiPromptRequest,
  ReviewAiPromptResult,
  ReviewGitCommit,
  ReviewGitDiffRequest,
  ReviewGitDiffResult,
  ReviewGitStatusResult,
  ReviewAvailability,
  ReviewRepositoryError,
  ReviewRepositoryIdentity,
} from "../shared/review.js";
import {
  getGitBranchBase,
  getGitCommitDiff,
  getGitDiffForReview,
  getGitRecentCommits,
  getGitRangeDiff,
  getGitRepositoryRoot,
  getGitStatusForReview,
  getReviewCheckout,
  getReviewCommitTarget,
  getReviewMergeBase,
  getTaskGitRangeDiff,
  type GitCommit,
  type GitDiffMode,
  type GitStatus,
} from "./git-services.js";
import {
  readSessionReviewDelivery,
  readSessionShellDelivery,
  resolveSessionReviewWorkspaceForUi,
} from "./session-workspace-service.js";
import { projectFolderTrusted } from "@cjhyy/code-shell-host/project-trust";
import { isDesktopSessionId } from "../shared/disk-session-query.js";

export interface ReviewWorkspace {
  projectId: string | null;
  mainRootId: string;
  roots: Array<{ id: string; path: string; role: "primary" | "secondary" }>;
}

interface ReviewRepository extends ReviewRepositoryIdentity {
  key: string;
  trusted: boolean;
}

interface ReviewRepositoryResolution {
  repositories: ReviewRepository[];
  errors: ReviewRepositoryError[];
  sessionRoot?: string;
}

export interface ReviewServiceDependencies {
  resolveWorkspace(sessionId: string): Promise<ReviewWorkspace>;
  resolveGitTopLevel?(rootPath: string): Promise<string | null>;
  getGitStatus?(repoRoot: string, trusted: boolean): Promise<GitStatus>;
  getGitDiff?(
    repoRoot: string,
    file: undefined,
    mode: GitDiffMode,
    trusted: boolean,
  ): Promise<string>;
  getGitRangeDiff?(
    repoRoot: string,
    range: string,
    file: undefined,
    trusted: boolean,
  ): Promise<string>;
  getGitCommitDiff?(repoRoot: string, commit: string): Promise<string>;
  getGitBranchBase?(repoRoot: string): Promise<string>;
  getGitRecentCommits?(repoRoot: string, limit?: number): Promise<GitCommit[]>;
  readDelivery?: typeof readSessionReviewDelivery;
  readDriveDelivery?: typeof backgroundJobRegistry.readDelivery;
}

export class ReviewService {
  private readonly resolveWorkspace: ReviewServiceDependencies["resolveWorkspace"];
  private readonly resolveGitTopLevel: NonNullable<ReviewServiceDependencies["resolveGitTopLevel"]>;
  private readonly statusForRepository: NonNullable<ReviewServiceDependencies["getGitStatus"]>;
  private readonly diffForRepository: NonNullable<ReviewServiceDependencies["getGitDiff"]>;
  private readonly rangeDiffForRepository: NonNullable<
    ReviewServiceDependencies["getGitRangeDiff"]
  >;
  private readonly branchBaseForRepository: NonNullable<
    ReviewServiceDependencies["getGitBranchBase"]
  >;
  private readonly commitDiffForRepository: NonNullable<
    ReviewServiceDependencies["getGitCommitDiff"]
  >;
  private readonly commitsForRepository: NonNullable<
    ReviewServiceDependencies["getGitRecentCommits"]
  >;
  private readonly readDelivery: typeof readSessionReviewDelivery;
  private readonly readDriveDelivery: typeof backgroundJobRegistry.readDelivery;

  constructor(deps: ReviewServiceDependencies) {
    this.resolveWorkspace = deps.resolveWorkspace;
    this.resolveGitTopLevel = deps.resolveGitTopLevel ?? getGitRepositoryRoot;
    this.statusForRepository = deps.getGitStatus ?? getGitStatusForReview;
    this.diffForRepository =
      deps.getGitDiff ?? ((cwd, _file, mode, trusted) => getGitDiffForReview(cwd, mode, trusted));
    this.rangeDiffForRepository = deps.getGitRangeDiff ?? getGitRangeDiff;
    this.commitDiffForRepository = deps.getGitCommitDiff ?? getGitCommitDiff;
    this.branchBaseForRepository = deps.getGitBranchBase ?? getGitBranchBase;
    this.commitsForRepository = deps.getGitRecentCommits ?? getGitRecentCommits;
    this.readDelivery = deps.readDelivery ?? readSessionReviewDelivery;
    this.readDriveDelivery =
      deps.readDriveDelivery ?? backgroundJobRegistry.readDelivery.bind(backgroundJobRegistry);
  }

  async getAvailability(sessionId: string): Promise<ReviewAvailability> {
    const { repositories, errors } = await this.resolveRepositories(sessionId);
    if (repositories.length) return "available";
    return errors.length ? "error" : "unavailable";
  }

  async getStatus(sessionId: string): Promise<ReviewGitStatusResult> {
    const resolved = await this.resolveRepositories(sessionId);
    const outcomes = await Promise.all(
      resolved.repositories.map(async (repository) => {
        try {
          const status = await this.statusForRepository(repository.repoRoot, repository.trusted);
          return {
            repository: {
              ...identity(repository),
              branch: status.branch,
              clean: status.clean,
              entries: status.entries.map((entry) => ({
                ...entry,
                rootId: repository.rootId,
                repoRoot: repository.repoRoot,
              })),
            },
          };
        } catch (error) {
          return { error: repositoryError("status", repository, error) };
        }
      }),
    );
    return {
      repositories: outcomes.flatMap((outcome) => (outcome.repository ? [outcome.repository] : [])),
      errors: sortErrors([
        ...resolved.errors,
        ...outcomes.flatMap((outcome) => (outcome.error ? [outcome.error] : [])),
      ]),
    };
  }

  async getDiff(sessionId: string, request: ReviewGitDiffRequest): Promise<ReviewGitDiffResult> {
    validateDiffRequest(request);
    const resolved = await this.resolveRepositories(sessionId);
    if (
      request.kind === "delivery" ||
      request.kind === "drive-delivery" ||
      request.kind === "shell-delivery"
    ) {
      const delivery =
        request.kind === "delivery"
          ? this.readDelivery(sessionId, request.childSessionId, request.deliveryId)
          : request.kind === "shell-delivery"
            ? await readSessionShellDelivery(sessionId, request)
            : this.readDriveDelivery(sessionId, request.jobId, request.startedAt);
      if (!delivery)
        throw new Error("Task delivery does not belong to this Session or is unavailable");
      const repositoryKey = canonicalKey(delivery.repositoryRoot);
      const matches = await Promise.all(
        resolved.repositories.map(async (repository) => {
          const main = await findMainWorktreeRoot(repository.repoRoot).catch(() => undefined);
          return main && canonicalKey(main) === repositoryKey ? repository : undefined;
        }),
      );
      const repository =
        matches.find((match) => match && match.repoRoot === resolved.sessionRoot) ??
        matches.find((match) => match !== undefined);
      if (!repository) throw new Error("Task delivery repository is outside the Session workspace");
      const { diff, ...coverage } = await getTaskGitRangeDiff(
        repository.repoRoot,
        delivery.baseRef,
        delivery.headRef,
        request.page,
        repository.trusted,
      );
      if (request.kind === "shell-delivery") {
        // A project root may disappear while Git is preparing a large page.
        const live = await this.resolveRepositories(sessionId);
        const authorized = live.repositories.find((candidate) => candidate.key === repository.key);
        if (
          !authorized ||
          live.sessionRoot !== resolved.sessionRoot ||
          authorized.rootId !== repository.rootId ||
          canonicalKey(await findMainWorktreeRoot(authorized.repoRoot)) !== repositoryKey ||
          JSON.stringify(await readSessionShellDelivery(sessionId, request)) !==
            JSON.stringify(delivery)
        )
          throw new Error("Shell delivery changed during review");
      }
      return {
        repositories: [
          {
            ...identity(repository),
            diff,
            delivery: {
              sessionRoot: resolved.sessionRoot,
              worktree: delivery.root,
              branch: delivery.branch,
              baseRef: delivery.baseRef,
              headRef: delivery.headRef,
              hasUncommittedChanges: delivery.hasUncommittedChanges,
              ...coverage,
            },
          },
        ],
        errors: [],
      };
    }
    const repositories = selectRepositories(resolved.repositories, request);
    const outcomes = await Promise.all(
      repositories.map(async (repository) => {
        try {
          const result = await this.diffRepository(repository, request);
          return { repository: { ...identity(repository), ...result } };
        } catch (error) {
          return { error: repositoryError("diff", repository, error) };
        }
      }),
    );
    return {
      repositories: outcomes.flatMap((outcome) => (outcome.repository ? [outcome.repository] : [])),
      errors: sortErrors([
        ...resolved.errors,
        ...outcomes.flatMap((outcome) => (outcome.error ? [outcome.error] : [])),
      ]),
    };
  }

  async getRecentCommits(sessionId: string, limit?: number): Promise<ReviewGitCommit[]> {
    const resolved = await this.resolveRepositories(sessionId);
    const boundedLimit =
      typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, 100)
        : undefined;
    const outcomes = await Promise.all(
      resolved.repositories.map(async (repository) => {
        try {
          const commits = await this.commitsForRepository(repository.repoRoot, boundedLimit);
          return commits.map((commit) => ({ ...identity(repository), ...commit }));
        } catch {
          return [];
        }
      }),
    );
    return outcomes.flat();
  }

  async preparePrompt(
    sessionId: string,
    request: ReviewAiPromptRequest,
  ): Promise<ReviewAiPromptResult> {
    if (!request || typeof request !== "object") throw new Error("invalid Review prompt request");
    if (
      request.instructions !== undefined &&
      (typeof request.instructions !== "string" || request.instructions.length > 2_000)
    ) {
      throw new Error("Review instructions must be at most 2000 characters");
    }
    let content: string;
    let label: string;
    if (request.kind === "git") {
      if (request.scope && "page" in request.scope)
        throw new Error("Cannot prepare a full task review from a partial page");
      const result = await this.getDiff(sessionId, request.scope);
      // Partial repository failure must never turn into a reassuring review of
      // the surviving repositories. Let the user retry the failed operation.
      if (result.errors.length) {
        throw new Error(
          result.errors
            .map((error) => `[${error.repoRoot ?? error.rootId}] ${error.message}`)
            .join("\n"),
        );
      }
      content = result.repositories
        .filter((repository) => repository.diff.trim())
        .map((repository) => {
          const info = repository.delivery;
          const delivery = info
            ? `\nTask checkout: ${JSON.stringify(info.worktree)}\nCommitted range: ${info.baseRef}..${info.headRef}\nUncommitted changes at delivery: ${info.hasUncommittedChanges}\n`
            : "";
          return `Repository: ${JSON.stringify(repository.repoRoot)}${delivery}\n${repository.diff}`;
        })
        .join("\n\n");
      label =
        request.scope.kind === "working"
          ? `uncommitted changes (${request.scope.mode})`
          : request.scope.kind === "committed"
            ? `commit ${request.scope.commitHash ?? "HEAD"}`
            : request.scope.kind !== "branch"
              ? "recorded task commit range"
              : "branch changes against the merge base";
    } else if (request.kind === "snapshot") {
      if (typeof sessionId !== "string" || !sessionId) throw new Error("Review requires a Session");
      await this.resolveWorkspace(sessionId);
      if (typeof request.diff !== "string" || request.diff.length > 2_000_000) {
        throw new Error("invalid Review snapshot (maximum 2000000 characters)");
      }
      if (
        request.label !== undefined &&
        (typeof request.label !== "string" || request.label.length > 1_024)
      ) {
        throw new Error("invalid Review snapshot label");
      }
      content = request.diff;
      label = `historical turn snapshot${request.label ? `: ${request.label}` : ""}`;
    } else {
      throw new Error("invalid Review prompt kind");
    }
    if (!content.trim()) throw new Error("No changes to review");
    let maxChars = 24_000;
    const coverage = /^Binary files |^GIT binary patch/m.test(content)
      ? "Coverage is incomplete: binary file contents are not supplied. Inspect their metadata only, mention this gap in the summary, and do not conclude that their contents are free of defects.\n\n"
      : "";
    const build = () =>
      coverage +
      buildReviewPrompt({
        content,
        label,
        instructions: request.instructions,
        maxChars,
      });
    let prompt = build();
    // Dynamic evidence fences and escaped filenames also consume the bounded
    // composer budget, especially when reviewing generated Markdown.
    while (prompt.length > 32_000 && maxChars > 0) {
      maxChars = Math.max(0, maxChars - Math.max(1_000, prompt.length - 32_000));
      prompt = build();
    }
    if (prompt.length > 32_000) throw new Error("Review instructions exceed the draft limit");
    return {
      prompt,
      truncated: content.length > maxChars,
    };
  }

  private async diffRepository(
    repository: ReviewRepository,
    request: Exclude<
      ReviewGitDiffRequest,
      { kind: "delivery" | "drive-delivery" | "shell-delivery" }
    >,
  ) {
    const cwd = repository.repoRoot;
    const { branch, head } = await getReviewCheckout(cwd);
    if (request.kind === "working") {
      const diff = await this.diffForRepository(cwd, undefined, request.mode, repository.trusted);
      const after = await getReviewCheckout(cwd);
      if (head !== after.head || branch !== after.branch)
        throw new Error("Git checkout changed during review. Refresh to retry.");
      const baseRef = request.mode === "unstaged" ? "INDEX" : head;
      const headRef = request.mode === "staged" ? "INDEX" : "WORKTREE";
      return { diff, target: { branch, baseRef, headRef } };
    }
    if (head === "EMPTY" && (request.kind === "branch" || !request.commitHash))
      throw new Error("There is no commit on this branch yet");
    if (request.kind === "committed") {
      const target = await getReviewCommitTarget(cwd, branch, request.commitHash ?? head);
      return { diff: await this.commitDiffForRepository(cwd, target.headRef), target };
    }
    const base = await this.branchBaseForRepository(cwd);
    const baseRef = await getReviewMergeBase(cwd, base, head);
    return {
      diff: await this.rangeDiffForRepository(
        cwd,
        `${baseRef}..${head}`,
        undefined,
        repository.trusted,
      ),
      target: { branch, baseRef, headRef: head },
    };
  }

  private async resolveRepositories(sessionId: string): Promise<ReviewRepositoryResolution> {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("Review requires a Session");
    const workspace = await this.resolveWorkspace(sessionId);
    const discoveries = await Promise.all(
      workspace.roots.map(async (root) => {
        try {
          return { root, repoRoot: await this.resolveGitTopLevel(root.path) };
        } catch (error) {
          return { root, error };
        }
      }),
    );
    const byKey = new Map<
      string,
      { repoRoot: string; roots: Array<{ id: string; path: string }> }
    >();
    const errors: ReviewRepositoryError[] = [];
    for (const discovery of discoveries) {
      if (discovery.error) {
        errors.push({
          operation: "discover",
          rootId: discovery.root.id,
          rootIds: [discovery.root.id],
          rootPath: discovery.root.path,
          message: errorMessage(discovery.error),
        });
        continue;
      }
      if (!discovery.repoRoot) continue;
      const key = canonicalKey(discovery.repoRoot);
      const current = byKey.get(key);
      if (current) current.roots.push(discovery.root);
      else byKey.set(key, { repoRoot: discovery.repoRoot, roots: [discovery.root] });
    }

    const mainFolder = workspace.roots.find((root) => root.id === workspace.mainRootId)?.path;
    const repositories = [...byKey.entries()].map(([key, value]) => {
      const ids = value.roots
        .map((root) => root.id)
        .sort((left, right) => left.localeCompare(right));
      const rootIds = ids.includes(workspace.mainRootId)
        ? [workspace.mainRootId, ...ids.filter((id) => id !== workspace.mainRootId)]
        : ids;
      return {
        key,
        repoRoot: value.repoRoot,
        rootId: rootIds[0]!,
        rootIds,
        trusted: value.roots.some((root) => projectFolderTrusted(root.path, mainFolder)),
      };
    });
    repositories.sort(
      (left, right) => left.key.localeCompare(right.key) || left.rootId.localeCompare(right.rootId),
    );
    const sessionRoot =
      repositories.find((repo) => repo.rootId === workspace.mainRootId)?.repoRoot ??
      workspace.roots.find((root) => root.id === workspace.mainRootId)?.path;
    return { repositories, errors: sortErrors(errors), sessionRoot };
  }
}

function identity(repository: ReviewRepository): ReviewRepositoryIdentity {
  return {
    rootId: repository.rootId,
    rootIds: [...repository.rootIds],
    repoRoot: repository.repoRoot,
  };
}

function validateDiffRequest(request: ReviewGitDiffRequest): void {
  if (!request || typeof request !== "object") throw new Error("invalid Review diff request");
  if (request.kind === "working") {
    if (!(["unstaged", "staged", "all"] as const).includes(request.mode)) {
      throw new Error("invalid Review diff mode");
    }
    return;
  }
  if (request.kind === "branch") return;
  if (
    request.kind === "delivery" ||
    request.kind === "drive-delivery" ||
    request.kind === "shell-delivery"
  ) {
    const fields =
      request.kind === "delivery"
        ? ["kind", "childSessionId", "deliveryId", "page"]
        : request.kind === "shell-delivery"
          ? ["kind", "workRef", "startedAt", "page"]
          : ["kind", "jobId", "startedAt", "page"];
    const { page } = request;
    if (
      Object.keys(request).some((key) => !fields.includes(key)) ||
      (page !== undefined &&
        (!page ||
          typeof page !== "object" ||
          Object.keys(page).some((key) => !["offset", "filter", "path", "single"].includes(key)) ||
          (page.single !== undefined && page.single !== true) ||
          !Number.isSafeInteger(page.offset) ||
          page.offset < 0 ||
          !["all", "only", "exclude"].includes(page.filter) ||
          typeof page.path !== "string" ||
          page.path.length > 1024 ||
          page.path.includes("\0")))
    )
      throw new Error("Invalid task delivery selector");
  }
  if (request.kind === "shell-delivery") {
    if (
      typeof request.workRef !== "string" ||
      !/^bg1\.shell\.[A-Za-z0-9_-]{1,128}\.[a-f0-9-]{36}$/.test(request.workRef) ||
      !Number.isSafeInteger(request.startedAt) ||
      request.startedAt <= 0
    )
      throw new Error("Invalid Shell delivery selector");
    return;
  }
  if (request.kind === "drive-delivery") {
    if (
      typeof request.jobId !== "string" ||
      !/^cc-[a-z0-9]{1,64}$/.test(request.jobId) ||
      !Number.isSafeInteger(request.startedAt) ||
      request.startedAt <= 0
    )
      throw new Error("Invalid external task delivery reference");
    return;
  }
  if (request.kind === "delivery") {
    if (
      !isDesktopSessionId(request.childSessionId) ||
      typeof request.deliveryId !== "string" ||
      !/^[a-zA-Z0-9_-]{21}$/.test(request.deliveryId)
    ) {
      throw new Error("Invalid task delivery reference");
    }
    return;
  }
  if (request.kind !== "committed") throw new Error("invalid Review diff kind");
  if (
    request.rootId !== undefined &&
    (typeof request.rootId !== "string" || !request.rootId || request.rootId.length > 512)
  ) {
    throw new Error("invalid Review root id");
  }
  if (
    request.commitHash !== undefined &&
    (typeof request.commitHash !== "string" || !/^[0-9a-fA-F]{4,64}$/.test(request.commitHash))
  ) {
    throw new Error("invalid Review commit hash");
  }
  if ((request.rootId === undefined) !== (request.commitHash === undefined)) {
    throw new Error("Review commit selection requires both root id and commit hash");
  }
}

function selectRepositories(
  repositories: ReviewRepository[],
  request: ReviewGitDiffRequest,
): ReviewRepository[] {
  if (request.kind !== "committed" || request.rootId === undefined) return repositories;
  const selected = repositories.find((repository) => repository.rootIds.includes(request.rootId!));
  if (!selected) throw new Error("Review root is not part of the authoritative Session workspace");
  return [selected];
}

function repositoryError(
  operation: ReviewRepositoryError["operation"],
  repository: ReviewRepository,
  error: unknown,
): ReviewRepositoryError {
  return {
    operation,
    ...identity(repository),
    message: errorMessage(error),
    ...(error instanceof RepositoryProgramsError ? { needsTrust: true } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sortErrors(errors: ReviewRepositoryError[]): ReviewRepositoryError[] {
  return errors.sort(
    (left, right) =>
      (left.repoRoot ?? left.rootPath ?? "").localeCompare(
        right.repoRoot ?? right.rootPath ?? "",
      ) || left.rootId.localeCompare(right.rootId),
  );
}

export const reviewService = new ReviewService({
  resolveWorkspace: resolveSessionReviewWorkspaceForUi,
});

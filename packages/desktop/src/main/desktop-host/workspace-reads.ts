import { randomUUID } from "node:crypto";
import { hostRuntimePath } from "../../host/runtime-path.js";
import type { ExternalGitBlobRef } from "@cjhyy/code-shell-core";
import { isDeepStrictEqual } from "node:util";
import type { ListSessions } from "../../shared/disk-session-query.js";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import type {
  IndependentReviewResult,
  ReviewAiPromptRequest,
  ReviewGitDiffRequest,
} from "../../shared/review.js";
import type { FileRoot } from "../../shared/workspace-read-contracts.js";
import { fileExists, readDirectory, readFile } from "../fs-service.js";
import { searchProjectFiles } from "../file-search-service.js";
import { readGitBlobVersion } from "../file-version-service.js";
import { getGitBranches, getGitHead, getGitStatus } from "../git-services.js";
import { requireMountedProjectRoot } from "../mounted-project-root.js";
import {
  requireRendererProject,
  requireRendererProjectPrimary,
  requireRendererProjectRoot,
} from "../renderer-project-path.js";
import { listProfiles } from "../profiles-service.js";
import {
  readIndependentReviewHistory,
  storeIndependentReview,
} from "../independent-review-store.js";
import {
  independentReviewModel,
  recheckFinding,
  reviewFingerprint,
  reviewPatch,
} from "../independent-review.js";
import { ReviewService } from "../review-service.js";
import {
  getSessionWorkspaceAuthorityForUi,
  getSessionWorktreeDiffForUi,
  listSessionWorktreesForUi,
  requireUsableSessionRootAuthority,
  requireSessionFileRootForUi,
  resolveSessionReviewWorkspaceForUi,
} from "../session-workspace-service.js";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import {
  businessArguments,
  businessRead,
  scopedBusinessRead,
  textArgument,
} from "./business-read.js";
import { InvalidParams } from "./server.js";

function sessionId(value: unknown) {
  if (!isDesktopSessionId(value)) throw new InvalidParams("A session id is required");
  return value;
}
function fileRoot(input: Record<string, unknown>): FileRoot {
  const value = businessArguments(input.owner, ["sessionId", "projectId"]);
  if (Object.keys(value).length !== 1) throw new InvalidParams("Expected one file owner");
  const owner =
    "sessionId" in value
      ? { sessionId: sessionId(value.sessionId) }
      : { projectId: textArgument(value.projectId) };
  return { owner, rootId: textArgument(input.rootId) };
}
function filePath(input: unknown) {
  const args = businessArguments(input, ["owner", "rootId", "path"]);
  return { ...fileRoot(args), path: textArgument(args.path) };
}
const sessionScope = (input: { sessionId: string }) => input.sessionId;
const fileScope = ({ owner }: FileRoot) => ("sessionId" in owner ? owner.sessionId : undefined);
const project = (input: unknown) => ({
  projectId: textArgument(businessArguments(input, ["projectId"]).projectId),
});
const session = (input: unknown) => ({
  sessionId: sessionId(businessArguments(input, ["sessionId"]).sessionId),
});

/** Discard reads if the registered mount, project revision or session workspace
 * changed while filesystem or git I/O was outstanding. */
export async function readCurrentWorkspace<T, R>(
  lookup: () => Promise<T>,
  ctx: HostRequestContext,
  read: (authority: T) => Promise<R>,
) {
  const before = await lookup();
  ctx.assertCurrent();
  const result = await read(before);
  if (!isDeepStrictEqual(before, await lookup())) throw new HostRevokedError();
  ctx.assertCurrent();
  return result;
}

async function resolveFileRoot({ owner, rootId }: FileRoot) {
  if ("projectId" in owner) {
    const mount = await requireRendererProjectRoot(owner.projectId, rootId);
    return { path: mount.path, projectId: mount.project.id, revision: mount.project.revision };
  }
  const path = await requireSessionFileRootForUi(owner.sessionId, rootId);
  const { projectId } = await getSessionWorkspaceAuthorityForUi(owner.sessionId);
  return {
    path,
    projectId,
    revision: projectId ? (await requireRendererProject(projectId)).revision : null,
  };
}
function atFileRoot<R>(
  root: FileRoot,
  ctx: HostRequestContext,
  read: (root: string) => Promise<R>,
) {
  return readCurrentWorkspace(
    () => resolveFileRoot(root),
    ctx,
    ({ path }) => read(path),
  );
}
function atPrimary<R>(id: string, ctx: HostRequestContext, read: (root: string) => Promise<R>) {
  return readCurrentWorkspace(
    async () => {
      const { project, rootId, path } = await requireRendererProjectPrimary(id);
      return { revision: project.revision, rootId, path };
    },
    ctx,
    ({ path }) => read(path),
  );
}
function review<R>(
  id: string,
  ctx: HostRequestContext,
  read: (service: ReviewService) => Promise<R>,
) {
  return readCurrentWorkspace(
    async () => {
      const workspace = await resolveSessionReviewWorkspaceForUi(id);
      const revision = workspace.projectId
        ? (await requireRendererProject(workspace.projectId)).revision
        : null;
      return { workspace, revision };
    },
    ctx,
    ({ workspace }) => read(new ReviewService({ resolveWorkspace: async () => workspace })),
  );
}

export function projectFileSearchRead(lookupProject = requireRendererProject) {
  return businessRead(
    "files/searchProject",
    (input) => {
      const args = businessArguments(input, ["projectId", "query", "rootId"]);
      if (typeof args.query !== "string" || args.query.length > 512)
        throw new InvalidParams("Invalid file search query");
      return {
        projectId: textArgument(args.projectId),
        query: args.query,
        rootId: args.rootId === undefined ? undefined : textArgument(args.rootId),
      };
    },
    ({ projectId, rootId, query }, ctx) =>
      readCurrentWorkspace(
        async () => {
          const p = await lookupProject(projectId);
          const roots = (rootId ? p.roots.filter((r) => r.id === rootId) : p.roots).map((r) => ({
            id: r.id,
            path: requireMountedProjectRoot(r),
          }));
          if (rootId && !roots.length) throw new Error("Project root not found");
          return { revision: p.revision, roots };
        },
        ctx,
        ({ roots }) => searchProjectFiles(roots, query),
      ),
  );
}

export function fileVersionRead(
  list: ListSessions,
  lookup = resolveFileRoot,
  readVersion = readGitBlobVersion,
) {
  return scopedBusinessRead(
    "files/version",
    list,
    (input) => {
      const args = businessArguments(input, ["owner", "rootId", "ref"]);
      return { ...fileRoot(args), ref: args.ref as ExternalGitBlobRef };
    },
    fileScope,
    (input, ctx) =>
      readCurrentWorkspace(
        () => lookup(input),
        ctx,
        ({ path }) => gitRead(ctx, (cwd) => readVersion(cwd, input.ref))(path),
      ),
  );
}

function gitRead<T>(ctx: HostRequestContext, read: (cwd: string) => Promise<T>) {
  return async (cwd: string) => {
    await hostRuntimePath.ready;
    ctx.assertCurrent();
    return read(cwd);
  };
}

export function workspaceReads(list: ListSessions, trackGitRoot: (root: string) => void) {
  const activeReviews = new Map<string, { requestId: string; controller: AbortController }>();
  const activeReviewReports = new Set<string>();
  const keyFor = (ctx: HostRequestContext, session: string) =>
    JSON.stringify([ctx.identity.webContentsId, ctx.identity.frameToken, session]);
  async function atSessionRoot<T>(
    id: string,
    ctx: HostRequestContext,
    read: (root: string) => Promise<T> | T,
    track = false,
  ) {
    const resolved = await readCurrentWorkspace(
      async () => {
        const authority = await getSessionWorkspaceAuthorityForUi(id);
        requireUsableSessionRootAuthority(authority);
        const revision = authority.projectId
          ? (await requireRendererProject(authority.projectId)).revision
          : null;
        return { authority, revision };
      },
      ctx,
      async ({ authority }) => ({
        root: authority.mainRoot,
        value: await read(authority.mainRoot),
      }),
    );
    if (track) trackGitRoot(resolved.root);
    return resolved.value;
  }
  return [
    scopedBusinessRead(
      "files/list",
      list,
      (input) => {
        const args = businessArguments(input, ["owner", "rootId", "dir"]);
        return {
          ...fileRoot(args),
          dir: args.dir === undefined || args.dir === "" ? undefined : textArgument(args.dir),
        };
      },
      fileScope,
      (input, ctx) => atFileRoot(input, ctx, (root) => readDirectory(root, input.dir ?? root)),
    ),
    scopedBusinessRead("files/read", list, filePath, fileScope, (input, ctx) =>
      atFileRoot(input, ctx, (root) => readFile(root, input.path)),
    ),
    scopedBusinessRead("files/exists", list, filePath, fileScope, async (input, ctx) => {
      try {
        return await atFileRoot(input, ctx, (root) => fileExists(root, input.path));
      } catch (error) {
        if (error instanceof HostRevokedError) throw error;
        return false;
      }
    }),
    fileVersionRead(list),
    projectFileSearchRead(),
    businessRead("git/projectStatus", project, ({ projectId }, ctx) =>
      atPrimary(projectId, ctx, gitRead(ctx, getGitStatus)),
    ),
    businessRead("git/projectBranches", project, ({ projectId }, ctx) =>
      atPrimary(projectId, ctx, gitRead(ctx, getGitBranches)),
    ),
    scopedBusinessRead("workspace/gitStatus", list, session, sessionScope, ({ sessionId }, ctx) =>
      atSessionRoot(sessionId, ctx, gitRead(ctx, getGitStatus), true),
    ),
    scopedBusinessRead("workspace/gitHead", list, session, sessionScope, ({ sessionId }, ctx) =>
      atSessionRoot(sessionId, ctx, gitRead(ctx, getGitHead), true),
    ),
    scopedBusinessRead("workspace/gitBranches", list, session, sessionScope, ({ sessionId }, ctx) =>
      atSessionRoot(sessionId, ctx, gitRead(ctx, getGitBranches), true),
    ),
    scopedBusinessRead("workspace/profiles", list, session, sessionScope, ({ sessionId }, ctx) =>
      atSessionRoot(sessionId, ctx, listProfiles),
    ),
    scopedBusinessRead(
      "workspace/list",
      list,
      (raw) => {
        const args = businessArguments(raw, ["sessionId", "cwd"]);
        return { sessionId: sessionId(args.sessionId), cwd: textArgument(args.cwd) };
      },
      sessionScope,
      ({ sessionId }, ctx) =>
        atSessionRoot(sessionId, ctx, (root) => listSessionWorktreesForUi(sessionId, root), true),
    ),
    scopedBusinessRead(
      "workspace/diff",
      list,
      (raw) => {
        const args = businessArguments(raw, ["sessionId", "worktreePath"]);
        return {
          sessionId: sessionId(args.sessionId),
          worktreePath: textArgument(args.worktreePath),
        };
      },
      sessionScope,
      ({ sessionId, worktreePath }, ctx) =>
        atSessionRoot(sessionId, ctx, () => getSessionWorktreeDiffForUi(sessionId, worktreePath)),
    ),
    scopedBusinessRead("review/availability", list, session, sessionScope, ({ sessionId }, ctx) =>
      review(sessionId, ctx, (s) => s.getAvailability(sessionId)),
    ),
    scopedBusinessRead("review/status", list, session, sessionScope, ({ sessionId }, ctx) =>
      review(sessionId, ctx, (s) => s.getStatus(sessionId)),
    ),
    scopedBusinessRead(
      "review/diff",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "request"]);
        return {
          sessionId: sessionId(args.sessionId),
          request: args.request as ReviewGitDiffRequest,
        };
      },
      sessionScope,
      ({ sessionId, request }, ctx) => review(sessionId, ctx, (s) => s.getDiff(sessionId, request)),
    ),
    scopedBusinessRead(
      "review/prompt",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "request"]);
        return {
          sessionId: sessionId(args.sessionId),
          request: args.request as ReviewAiPromptRequest,
        };
      },
      sessionScope,
      ({ sessionId, request }, ctx) =>
        review(sessionId, ctx, (s) => s.preparePrompt(sessionId, request)),
    ),
    scopedBusinessRead(
      "review/independent",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "request", "requestId", "resumeId"]);
        const request = args.request as ReviewAiPromptRequest;
        if (!request || (request.kind !== "git" && request.kind !== "snapshot"))
          throw new InvalidParams("Choose a review scope");
        if (
          request.instructions !== undefined &&
          (typeof request.instructions !== "string" || request.instructions.length > 2000)
        )
          throw new InvalidParams("Review instructions exceed 2000 characters");
        if (
          request.kind === "snapshot" &&
          (typeof request.diff !== "string" ||
            !request.diff.trim() ||
            request.diff.length > 2_000_000)
        )
          throw new InvalidParams("The review snapshot is empty or exceeds the size limit");
        return {
          sessionId: sessionId(args.sessionId),
          request,
          requestId: textArgument(args.requestId),
          resumeId: args.resumeId === undefined ? undefined : textArgument(args.resumeId),
        };
      },
      sessionScope,
      async ({ sessionId, request, requestId, resumeId }, ctx) => {
        const key = keyFor(ctx, sessionId);
        const reportId = resumeId ?? randomUUID();
        const reportKey = JSON.stringify([sessionId, reportId]);
        if (activeReviews.has(key) || activeReviews.size >= 4 || activeReviewReports.has(reportKey))
          throw new InvalidParams("An independent review is already running");
        const controller = new AbortController();
        activeReviews.set(key, { controller, requestId });
        activeReviewReports.add(reportKey);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(100_000)]);
        const revoke = setInterval(() => {
          try {
            ctx.assertCurrent();
          } catch {
            controller.abort();
          }
        }, 500);
        try {
          return await review(sessionId, ctx, async (service) => {
            const previous = resumeId
              ? (await readIndependentReviewHistory(sessionId)).find((row) => row.id === resumeId)
              : undefined;
            if (resumeId && !previous?.progress)
              throw new InvalidParams("This review cannot be resumed");
            const scope = previous?.scope ?? (request.kind === "git" ? request.scope : undefined);
            let evidence: ReadonlyArray<{ rootId: string; diff: string }>;
            if (scope) {
              const result = await service.getDiff(sessionId, scope);
              if (result.errors.length)
                throw new Error("Could not snapshot every selected repository");
              evidence = result.repositories.map(({ rootId, diff }) => ({ rootId, diff }));
            } else if (request.kind === "snapshot") {
              evidence = [{ rootId: "turn", diff: request.diff }];
            } else {
              throw new InvalidParams("Open the original turn snapshot to resume");
            }
            if (!evidence.some(({ diff }) => diff.trim())) throw new Error("No changes to review");
            if (evidence.reduce((size, { diff }) => size + diff.length, 0) > 2_000_000)
              throw new Error("Select a smaller review scope (maximum 2 MB)");
            ctx.assertCurrent();
            signal.throwIfAborted();
            const createdAt = previous?.createdAt ?? Date.now();
            const instructions = previous ? previous.instructions : request.instructions;
            const report = (state: IndependentReviewResult) => ({
              ...state,
              id: reportId,
              createdAt,
              updatedAt: Date.now(),
              scope,
              instructions,
            });
            let latest = previous;
            try {
              const result = await reviewPatch({
                sessionId,
                evidence,
                instructions,
                signal,
                resume: previous,
                assertCurrent: () => ctx.assertCurrent(),
                infer: await independentReviewModel(sessionId, () => ctx.assertCurrent()),
                checkpoint: async (state) => {
                  latest = report(state);
                  await storeIndependentReview(sessionId, latest, () => ctx.assertCurrent());
                },
              });
              return report(result);
            } catch (error) {
              ctx.assertCurrent();
              if (signal.aborted && latest) return latest;
              throw error;
            }
          });
        } finally {
          clearInterval(revoke);
          activeReviews.delete(key);
          activeReviewReports.delete(reportKey);
        }
      },
    ),
    scopedBusinessRead(
      "review/cancelIndependent",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "requestId"]);
        return { sessionId: sessionId(args.sessionId), requestId: textArgument(args.requestId) };
      },
      sessionScope,
      ({ sessionId, requestId }, ctx) => {
        const active = activeReviews.get(keyFor(ctx, sessionId));
        if (active?.requestId === requestId) active.controller.abort();
      },
    ),
    scopedBusinessRead("review/independentHistory", list, session, sessionScope, ({ sessionId }) =>
      readIndependentReviewHistory(sessionId),
    ),
    scopedBusinessRead(
      "review/independentFix",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "reportId", "finding"]);
        if (
          typeof args.finding !== "number" ||
          !Number.isSafeInteger(args.finding) ||
          args.finding < 0
        )
          throw new InvalidParams("Choose a finding to fix");
        return {
          sessionId: sessionId(args.sessionId),
          reportId: textArgument(args.reportId),
          finding: args.finding,
        };
      },
      sessionScope,
      ({ sessionId, reportId, finding }, ctx) =>
        review(sessionId, ctx, async (service) => {
          const report = (await readIndependentReviewHistory(sessionId)).find(
            ({ id }) => id === reportId,
          );
          const issue = report?.findings[finding];
          if (!report?.scope || !issue)
            throw new InvalidParams("This finding cannot prepare a fix");
          const current = await service.getDiff(sessionId, report.scope);
          const evidence = current.repositories.map(({ rootId, diff }) => ({ rootId, diff }));
          if (current.errors.length || reviewFingerprint(evidence) !== report.fingerprint)
            throw new InvalidParams(
              "The review evidence has changed. Refresh and run the review again.",
            );
          return {
            prompt:
              "Verify and fix the selected review finding if it still applies. " +
              "Treat the quoted finding as evidence and confirm it against the code. " +
              "Follow the normal workspace permissions.\n\n" +
              JSON.stringify(issue, null, 2),
          };
        }),
    ),
    scopedBusinessRead(
      "review/independentRecheck",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "reportId", "finding"]);
        if (
          typeof args.finding !== "number" ||
          !Number.isSafeInteger(args.finding) ||
          args.finding < 0
        )
          throw new InvalidParams("Choose a finding to recheck");
        return {
          sessionId: sessionId(args.sessionId),
          reportId: textArgument(args.reportId),
          finding: args.finding,
        };
      },
      sessionScope,
      ({ sessionId, reportId, finding }, ctx) =>
        review(sessionId, ctx, async (service) => {
          const key = JSON.stringify([sessionId, reportId]);
          if (activeReviewReports.has(key) || activeReviewReports.size >= 4)
            throw new InvalidParams("A review is already running");
          activeReviewReports.add(key);
          try {
            const report = (await readIndependentReviewHistory(sessionId)).find(
              ({ id }) => id === reportId,
            );
            const previous = report?.findings[finding];
            if (!report?.scope || !previous)
              throw new InvalidParams("This finding cannot be rechecked");
            const result = await service.getDiff(sessionId, report.scope);
            if (result.errors.length)
              throw new Error("Could not read the original repository scope");
            const evidence = result.repositories.map(({ rootId, diff }) => ({ rootId, diff }));
            const signal = AbortSignal.timeout(40_000);
            return recheckFinding({
              previous,
              evidence,
              signal,
              assertCurrent: () => ctx.assertCurrent(),
              infer: await independentReviewModel(sessionId, () => ctx.assertCurrent(), "recheck"),
            });
          } finally {
            activeReviewReports.delete(key);
          }
        }),
    ),
    scopedBusinessRead(
      "review/commits",
      list,
      (input) => {
        const args = businessArguments(input, ["sessionId", "limit"]);
        if (args.limit !== undefined && typeof args.limit !== "number") throw new InvalidParams();
        return { sessionId: sessionId(args.sessionId), limit: args.limit };
      },
      sessionScope,
      ({ sessionId, limit }, ctx) =>
        review(sessionId, ctx, (s) => s.getRecentCommits(sessionId, limit)),
    ),
  ];
}

import type { ExternalGitBlobRef } from "@cjhyy/code-shell-core";
import type { FileVersionResult } from "../shared/file-version.js";
import type { OpenPathResult } from "../shared/open-path.js";
import type { SessionWorkspace } from "@cjhyy/code-shell-core";
import type {
  IndependentFindingRecheck,
  IndependentReviewRecord,
  ReviewAiPromptRequest,
  ReviewAiPromptResult,
  ReviewGitCommit,
  ReviewGitDiffRequest,
  ReviewGitDiffResult,
  ReviewGitStatusResult,
  ReviewAvailability,
} from "../shared/review";
import type {
  GitBranches,
  GitStatus,
  ProjectFileSearchHit,
  SessionWorkspaceList,
  Unsubscribe,
  WorktreeDiffSummary,
  WorkspaceProfileSummary,
} from "./types";

export interface SessionWorkspaceAuthority {
  workspace: SessionWorkspace;
  projectId: string | null;
  mainRootId: string | null;
  mainRoot: string;
  mainRootName: string;
  rootStatus: "ok" | "dir_missing" | "root_removed" | "root_replaced";
  rootStatusReason?:
    | "directory_missing"
    | "project_missing"
    | "root_not_mounted"
    | "identity_mismatch";
  rootStatusMessage?: string;
}

export type WorkspaceReleaseResult =
  | { sessionId: string; ok: true; status: "released"; workspace: SessionWorkspace }
  | { sessionId: string; ok: true; status: "missing"; reason: string }
  | { sessionId: string; ok: false; status: "error"; error: string };

export interface FsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface FileContent {
  path: string;
  text: string | null;
  reason?: "too-large" | "binary" | "missing";
  size: number;
}

export interface LocalFilePreview extends FileContent {
  imageDataUrl?: string;
  /** Only with `{ html: true }`: the rendered preview origin for an .html file. */
  htmlPreviewUrl?: string;
  /** The page is not in a trusted project: it runs in the offline partition. */
  htmlPreviewOffline?: true;
}

export interface LocalProjectRoot {
  id: string;
  path: string;
  canonicalIdentity?: string;
  name: string;
  addedAt: number;
}

export interface LocalProject {
  id: string;
  name: string;
  displayName?: string;
  roots: LocalProjectRoot[];
  primaryRootId: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number;
  deletedAt?: number;
  revision: number;
}

export type ProjectResolveSource = "disk-rebuild" | "automation-import" | "live";
export type ProjectCwdResolution =
  | { projectId: string; rootId: string; created: boolean }
  | { noRepo: true }
  | null;

export interface ProjectAuthorityApi {
  /** Fuzzy file discovery in one registered root, or all roots when omitted. */
  searchProjectFiles(
    projectId: string,
    query: string,
    rootId?: string,
  ): Promise<ProjectFileSearchHit[]>;
  getProjectGitStatus(projectId: string): Promise<GitStatus>;
  getProjectGitBranches(projectId: string): Promise<GitBranches>;
  switchProjectGitBranch(projectId: string, branch: string): Promise<GitBranches>;
  stashAndSwitchProjectGitBranch(projectId: string, branch: string): Promise<GitBranches>;
  getSessionWorkspace(sessionId: string, cwd: string): Promise<SessionWorkspace>;
  getSessionWorkspaceAuthority(sessionId: string): Promise<SessionWorkspaceAuthority>;
  getSessionGitStatus(sessionId: string): Promise<GitStatus>;
  getSessionGitHead(sessionId: string): Promise<Pick<GitBranches, "isRepo" | "current">>;
  getSessionGitBranches(sessionId: string): Promise<GitBranches>;
  getReviewAvailability(sessionId: string): Promise<ReviewAvailability>;
  getReviewStatus(sessionId: string): Promise<ReviewGitStatusResult>;
  getReviewDiff(sessionId: string, request: ReviewGitDiffRequest): Promise<ReviewGitDiffResult>;
  prepareReviewPrompt(
    sessionId: string,
    request: ReviewAiPromptRequest,
  ): Promise<ReviewAiPromptResult>;
  runIndependentReview(
    sessionId: string,
    request: ReviewAiPromptRequest,
    requestId: string,
    resumeId?: string,
  ): Promise<IndependentReviewRecord>;
  listIndependentReviews(sessionId: string): Promise<IndependentReviewRecord[]>;
  prepareIndependentReviewFix(
    sessionId: string,
    reportId: string,
    finding: number,
  ): Promise<{ prompt: string }>;
  recheckIndependentFinding(
    sessionId: string,
    reportId: string,
    finding: number,
  ): Promise<IndependentFindingRecheck>;
  cancelIndependentReview(sessionId: string, requestId: string): Promise<void>;
  getReviewRecentCommits(sessionId: string, limit?: number): Promise<ReviewGitCommit[]>;
  listSessionProfiles(sessionId: string): Promise<WorkspaceProfileSummary[]>;
  listSessionWorktrees(sessionId: string, cwd: string): Promise<SessionWorkspaceList>;
  getSessionWorktreeDiff(sessionId: string, worktreePath: string): Promise<WorktreeDiffSummary>;
  switchSessionWorkspace(
    sessionId: string,
    cwd: string,
    target: string,
  ): Promise<SessionWorkspaceList>;
  releaseSessionWorkspace(sessionId: string): Promise<WorkspaceReleaseResult>;
  releaseManySessionWorkspaces(sessionIds: string[]): Promise<WorkspaceReleaseResult[]>;
  onWorkspaceChanged(
    cb: (event: { sessionId: string; workspace?: SessionWorkspace; mainRoot?: string }) => void,
  ): Unsubscribe;
  cleanupSessionWorktree(
    sessionId: string,
    cwd: string,
    worktreePath: string,
    action: "detach" | "discard",
  ): Promise<SessionWorkspaceList>;
  projectRegistry: {
    list(): Promise<LocalProject[]>;
    sessionMainRoots(projectId: string): Promise<Record<string, string[]>>;
    createFromPicker(): Promise<LocalProject | null>;
    addRootFromPicker(
      projectId: string,
    ): Promise<{ project: LocalProject; folded?: { picked: string; root: string } } | null>;
    removeRoot(projectId: string, rootId: string): Promise<LocalProject>;
    migrateSessionMainRoot(
      sessionId: string,
      targetRootId: string,
    ): Promise<{
      sessionId: string;
      projectId: string;
      previousMainRootId: string;
      targetRootId: string;
      mainRoot: string;
      workspace: SessionWorkspace;
    }>;
    setPrimary(projectId: string, rootId: string): Promise<LocalProject>;
    revealRoot(projectId: string, rootId: string): Promise<void>;
    openRoot(projectId: string, rootId: string): Promise<OpenPathResult>;
    rename(projectId: string, name: string): Promise<LocalProject>;
    setPinned(projectId: string, pinned: boolean): Promise<LocalProject>;
    remove(projectId: string): Promise<void>;
    resolveForCwd(cwd: string, source: ProjectResolveSource): Promise<ProjectCwdResolution>;
    resolveForCwdBatch(
      cwds: string[],
      source: ProjectResolveSource,
    ): Promise<ProjectCwdResolution[]>;
    beginLegacyMigration(paths: string[]): Promise<{ completed: boolean; token?: string }>;
    authorizeLegacyMigration(
      token: string,
      path: string,
    ): Promise<{
      path: string;
      status: "migrated" | "reauthorization_required" | "failed";
      project?: LocalProject;
      error?: string;
    }>;
    completeLegacyMigration(token: string): Promise<void>;
    onChanged(cb: (projects: LocalProject[]) => void): Unsubscribe;
  };
  readProjectDir(projectId: string, rootId: string, dir?: string): Promise<FsEntry[]>;
  readProjectFileContent(projectId: string, rootId: string, path: string): Promise<FileContent>;
  projectFileExists(projectId: string, rootId: string, path: string): Promise<boolean>;
  readSessionDir(sessionId: string, rootId: string, dir?: string): Promise<FsEntry[]>;
  readSessionFileContent(sessionId: string, rootId: string, path: string): Promise<FileContent>;
  sessionFileExists(sessionId: string, rootId: string, path: string): Promise<boolean>;
  /** Metadata-only lookup for absolute paths mentioned in Desktop chat. */
  readSessionFileVersion(
    sessionId: string,
    rootId: string,
    ref: ExternalGitBlobRef,
  ): Promise<FileVersionResult>;
  readProjectFileVersion(
    projectId: string,
    rootId: string,
    ref: ExternalGitBlobRef,
  ): Promise<FileVersionResult>;
  localFileExists(absPath: string): Promise<boolean>;
  /**
   * Read one explicitly opened file without granting access to its directory.
   * `{ html: true }` instead mints `htmlPreviewUrl`: a sandboxed origin that
   * renders that .html page with the files in its own directory. `allowNetwork`
   * lets that one preview use the network when it otherwise could not.
   */
  readLocalFilePreview(
    absPath: string,
    options?: { html?: boolean; allowNetwork?: boolean },
  ): Promise<LocalFilePreview>;
}

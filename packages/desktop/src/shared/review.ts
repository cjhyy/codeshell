export interface ReviewRepositoryIdentity {
  /** Stable representative mounted root; the Session main root wins when present. */
  rootId: string;
  /** Every mounted root folded into this canonical Git repository. */
  rootIds: string[];
  /** Main-resolved canonical Git toplevel. Never accepted from the renderer. */
  repoRoot: string;
}

export interface ReviewRepositoryError extends Partial<ReviewRepositoryIdentity> {
  operation: "discover" | "status" | "diff" | "recent-commits";
  rootId: string;
  rootIds: string[];
  rootPath?: string;
  message: string;
}

export interface ReviewGitStatusEntry {
  code: string;
  path: string;
  rootId: string;
  repoRoot: string;
}

export interface ReviewGitStatusRepository extends ReviewRepositoryIdentity {
  branch: string | null;
  entries: ReviewGitStatusEntry[];
  clean: boolean;
}

export interface ReviewGitStatusResult {
  repositories: ReviewGitStatusRepository[];
  errors: ReviewRepositoryError[];
}

export type ReviewAvailability = "available" | "unavailable" | "error";

/** Older Hosts expose repository discovery as part of their full status response. */
export function reviewAvailabilityFromStatus(result: ReviewGitStatusResult): ReviewAvailability {
  if (result.repositories.length || result.errors.some((error) => !!error.repoRoot))
    return "available";
  return result.errors.length ? "error" : "unavailable";
}

export type ReviewGitDiffRequest =
  | { kind: "working"; mode: "unstaged" | "staged" | "all" }
  | { kind: "branch" }
  | { kind: "committed"; rootId?: string; commitHash?: string }
  | {
      kind: "delivery";
      childSessionId: string;
      deliveryId: string;
      includeArchivedEvidence?: boolean;
    }
  | {
      kind: "drive-delivery";
      jobId: string;
      startedAt: number;
      includeArchivedEvidence?: boolean;
    };

export interface ReviewDeliveryDetails {
  worktree: string;
  branch: string;
  baseRef: string;
  headRef: string;
  hasUncommittedChanges: boolean;
  totalFiles: number;
  omittedArchivedEvidence: number;
}

export interface ReviewGitDiffRepository extends ReviewRepositoryIdentity {
  diff: string;
  delivery?: ReviewDeliveryDetails;
}

export interface ReviewGitDiffResult {
  repositories: ReviewGitDiffRepository[];
  errors: ReviewRepositoryError[];
}

export interface ReviewGitCommit extends ReviewRepositoryIdentity {
  hash: string;
  shortHash: string;
  subject: string;
  relativeDate: string;
}

/** Read-only preparation; executing this draft remains a normal chat turn. */
export type ReviewAiPromptRequest = (
  | { kind: "git"; scope: ReviewGitDiffRequest }
  | { kind: "snapshot"; diff: string; label?: string }
) & { instructions?: string };

export interface ReviewAiPromptResult {
  prompt: string;
  /** The draft explicitly reports incomplete coverage when this is true. */
  truncated: boolean;
}

export interface IndependentReviewFinding {
  priority: "P1" | "P2" | "P3";
  title: string;
  scenario: string;
  remedy: string;
  rootId: string;
  path: string;
  side: "before" | "after";
  line: number;
}

export interface IndependentReviewResult {
  progress?: {
    version: 1;
    totalBatches: number;
    completed: number[];
    failed: number[];
  };
  fingerprint: string;
  findings: IndependentReviewFinding[];
  completedBatches: number;
  skippedHunks: number;
  filesWithoutHunks: number;
  failedBatches: number;
  findingsLimited?: boolean;
}

export interface IndependentReviewRecord extends IndependentReviewResult {
  id: string;
  createdAt: number;
  updatedAt?: number;
  instructions?: string;
  scope?: ReviewGitDiffRequest;
}

export interface IndependentFindingRecheck {
  status: "resolved" | "still-present" | "evidence-changed";
  detail?: string;
  line?: number;
}

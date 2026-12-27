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
  /** Not read: the folder's own Git configuration runs programs, and it is not trusted. */
  needsTrust?: boolean;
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

export const DELIVERY_PAGE_SIZE = 64;

export interface ReviewDeliveryPage {
  offset: number;
  /** Allow inspection of neighboring files when an aggregate patch exceeds the byte budget. */
  single?: true;
  filter: "all" | "only" | "exclude";
  /** Literal substring of deleted paths. Never interpreted as a Git pathspec. */
  path: string;
}

export type ShellDeliverySelector = { workRef: string; startedAt: number };
export type ShellDeliverySummary = ShellDeliverySelector & { shellId: string };

export type ReviewDeliveryRequest =
  | ({ kind: "shell-delivery"; page?: ReviewDeliveryPage } & ShellDeliverySelector)
  | { kind: "delivery"; childSessionId: string; deliveryId: string; page?: ReviewDeliveryPage }
  | { kind: "drive-delivery"; jobId: string; startedAt: number; page?: ReviewDeliveryPage };

export type ReviewGitDiffRequest =
  | { kind: "working"; mode: "unstaged" | "staged" | "all" }
  | { kind: "branch" }
  | { kind: "committed"; rootId?: string; commitHash?: string }
  | ReviewDeliveryRequest;

export interface ReviewDeliveryDetails {
  /** Primary Session checkout, which can differ from the authorized repository used for reading. */
  sessionRoot?: string;
  worktree: string;
  branch: string;
  baseRef: string;
  headRef: string;
  hasUncommittedChanges: boolean;
  totalFiles: number;
  page?: { offset: number; shown: number; matches: number; deletions: number };
  pageError?: string;
}

export interface ReviewGitTarget {
  branch: string | null;
  /** Full object ids or EMPTY, INDEX and WORKTREE for non-commit endpoints. */
  baseRef: string;
  headRef: string;
}

export interface ReviewGitDiffRepository extends ReviewRepositoryIdentity {
  diff: string;
  target?: ReviewGitTarget;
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

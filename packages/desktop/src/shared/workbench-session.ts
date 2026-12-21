export const NO_REPO_KEY = "__no_repo__";

/** Lightweight sidebar metadata shared by Main and renderer. Chat history stays in Session files. */

export interface SessionSummary {
  /** Host Session id or the one-use id of a local draft. */
  id: string;
  directory?: import("@cjhyy/code-shell-core/session-v2").SessionDirectoryEntry;
  title: string;
  /** True once the user manually renamed this session — blocks LLM auto-title overwrite. */
  titleManual?: boolean;
  createdAt: number;
  updatedAt: number;
  /** True when the user has archived this session — hidden from the
   *  main list, accessible under a collapsed "已归档" group. */
  archived?: boolean;
  /** Pinned sessions stay at the front of their project's sidebar list. */
  pinned?: boolean;
  /** Set when the Host has admitted this id. */
  engineSessionId?: string;
  /** Local draft awaiting its first engine binding. */
  pendingFirstRun?: boolean;
  /**
   * Team this Session was summoned as part of, and its role in it. Set once at
   * creation; lets the sidebar show which Sessions belong together instead of
   * leaving the user to infer it from titles.
   */
  teamId?: string;
  teamRole?: "lead" | "member";
  /** Unsent draft only. The Host owns the brief after registration. */
  sessionBrief?: string;
  /** Current, switchable digital-human identity for this project Session. */
  workspaceProfile?: string;
  /**
   * Core's three-state choice. Absent on older rows, which read as a named
   * choice when `workspaceProfile` is set and as project inheritance otherwise.
   */
  profileChoice?: import("@cjhyy/code-shell-core").SessionState["profileChoice"];
  /** Where the first run's execution model came from: explicit Session pick, profile preference, or default. */
  modelSource?: "session" | "profile" | "default";
  /** "automation" when imported from a cron run; absent for manual chats. */
  source?: "automation";
  /** RunStore run id, when source === "automation" — used for unified delete. */
  runId?: string;
  /** Run state in the latest authorized directory. */
  runStatus?: string;
  /** Cron job id that owns this automation run, when known (live-announced
   *  sessions). Lets delete cancel a still-running run via
   *  cancelAutomationRun(cronJobId) before removing the on-disk session dir. */
  cronJobId?: string;
}

export interface SessionIndex {
  /** Sessions ordered most-recently-updated first. */
  sessions: SessionSummary[];
  activeSessionId: string | null;
  /** Optional label for non-workbench views. */
  deletedProjectLabel?: string;
}

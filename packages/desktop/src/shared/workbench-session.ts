export const NO_REPO_KEY = "__no_repo__";

/** Display only, scoped to one launch. No dispatch authority. */
export interface TeamView {
  launchId?: string;
  leadOnly?: true;
  /** Reconstructed from the authorized directory, without the original plan. */
  restored?: boolean;
  /** Public profile roster for the mention editor. No unpublished Session addresses. */
  directoryGroup?: {
    group: import("@cjhyy/code-shell-core/session-v2").BotGroup;
    unavailable: string[];
    unrelayable?: string[];
  };
  /** Profiles whose requests the lead cannot relay. They stay in the member's own chat. */
  unrelayable?: string[];
  /** A visible Session can identify its profile even if its catalog is unavailable here. */
  usingProfileIds?: boolean;
  unavailable?: number;
  name: string;
  leadSessionId: string;
  roster: import("./digital-human-team-briefing").TeamMemberSlot[];
  steps?: import("./digital-human-team").TeamWorkflowStep[];
}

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
  teamView?: TeamView;
  /** Unsent draft only. The Host owns the brief after registration. */
  sessionBrief?: string;
  /** Unregistered local drafts only. Bound by the Host on the lead's first input. */
  botDraft?: {
    team: import("./digital-human-team").DigitalHumanTeam;
    teamId: string;
    ids: string[];
    expectedLabels?: string[];
    leadOnly?: true;
    goal?: string;
  };
  /** Participants and optional steps for the unsent coordinator draft. */
  sessionMessagePlan?: import("@cjhyy/code-shell-core").SessionState["sessionMessagePlan"];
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
  /** Legacy run id, when source === "automation" — used for unified delete. */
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

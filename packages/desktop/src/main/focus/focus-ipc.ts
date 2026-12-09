import {
  focusEditInput,
  focusViewQuery,
  type FocusLogCall,
  type FocusLogResult,
  type FocusOrganizeStatus,
} from "../../shared/focus-log.js";
import {
  focusWeekRequest,
  type FocusWeekChoice,
  type FocusWeekStatus,
} from "../../shared/focus-week.js";

/** The log on the Host's storage thread, typed by call. */
export type FocusLog = <C extends FocusLogCall>(call: C) => Promise<FocusLogResult<C>>;

/** Focus operations a window may ask for whether or not the task inbox is enabled. */
export type FocusOperation = "read" | "edit" | "organize" | "week";

export function createFocusActions(deps: {
  log: FocusLog;
  organizer: { start(trigger: "manual"): Promise<unknown>; status(): FocusOrganizeStatus };
  weekly: { start(choice: FocusWeekChoice): Promise<unknown>; status(): FocusWeekStatus };
  /** Stored Focus data changed; windows read again. */
  changed(): void;
}): Record<FocusOperation, (input: unknown) => Promise<unknown>> {
  return {
    /** One view of the log: the overview, one Focus, the day reports or the newest week report. */
    read: async (input) => deps.log({ type: "read", query: focusViewQuery(input) }),
    /** A change the owner made. A stale revision answers with the newer item and stores nothing. */
    edit: async (input) => {
      const reply = await deps.log({ type: "edit", edit: focusEditInput(input) });
      if (reply.status === "saved") deps.changed();
      return reply;
    },
    /** "start" begins a run or joins the one in flight; both answer with the status at once. */
    organize: async (input) => {
      if (input !== "start" && input !== "status") throw Error("Invalid Focus organize request");
      if (input === "start") void deps.organizer.start("manual").catch(() => undefined);
      return deps.organizer.status();
    },
    /** This or last week's report: like organize, it answers with the status at once. */
    week: async (input) => {
      const request = focusWeekRequest(input);
      if (request !== "status") void deps.weekly.start(request.week).catch(() => undefined);
      return deps.weekly.status();
    },
  };
}

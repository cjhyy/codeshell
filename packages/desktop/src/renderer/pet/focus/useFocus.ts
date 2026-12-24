import React from "react";
import type { TaskInboxApi } from "../../../preload/task-inbox-api";
import type {
  FocusEditInput,
  FocusItem,
  FocusLogResult,
  FocusOrganizeStatus,
  FocusOverview,
  FocusViewQuery,
} from "@cjhyy/code-shell-pet/browser";
import { useT } from "../../i18n";
import { useToast } from "../../ui/ToastProvider";
import { focusErrorText, focusRefusalText } from "./focusText";

type FocusApi = Required<
  Pick<TaskInboxApi, "focusRead" | "focusEdit" | "focusOrganize" | "onFocusChanged">
>;

/** The window's Focus calls; null in a window without them. */
function focusApi(): FocusApi | null {
  const inbox = window.codeshell?.taskInbox;
  return inbox?.focusRead && inbox.focusEdit && inbox.focusOrganize && inbox.onFocusChanged
    ? (inbox as FocusApi)
    : null;
}

/**
 * How one change went. `stale`: the Focus had moved on, nothing was stored and
 * its newer version is shown now. `failed`: refused, or not saved at all. The
 * toast has already said so in both cases.
 */
export type FocusEditOutcome =
  | { status: "saved"; item?: FocusItem }
  | { status: "stale" }
  | { status: "failed" };

export interface FocusData {
  /** False in a window without the Focus calls. */
  available: boolean;
  overview: FocusOverview | null;
  organize: FocusOrganizeStatus | null;
  /**
   * Why the last read failed, in the call's own words, for debugging; a view
   * says it in its own language. The next good read clears it.
   */
  error: string | null;
  /**
   * Counts Main's change notices (and stale edits). Views that read more than
   * the overview read again when it moves.
   */
  version: number;
  reload(): void;
  /** Starts a run, or joins the one in flight. */
  organizeNow(): Promise<void>;
  /** Saves one change. */
  edit(input: FocusEditInput): Promise<FocusEditOutcome>;
}

/** The overview with one Focus as the log just returned it; a newer version already shown stays. */
function withItem(overview: FocusOverview | null, item: FocusItem): FocusOverview | null {
  if (!overview?.items.some((entry) => entry.id === item.id && entry.revision < item.revision))
    return overview;
  return {
    ...overview,
    items: overview.items.map((entry) => (entry.id === item.id ? { ...entry, ...item } : entry)),
  };
}

/**
 * The overview and organize status while `active`. Read once when it becomes
 * active, then again only when Main says Focus data changed: no polling.
 */
export function useFocus(active: boolean): FocusData {
  const { t } = useT();
  const toast = useToast();
  const [overview, setOverview] = React.useState<FocusOverview | null>(null);
  const [organize, setOrganize] = React.useState<FocusOrganizeStatus | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [version, setVersion] = React.useState(0);
  /** Only the newest read may land. */
  const sequence = React.useRef(0);

  const load = React.useCallback(async () => {
    const api = focusApi();
    if (!api) return;
    const id = ++sequence.current;
    try {
      const [nextOverview, nextOrganize] = await Promise.all([
        api.focusRead({ view: "overview" }),
        api.focusOrganize("status"),
      ]);
      if (id !== sequence.current) return;
      setOverview(nextOverview);
      setOrganize(nextOrganize);
      setError(null);
    } catch (cause) {
      if (id === sequence.current) setError(focusErrorText(cause));
    }
  }, []);

  React.useEffect(() => {
    const api = focusApi();
    if (!active || !api) return;
    void load();
    const off = api.onFocusChanged(() => {
      setVersion((value) => value + 1);
      void load();
    });
    return () => {
      off();
      // A read still in flight belongs to a view that is no longer shown.
      sequence.current += 1;
    };
  }, [active, load]);

  const organizeNow = React.useCallback(async () => {
    const api = focusApi();
    if (!api) return;
    try {
      const status = await api.focusOrganize("start");
      setOrganize(status);
      // A read that started before the run would show it idle; reading again
      // replaces that read without losing the Focuses it was bringing.
      void load();
    } catch {
      // What the call threw is the Host's own English: the window says it in its language.
      toast({ message: t("focus.organize.startFailed"), variant: "error" });
    }
  }, [load, t, toast]);

  const edit = React.useCallback(
    async (input: FocusEditInput): Promise<FocusEditOutcome> => {
      const api = focusApi();
      if (!api) return { status: "failed" };
      try {
        const reply = await api.focusEdit(input);
        // What the log returned is shown at once; the read Main's notice asks for brings the rest.
        if (reply.status !== "refused" && reply.item) {
          const item = reply.item;
          setOverview((current) => withItem(current, item));
        }
        if (reply.status === "saved")
          return reply.item ? { status: "saved", item: reply.item } : { status: "saved" };
        if (reply.status === "stale") {
          toast({ message: t("focus.edit.stale") });
          setVersion((value) => value + 1);
          void load();
          return { status: "stale" };
        }
        toast({ message: focusRefusalText(t, reply.reason), variant: "error" });
      } catch {
        toast({ message: t("focus.edit.failed"), variant: "error" });
      }
      return { status: "failed" };
    },
    [load, t, toast],
  );

  return {
    available: focusApi() !== null,
    overview,
    organize,
    error,
    version,
    reload: () => void load(),
    organizeNow,
    edit,
  };
}

type FocusPageQuery = Exclude<FocusViewQuery, { view: "overview" }>;

/**
 * One Focus or the day reports, read when the query changes, again each time
 * `version` moves, and on `retry`. The last page stays shown while the next one loads.
 */
export function useFocusView<Q extends FocusPageQuery>(query: Q, version: number) {
  const key = JSON.stringify(query);
  const [state, setState] = React.useState<{
    view: FocusLogResult<{ type: "read"; query: Q }> | null;
    /** As FocusData's: the call's own words, never shown. */
    error: string | null;
  }>({ view: null, error: null });
  /** Moved by `retry`: the same query is read again. */
  const [attempt, setAttempt] = React.useState(0);
  const sequence = React.useRef(0);
  React.useEffect(() => {
    const api = focusApi();
    if (!api) return;
    const id = ++sequence.current;
    api.focusRead(JSON.parse(key) as Q).then(
      (view) => {
        if (id === sequence.current) setState({ view, error: null });
      },
      (cause: unknown) => {
        if (id === sequence.current)
          setState((current) => ({ ...current, error: focusErrorText(cause) }));
      },
    );
    return () => {
      sequence.current += 1;
    };
  }, [key, version, attempt]);
  const retry = React.useCallback(() => setAttempt((value) => value + 1), []);
  return { ...state, retry };
}

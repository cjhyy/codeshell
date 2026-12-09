import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApprovalLogCursor,
  ApprovalLogQuery,
  ApprovalLogRecord,
  ApprovalLogResult,
  ApprovalLogVia,
} from "../../shared/approval-log";

export const APPROVAL_LOG_PAGE_SIZE = 50;
/** The most a single read may ask the Host for (`approvalLog/list`'s own limit). */
const MAX_READ = 500;
/** The Host records a decision a moment after it reports the request ended. */
const SETTLE_MS = 1_000;

export interface ApprovalLogFilters {
  via?: ApprovalLogVia["kind"];
  result?: ApprovalLogResult;
}

export interface ApprovalLogOptions {
  /** Runs once before the first read of each mount: the window's one-time import. */
  prepare?: () => Promise<unknown>;
  settleMs?: number;
}

export interface ApprovalLogState {
  status: "loading" | "ready" | "failed";
  /** What has been read so far, newest first; kept while a later read fails. */
  records: ApprovalLogRecord[];
  unreadable: number;
  more: boolean;
  loadingMore: boolean;
  error?: string;
  loadMore(): void;
  /** Read again from the newest record, as many as are shown now. */
  refresh(): void;
  /** A decision was accepted: read now, and once more when the Host has had time to record it. */
  settle(): void;
}

function readPage(query: ApprovalLogQuery) {
  const log = window.codeshell?.approvalLog;
  if (typeof log?.list !== "function") return Promise.reject(new Error("Approval log unavailable"));
  return log.list(query);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The approval log as the approvals page shows it: pages read from the Host,
 * filtered there. It reads on mount, when the filters change, when asked to
 * refresh or settle, and when the window gains focus. It never polls.
 */
export function useApprovalLog(
  filters: ApprovalLogFilters,
  options: ApprovalLogOptions = {},
): ApprovalLogState {
  const { via, result } = filters;
  const [state, setState] = useState<{
    status: ApprovalLogState["status"];
    records: ApprovalLogRecord[];
    unreadable: number;
    next?: ApprovalLogCursor;
    loadingMore: boolean;
    error?: string;
  }>({ status: "loading", records: [], unreadable: 0, loadingMore: false });
  const latest = useRef(state);
  latest.current = state;
  // Each read takes a number; only the newest one's answer is applied.
  const generation = useRef(0);
  // The number of a read of the whole list (not a further page) still waiting for its answer.
  const reading = useRef(0);
  const prepare = useRef(options.prepare);
  const prepared = useRef<Promise<unknown> | undefined>(undefined);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const settleMs = options.settleMs ?? SETTLE_MS;

  const read = useCallback(
    (limit: number, reset: boolean) => {
      const ticket = ++generation.current;
      reading.current = ticket;
      const query: ApprovalLogQuery = {
        limit: Math.min(MAX_READ, Math.max(APPROVAL_LOG_PAGE_SIZE, limit)),
        ...(via ? { via } : {}),
        ...(result ? { result } : {}),
      };
      if (reset) setState({ status: "loading", records: [], unreadable: 0, loadingMore: false });
      // A retry shows that it is reading; what is shown stays until the answer.
      else
        setState((current) =>
          current.status === "failed" ? { ...current, status: "loading" } : current,
        );
      prepared.current ??= Promise.resolve()
        .then(() => prepare.current?.())
        .catch(() => undefined);
      void prepared.current
        .then(() => (ticket === generation.current ? readPage(query) : undefined))
        .then(
          (page) => {
            if (reading.current === ticket) reading.current = 0;
            if (!page || ticket !== generation.current) return;
            setState({
              status: "ready",
              records: page.records,
              unreadable: page.unreadable,
              next: page.next,
              loadingMore: false,
            });
          },
          (error: unknown) => {
            if (reading.current === ticket) reading.current = 0;
            if (ticket !== generation.current) return;
            setState((current) => ({
              ...current,
              status: "failed",
              loadingMore: false,
              error: message(error),
            }));
          },
        );
    },
    [via, result],
  );

  const refresh = useCallback(() => {
    const { records, loadingMore } = latest.current;
    // A further page still loading is read with the rest: asking for it is not lost.
    read(records.length + (loadingMore ? APPROVAL_LOG_PAGE_SIZE : 0), false);
  }, [read]);

  const loadMore = useCallback(() => {
    const current = latest.current;
    if (!current.next || current.loadingMore || current.status !== "ready") return;
    // A refresh is reading the list again; a page after the old cursor would
    // replace its answer, so read the next page along with it instead.
    if (reading.current === generation.current) {
      setState((value) => ({ ...value, loadingMore: true }));
      read(current.records.length + APPROVAL_LOG_PAGE_SIZE, false);
      return;
    }
    const ticket = ++generation.current;
    const query: ApprovalLogQuery = {
      limit: APPROVAL_LOG_PAGE_SIZE,
      before: current.next,
      ...(via ? { via } : {}),
      ...(result ? { result } : {}),
    };
    setState((value) => ({ ...value, loadingMore: true }));
    readPage(query).then(
      (page) => {
        if (ticket !== generation.current) return;
        setState((value) => ({
          status: "ready",
          records: [...value.records, ...page.records],
          unreadable: page.unreadable,
          next: page.next,
          loadingMore: false,
        }));
      },
      (error: unknown) => {
        if (ticket !== generation.current) return;
        setState((value) => ({
          ...value,
          status: "failed",
          loadingMore: false,
          error: message(error),
        }));
      },
    );
  }, [read, via, result]);

  const settle = useCallback(() => {
    refresh();
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = undefined;
      refresh();
    }, settleMs);
  }, [refresh, settleMs]);

  // The first page, again whenever a filter changes.
  useEffect(() => {
    read(APPROVAL_LOG_PAGE_SIZE, true);
  }, [read]);

  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  useEffect(
    () => () => {
      // An unmounted page applies nothing and schedules nothing.
      generation.current++;
      if (settleTimer.current) clearTimeout(settleTimer.current);
    },
    [],
  );

  return {
    status: state.status,
    records: state.records,
    unreadable: state.unreadable,
    more: state.next !== undefined,
    loadingMore: state.loadingMore,
    ...(state.error !== undefined ? { error: state.error } : {}),
    loadMore,
    refresh,
    settle,
  };
}

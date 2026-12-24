import { useEffect, useRef, useState } from "react";
import { BACKGROUND_WORK_CHANGED_EVENT } from "../tool-cards/DriveAgentJobsContext";

const POLL_MS = 10_000;
const none: Readonly<Record<string, number>> = {};

/**
 * How many pieces of background work each Session still has running, as the
 * Host lists them. Display only. `refreshKey` changes when a turn starts or
 * ends, which is when work usually appears or its result arrives.
 */
export function useBackgroundSessions(refreshKey: unknown): Readonly<Record<string, number>> {
  const [counts, setCounts] = useState(none);
  const read = useRef(() => {});
  useEffect(() => {
    let disposed = false;
    let reading = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    read.current = () => {
      const list = window.codeshell?.listBackgroundWork;
      if (disposed || typeof list !== "function") return;
      if (reading) {
        again = true;
        return;
      }
      if (timer) clearTimeout(timer);
      if (document.visibilityState === "hidden") {
        timer = setTimeout(() => read.current(), POLL_MS);
        return;
      }
      reading = true;
      void list("sidebar", { scope: "all" })
        .then(
          (result) => {
            const next: Record<string, number> = {};
            for (const item of result?.items ?? []) {
              const status = item.kind === "shell" ? item.shell.status : item.status;
              if (status !== "running" && status !== "cancelling") continue;
              const id = item.sourceSession.sessionId;
              next[id] = (next[id] ?? 0) + 1;
            }
            return next;
          },
          // An unreadable list proves nothing is running no more than it proves
          // that something is: show no mark rather than a frozen one.
          () => none,
        )
        .then((next) => {
          reading = false;
          if (disposed) return;
          setCounts((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
          if (again) {
            again = false;
            read.current();
          } else if (Object.keys(next).length) timer = setTimeout(() => read.current(), POLL_MS);
        });
    };
    const onChange = () => read.current();
    window.addEventListener("codeshell:files-changed", onChange);
    window.addEventListener(BACKGROUND_WORK_CHANGED_EVENT, onChange);
    const off = window.codeshell?.taskInbox?.onChanged?.(onChange);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener("codeshell:files-changed", onChange);
      window.removeEventListener(BACKGROUND_WORK_CHANGED_EVENT, onChange);
      off?.();
    };
  }, []);
  useEffect(() => read.current(), [refreshKey]);
  return counts;
}

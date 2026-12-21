import { useEffect, useState, type ReactNode } from "react";
import { useT } from "./i18n";
import { WindowTitleBar } from "./app/WindowTitleBar";
import { connectDirectory } from "./sessions/useHistoryDirectory";
import { workbenchDirectory } from "./workbenchDirectory";

export function WorkbenchDirectoryGate({ children }: { children: ReactNode }) {
  const { t } = useT();
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    let generation = 0;
    let handle: ReturnType<typeof connectDirectory>;
    setFailed(false);
    try {
      handle = connectDirectory((listing, projects) => {
        if (!live) return;
        if (generation !== listing.generation) {
          generation = listing.generation;
          workbenchDirectory.disconnect();
        }
        if (listing.sessions && !listing.refreshing) {
          workbenchDirectory.publish(
            listing.sessions,
            window.codeshell.sessionV3!.unassignedProject,
            projects,
          );
          setReady(true);
          setFailed(false);
        } else if (!listing.refreshing && (listing.error || listing.unavailable)) {
          workbenchDirectory.disconnect();
          setFailed(true);
        }
      });
      workbenchDirectory.attach(handle.refresh);
    } catch {
      setFailed(true);
    }
    return () => {
      live = false;
      workbenchDirectory.attach();
      handle?.dispose();
    };
  }, [attempt]);
  if (ready && !failed) return children;
  return (
    <div className="flex h-screen flex-col bg-background text-sm text-foreground">
      <WindowTitleBar />
      <div className="flex flex-1 flex-col items-center justify-center gap-4">
        <p role={failed ? "alert" : "status"}>
          {t(failed ? "misc.session.loadFailed" : "misc.session.loading")}
        </p>
        {failed && (
          <button
            type="button"
            className="rounded border px-3 py-1"
            onClick={() => retry((v) => v + 1)}
          >
            {t("misc.session.retry")}
          </button>
        )}
      </div>
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "./i18n";
import { WindowTitleBar } from "./app/WindowTitleBar";
import { connectDirectory } from "./sessions/useHistoryDirectory";
import { useSessionsRestoredToast } from "./sessions/useSessionsRestoredToast";
import { workbenchDirectory } from "./workbenchDirectory";

export function WorkbenchDirectoryGate({ children }: { children: ReactNode }) {
  const { t } = useT();
  const authority = useRef<symbol | undefined>(undefined);
  const epoch = useRef(0);
  const [mounted, setMounted] = useState<number>();
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    window.addEventListener("beforeunload", workbenchDirectory.beginNavigation);
    return () => window.removeEventListener("beforeunload", workbenchDirectory.beginNavigation);
  }, []);
  useEffect(() => {
    let live = true;
    let generation: number | undefined;
    let handle: ReturnType<typeof connectDirectory>;
    setPhase("loading");
    try {
      handle = connectDirectory((listing, projects) => {
        if (!live) return;
        const client = listing.client;
        if (listing.denied || authority.current !== client?.authorityEpoch) {
          authority.current = client?.authorityEpoch;
          epoch.current++;
          workbenchDirectory.disconnect();
          setMounted(undefined);
        }
        if (generation !== listing.generation) {
          generation = listing.generation;
          workbenchDirectory.rebind();
          setPhase("loading");
        }
        if (listing.refreshing) return;
        if (listing.sessions && !listing.denied && client?.hello) {
          workbenchDirectory.publish(
            listing.sessions,
            window.codeshell.sessionV3!.unassignedProject,
            projects,
            (id) => client.isRevoked(id),
            client.hello,
          );
          setMounted(epoch.current);
          setPhase("ready");
        } else if (listing.error || listing.unavailable) {
          setPhase("failed");
        }
      });
      workbenchDirectory.attach(handle.refresh);
    } catch {
      setPhase("failed");
    }
    return () => {
      live = false;
      workbenchDirectory.attach();
      handle?.dispose();
    };
  }, [attempt]);
  useEffect(() => {
    if (phase !== "failed") return;
    // The Host may only be busy, as while it opens its ledger or restores it.
    const timer = setInterval(() => void workbenchDirectory.refresh(), 5_000);
    return () => clearInterval(timer);
  }, [phase]);
  useSessionsRestoredToast();
  const blocked = phase !== "ready";
  const failed = phase === "failed";
  return (
    <>
      {/* Unmount closes private views. Hide them until the replacement
          connection has verified the directory under the same authority. */}
      {mounted !== undefined && (
        <div key={mounted} inert={blocked} className={blocked ? "hidden" : "contents"}>
          {children}
        </div>
      )}
      {blocked && (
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
      )}
    </>
  );
}

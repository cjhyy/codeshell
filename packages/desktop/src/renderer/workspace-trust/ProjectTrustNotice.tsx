import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useT } from "../i18n/I18nProvider";
import { readWhenHostBusy } from "./readWhenHostBusy";
import { TrustGate } from "./TrustGate";
import { knownTrustLevel, rememberTrustLevel, type KnownTrustLevel } from "./trustDecisionCache";

type TrustLevel = KnownTrustLevel | "unknown";

/** The decision about a project: the last known one at once, then what Main says now. */
function useProjectTrust(projectPath: string | null | undefined) {
  const [answer, setAnswer] = useState<{ path: string; level: TrustLevel } | null>(null);
  useEffect(() => {
    if (!projectPath || !window.codeshell?.getTrust) return;
    let controller = new AbortController();
    const read = () => {
      controller.abort();
      controller = new AbortController();
      void readWhenHostBusy(() => window.codeshell.getTrust(projectPath), controller.signal).then(
        (level) => {
          rememberTrustLevel(projectPath, level);
          setAnswer({ path: projectPath, level });
        },
        () => undefined, // What was known before stays.
      );
    };
    read();
    // Main announces every trust decision on this channel, to every window.
    const unsubscribe = window.codeshell.onPanelAppsChanged?.(read);
    return () => {
      unsubscribe?.();
      controller.abort();
    };
  }, [projectPath]);
  if (!projectPath) return [undefined, setAnswer] as const;
  const level = answer?.path === projectPath ? answer.level : knownTrustLevel(projectPath);
  return [level, setAnswer] as const;
}

/** What to say after saving: `applied`, unless it takes effect only once the project is trusted. */
export function useSavedMessage(projectPath: string | null | undefined) {
  const { t } = useT();
  const [level] = useProjectTrust(projectPath);
  const waits = level === "untrusted" || level === "unknown";
  return useCallback(
    (applied: string) => (waits ? t("auto.trust.savedWaiting") : applied),
    [t, waits],
  );
}

/** Says when a project's own settings are off, and lets the user change that decision. */
export function ProjectTrustNotice({
  projectPath,
  showTrusted = false,
  className,
}: {
  projectPath: string;
  /** Keep a way back to view only on screen. */
  showTrusted?: boolean;
  className?: string;
}) {
  const { t } = useT();
  const [level, setAnswer] = useProjectTrust(projectPath);
  const [asking, setAsking] = useState<string | null>(null);
  const trusted = level === "trusted";
  if (!level || (trusted && !showTrusted)) return null;
  return (
    <div
      role="note"
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 text-xs leading-5 text-muted-foreground",
        !trusted && "rounded-lg border border-status-warn/30 bg-status-warn/5 px-3 py-2.5",
        className,
      )}
    >
      {!trusted && <AlertTriangle className="size-4 shrink-0 text-status-warn" aria-hidden />}
      <p className="min-w-0 flex-1 basis-60">
        {t(trusted ? "auto.trust.settingsOn" : "auto.trust.settingsOff")}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 text-xs"
        onClick={() => setAsking(projectPath)}
      >
        {t(trusted ? "auto.trust.change" : "auto.trust.trustProject")}
      </Button>
      <TrustGate
        projectPath={asking === projectPath ? projectPath : null}
        onDecide={(decided) => {
          setAnswer({ path: projectPath, level: decided });
          setAsking(null);
        }}
        onCancel={() => setAsking(null)}
      />
    </div>
  );
}

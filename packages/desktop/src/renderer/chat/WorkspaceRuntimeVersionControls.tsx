import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  WorkspaceVersionApi,
  WorkspaceVersionCheck,
  WorkspaceVersionChoice,
  WorkspaceVersionTarget,
} from "../../shared/workspace-runtime-version";
import { useT } from "../i18n/I18nProvider";

interface Check {
  requestId: string;
  cancelled: boolean;
}

type Feedback = { token: string; result: WorkspaceVersionCheck | { status: "cancelled" } };

function cancelCheck(api: WorkspaceVersionApi, check: Check) {
  if (check.cancelled) return;
  check.cancelled = true;
  void api({ action: "cancel", requestId: check.requestId }).catch(() => {});
}

export function WorkspaceRuntimeVersionControls({ target }: { target: WorkspaceVersionTarget }) {
  const { t } = useT();
  const api = window.codeshell.externalRuntime?.workspaceVersion;
  const [choices, setChoices] = useState<WorkspaceVersionChoice[]>([]);
  const [checking, setChecking] = useState<string>();
  const [feedback, setFeedback] = useState<Feedback>();
  const pending = useRef<Check | undefined>(undefined);


  useLayoutEffect(() => {
    if (!api) return;
    let live = true;
    let generation = 0;
    const reload = () => {
      const request = ++generation;
      void api({ action: "list", target }).then((result) => {
        if (!live || generation !== request || !Array.isArray(result)) return;
        setChoices(result);
      }).catch(() => {
        if (live && generation === request) setChoices([]);
      });
    };
    const unsubscribe = window.codeshell.externalRuntime.onCatalogChanged?.(reload);
    reload();
    return () => {
      live = false;
      unsubscribe?.();
      const check = pending.current;
      pending.current = undefined;
      if (check) cancelCheck(api, check);
    };
  }, [api, target]);

  const start = (token: string) => {
    if (!api || pending.current) return;
    const check = { requestId: crypto.randomUUID(), cancelled: false };
    pending.current = check;
    setChecking(token);
    setFeedback(undefined);
    const finish = (result: Feedback["result"]) => {
      if (pending.current !== check) return;
      pending.current = undefined;
      setChecking(undefined);
      setFeedback({ token, result: check.cancelled ? { status: "cancelled" } : result });
    };
    void api({ action: "check", target, token, requestId: check.requestId }).then(
      (result) => finish(result && "status" in result ? result : { status: "failed" }),
      () => finish({ status: "failed" }),
    );
  };
  if (!choices.length) return null;
  return (
    <div data-workspace-version-controls className="mt-1 space-y-1 border-t px-2 pt-1.5">
      {choices.map(({ token, label, minimumVersion }) => {
        const active = checking === token;
        const result = feedback?.token === token ? feedback.result : undefined;
        const action = t(active ? "runtimeSettings.workspaceCancel" : "runtimeSettings.workspaceCheck");
        return (
          <div key={token} className="py-1 text-xs [overflow-wrap:anywhere]">
            <div className="mb-1 font-medium">{label}</div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-auto min-h-7 max-w-full whitespace-normal text-left text-xs"
              aria-label={`${action} · ${label}`}
              aria-disabled={checking !== undefined && !active}
              onClick={() => {
                if (active && pending.current && api) cancelCheck(api, pending.current);
                else start(token);
              }}
            >
              {action}
            </Button>
            <div role="status" className="mt-1 text-muted-foreground">
              {active && t("runtimeSettings.workspaceChecking")}
              {result?.status === "eligible" && t("runtimeSettings.workspaceEligible", { version: result.version })}
              {result?.status === "version-too-old" && t("runtimeSettings.workspaceTooOld", { version: result.version, minimumVersion })}
              {result?.status === "version-unknown" && t("runtimeSettings.workspaceUnknown")}
              {result?.status === "failed" && t("runtimeSettings.workspaceFailed")}
              {result?.status === "cancelled" && t("runtimeSettings.workspaceCancelled")}
            </div>
          </div>
        );
      })}
    </div>
  );
}

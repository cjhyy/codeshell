import React from "react";
import { TriangleAlert } from "lucide-react";
import type { ProtectedAppRisk } from "../../shared/protected-apps";
import { useT } from "../i18n/I18nProvider";
import { cn } from "@/lib/utils";

/**
 * What allowing a protected application means, in the same words on the
 * confirmation card and in settings. Information, never a reason to refuse;
 * CodeShell itself and the system's login dialogs stand out from the rest.
 */
export function ProtectedAppRiskNote({
  risk,
  className,
}: {
  risk: ProtectedAppRisk;
  className?: string;
}) {
  const { t } = useT();
  const prominent = risk !== "terminal";
  return (
    <p
      data-protected-risk={risk}
      className={cn(
        "m-0 flex items-start gap-2 text-xs",
        prominent
          ? "rounded-md border border-status-err bg-status-err/10 p-2 text-sm font-medium text-status-err"
          : "text-status-warn",
        className,
      )}
    >
      {prominent && <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />}
      <span>{t(`auto.protectedApp.risk.${risk}`)}</span>
    </p>
  );
}

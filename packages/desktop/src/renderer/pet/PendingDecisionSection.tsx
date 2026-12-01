import type { PetPendingDecision } from "../../preload/types";
import React from "react";
import { Button } from "@/components/ui/button";
import { RiskPill } from "../approvals/RiskPill";
import { useT } from "../i18n";

export function PendingDecisionSection({
  pending,
  onOpen,
  canOpen,
  onAskMimi,
}: {
  pending: readonly PetPendingDecision[];
  onAskMimi?: (decision: PetPendingDecision) => void;
  canOpen?: (decision: PetPendingDecision) => boolean;
  onOpen?: (decision: PetPendingDecision) => void;
}) {
  const { t } = useT();
  return (
    <section aria-labelledby="pet-pending-heading" className="min-w-0">
      <h3
        id="pet-pending-heading"
        className="px-2 py-1 text-xs font-semibold text-muted-foreground"
      >
        {t("pet.pending.title")}
      </h3>
      {pending.length === 0 ? (
        <p className="px-2 py-3 text-sm text-muted-foreground">{t("pet.pending.empty")}</p>
      ) : (
        <ul>
          {pending.map((decision) => (
            <li
              key={`${decision.agentSessionId}:${decision.requestId}`}
              className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/60 px-2 py-2 last:border-b-0"
            >
              <div className="min-w-0 basis-full">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="break-words text-sm font-medium" title={decision.title}>
                    {decision.title}
                  </span>
                  {decision.riskLevel && <RiskPill level={decision.riskLevel} />}
                </div>
                <span className="text-xs text-muted-foreground">
                  {decision.kind === "tool_approval"
                    ? t("pet.pending.toolApproval")
                    : t("pet.pending.askUser")}
                  {decision.toolName ? ` · ${decision.toolName}` : ""}
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={canOpen?.(decision) === false}
                type="button"
                className="shrink-0 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted"
                onClick={() => onOpen?.(decision)}
              >
                {t("pet.pending.open")}
              </Button>
              {onAskMimi && (
                <Button type="button" size="sm" variant="ghost" onClick={() => onAskMimi(decision)}>
                  {t("pet.pending.explain")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

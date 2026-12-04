import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { ReviewGitDiffRepository, ReviewGitDiffRequest } from "../../shared/review";
import { UnifiedDiffViewer } from "../diff/UnifiedDiffViewer";
import { useT } from "../i18n/I18nProvider";

type Props = {
  parentSessionId: string;
} & (
  | { delivery: { childSessionId: string; id: string }; job?: never }
  | { delivery?: never; job: { id: string; startedAt: number } }
);

export function TaskDeliveryReview(props: Props) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button type="button" className="cs-agent-transcript">
          {t("msg.agent.reviewDelivery")}
        </button>
      </DialogTrigger>
      <DialogContent
        className="flex h-[82vh] w-[min(92vw,75rem)] max-w-none min-w-0 flex-col"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>{t("msg.agent.reviewDeliveryRange")}</DialogTitle>
        </DialogHeader>
        {open && <TaskDeliveryDiff {...props} />}
      </DialogContent>
    </Dialog>
  );
}

function TaskDeliveryDiff({ parentSessionId, delivery, job }: Props) {
  const { t } = useT();
  const [includeArchivedEvidence, setIncludeArchivedEvidence] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [repository, setRepository] = useState<ReviewGitDiffRepository>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const childSessionId = delivery?.childSessionId;
  const deliveryId = delivery?.id;
  const jobId = job?.id;
  const startedAt = job?.startedAt;
  useEffect(() => {
    let current = true;
    setError(undefined);
    setLoading(true);
    const scope: ReviewGitDiffRequest = jobId
      ? { kind: "drive-delivery", jobId, startedAt: startedAt!, includeArchivedEvidence }
      : {
          kind: "delivery",
          childSessionId: childSessionId!,
          deliveryId: deliveryId!,
          includeArchivedEvidence,
        };
    void window.codeshell
      .getReviewDiff(parentSessionId, scope)
      .then((result) => {
        if (!current) return;
        const next = result.repositories[0];
        if (!next?.delivery) throw new Error(result.errors[0]?.message);
        setRepository(next);
      })
      .catch((failure: unknown) => {
        if (current) setError(failure instanceof Error ? failure.message : "");
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    parentSessionId,
    childSessionId,
    deliveryId,
    jobId,
    startedAt,
    includeArchivedEvidence,
    refresh,
  ]);

  const info = repository?.delivery;
  return (
    <>
      {info && (
        <div className="min-w-0 space-y-1 text-sm">
          <div className="break-all font-medium">{info.worktree}</div>
          {info.worktree !== repository.repoRoot && (
            <div className="break-all text-muted-foreground">{repository.repoRoot}</div>
          )}
          <div className="break-all font-mono text-xs">
            {info.branch} · {info.baseRef}..{info.headRef}
          </div>
          <div className="text-muted-foreground">
            {t("msg.agent.reviewDeliveryCounts", {
              shown: info.totalFiles - info.omittedArchivedEvidence,
              total: info.totalFiles,
            })}
            {info.omittedArchivedEvidence > 0 && (
              <>
                {" "}
                · {t("msg.agent.reviewDeliveryArchived", { count: info.omittedArchivedEvidence })}
              </>
            )}
          </div>
          {info.hasUncommittedChanges && <p>{t("msg.agent.reviewDeliveryDirty")}</p>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={includeArchivedEvidence}
            onChange={(event) => setIncludeArchivedEvidence(event.target.checked)}
          />
          {t("msg.agent.reviewDeliveryToggleArchived")}
        </label>
        <Button variant="outline" size="sm" onClick={() => setRefresh((count) => count + 1)}>
          {t("msg.agent.reviewDeliveryRefresh")}
        </Button>
      </div>
      {loading ? (
        <p role="status">{t("msg.agent.reviewDeliveryLoading")}</p>
      ) : error !== undefined ? (
        <p role="alert">
          {t("msg.agent.reviewDeliveryUnavailable")} {error}
        </p>
      ) : repository ? (
        <UnifiedDiffViewer cwd={repository.repoRoot} diffText={repository.diff} viewOnly />
      ) : null}
    </>
  );
}

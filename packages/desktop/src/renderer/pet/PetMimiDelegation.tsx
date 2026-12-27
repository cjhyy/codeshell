import React from "react";
import { ExternalLink, Loader2, Pause, Play, RotateCcw, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PetLongTask, PetLongTaskControlAction } from "../../preload/types";
import { useT } from "../i18n";
import { useConfirm } from "../ui/DialogProvider";

const ACTION_ICON = {
  pause: Pause,
  resume: Play,
  retry: RotateCcw,
  cancel: Square,
} satisfies Record<PetLongTaskControlAction, typeof Pause>;

function hasUnconfirmedSubmission(task: PetLongTask) {
  return (
    (task.status === "queued" || task.status === "interrupted") &&
    (task.submissionPending || (task.launchDigest && !task.startedAt && !task.runId)) &&
    (!task.executionBinding || task.executionBinding.runtimeId === "native") &&
    task.executionBackend !== "codex"
  );
}
function taskActions(task: PetLongTask): PetLongTaskControlAction[] {
  if (hasUnconfirmedSubmission(task)) return ["retry", "cancel"];
  switch (task.status) {
    case "queued":
    case "running":
    case "waiting":
      return ["pause", "cancel"];
    case "paused":
      return ["resume", "cancel"];
    case "interrupted":
      return ["resume", "retry", "cancel"];
    case "failed":
      return ["retry", "cancel"];
    default:
      return [];
  }
}

/** The tag that marks a session row as work Mimi dispatched. */
export function PetMimiTag({ sessions }: { sessions?: number }) {
  const { t } = useT();
  return (
    <span
      data-pet-mimi-tag="true"
      className="shrink-0 rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
    >
      {sessions && sessions > 1
        ? t("pet.progress.mimiTagShared", { count: sessions })
        : t("pet.progress.mimiTag")}
    </span>
  );
}

/**
 * What Mimi adds to a session it dispatched: the way back to the request, the
 * other sessions of that request, and the controls of its unfinished record.
 */
export function PetMimiDelegation({
  task,
  controllable,
  busy,
  originId,
  siblings,
  onSelectSibling,
  onControl,
  onOpenSession,
}: {
  task: PetLongTask;
  /** Mimi's record is still the current word on this session. */
  controllable: boolean;
  busy: boolean;
  originId?: string;
  siblings: ReadonlyArray<{ id: string; title: string }>;
  onSelectSibling: (id: string) => void;
  onControl: (taskId: string, action: PetLongTaskControlAction) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useT();
  const confirm = useConfirm();
  const [artifactError, setArtifactError] = React.useState<string | null>(null);
  const openArtifact = async (artifact: PetLongTask["artifacts"][number]): Promise<void> => {
    setArtifactError(null);
    try {
      if (artifact.kind === "file") {
        await window.codeshell.revealInFinder(artifact.reference, task.workspacePath ?? undefined);
      } else if (artifact.kind === "url" && /^https?:\/\//iu.test(artifact.reference)) {
        await window.codeshell.openExternal(artifact.reference);
      } else {
        onOpenSession?.(task.sessionId);
      }
    } catch (error) {
      setArtifactError(error instanceof Error ? error.message : String(error));
    }
  };
  // Cancel stops a possibly hours-long run; a stray click must not be enough.
  const control = async (action: PetLongTaskControlAction): Promise<void> => {
    if (action === "retry" && hasUnconfirmedSubmission(task)) {
      const approved = await confirm({
        title: t("pet.longTask.retryUnconfirmedTitle"),
        message: t("pet.longTask.retryUnconfirmedConfirm", { title: task.objective }),
        confirmLabel: t("pet.longTask.action.retry"),
      });
      if (!approved) return;
    }
    if (action === "cancel") {
      const approved = await confirm({
        title: t("pet.longTask.cancelTaskTitle"),
        message: t("pet.longTask.cancelTaskConfirm", { title: task.objective }),
        confirmLabel: t("pet.longTask.cancelAction"),
        destructive: true,
      });
      if (!approved) return;
    }
    onControl(task.id, action);
  };
  const note = controllable ? (task.waitingFor ?? task.lastError ?? task.nextAction) : undefined;
  const actions = controllable ? taskActions(task) : [];
  return (
    <div data-pet-mimi-delegation={task.id} className="space-y-1.5">
      {note && (
        <p
          className={`break-words text-xs ${task.lastError && !task.waitingFor ? "text-status-err" : "text-muted-foreground"}`}
        >
          {note}
        </p>
      )}
      {siblings.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <span>{t("pet.progress.siblings")}</span>
          {siblings.map((sibling) => (
            <Button
              key={sibling.id}
              type="button"
              size="sm"
              variant="ghost"
              data-pet-mimi-sibling={sibling.id}
              className="h-6 max-w-48 px-1.5 text-xs"
              onClick={() => onSelectSibling(sibling.id)}
            >
              <span className="truncate">{sibling.title}</span>
            </Button>
          ))}
        </div>
      )}
      {task.artifacts.length > 0 && (
        <div className="flex flex-wrap gap-1.5" aria-label={t("pet.longTask.artifacts")}>
          {task.artifacts.slice(0, 6).map((artifact) => (
            <Button
              key={`${artifact.kind}:${artifact.reference}`}
              type="button"
              size="sm"
              variant="outline"
              className="h-6 max-w-full gap-1.5 px-2 text-[11px]"
              disabled={artifact.kind === "url" && !/^https?:\/\//iu.test(artifact.reference)}
              title={artifact.reference}
              onClick={() => void openArtifact(artifact)}
            >
              <ExternalLink size={11} aria-hidden="true" />
              <span className="truncate">{artifact.label}</span>
            </Button>
          ))}
        </div>
      )}
      {artifactError && (
        <p role="alert" className="text-xs text-status-err">
          {artifactError}
        </p>
      )}
      {(originId || actions.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {originId && (
            <Button
              size="sm"
              variant="outline"
              type="button"
              data-pet-progress-origin="true"
              onClick={() => {
                const node = document.getElementById("pet-chat-origin-" + originId);
                node?.scrollIntoView({ block: "center" });
                node?.focus({ preventScroll: true });
              }}
            >
              {t("pet.progress.origin")}
            </Button>
          )}
          {actions.map((action) => {
            const Icon = ACTION_ICON[action];
            return (
              <Button
                key={action}
                type="button"
                size="sm"
                variant="ghost"
                data-pet-long-task-control={action}
                disabled={busy}
                className={action === "cancel" ? "gap-1.5 text-status-err" : "gap-1.5"}
                onClick={() => void control(action)}
              >
                {busy ? (
                  <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />
                ) : (
                  <Icon size={12} aria-hidden="true" />
                )}
                {t(`pet.longTask.action.${action}`)}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

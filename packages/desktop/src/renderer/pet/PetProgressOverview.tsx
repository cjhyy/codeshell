import React from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import type { PetSessionSummaryRow, PetSessionProjection } from "../../preload/types";
import { PetFollowUpSection } from "./PetFollowUpSection";
import { PetLongTaskCard } from "./PetLongTaskSection";
import { useOptionalPetState } from "./PetStateProvider";
import type { PetWorkItem } from "./petWorkMap";
import {
  buildPetProgress,
  progressOrder,
  taskProgressState,
  type ProgressRow,
  type ProgressState,
} from "./petProgress";

interface Props {
  sessions: readonly PetSessionProjection[];
  items: readonly PetWorkItem[];
  followUps: readonly PetSessionSummaryRow[];
  onOpenItem: (item: PetWorkItem) => void;
  onOpenSession?: (id: string) => void;
  onDismiss: (id: string) => void;
}

function ProgressGroup({
  state,
  rows,
  children,
}: {
  state: ProgressState;
  rows: readonly ProgressRow[];
  children: (row: ProgressRow) => React.ReactNode;
}) {
  const { t } = useT();
  const [open, setOpen] = React.useState(state !== "completed" && state !== "cancelled");
  const [limit, setLimit] = React.useState(4);
  const id = React.useId();
  return (
    <section
      data-pet-progress-group={state}
      className="border-b border-border/50 pb-2 last:border-0"
    >
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="h-auto w-full justify-start gap-2 px-2 py-2 text-sm"
      >
        <span
          aria-hidden="true"
          className={`size-2 rounded-full ${{ pending: "bg-status-warn", next: "bg-primary", running: "bg-status-running", completed: "bg-status-ok", cancelled: "bg-muted-foreground" }[state]}`}
        />
        {t(`pet.progress.${state}`)}{" "}
        <span className="text-xs tabular-nums text-muted-foreground">{rows.length}</span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`ml-auto text-muted-foreground ${open ? "rotate-180" : ""}`}
        />
      </Button>
      {open && (
        <div id={id} className="pl-2">
          {rows.length === 0 && (
            <p className="px-2 pb-2 text-xs text-muted-foreground">{t("pet.progress.none")}</p>
          )}
          {rows.slice(0, limit).map(children)}
          {rows.length > limit && (
            <Button size="sm" variant="ghost" onClick={() => setLimit((v) => v + 12)}>
              {t("pet.progress.more", { count: rows.length - limit })}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function PetProgressOverview({
  sessions,
  items,
  followUps,
  onOpenItem,
  onOpenSession,
  onDismiss,
}: Props) {
  const { t } = useT();
  const {
    longTasks,
    delegationReceipts,
    longTaskBusyIds,
    longTaskError,
    controlLongTask,
    chatState,
  } = useOptionalPetState();
  const rows = React.useMemo(
    () => buildPetProgress(longTasks.tasks, delegationReceipts, items, sessions, followUps),
    [longTasks.tasks, delegationReceipts, items, sessions, followUps],
  );
  const origins = React.useMemo(
    () =>
      new Map(
        chatState.messages.flatMap((m) =>
          m.kind === "user" && m.clientMessageId && !m.injected && m.text.trim()
            ? [[m.clientMessageId, m.id] as const]
            : [],
        ),
      ),
    [chatState.messages],
  );
  const [selected, setSelected] = React.useState<string | null>(null);
  function openSource(item: PetWorkItem) {
    return (
      <Button
        variant="outline"
        size="sm"
        type="button"
        disabled={Boolean(item.external && !item.navigation.external)}
        onClick={() => onOpenItem(item)}
      >
        {t(item.navigation.requestId ? "pet.pending.open" : "pet.progress.source")}
      </Button>
    );
  }
  function renderRow(row: ProgressRow) {
    const entry = row.entry;
    const origin =
      entry.kind === "delegation"
        ? entry.origins.map((id) => origins.get(id)).find(Boolean)
        : undefined;
    let detail: string | undefined;
    if (entry.kind === "delegation") {
      const current = entry.tasks.find((task) => taskProgressState(task) === row.state);
      const progress =
        entry.requests[0]?.detail ??
        current?.waitingFor ??
        current?.lastError ??
        current?.nextAction ??
        current?.resultSummary ??
        current?.summary;
      detail = [t("pet.progress.steps", { count: entry.tasks.length }), progress]
        .filter(Boolean)
        .join(" · ");
    } else if (entry.kind === "session") {
      detail = [
        t(`pet.work.state.${entry.item.state}`),
        entry.item.detail === row.title ? entry.item.workspace : entry.item.detail,
      ]
        .filter(Boolean)
        .join(" · ");
    } else {
      detail = entry.row.text;
    }
    const expanded = selected === row.id;
    return (
      <div
        key={row.id}
        data-pet-progress-item={row.id}
        className="min-w-0 border-t border-border/35 first:border-0"
      >
        <Button
          variant="ghost"
          type="button"
          aria-expanded={expanded}
          onClick={() => setSelected(expanded ? null : row.id)}
          className="h-auto w-full flex-col items-start gap-0.5 whitespace-normal px-2 py-2 text-left"
        >
          <span className="line-clamp-2 break-words text-[13px] font-medium">{row.title}</span>
          {detail && (
            <span className="line-clamp-1 break-all text-xs font-normal text-muted-foreground">
              {detail}
            </span>
          )}
        </Button>
        {expanded && (
          <div className="space-y-2 border-l-2 border-primary/25 py-1 pl-2">
            {entry.kind === "session" && (
              <>
                {entry.item.detail && <p className="break-words text-xs">{entry.item.detail}</p>}
                {openSource(entry.item)}
              </>
            )}
            {entry.kind === "follow-up" && (
              <PetFollowUpSection rows={[entry.row]} onOpen={onOpenSession} onDismiss={onDismiss} />
            )}
            {entry.kind === "delegation" && (
              <>
                {origin && (
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => {
                      const node = document.getElementById("pet-chat-origin-" + origin);
                      node?.scrollIntoView({ block: "center" });
                      node?.focus({ preventScroll: true });
                    }}
                  >
                    {t("pet.progress.origin")}
                  </Button>
                )}
                {entry.requests.map((item) => (
                  <div key={item.id} className="space-y-1">
                    <p className="text-xs">{item.detail ?? item.title}</p>
                    {openSource(item)}
                  </div>
                ))}
                {entry.tasks.map((task) => (
                  <PetLongTaskCard
                    key={task.id}
                    task={task}
                    busy={longTaskBusyIds.has(task.id)}
                    onControl={(id, action) => void controlLongTask(id, action)}
                    onOpenSession={onOpenSession}
                  />
                ))}
              </>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <div data-pet-progress="overview" className="space-y-2 px-3 py-3">
      {longTaskError && (
        <p role="alert" className="text-xs text-status-err">
          {longTaskError}
        </p>
      )}
      {rows.length === 0 ? (
        <p className="px-2 py-3 text-sm text-muted-foreground">{t("pet.progress.empty")}</p>
      ) : (
        progressOrder.map((state) => {
          const group = rows.filter((row) => row.state === state);
          if (state === "cancelled" && !group.length) return null;
          return (
            <ProgressGroup key={state} state={state} rows={group}>
              {renderRow}
            </ProgressGroup>
          );
        })
      )}
    </div>
  );
}

import React from "react";
import { ArrowDown, ArrowUp, Check, GitFork, Plus, Trash2 } from "lucide-react";
import {
  TEAM_WORKFLOW_STEP_LIMIT,
  TEAM_WORKFLOW_TASK_LIMIT,
  type TeamWorkflowStep,
} from "../../shared/digital-human-team";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "../i18n";
import { cn } from "@/lib/utils";

type Member = { id: string; label: string };

export function TeamWorkflowPreview({
  steps,
  members,
}: {
  steps: TeamWorkflowStep[];
  members: Member[];
}) {
  const { t } = useT();
  const labels = new Map(members.map((member) => [member.id, member.label]));
  return (
    <section className="mt-4 space-y-2">
      <h4 className="text-sm font-semibold">{t("digitalHumans.workflow.title")}</h4>
      <ol className="space-y-2">
        {steps.map((step, index) => (
          <li key={index} className="flex gap-3 rounded-lg border border-border/70 p-3">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
              {index + 1}
            </span>
            <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
              <div className="font-medium leading-6">
                {step.members.map((member) => labels.get(member) ?? member).join(" + ")}
                {step.members.length > 1 && (
                  <span className="ml-2 text-xs text-primary">
                    {t("digitalHumans.workflow.parallel")}
                  </span>
                )}
              </div>
              <p className="whitespace-pre-wrap leading-5 text-muted-foreground">{step.task}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="text-xs leading-5 text-muted-foreground">{t("digitalHumans.workflow.start")}</p>
    </section>
  );
}

export function TeamWorkflowEditor({
  steps,
  members,
  lead,
  onChange,
}: {
  steps: TeamWorkflowStep[];
  members: Member[];
  lead: string;
  onChange: (steps: TeamWorkflowStep[]) => void;
}) {
  const { t } = useT();
  const available = members.filter((member) => member.id !== lead);
  const enabled = !!lead && available.length > 0;
  const update = (index: number, step: TeamWorkflowStep) =>
    onChange(steps.map((row, i) => (i === index ? step : row)));
  const move = (from: number, to: number) => {
    const next = [...steps];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next);
  };
  const add = () => {
    const selected =
      available.find((member) => !steps.some((step) => step.members.includes(member.id))) ??
      available[0];
    onChange([...steps, { members: selected ? [selected.id] : [], task: "" }]);
  };
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="flex items-center gap-2 text-sm font-medium">
        <GitFork size={15} aria-hidden="true" />
        {t("digitalHumans.workflow.title")}
        {!!steps.length && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {steps.length}/{TEAM_WORKFLOW_STEP_LIMIT}
          </span>
        )}
      </legend>
      <p className="text-xs leading-5 text-muted-foreground">
        {t(enabled ? "digitalHumans.workflow.hint" : "digitalHumans.workflow.needLead")}
      </p>
      {steps.length === 0 && enabled && available.length >= 2 && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              onChange([
                { members: [available[0].id], task: t("digitalHumans.workflow.executeTask") },
                { members: [available[1].id], task: t("digitalHumans.workflow.reviewTask") },
              ])
            }
          >
            {t("digitalHumans.workflow.reviewTemplate")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              onChange([
                {
                  members: available.map((member) => member.id),
                  task: t("digitalHumans.workflow.compareTask"),
                },
              ])
            }
          >
            {t("digitalHumans.workflow.compareTemplate")}
          </Button>
        </div>
      )}
      {steps.map((step, index) => {
        const number = index + 1;
        const stale = step.members.filter((id) => !available.some((member) => member.id === id));
        const toggle = (id: string) =>
          update(index, {
            ...step,
            members: step.members.includes(id)
              ? step.members.filter((member) => member !== id)
              : [...step.members, id],
          });
        return (
          <div key={index} className="space-y-2 rounded-lg border border-border/80 bg-muted/15 p-3">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <label className="text-xs font-semibold" htmlFor={`team-step-${index}`}>
                {t("digitalHumans.workflow.step", { number })}
                {step.members.length > 1 && (
                  <span className="ml-2 text-primary">{t("digitalHumans.workflow.parallel")}</span>
                )}
              </label>
              <div className="flex">
                {([-1, 1] as const).map((offset) => {
                  const Icon = offset === -1 ? ArrowUp : ArrowDown;
                  const label = t(
                    offset === -1 ? "digitalHumans.workflow.up" : "digitalHumans.workflow.down",
                    { number },
                  );
                  return (
                    <Button
                      key={offset}
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="size-7"
                      disabled={!steps[index + offset]}
                      aria-label={label}
                      title={label}
                      onClick={() => move(index, index + offset)}
                    >
                      <Icon />
                    </Button>
                  );
                })}
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7 text-muted-foreground hover:text-destructive"
                  aria-label={t("digitalHumans.workflow.remove", { number })}
                  title={t("digitalHumans.workflow.remove", { number })}
                  onClick={() => onChange(steps.filter((_, i) => i !== index))}
                >
                  <Trash2 />
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[...available, ...stale.map((id) => ({ id, label: id }))].map(({ id, label }) => {
                const selected = step.members.includes(id);
                return (
                  <Button
                    key={id}
                    size="sm"
                    type="button"
                    variant={stale.includes(id) ? "destructive" : selected ? "default" : "outline"}
                    className={cn("h-7 max-w-full gap-1 px-2", selected && "bg-primary/5")}
                    aria-label={t("digitalHumans.workflow.assign", { number, name: label })}
                    title={id}
                    aria-pressed={selected}
                    onClick={() => toggle(id)}
                  >
                    {selected && <Check aria-hidden="true" />}
                    <span className="truncate">{label}</span>
                  </Button>
                );
              })}
            </div>
            {(stale.length > 0 || !step.members.length) && (
              <p className="text-xs text-status-err" role="alert">
                {t("digitalHumans.workflow.invalid")}
              </p>
            )}
            <Textarea
              id={`team-step-${index}`}
              rows={2}
              className="min-h-16 resize-y bg-background text-sm"
              value={step.task}
              placeholder={t("digitalHumans.workflow.placeholder")}
              maxLength={TEAM_WORKFLOW_TASK_LIMIT}
              onChange={(event) => update(index, { ...step, task: event.target.value })}
            />
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!enabled || steps.length >= TEAM_WORKFLOW_STEP_LIMIT}
        onClick={add}
      >
        <Plus aria-hidden="true" />
        {t("digitalHumans.workflow.add")}
      </Button>
      {!!steps.length && (
        <p className="text-xs leading-5 text-muted-foreground">
          {t("digitalHumans.workflow.start")}
        </p>
      )}
    </fieldset>
  );
}

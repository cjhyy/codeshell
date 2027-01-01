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
import { teamTone } from "./TeamAvatar";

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
  const roster = members.map((member) => member.id);
  const enabled = !!lead && available.length > 0;
  const update = (index: number, step: TeamWorkflowStep) =>
    onChange(steps.map((row, i) => (i === index ? step : row)));
  const form = React.useRef<HTMLFieldSetElement>(null);
  const focusAfterChange = React.useRef<number | undefined>(undefined);
  React.useLayoutEffect(() => {
    const index = focusAfterChange.current;
    if (index === undefined) return;
    focusAfterChange.current = undefined;
    const node = form.current?.querySelector<HTMLElement>(
      steps.length ? "#team-step-" + Math.min(index, steps.length - 1) : "[data-team-add-step]",
    );
    node?.focus({ preventScroll: true });
    (node?.closest("[data-team-step-editor]") ?? node)?.scrollIntoView?.({ block: "nearest" });
  }, [steps]);
  const apply = (next: TeamWorkflowStep[], focus: number) => {
    focusAfterChange.current = focus;
    onChange(next);
  };
  const move = (from: number, to: number) => {
    const next = [...steps];
    [next[from], next[to]] = [next[to], next[from]];
    apply(next, to);
  };
  const add = () => {
    const selected =
      available.find((member) => !steps.some((step) => step.members.includes(member.id))) ??
      available[0];
    apply([...steps, { members: selected ? [selected.id] : [], task: "" }], steps.length);
  };
  const analyze = (actors: Member[]) => ({
    members: actors.map((member) => member.id),
    task: t("digitalHumans.workflow.compareTask"),
  });
  const review = (actor: Member) => ({
    members: [actor.id],
    task: t("digitalHumans.workflow.reviewTask"),
  });
  return (
    <fieldset ref={form} className="min-w-0 space-y-3">
      <legend className="flex w-full flex-wrap items-center gap-2 text-sm font-semibold">
        <GitFork size={15} aria-hidden="true" />
        {t("digitalHumans.workflow.title")}
        {!!steps.length && (
          <span className="ml-auto text-xs font-normal tabular-nums text-muted-foreground">
            {steps.length}/{TEAM_WORKFLOW_STEP_LIMIT}
          </span>
        )}
      </legend>
      {(!enabled || steps.length > 0) && (
        <p className="text-xs leading-5 text-muted-foreground">
          {t(enabled ? "digitalHumans.workflow.hint" : "digitalHumans.workflow.needLead")}
        </p>
      )}
      {steps.length === 0 && enabled && (
        <>
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
            <p className="flex items-center gap-2 text-[13px] font-medium text-primary">
              <Check size={15} aria-hidden />
              {t("digitalHumans.chat.flexible")}
            </p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("digitalHumans.workflow.freeHint")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <span className="w-full text-xs text-muted-foreground">
              {t("digitalHumans.workflow.preset")}
            </span>
            {available.length === 1 ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-team-template="check"
                onClick={() =>
                  apply(
                    [{ members: [available[0].id], task: t("digitalHumans.workflow.checkTask") }],
                    0,
                  )
                }
              >
                {t("digitalHumans.workflow.checkTemplate")}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-team-template="review"
                  onClick={() =>
                    apply(
                      [
                        {
                          members: [available[0].id],
                          task: t("digitalHumans.workflow.executeTask"),
                        },
                        review(available[1]),
                      ],
                      0,
                    )
                  }
                >
                  {t("digitalHumans.workflow.reviewTemplate")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-team-template="compare"
                  onClick={() => apply([analyze(available)], 0)}
                >
                  {t("digitalHumans.workflow.compareTemplate")}
                </Button>
              </>
            )}
            {available.length >= 3 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-team-template="combined"
                onClick={() =>
                  apply([analyze(available.slice(0, -1)), review(available.at(-1)!)], 0)
                }
              >
                {t("digitalHumans.workflow.combinedTemplate")}
              </Button>
            )}
          </div>
        </>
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
          <div
            key={index}
            data-team-step-editor={number}
            className="relative space-y-2 rounded-xl border border-border/80 bg-background p-3 shadow-sm focus-within:border-primary/45"
          >
            <div className="flex flex-wrap items-center justify-between gap-1">
              <label
                className="flex min-w-0 items-center text-xs font-semibold"
                htmlFor={`team-step-${index}`}
              >
                <span className="rounded-md bg-muted px-2 py-1 tabular-nums">
                  {t("digitalHumans.workflow.step", { number })}
                </span>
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
                  onClick={() =>
                    apply(
                      steps.filter((_, i) => i !== index),
                      index,
                    )
                  }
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
                    className={cn(
                      "h-7 min-w-0 max-w-full gap-1 rounded-lg px-2",
                      selected && !stale.includes(id) && teamTone(id, roster, lead),
                    )}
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
              aria-invalid={!step.task.trim()}
              className="min-h-16 resize-y bg-background text-[13px] leading-5"
              value={step.task}
              placeholder={t("digitalHumans.workflow.placeholder")}
              maxLength={TEAM_WORKFLOW_TASK_LIMIT}
              onChange={(event) => update(index, { ...step, task: event.target.value })}
            />
            {!step.task.trim() && (
              <p className="text-xs text-status-warn">{t("digitalHumans.workflow.required")}</p>
            )}
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!enabled || steps.length >= TEAM_WORKFLOW_STEP_LIMIT}
        data-team-add-step=""
        className="w-full border-dashed"
        onClick={add}
      >
        <Plus aria-hidden="true" />
        {t("digitalHumans.workflow.add")}
      </Button>
      {!!steps.length && (
        <p className="text-xs leading-5 text-muted-foreground">
          <span className="mr-2 font-medium text-foreground">
            {t("digitalHumans.workflow.finish")}
          </span>
          {t("digitalHumans.workflow.start")}
        </p>
      )}
    </fieldset>
  );
}

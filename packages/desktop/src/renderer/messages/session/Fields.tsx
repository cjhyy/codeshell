import React, { useState } from "react";
import type { LargeText, SessionItem, ToolArguments } from "@cjhyy/code-shell-core/session-v2";
import type { SessionView } from "@cjhyy/code-shell-session-client";
import { useT } from "../../i18n/I18nProvider";
import { ToolOutputBlock } from "../../tool-cards/ToolOutputBlock";
import { itemKey, linkClass, useRead, useScope } from "./scope";

type Range = Parameters<SessionView["readRange"]>[2];
type Page = Awaited<ReturnType<SessionView["readRange"]>>;
type FieldProps = {
  item: SessionItem;
  field: Range["field"];
  path?: string;
  value?: LargeText;
  children: (text: string) => React.ReactNode;
};
export function Field(props: FieldProps) {
  return props.value?.truncated || !props.value ? (
    <Segments
      key={JSON.stringify([
        itemKey(props.item),
        props.item.updatedOrdinal,
        props.field,
        props.path,
      ])}
      {...props}
    />
  ) : (
    props.children(props.value.text)
  );
}

// Keep one bounded display segment and the offsets supplied by the client.
function Segments({ item, value, field, path, children }: FieldProps) {
  const { t } = useT(),
    { view, active } = useScope();
  const [page, set] = useState<Page>();
  const [back, remember] = useState<Range[]>([]);
  const { read, phase } = useRead();
  const first: Range = { field, path, offset: 0, length: 256 * 1024 };
  const next = page ? page.next : first;
  const stop = page && page.part.status !== "ok" ? page.part.status : undefined;
  const text =
    page?.part.status === "ok" ? page.part.text : stop === "withheld" ? undefined : value?.text;
  function load(range: Range, previous: Range[]) {
    void read(
      () => view.readRange(item.turnId, item.itemId, range),
      (p) => {
        set(p);
        remember(previous);
      },
    );
  }
  return (
    <div className="min-w-0 space-y-1">
      {text !== undefined && children(text)}
      {stop ? (
        <p className="text-xs text-muted-foreground">{t(`sessionItems.${stop}`)}</p>
      ) : (
        <div className="flex items-center gap-2 text-xs" aria-busy={phase === "loading"}>
          {back.length > 1 && (
            <button
              type="button"
              className={linkClass}
              disabled={!active() || phase === "loading"}
              onClick={() => load(back[back.length - 2]!, back.slice(0, -1))}
            >
              {t("sessionItems.previous")}
            </button>
          )}
          {next && (
            <button
              type="button"
              data-range={field}
              className={linkClass}
              disabled={!active() || phase === "loading"}
              onClick={() => load(next, [...back, next])}
            >
              {t(page ? "sessionItems.next" : "sessionItems.read")}
            </button>
          )}
          {phase === "error" && <span role="alert">{t("sessionItems.failed")}</span>}
        </div>
      )}
    </div>
  );
}

export function Output({
  item,
  field,
  value,
}: {
  item: SessionItem;
  field: "command" | "args" | "result" | "error";
  value?: LargeText;
}) {
  const { t } = useT();
  if (!value) return null;
  return (
    <Field item={item} value={value} field={field}>
      {(text) => (
        <ToolOutputBlock
          label={t(field === "error" ? "sessionItems.problem" : `sessionItems.${field}`)}
          text={text}
          tone={field === "error" ? "error" : "default"}
        />
      )}
    </Field>
  );
}
export function Arguments({ item, args }: { item: SessionItem; args?: ToolArguments }) {
  if (!args) return null;
  return (
    <Output
      item={item}
      field="args"
      value={
        "value" in args
          ? { text: JSON.stringify(args.value, null, 2) }
          : { text: args.preview, truncated: true, totalLength: args.totalLength }
      }
    />
  );
}

export function duration(ms?: number) {
  if (!ms || !Number.isFinite(ms) || ms < 1000) return;
  const sec = Math.floor(ms / 1000);
  return [
    [Math.floor(sec / 86400), "d"],
    [Math.floor(sec / 3600) % 24, "h"],
    [Math.floor(sec / 60) % 60, "m"],
    [sec % 60, "s"],
  ]
    .filter(([n]) => n)
    .map((part) => part.join(""))
    .join(" ");
}
export function span(row: { startedAt?: number; completedAt?: number }) {
  return row.startedAt && row.completedAt && row.completedAt >= row.startedAt
    ? row.completedAt - row.startedAt
    : undefined;
}

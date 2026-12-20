import React, { useState } from "react";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import { useT } from "../../i18n/I18nProvider";
import { Disclosure, linkClass, useRead, useScope } from "./scope";

type Card = SessionItemOf<"fileChange">;

function Evidence({ card }: { card: Card }) {
  const { lang } = useT();
  const zh = lang === "zh";
  const { captureSource: source, capturedAt, trackedPaths, toolCallIds } = card;
  if (!source && capturedAt === undefined && !trackedPaths?.length && !toolCallIds?.length)
    return null;
  const date = capturedAt !== undefined ? new Date(capturedAt) : undefined;
  const reason =
    source?.kind === "unavailable"
      ? {
          "not-git": zh ? "非 Git 仓库" : "Not a Git repository",
          outside: zh ? "超出工作区" : "Outside the workspace",
          unauthorized: zh ? "未授权" : "Not authorized",
          changed: zh ? "来源已变更" : "Source changed",
          unverified: zh ? "来源未核实" : "Unverified source",
        }[source.reason]
      : undefined;
  return (
    <Disclosure kind="capture" label={zh ? "捕获记录" : "Capture details"}>
      <div className="space-y-1 [overflow-wrap:anywhere]">
        {date && (
          <p>
            {zh ? "捕获时间" : "Captured"} ·{" "}
            {Number.isFinite(date.getTime()) ? date.toISOString() : capturedAt}
          </p>
        )}
        {reason && <p>{reason}</p>}
        {source?.kind === "git" && (
          <>
            <p>
              {zh ? "工作树" : "Worktree"} · <bdi>{source.worktree}</bdi>
            </p>
            <p>
              {zh ? "仓库" : "Repository"} · <bdi>{source.repository}</bdi>
            </p>
            <p className="font-mono">
              <bdi>{source.branch ?? "detached HEAD"}</bdi> · {source.commit}
            </p>
          </>
        )}
        {trackedPaths?.length ? (
          <>
            <p>{zh ? "跟踪路径（含已还原文件）" : "Tracked paths (including reversions)"}</p>
            <ul>
              {trackedPaths.map((p, i) => (
                <li key={i}>
                  <bdi>{p}</bdi>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {toolCallIds?.length ? (
          <p>
            {zh ? "本轮工具调用" : "Turn tool calls"} · <bdi>{toolCallIds.join(" · ")}</bdi>
          </p>
        ) : null}
      </div>
    </Disclosure>
  );
}

// Only the currently requested display page and a trail of small offsets.
// The immutable row owns review actions and the lifetime of the whole trail.
export function TurnFiles({
  item,
  children,
}: {
  item: Card;
  children: (card: Card) => React.ReactNode;
}) {
  const { t, lang } = useT(),
    { view, active } = useScope();
  const { read, phase } = useRead();
  const [page, setPage] = useState<Card>();
  const [trail, setTrail] = useState<number[]>([]);
  const row = page ?? item;
  const window = row.fileWindow;
  const count =
    (row.files?.length ?? 0) +
    (row.omissions?.length ?? 0) +
    (row.trackedPaths?.length ?? 0) +
    (row.toolCallIds?.length ?? 0);
  function load(offset: number, back: number[]) {
    void read(
      async () => {
        if (offset === 0) return;
        const answer = await view.readItems({
          turnId: item.turnId,
          itemIds: [item.itemId],
          filePage: { updatedOrdinal: item.updatedOrdinal, offset },
        });
        const result = answer.data[0];
        if (result?.type !== "fileChange" || !result.fileWindow)
          throw Error("Missing file evidence");
        return result;
      },
      (value) => {
        setPage(value);
        setTrail(back);
      },
    );
  }
  return (
    <div className="space-y-1">
      {(item.complete === false || (item.filesTruncated && !item.fileWindow) || !!item.omitted) && (
        <p className="text-muted-foreground">
          {item.omitted && row.omissions?.length
            ? lang === "zh"
              ? "覆盖不完整 · 遗漏 " + item.omitted + " 项"
              : "Incomplete coverage · " + item.omitted + " omitted"
            : t("sessionItems.partial")}
        </p>
      )}
      {row.omissions?.map(({ path, reason }, i) => (
        <p key={i} data-omission={path} className="border-l-2 px-2 py-1 [overflow-wrap:anywhere]">
          <bdi>{path}</bdi> · <bdi>{reason}</bdi>
        </p>
      ))}
      {children(row)}
      <Evidence card={row} />
      {window && (
        <div className="flex items-center gap-2" aria-busy={phase === "loading"}>
          {trail.length > 0 && (
            <button
              type="button"
              data-capture-page="previous"
              disabled={!active() || phase === "loading"}
              className={linkClass}
              onClick={() => load(trail.at(-1)!, trail.slice(0, -1))}
            >
              {t("sessionItems.previous")}
            </button>
          )}
          <span className="text-muted-foreground">
            {window.offset + 1}–{window.offset + count} / {window.total}
          </span>
          {count > 0 && window.offset + count < window.total && (
            <button
              type="button"
              data-capture-page="next"
              disabled={!active() || phase === "loading"}
              className={linkClass}
              onClick={() => load(window.offset + count, [...trail, window.offset])}
            >
              {t("sessionItems.next")}
            </button>
          )}
          {phase === "error" && <span role="alert">{t("sessionItems.failed")}</span>}
        </div>
      )}
    </div>
  );
}

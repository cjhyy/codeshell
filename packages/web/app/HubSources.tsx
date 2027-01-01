import React from "react";
import { sourceRows } from "../src/session/client.js";
import type { HubSessionRow } from "./hub-session/rows.js";
import type { useHubSessionText } from "./hub-session/text.js";

/**
 * The pages a turn used, behind the first one's icon. The list is a native
 * dialog: Esc closes it, focus returns to the button, and the transcript under
 * it neither moves nor redraws. It leaves with its row when access does.
 */
export function HubSources({
  turnId,
  sources,
  t,
}: Pick<Extract<HubSessionRow, { kind: "sources" }>, "turnId" | "sources"> & {
  t: ReturnType<typeof useHubSessionText>;
}) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const title = React.useId();
  const rows = React.useMemo(() => sourceRows(sources), [sources]);
  if (!rows.length) return null;
  return (
    <div className="msg tool hub-steps" data-turn={turnId} data-sources={rows.length}>
      <button
        type="button"
        className="hub-sources-button"
        aria-haspopup="dialog"
        aria-label={t("sourcesCount", { count: rows.length })}
        onClick={() => dialog.current?.showModal()}
      >
        <span className="hub-source-icon" aria-hidden="true">
          {rows[0]!.letter}
        </span>
        {rows.length > 1 && <span aria-hidden="true">+{rows.length - 1}</span>}
      </button>
      <dialog
        ref={dialog}
        className="hub-sources"
        aria-labelledby={title}
        onClick={(event) => {
          // Only the backdrop reports the dialog itself as the target.
          if (event.target === event.currentTarget) dialog.current?.close();
        }}
      >
        <div className="hub-sources-body">
          <header>
            <h2 id={title}>
              {t("sources")} {rows.length}
            </h2>
            <button type="button" onClick={() => dialog.current?.close()}>
              {t("sourcesClose")}
            </button>
          </header>
          <ol>
            {rows.map((row) => (
              <li key={row.url}>
                <a href={row.url} target="_blank" rel="noopener noreferrer">
                  <span className="hub-source-icon" aria-hidden="true">
                    {row.letter}
                  </span>
                  <span>
                    <strong>{row.title}</strong>
                    <small>{row.site}</small>
                  </span>
                </a>
              </li>
            ))}
          </ol>
        </div>
      </dialog>
    </div>
  );
}

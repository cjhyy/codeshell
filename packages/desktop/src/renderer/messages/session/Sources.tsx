import React from "react";
import type { SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { sourceRows, type SourceRow } from "@cjhyy/code-shell-session-client";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { useT } from "../../i18n/I18nProvider";
import { openRemoteMarkdownLink } from "../../Markdown";

const SiteIcon = ({ letter }: Pick<SourceRow, "letter">) => (
  <span
    aria-hidden="true"
    className="grid size-5 flex-none place-items-center rounded-[5px] bg-muted text-[11px] font-semibold text-foreground"
  >
    {letter}
  </span>
);

/** The web pages a turn and its sub-agents used, behind the first one's icon. */
export function Sources({ sources }: { sources: NonNullable<SessionTurn["sources"]> }) {
  const { t } = useT();
  const rows = React.useMemo(() => sourceRows(sources), [sources]);
  if (!rows.length) return null;
  return (
    <div className="px-4 py-1" data-turn-sources={rows.length}>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("sessionItems.sourcesCount", { count: rows.length })}
            className="inline-flex min-h-7 items-center gap-1.5 rounded-full border border-border py-0.5 pl-1 pr-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <SiteIcon letter={rows[0]!.letter} />
            {rows.length > 1 && <span aria-hidden="true">+{rows.length - 1}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="max-h-[min(24rem,var(--radix-popover-content-available-height))] w-80 p-2"
          aria-label={t("sessionItems.sources")}
        >
          <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
            {t("sessionItems.sources")} {rows.length}
          </p>
          <ol>
            {rows.map((row) => (
              <li key={row.url}>
                <a
                  href={row.url}
                  title={row.url}
                  onClick={(event) => openRemoteMarkdownLink(event, row.url)}
                  className="flex min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-accent"
                >
                  <SiteIcon letter={row.letter} />
                  <span className="min-w-0">
                    <span className="block truncate text-sm">{row.title}</span>
                    <span className="block truncate text-xs text-muted-foreground">{row.site}</span>
                  </span>
                </a>
              </li>
            ))}
          </ol>
        </PopoverContent>
      </Popover>
    </div>
  );
}

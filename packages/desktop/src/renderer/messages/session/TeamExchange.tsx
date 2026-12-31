import React from "react";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { TeamView } from "../../../shared/workbench-session";
import { useT } from "../../i18n";
import { Field } from "./Fields";
import { ListTree } from "lucide-react";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";
import { DigitalHumanAvatar } from "../../digital-humans/DigitalHumanAvatar";

type Actor = TeamView["roster"][number];

type Exchange = {
  sender: Actor;
  target?: Actor;
  status: "sent" | "sending" | "reply" | "cancelled" | "failed";
  body: React.ReactNode;
  immediate?: string;
};

/** Display adapter for native tool records only. These labels never drive the
 * workflow. Unrecognized receipts keep their original tool presentation. */
export function teamExchange(item: SessionItem, team: TeamView): Exchange | undefined {
  if (item.parentItemId || item.source.channel !== "native") return;
  const member = (id: unknown) => team.roster.find((m) => m.sessionId === id);
  if (item.type === "subAgent" && item.background && item.agentId?.startsWith("session-message-")) {
    const origin = /^Reply to message (session-message-[\w-]+) from Session ([\w.-]+): /.exec(
      item.description,
    );
    if (!origin || origin[1] !== item.agentId) return;
    const sender = member(origin[2]);
    if (!sender || item.status === "inProgress") return;
    const field = item.error ? "error" : "result";
    return {
      sender,
      status: item.cancelled ? "cancelled" : item.status === "completed" ? "reply" : "failed",
      body: item[field] && (
        <Field item={item} field={field} value={item[field]}>
          {(text) => text}
        </Field>
      ),
    };
  }
  if (item.type !== "toolCall" || item.withheld || !item.args || !("value" in item.args)) return;
  const value = item.args.value;
  const args =
    item.toolName === "SendMessageToSession"
      ? value
      : item.toolName === "CallTool" && value.name === "SendMessageToSession"
        ? value.args
        : undefined;
  if (!args || typeof args !== "object" || Array.isArray(args) || typeof args.message !== "string")
    return;
  const sender = member(team.leadSessionId);
  const target = member(args.target_session_id);
  if (!sender || !target) return;
  const receipt = item.result?.text ?? "";
  const failed = item.status === "failed" || item.isError || receipt.startsWith("Error:");
  const pending = item.status === "inProgress";
  const immediate = /^Message session-message-[\w-]+ completed in [^\n]*\.\n\n/.exec(receipt);
  if (immediate && item.result?.truncated) return;
  if (
    !pending &&
    !failed &&
    !immediate &&
    !/^Message session-message-[\w-]+ accepted by /.test(receipt)
  )
    return;
  return {
    sender,
    target,
    body: args.message,
    status: failed ? "failed" : pending ? "sending" : "sent",
    ...(immediate && !failed && { immediate: receipt.slice(immediate[0].length) }),
  };
}

export function TeamActor({ actor }: { actor: Actor }) {
  return (
    <>
      <DigitalHumanAvatar
        id={actor.profileName}
        label={actor.label}
        className="size-6 rounded-lg text-[10px] shadow-none"
      />
      <strong className="break-all font-semibold">{actor.label}</strong>
    </>
  );
}

export function TeamExchange({ entry, children }: { entry: Exchange; children: React.ReactNode }) {
  const { t } = useT();
  const [expanded, setExpanded] = React.useState(false);
  const anchor = useAnchoredLayoutChange();
  const failed = entry.status === "failed" || entry.status === "cancelled";
  const label = t("digitalHumans.chat.details");
  return (
    <section className="min-w-0 px-4 py-1.5" data-team-exchange={entry.status}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <TeamActor actor={entry.sender} />
        {entry.target && (
          <>
            <span className="text-muted-foreground">{t("digitalHumans.chat.assignment")}</span>
            <strong className="break-all font-medium text-primary">{entry.target.label}</strong>
          </>
        )}
        <span className={failed ? "text-destructive" : "text-muted-foreground"}>
          · {t(`digitalHumans.chat.${entry.status}`)}
        </span>
        <button
          aria-label={label}
          title={label}
          aria-expanded={expanded}
          type="button"
          onClick={(event) => anchor(event.currentTarget, () => setExpanded(!expanded))}
          className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ListTree size={14} aria-hidden="true" />
        </button>
      </div>
      <div
        className={
          entry.target
            ? "ml-3 mt-1 border-l border-border pl-5 text-muted-foreground"
            : "ml-8 mt-1 w-fit max-w-[calc(100%-2rem)] rounded-xl rounded-tl-sm bg-muted/60 px-3 py-2"
        }
      >
        <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">
          {entry.body}
        </div>
      </div>
      {entry.immediate !== undefined && entry.target && (
        <div className="mt-3">
          <div className="flex items-center gap-2 text-xs">
            <TeamActor actor={entry.target} />
            <span className="text-muted-foreground">· {t("digitalHumans.chat.reply")}</span>
          </div>
          <p className="ml-8 mt-1 max-h-52 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">
            {entry.immediate}
          </p>
        </div>
      )}
      {expanded && <div className="mt-2">{children}</div>}
    </section>
  );
}

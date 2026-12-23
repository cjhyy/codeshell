import { AttachmentCard } from "../../tool-cards/AttachmentCard";
import { detectAttachments } from "../../tool-cards/attachments";
import { useLocalRuntimeActions } from "../../runtime/RuntimeCapabilities";
import { ToolImages } from "./ToolImages";
import { TurnFiles } from "./TurnFiles";
import React from "react";
import { Files, Terminal, Search, FileText, Globe, Plug, Wrench, Bot } from "lucide-react";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import { PlainDiffBody } from "../../diff/DiffFileBody";
import { parseUnifiedDiff } from "../../diff/parseUnifiedDiff";
import { SandboxBadge } from "../../tool-cards/SandboxBadge";
import { StatusDot } from "../../ui/StatusDot";
import { useT } from "../../i18n/I18nProvider";
import { stripMarkdownToPlain } from "../../markdown/stripMarkdown";
import { Disclosure, linkClass, useScope } from "./scope";
import { Arguments, Output, Field, span, duration } from "./Fields";

const icons = {
  commandExecution: Terminal,
  fileRead: FileText,
  search: Search,
  webSearch: Globe,
  mcpToolCall: Plug,
  toolCall: Wrench,
  fileChange: Files,
};
type Tool = SessionItemOf<keyof typeof icons>;
type Agent = SessionItemOf<"subAgent">;
type Changes = SessionItemOf<"fileChange">;

export function State({ item }: { item: Tool | Agent }) {
  const { t } = useT();
  const key = item.cancelled
    ? "cancelled"
    : "unfinished" in item && item.unfinished
      ? "unfinished"
      : item.status === "failed"
        ? "error"
        : item.status;
  const label = t(`sessionItems.${key}`);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
      <StatusDot
        title={label}
        status={
          key === "completed"
            ? "ok"
            : key === "inProgress"
              ? "running"
              : key === "error" || key === "declined"
                ? "err"
                : "warn"
        }
      />
      {/* The dot is enough for the ordinary outcome; say the others. */}
      <span className={key === "completed" ? "sr-only" : undefined}>{label}</span>{" "}
      <span className="tabular-nums">{duration(span(item))}</span>
    </span>
  );
}

export function Work({ item }: { item: Tool | Agent }) {
  const { t } = useT(),
    { status } = useScope();
  const work =
    item.workId && item.status === "inProgress"
      ? status?.backgroundWork?.find((w) => w.workId === item.workId)
      : undefined;
  const tree = "worktree" in item ? item.worktree : undefined;
  const denials =
    work?.permissionDenials ?? ("permissionDenials" in item ? item.permissionDenials : undefined);
  const blocked =
    work?.sandboxBlocked ?? ("sandboxBlocked" in item ? item.sandboxBlocked : undefined);
  const notes = [
    item.background && item.status === "inProgress" && t("sessionItems.background"),
    work?.phase,
    work?.waitingApproval && t("sessionItems.approval"),
    work?.lastActivity,
    denials && t("sessionItems.denials") + " " + denials,
    blocked && t("sessionItems.sandbox") + " " + blocked,
    tree?.branch,
    tree?.path,
    tree?.disposition && t(`sessionItems.${tree.disposition}`),
  ].filter(Boolean);
  return notes.length ? (
    <div className="px-2 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {notes.join(" · ")}
    </div>
  ) : null;
}

export function agentTitle(item: Agent, fallback: string) {
  const who = [item.name, item.cli ?? item.agentType].filter(Boolean).join(" · ");
  return [who || fallback, item.description].filter(Boolean).join(" · ");
}

export function toolTitle(item: Tool) {
  switch (item.type) {
    case "commandExecution": {
      // What the command is for reads better than a long shell line.
      const about = item.args && "value" in item.args ? item.args.value.description : undefined;
      return (typeof about === "string" && about.trim()) || item.command?.text;
    }
    case "mcpToolCall":
      return [item.server, item.toolName].filter(Boolean).join(" · ");
    case "fileChange":
      return item.files?.[0]?.path;
    case "fileRead":
    case "search":
    case "webSearch":
      return item.summary ?? item.toolName;
    case "toolCall": {
      const read = item.toolName === "MemoryRead" && item.args && "value" in item.args;
      const memory = read
        ? (item.args as { value: Record<string, unknown> }).value.name
        : undefined;
      return typeof memory === "string" && memory.trim()
        ? `${item.toolName} · ${memory.trim()}`
        : (item.summary ?? item.toolName);
    }
  }
}
function Patch({ text }: { text: string }) {
  const files = React.useMemo(() => parseUnifiedDiff(text), [text]);
  const lines = files[0]?.hunks[0]?.lines;
  const removed = lines?.find((line) => line.kind === "del")?.oldLine;
  const added = lines?.find((line) => line.kind === "add")?.newLine;
  const { lang } = useT();
  return files.length === 1 && files[0]!.hunks.length ? (
    <>
      {removed || added ? (
        <div className="flex items-center gap-2 px-2 py-1 text-muted-foreground">
          {lang === "zh" ? "首段改动起始行" : "First hunk changes"}
          {removed ? <span className="font-mono text-status-err">−{removed}</span> : null}
          {added ? <span className="font-mono text-status-ok">+{added}</span> : null}
        </div>
      ) : null}
      <PlainDiffBody file={files[0]!} wrap />
    </>
  ) : (
    <pre className="overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/60 p-2">
      {text}
    </pre>
  );
}

function FilesChanged({ item, card = item }: { item: Changes; card?: Changes }) {
  const { t } = useT(),
    { actions, identity, active, view } = useScope();
  return (
    <div className="space-y-1 text-xs">
      {card.files?.map((file, index) => {
        const { path, diff, diffDeferred, added, removed } = file;
        const label = (
          <>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{path}</span>
            {file.status && (
              <span className="text-muted-foreground">{t(`sessionItems.${file.status}`)}</span>
            )}
            {added !== undefined && <span className="text-status-ok">+{added}</span>}
            {removed !== undefined && <span className="text-status-err">−{removed}</span>}
          </>
        );
        return (
          <div key={JSON.stringify([path, index])} data-file={path}>
            {diff || diffDeferred ? (
              <Disclosure kind="diff" label={label}>
                <Field item={item} field="diff" path={path} value={diff}>
                  {(text) => <Patch text={text} />}
                </Field>
              </Disclosure>
            ) : (
              <div className="flex gap-2 p-2">{label}</div>
            )}
            {actions.onReview && active() && (item.scope !== "turn" || diff || diffDeferred) && (
              <button
                type="button"
                data-review-path={path}
                className={linkClass}
                onClick={() => {
                  if (active() && (item.scope !== "turn" || view.state.visibleItems.includes(item)))
                    actions.onReview?.({ ...identity, item, path });
                }}
              >
                {t("sessionItems.review")}
              </button>
            )}
          </div>
        );
      })}
      {item.scope !== "turn" &&
        (item.complete === false || item.filesTruncated || !!item.omitted) && (
          <p>
            {t("sessionItems.partial")} {item.omitted}
          </p>
        )}
    </div>
  );
}
// GenerateImage returns a native file path. Only its complete production
// result can identify a generated file. Never infer one from a clipped preview.
function GeneratedImage({ item }: { item: SessionItemOf<"toolCall"> }) {
  const { view, identity } = useScope();
  const local = useLocalRuntimeActions();
  const session = view.state.session;
  if (
    !local ||
    session?.source.runtime !== "native" ||
    item.status !== "completed" ||
    item.images?.length ||
    !item.result ||
    item.result.truncated ||
    !item.result.text.startsWith("Generated image with ")
  )
    return null;
  const [attachment] = detectAttachments("GenerateImage", undefined, item.result.text);
  if (
    attachment?.kind !== "image" ||
    !/[\\/]\.code-shell[\\/]generated_images[\\/][^\\/]+$/.test(attachment.path)
  )
    return null;
  return (
    <AttachmentCard
      attachment={attachment}
      sessionId={identity.sessionId}
      cwd={session.workspace?.root}
    />
  );
}

export function ToolCard({ item, nested }: { item: Tool; nested?: boolean }) {
  const { t } = useT();
  const Icon = icons[item.type];
  const title =
    item.type === "fileChange" && item.scope !== "tool"
      ? t(`sessionItems.${item.scope}`)
      : t(`sessionItems.${item.type}`);
  const header = (
    <>
      <Icon size={14} className="shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium">{title}</span>
      <span
        className="min-w-0 flex-1 truncate text-muted-foreground"
        title={item.type === "commandExecution" && !item.withheld ? item.command?.text : undefined}
      >
        {!item.withheld && toolTitle(item)}
      </span>
      {item.sandbox && <SandboxBadge sandbox={item.sandbox} />}
      <State item={item} />
    </>
  );
  const location = "cwd" in item ? item.cwd : undefined;
  const details = !!(
    item.withheld ||
    item.images?.length ||
    item.args ||
    item.summary ||
    item.result ||
    item.error ||
    location ||
    item.type === "fileChange" ||
    (item.type === "commandExecution" &&
      !!(item.command || item.exitCode !== undefined || item.signal))
  );
  return (
    <div data-tool-card="" className="min-w-0 text-xs">
      {!details ? (
        <div className="flex gap-2 p-2">{header}</div>
      ) : (
        <Disclosure
          label={header}
          kind={item.type}
          tone={nested ? "row" : "card"}
          initial={item.type === "fileChange" && item.scope !== "tool"}
        >
          {item.withheld ? (
            <p>{t("sessionItems.withheld")}</p>
          ) : (
            <>
              {location && <p className="break-all font-mono text-muted-foreground">{location}</p>}
              {item.summary && <p className="whitespace-pre-wrap break-words">{item.summary}</p>}
              {item.type === "commandExecution" && (
                <>
                  <Output item={item} field="command" value={item.command} />
                  {item.exitCode !== undefined && (
                    <p>
                      {t("sessionItems.exit")} {item.exitCode}
                    </p>
                  )}
                  {item.signal && (
                    <p>
                      {t("sessionItems.signal")} {item.signal}
                    </p>
                  )}
                </>
              )}
              {item.type === "fileChange" &&
                (item.scope === "turn" ? (
                  <TurnFiles key={item.updatedOrdinal} item={item}>
                    {(card) => <FilesChanged card={card} item={item} />}
                  </TurnFiles>
                ) : (
                  <FilesChanged item={item} />
                ))}
              <Arguments item={item} args={item.args} />
              <Output item={item} field="result" value={item.result} />
              {item.type === "toolCall" && item.toolName === "GenerateImage" && (
                <GeneratedImage item={item} />
              )}
              {item.images?.length ? <ToolImages key={item.updatedOrdinal} item={item} /> : null}
              <Output item={item} field="error" value={item.error} />
            </>
          )}
        </Disclosure>
      )}
      <Work item={item} />
    </div>
  );
}

// Limit the collapsed reply in UTF-8 bytes without splitting a code point.
function preview(text: string) {
  const into = new Uint8Array(2048);
  const { read } = new TextEncoder().encodeInto(text, into);
  return text.slice(0, read) + (read < text.length ? "…" : "");
}

export function SubAgent({ item, children }: { item: Agent; children: React.ReactNode }) {
  const { actions, identity, active } = useScope(),
    { t } = useT();
  const { childSessionId } = item;
  const header = (
    <>
      <Bot size={16} />
      <span className="min-w-0 flex-1 truncate font-medium">
        {agentTitle(item, t("sessionItems.subAgent"))}
      </span>
      <State item={item} />
    </>
  );
  return (
    <section className="min-w-0 text-xs">
      <Disclosure
        label={header}
        kind="subAgent"
        preview={
          (item.error || item.result) && (
            <p className="line-clamp-3 break-words px-3 pb-2 text-muted-foreground">
              {stripMarkdownToPlain(preview((item.error ?? item.result)!.text))}
            </p>
          )
        }
      >
        <p className="whitespace-pre-wrap break-words">{item.description}</p>
        {item.agentKind === "native" && children}
        <Output item={item} field="result" value={item.result} />
        <Output item={item} field="error" value={item.error} />
        {item.agentKind === "native" && childSessionId && actions.onChild && active() && (
          <button
            className={`${linkClass} min-h-9`}
            type="button"
            data-open-child={item.itemId}
            onClick={() => {
              if (active()) actions.onChild?.({ ...identity, item, childSessionId });
            }}
          >
            {t("sessionItems.child")}
          </button>
        )}
      </Disclosure>
      <Work item={item} />
      {item.lastActivity && item.status === "inProgress" && (
        <p className="truncate px-2 py-1">{item.lastActivity}</p>
      )}

      {item.changedFileCount !== undefined && (
        <p>{t("msg.files.editedCount", { count: item.changedFileCount })}</p>
      )}
    </section>
  );
}

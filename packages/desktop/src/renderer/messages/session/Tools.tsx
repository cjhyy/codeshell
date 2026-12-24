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
import { StatusDot, type Status } from "../../ui/StatusDot";
import { TaskLabel } from "../../ui/TaskLabel";
import { useT } from "../../i18n/I18nProvider";
import { stripMarkdownToPlain } from "../../markdown/stripMarkdown";
import { DriveAgentLinkButton } from "../../cc-room/DriveAgentLinkButton";
import { roomCliKind } from "../../cc-room/driveAgentLink";
import { backgroundTasks } from "./background";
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

/** A background command that ran and returned a nonzero code. The code may be its answer, not a fault. */
export function exitedNonzero(item: Tool | Agent): boolean {
  return (
    item.type === "commandExecution" &&
    item.background === true &&
    item.status === "failed" &&
    !item.cancelled &&
    !item.signal &&
    !!item.exitCode
  );
}

function outcome(item: Tool | Agent) {
  return item.cancelled
    ? "cancelled"
    : "unfinished" in item && item.unfinished
      ? "unfinished"
      : exitedNonzero(item)
        ? "exited"
        : item.status === "failed"
          ? "error"
          : item.status;
}
function outcomeLabel(t: ReturnType<typeof useT>["t"], item: Tool | Agent) {
  const code = item.type === "commandExecution" ? (item.exitCode ?? "?") : "?";
  const key = outcome(item);
  // Background work that ended early was stopped, whoever or whatever stopped it.
  if (key === "cancelled" && item.background) return t("sessionItems.interrupted");
  return t(`sessionItems.${key}`, { code });
}
function dot(key: ReturnType<typeof outcome>): Status {
  return key === "completed"
    ? "ok"
    : key === "inProgress"
      ? "running"
      : key === "error" || key === "declined"
        ? "err"
        : "warn";
}

export function State({ item }: { item: Tool | Agent }) {
  const { t } = useT();
  const key = outcome(item);
  const label = outcomeLabel(t, item);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
      <StatusDot title={label} status={dot(key)} />
      {/* The dot is enough for the ordinary outcome; say the others. */}
      <span className={key === "completed" ? "sr-only" : undefined}>{label}</span>{" "}
      <span className="tabular-nums">{duration(span(item))}</span>
    </span>
  );
}

/** `listed` rows already sit under the "Background tasks" heading. */
export function Work({ item, listed }: { item: Tool | Agent; listed?: boolean }) {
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
    !listed && item.background && item.status === "inProgress" && t("sessionItems.background"),
    // `work.phase` is an internal word that changes with every step; the row says "Running".
    work?.waitingApproval && t("sessionItems.approval"),
    work?.lastActivity,
    denials && t("sessionItems.denials") + " " + denials,
    blocked && t("sessionItems.sandbox") + " " + blocked,
    tree?.branch,
    tree?.path,
    tree?.disposition && t(`sessionItems.${tree.disposition}`),
  ].filter(Boolean);
  return notes.length ? (
    <div className="px-3 pb-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {notes.join(" · ")}
    </div>
  ) : null;
}

const cliNames: Record<string, string> = {
  claude: "Claude Code",
  "claude-code": "Claude Code",
  codex: "Codex",
};

/** Background work and agents, wherever the conversation shows them. */
export function WorkLabel({ item, elapsed }: { item: Tool | Agent; elapsed?: React.ReactNode }) {
  const { t } = useT();
  const key = outcome(item);
  const agent = item.type === "subAgent" ? item : undefined;
  const runner = agent?.cli ? (cliNames[agent.cli] ?? agent.cli) : agent?.agentType;
  const who = [agent?.name, runner].filter(Boolean).join(" · ");
  const kind = t(`sessionItems.${item.type}`);
  return (
    <TaskLabel
      icon={item.type === "subAgent" ? Bot : icons[item.type]}
      status={dot(key)}
      title={(item.type === "subAgent" ? item.description : toolTitle(item)) || who || kind}
      meta={[
        who || kind,
        outcomeLabel(t, item),
        elapsed ?? duration(span(item)),
        item.status === "inProgress" && agent?.lastActivity,
      ]}
    />
  );
}

/** Opens what this agent is doing: its own Session, or its Claude Code / Codex task page. */
export function OpenAgent({ item }: { item: Agent }) {
  const { actions, identity, active } = useScope();
  const { t } = useT();
  if (!active()) return null;
  const { childSessionId } = item;
  if (item.agentKind === "native")
    return childSessionId && actions.onChild ? (
      <button
        className={`${linkClass} shrink-0`}
        type="button"
        data-open-child={item.itemId}
        onClick={() => {
          if (active()) actions.onChild?.({ ...identity, item, childSessionId });
        }}
      >
        {t("sessionItems.child")}
      </button>
    ) : null;
  // Only background work is registered as a task with a page of its own.
  const cliKind = roomCliKind(item.cli);
  if (!cliKind || !item.background || !item.workId || !item.cwd) return null;
  return (
    <DriveAgentLinkButton
      text={t("sessionItems.openTask")}
      detail={{
        jobId: item.workId,
        title: item.description,
        ...(item.externalSessionId ? { externalSessionId: item.externalSessionId } : {}),
        cliKind,
        cwd: item.cwd,
        sourceSessionId: identity.sessionId,
      }}
    />
  );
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
        <>
          <div className="flex gap-2 p-2">{header}</div>
          <Work item={item} />
        </>
      ) : (
        <Disclosure
          label={header}
          kind={item.type}
          tone={nested ? "row" : "card"}
          initial={item.type === "fileChange" && item.scope !== "tool"}
          foot={<Work item={item} />}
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
  const { view } = useScope(),
    { t } = useT();
  // The list under the last turn follows a running external task, so its launch
  // stays one quiet line here instead of a second live card. A native agent
  // keeps its card: its own steps open inside it.
  if (
    item.agentKind === "externalCli" &&
    item.background &&
    item.status === "inProgress" &&
    !view.state.hasNewer &&
    backgroundTasks(view.state).some((i) => i.turnId === item.turnId && i.itemId === item.itemId)
  )
    return (
      <div
        data-agent-launch={item.itemId}
        className="flex w-fit max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-card px-2.5 py-1 text-xs text-muted-foreground"
      >
        <Bot size={13} className="shrink-0 text-primary" />
        <span className="shrink-0">{t("sessionItems.launched")}</span>
        <span className="min-w-0 truncate text-foreground">{item.description}</span>
      </div>
    );
  return (
    <section className="min-w-0 text-xs">
      <Disclosure
        label={<WorkLabel item={item} />}
        kind="subAgent"
        action={<OpenAgent item={item} />}
        preview={
          (item.error || item.result) && (
            // The padding sits outside: a clamped block shows its next line in it.
            <div className="px-3 pb-2">
              <p className="line-clamp-3 break-words text-muted-foreground">
                {stripMarkdownToPlain(preview((item.error ?? item.result)!.text))}
              </p>
            </div>
          )
        }
        foot={
          <>
            <Work item={item} />
            {item.changedFileCount !== undefined && (
              <p className="px-3 pb-2 text-muted-foreground">
                {t("msg.files.editedCount", { count: item.changedFileCount })}
              </p>
            )}
          </>
        }
      >
        <p className="whitespace-pre-wrap break-words">{item.description}</p>
        {item.agentKind === "native" && children}
        <Output item={item} field="result" value={item.result} />
        <Output item={item} field="error" value={item.error} />
      </Disclosure>
    </section>
  );
}

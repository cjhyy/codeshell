import { basename, projectForCwd } from "../src/lib/format.js";
import type { WorkbenchController } from "./workbench-types.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import React from "react";
import type { SessionSummary } from "./protocol.js";
import { filterCloudHistory, filterSessions } from "./SessionSidebarTools.js";
import { isImeComposing } from "./composer-input.js";

export type CommandView = "commands" | "sessions";
export type WorkbenchCommand = { id: string; title: string; detail?: string; run: () => void };

export function useWorkbenchCommandKeys(
  root: React.RefObject<HTMLDivElement | null>,
  open: (view: CommandView) => void,
  toggleSidebar: () => void,
  sessions: SessionSummary[],
  openSession: (id: string) => void,
  findInChat?: () => void,
) {
  const handle = React.useEffectEvent((event: KeyboardEvent) => {
    if (
      !(event.metaKey || event.ctrlKey) ||
      event.altKey ||
      event.shiftKey ||
      event.defaultPrevented ||
      isImeComposing(event) ||
      !root.current ||
      root.current.closest("[hidden], [inert]") ||
      document.querySelector("dialog[open]")
    )
      return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".xterm, [role='dialog']:not(#workbench-sidebar)")) return;
    const key = event.key.toLowerCase();
    if (key === "f" && findInChat) {
      event.preventDefault();
      findInChat();
    } else if (key === "k" || key === "p") {
      event.preventDefault();
      open(key === "k" ? "commands" : "sessions");
    } else if (key === "b") {
      if (target?.closest("input, textarea, [contenteditable=true]")) return;
      event.preventDefault();
      toggleSidebar();
    } else if (/^[1-9]$/.test(key)) {
      const session = sessions[Number(key) - 1];
      if (session) {
        event.preventDefault();
        openSession(session.sessionId);
      }
    }
  });
  React.useEffect(() => {
    const keydown = (event: KeyboardEvent) => handle(event);
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
}

export function WorkbenchCommands({
  view,
  scope,
  commands,
  sessions,
  projects,
  onSession,
  onClose,
}: {
  view: CommandView;
  scope: "chat" | "tasks" | "sessions";
  commands: WorkbenchCommand[];
  sessions: SessionSummary[];
  projects?: WorkbenchController["projects"];
  onSession: (id: string) => void;
  onClose: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const input = React.useRef<HTMLInputElement>(null);
  const listId = React.useId();
  const taskMode = scope === "tasks";
  const unnamed = translate("unnamedSession");
  const title =
    view === "commands"
      ? translate("commandPalette")
      : translate(taskMode ? "searchTasks" : "searchConversations");
  const [query, setQuery] = React.useState("");
  const [selected, setSelected] = React.useState(0);
  const options = React.useMemo<WorkbenchCommand[]>(() => {
    const search = query.trim().toLocaleLowerCase();
    if (view === "commands")
      return commands.filter((c) => c.title.toLocaleLowerCase().includes(search));
    const catalog = projects ? [...projects] : undefined;
    const folder = (row: SessionSummary) =>
      catalog ? projectForCwd(row.cwd, catalog)?.name || basename(row.cwd) : undefined;
    const matches =
      scope === "sessions"
        ? filterSessions(sessions, query, folder)
        : filterCloudHistory(sessions, query, unnamed);
    return matches.slice(0, 50).map((s) => ({
      id: s.sessionId,
      title:
        scope === "sessions"
          ? s.customTitle || s.title || s.preview || s.sessionId
          : s.title || unnamed,
      detail: folder(s),
      run: () => onSession(s.sessionId),
    }));
  }, [view, query, commands, sessions, projects, onSession, scope, unnamed]);
  const index = Math.min(selected, options.length - 1);
  React.useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    input.current?.focus();
    return () => node.close();
  }, []);
  React.useEffect(() => {
    if (index >= 0)
      document.getElementById(listId + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [index, listId, query]);
  const choose = (option: WorkbenchCommand) => {
    dialog.current?.close();
    onClose();
    option.run();
  };
  return (
    <dialog
      ref={dialog}
      className="workbench-dialog command-dialog"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button className="ghost" onClick={onClose} aria-label={translate("close")}>
          {translate("close")}
        </button>
      </header>
      <input
        ref={input}
        role="combobox"
        aria-label={title}
        aria-controls={listId}
        aria-expanded="true"
        aria-autocomplete="list"
        aria-activedescendant={index >= 0 ? listId + "-" + index : undefined}
        placeholder={
          view === "commands"
            ? translate("findCommand")
            : projects
              ? translate("webSearch")
              : translate(taskMode ? "enterTaskTitle" : "enterConversationTitle")
        }
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setSelected(0);
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e) || index < 0) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setSelected(
              (index + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length,
            );
          } else if (e.key === "Enter") {
            e.preventDefault();
            choose(options[index]!);
          }
        }}
      />
      <div id={listId} role="listbox" aria-label={title}>
        {options.map((option, i) => (
          <button
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={i === index}
            id={listId + "-" + i}
            key={option.id}
            onClick={() => choose(option)}
          >
            <span>{option.title}</span>
            {option.detail && (
              <small className="quick-project" title={option.detail}>
                {option.detail}
              </small>
            )}
          </button>
        ))}
      </div>
      {!options.length && (
        <p role="status">
          {view === "commands"
            ? translate("noMatchingCommands")
            : translate(taskMode ? "noMatchingTasks" : "noMatchingConversations")}
        </p>
      )}
    </dialog>
  );
}

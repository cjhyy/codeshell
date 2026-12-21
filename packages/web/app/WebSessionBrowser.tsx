import React from "react";
import { WorkspaceLandscape } from "./WorkspaceLandscape.js";
import { basename, projectForCwd, relativeTime } from "../src/lib/format.js";
import type { ChatItem } from "../src/lib/streamReducer.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { sessionStatusLabel, useWorkbenchLanguage } from "./workbench-i18n.js";
import type { WorkbenchController } from "./workbench-types.js";
import { SessionPinButton, type SessionSidebar } from "./SessionSidebarTools.js";

const pageSize = 12;
type Filter = "all" | "waiting" | "running" | "pinned";

/** Highlighting a row is local. Only an explicit Open can bind the remote worker,
 * switch projects, or request history. The directory never crosses the Panel API. */
export function WebSessionBrowser({
  controller,
  sidebar,
  onOpen,
  onNew,
}: {
  controller: WorkbenchController;
  sidebar: SessionSidebar;
  onOpen: (id: string) => void;
  onNew: (target?: string, cwd?: string) => void;
}) {
  const { language, translate: t } = useWorkbenchLanguage();
  const [selection, select] = React.useState<string>();
  const [filter, setFilter] = React.useState<Filter>("all");
  const [project, setProject] = React.useState("");
  const [reverse, setReverse] = React.useState(false);
  const [page, setPage] = React.useState(0);
  const indexRef = React.useRef<HTMLDivElement>(null);
  const changePage = (next: number) => {
    setPage(next);
    indexRef.current?.scrollTo({ top: 0 });
  };
  const online = controller.connection === "open";
  const projects = controller.projects ?? [];
  const sessions = controller.navigationSessions ?? controller.sessions;
  const rows = React.useMemo(() => {
    const catalog = [...projects];
    const pending = new Map(
      controller.approvals.map((a) => [a.sessionId ?? controller.activeId, a.label]),
    );
    const list = sessions.map((item) => {
      const folder = projectForCwd(item.cwd, catalog);
      const waiting = pending.has(item.sessionId) || item.status === "waiting_approval";
      pending.delete(item.sessionId);
      return {
        id: item.sessionId,
        title: item.customTitle || item.title || t("unnamedSession"),
        time: item.lastActiveAt ?? item.startedAt,
        model: item.model,
        preview: item.preview,
        projectId: folder?.id ?? folder?.path ?? "",
        projectName: folder?.name || basename(item.cwd) || t("noProjectConversation"),
        state: waiting ? "waiting" : item.running ? "running" : item.status,
      };
    });
    // CLI rooms and approvals can arrive ahead of their session page.
    for (const [id, label] of pending) {
      list.push({
        id,
        title: label || (id === controller.activeId ? controller.title : t("unnamedSession")),
        time: 0,
        model: "",
        preview: undefined,
        projectId: "",
        projectName: "—",
        state: "waiting",
      });
    }
    return list.sort((a, b) => (reverse ? a.time - b.time : b.time - a.time));
  }, [projects, sessions, controller.approvals, controller.activeId, controller.title, t, reverse]);
  const [search, setSearch] = React.useState("");
  const query = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matching = rows.filter(
    (row) =>
      (!project || project === row.projectId) &&
      query.every((term) =>
        [row.title, row.preview, row.projectName, row.id].some((part) =>
          part?.toLowerCase().includes(term),
        ),
      ),
  );
  const filters = [
    ["all", t("allSessions")],
    ["waiting", t("needsAttention")],
    ["running", t("running")],
    ["pinned", t("pinned")],
  ] as const;
  function matches(key: Filter, id: string, state: string) {
    return key === "all" || (key === "pinned" ? sidebar.isPinned(id) : key === state);
  }
  const filtered = matching.filter((item) => matches(filter, item.id, item.state));
  const last = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const current = Math.min(page, last);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);
  const selected =
    visible.find((item) => item.id === selection) ??
    visible.find((item) => item.id === controller.activeId) ??
    visible[0];
  const stateLabel = (state: string) =>
    state === "saved" ? t("webActive") : sessionStatusLabel(state, t);
  const folder = projects.find((p) => (p.id ?? p.path) === project);
  const newSession = () => (folder ? onNew(folder.id ?? folder.path, folder.path) : onNew());
  return (
    <section className="web-catalog" aria-label={t("workspaceHome")}>
      <div className="web-index" ref={indexRef}>
        <div className="web-index-head">
          <div className="web-index-title">
            <h1>{t("webOverview")}</h1>
            <div className="web-filters">
              <label className="web-field">
                <WorkbenchIcon name="search" />
                <input
                  type="search"
                  aria-label={t("webSearch")}
                  placeholder={t("webSearch")}
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setPage(0);
                  }}
                />
              </label>
            </div>
            <button className="web-primary" onClick={newSession} disabled={!online}>
              <WorkbenchIcon name="plus" />
              {t("createConversation")}
            </button>
          </div>
          <div className="web-toolbar">
            <div className="web-tabs" role="group" aria-label={t("webStatus")}>
              {filters.map(([key, label]) => (
                <button
                  key={key}
                  aria-pressed={filter === key}
                  onClick={() => {
                    setFilter(key);
                    setPage(0);
                  }}
                >
                  {label}
                  <small>
                    {matching.filter((item) => matches(key, item.id, item.state)).length}
                  </small>
                </button>
              ))}
            </div>
            <label className="web-field web-project-filter">
              <WorkbenchIcon name="folder" />
              <select
                aria-label={t("allProjects")}
                value={project}
                onChange={(event) => {
                  setProject(event.target.value);
                  setPage(0);
                }}
              >
                <option value="">{t("allProjects")}</option>
                {projects.map((p) => (
                  <option key={p.id ?? p.path} value={p.id ?? p.path}>
                    {p.name || p.path}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
        <table className="web-threads">
          <thead>
            <tr>
              <th>{t("webThread")}</th>
              <th>{t("webProject")}</th>
              <th>{t("webStatus")}</th>
              <th aria-sort={reverse ? "ascending" : "descending"}>
                <button
                  aria-label={t("webSort")}
                  onClick={() => {
                    setReverse((value) => !value);
                    setPage(0);
                  }}
                >
                  {t("webUpdated")}
                  <WorkbenchIcon name="sort" />
                </button>
              </th>
              <th aria-label={t("webOpen")} />
            </tr>
          </thead>
          <tbody>
            {visible.map((item) => (
              <tr key={item.id} data-selected={item === selected} onClick={() => select(item.id)}>
                <td>
                  <button
                    className="web-record"
                    aria-pressed={item === selected}
                    title={item.title}
                    onClick={() => select(item.id)}
                    onDoubleClick={() => {
                      if (online) onOpen(item.id);
                    }}
                  >
                    <WorkbenchIcon name={item.state === "waiting" ? "shield" : "chat"} />
                    <span>{item.title}</span>
                  </button>
                </td>
                <td title={item.projectName}>
                  <span
                    className="web-project-label"
                    data-tone={projects.findIndex((p) => (p.id ?? p.path) === item.projectId) % 5}
                  >
                    <WorkbenchIcon name="folder" />
                    <span>{item.projectName}</span>
                  </span>
                </td>
                <td>
                  <span className="web-state" data-state={item.state}>
                    {stateLabel(item.state)}
                  </span>
                </td>
                <td>{item.time ? relativeTime(item.time, Date.now(), language) : "—"}</td>
                <td>
                  <button
                    className="icon-button"
                    disabled={!online}
                    title={t("webOpen")}
                    aria-label={t("webEntry", { name: item.title })}
                    onClick={() => onOpen(item.id)}
                  >
                    <WorkbenchIcon name="arrow" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!visible.length && (
          <div className="web-no-result" role="status">
            <p>
              {controller.navigationSessionsLoading
                ? t("loadingCatalog")
                : rows.length
                  ? t("webNoMatch")
                  : t("emptyCatalog")}
            </p>
            {(project || search || filter !== "all") && (
              <button
                className="ghost"
                onClick={() => {
                  setSearch("");
                  setProject("");
                  setFilter("all");
                  setPage(0);
                }}
              >
                {t("webReset")}
              </button>
            )}
          </div>
        )}
        <footer className="web-index-footer">
          {controller.navigationSessionsHasMore && (
            <button
              className="ghost"
              disabled={controller.navigationSessionsLoading || !online}
              onClick={controller.loadMoreNavigationSessions}
            >
              {t("webMore")}
            </button>
          )}
          {last > 0 && (
            <div>
              <button
                className="icon-button"
                disabled={!current}
                aria-label={t("webPrev")}
                onClick={() => changePage(current - 1)}
              >
                ‹
              </button>
              <span>
                {current + 1} / {last + 1}
              </span>
              <button
                className="icon-button"
                disabled={current === last}
                aria-label={t("webNext")}
                onClick={() => changePage(current + 1)}
              >
                ›
              </button>
            </div>
          )}
        </footer>
      </div>
      {selected && (
        <aside className="web-inspector" aria-label={t("sessionInspector")}>
          <header>
            <WorkspaceLandscape />
            <h2>{t("sessionInspector")}</h2>
            <SessionPinButton
              pinned={sidebar.isPinned(selected.id)}
              onToggle={() => sidebar.toggle(selected.id)}
            />
          </header>
          <div className="web-selection" aria-live="polite">
            <span className="web-state" data-state={selected.state}>
              {stateLabel(selected.state)}
            </span>
            <h3>{selected.title}</h3>
            <dl>
              <dt>
                <WorkbenchIcon name="folder" />
                {t("webProject")}
              </dt>
              <dd>{selected.projectName}</dd>
              {selected.model && (
                <>
                  <dt>
                    <WorkbenchIcon name="layers" />
                    {t("webModel")}
                  </dt>
                  <dd>{selected.model}</dd>
                </>
              )}
              {!!selected.time && (
                <>
                  <dt>
                    <WorkbenchIcon name="time" />
                    {t("webUpdated")}
                  </dt>
                  <dd>
                    {new Date(selected.time).toLocaleString(language === "en" ? "en-US" : "zh-CN", {
                      dateStyle: "short",
                      timeStyle: "short",
                    })}
                  </dd>
                </>
              )}
            </dl>
            {selected.preview && (
              <>
                <h4>{t("webPreview")}</h4>
                <p>{selected.preview}</p>
              </>
            )}
          </div>
          <button className="web-primary" onClick={() => onOpen(selected.id)} disabled={!online}>
            {t(selected.state === "waiting" ? "webPending" : "continueSession")}
            <WorkbenchIcon name="arrow" />
          </button>
        </aside>
      )}
    </section>
  );
}

export function ConversationOutline({
  items,
  onJump,
}: {
  items: readonly (ChatItem | import("./hub-session/rows.js").HubSessionRow)[];
  onJump: (id: string) => void;
}) {
  const { translate: t } = useWorkbenchLanguage();
  const turns = items.flatMap((row) => {
    if (row.kind === "user")
      return [{ key: row.id, id: row.id, label: row.text || row.attachments?.[0]?.name }];
    if (row.kind !== "item" || row.item.type !== "userMessage") return [];
    return [
      {
        key: row.id,
        id: row.item.turnId,
        label: row.item.text.text || row.item.attachments?.[0]?.name,
      },
    ];
  });
  return (
    <aside className="web-inspector web-outline" aria-label={t("messageOutline")}>
      <header>
        <h2>{t("messageOutline")}</h2>
        <small>{turns.length}</small>
      </header>
      {turns.map((turn, index) => (
        <button key={turn.key} onClick={() => onJump(turn.id)}>
          <small>{String(index + 1).padStart(2, "0")}</small>
          <span>{turn.label || t("webAssistant")}</span>
        </button>
      ))}
    </aside>
  );
}

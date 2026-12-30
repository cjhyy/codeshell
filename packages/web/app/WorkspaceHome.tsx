import React from "react";
import { projectForCwd, relativeTime } from "../src/lib/format.js";
import type { SessionSummary } from "./protocol.js";
import type { WorkbenchController } from "./workbench-types.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";

const activity = (session: SessionSummary) => session.lastActiveAt ?? session.startedAt;

export function DesktopHome({
  controller,
  onOpen,
  onNew,
}: {
  controller: WorkbenchController;
  onOpen: (id: string) => void;
  onNew: (target?: string, cwd?: string) => void;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const [all, setAll] = React.useState(false);
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({});
  const sessions = controller.navigationSessions ?? controller.sessions;

  const online = controller.connection === "open";
  const groups = React.useMemo(() => {
    const projects = [...(controller.projects ?? [])];
    const grouped = new Map(projects.map((project) => [project, [] as SessionSummary[]]));
    for (const session of sessions) {
      const project = projectForCwd(session.cwd, projects);
      if (project) grouped.get(project)?.push(session);
    }
    return [...grouped]
      .map(([project, rows]) => ({
        project,
        rows: rows.sort((a, b) => activity(b) - activity(a)),
      }))
      .sort(
        (a, b) =>
          Number(!!b.project.pinned) - Number(!!a.project.pinned) ||
          (b.rows[0] ? activity(b.rows[0]) : 0) - (a.rows[0] ? activity(a.rows[0]) : 0),
      );
  }, [controller.projects, sessions]);
  const name = (item: SessionSummary) => item.title || translate("unnamedSession");
  const active = sessions.find((item) => item.sessionId === controller.activeId);
  const recent =
    active ??
    sessions.reduce<SessionSummary | undefined>(
      (last, item) => (!last || activity(item) > activity(last) ? item : last),
      undefined,
    );
  const pending = new Map<string, string>();
  for (const item of sessions)
    if (item.status === "waiting_approval") pending.set(item.sessionId, name(item));
  for (const approval of controller.approvals) {
    const id = approval.sessionId ?? controller.activeId;
    pending.set(
      id,
      approval.label ||
        sessions.find((item) => item.sessionId === id)?.title ||
        (id === controller.activeId ? controller.title : translate("unnamedSession")),
    );
  }
  return (
    <section className="desktop-home" aria-label={translate("workspaceHome")}>
      <div className="desktop-home-inner">
        <header>
          <h1>{translate("workspaceHome")}</h1>
          <button className="library-button primary" disabled={!online} onClick={() => onNew()}>
            <WorkbenchIcon name="plus" />
            {translate("newConversation")}
          </button>
        </header>
        {online && pending.size > 0 && (
          <section className="home-inbox">
            <h2>{translate("needsAttention")}</h2>
            {[...pending].map(([id, title]) => (
              <button key={id} className="home-row" onClick={() => onOpen(id)}>
                <WorkbenchIcon name="shield" />
                <span>{title}</span>
                <WorkbenchIcon name="chevron" />
              </button>
            ))}
          </section>
        )}
        {recent && (
          <button
            className="home-resume"
            disabled={!online}
            onClick={() => onOpen(recent.sessionId)}
          >
            <WorkbenchIcon name="chat" />
            <span>
              <small>{translate("continueSession")}</small>
              <strong>{name(recent)}</strong>
            </span>
            <WorkbenchIcon name="chevron" />
          </button>
        )}
        <header>
          <h2>{translate(all ? "allProjects" : "recentProjects")}</h2>
          {groups.length > 4 && (
            <button className="ghost" aria-expanded={all} onClick={() => setAll((value) => !value)}>
              {translate(all ? "recentProjects" : "allProjects")}
            </button>
          )}
        </header>
        {controller.navigationSessionsLoading ? (
          <p role="status">{translate("loadingCatalog")}</p>
        ) : (
          !groups.length && online && <p>{translate("noProjectsYet")}</p>
        )}
        {(all ? groups : groups.slice(0, 4)).map(({ project, rows }) => {
          const target = project.id ?? project.path;
          const title = project.name || project.path;
          return (
            <div className="home-project" key={target}>
              <header>
                <WorkbenchIcon name="folder" />
                <strong title={title}>{title}</strong>
                {controller.newSessionIn && (
                  <button
                    className="icon-button"
                    disabled={!online}
                    aria-label={translate("newConversationIn", { name: title })}
                    onClick={() => onNew(target, project.path)}
                  >
                    <WorkbenchIcon name="plus" />
                  </button>
                )}
              </header>
              {rows.slice(0, expanded[target] ? rows.length : 3).map((item) => (
                <button
                  key={item.sessionId}
                  className="home-row"
                  disabled={!online}
                  onClick={() => onOpen(item.sessionId)}
                >
                  <span>{name(item)}</span>
                  <small>
                    {pending.has(item.sessionId)
                      ? translate("waitingApproval")
                      : item.status === "running"
                        ? translate("running")
                        : relativeTime(activity(item), Date.now(), language)}
                  </small>
                </button>
              ))}
              {rows.length > 3 && (
                <button
                  className="project-session-more"
                  aria-expanded={!!expanded[target]}
                  onClick={() => setExpanded((prev) => ({ ...prev, [target]: !prev[target] }))}
                >
                  {expanded[target]
                    ? translate("collapseNamed", { name: title })
                    : translate("moreInProject", { count: rows.length - 3 })}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

const starterIcons = {
  plan: "calendar",
  outline: "note",
  code: "code",
  compare: "compare",
} as const;

export function CloudWelcome({
  sessions,
  links,
  projectName,
  onOpen,
  onPrompt,
  onHistory,
}: {
  sessions: SessionSummary[];
  onOpen: (id: string) => void;
  projectName?: string;
  links?: ReadonlyMap<string, { source: string }>;
  onPrompt?: (value: string) => void;
  onHistory: () => void;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const latest = React.useMemo(
    () => [...sessions].sort((a, b) => activity(b) - activity(a)).slice(0, 3),
    [sessions],
  );
  const prompts = ["plan", "outline", "code", "compare"] as const;
  return (
    <div className="cloud-welcome">
      {latest.length ? (
        <section className="cloud-recent">
          <header>
            <h2>{translate("recentConversations")}</h2>
            <button className="ghost" onClick={onHistory}>
              {translate("history")} <WorkbenchIcon name="chevron" />
            </button>
          </header>
          {latest.map((item) => (
            <button
              key={item.sessionId}
              className="home-row"
              onClick={() => onOpen(item.sessionId)}
            >
              <WorkbenchIcon
                name={
                  (
                    links?.has(item.sessionId)
                      ? item.sessionId.startsWith("project:")
                      : !!projectName
                  )
                    ? "folder"
                    : "chat"
                }
              />
              <span>{item.customTitle || item.title || translate("unnamedSession")}</span>
              <small className="recent-turns">
                {links?.get(item.sessionId)?.source ??
                  projectName ??
                  translate("turnCount", { count: item.turnCount })}
              </small>
              <small>{relativeTime(activity(item), Date.now(), language)}</small>
            </button>
          ))}
        </section>
      ) : (
        onPrompt && (
          <div className="starter-prompts">
            {prompts.map((kind) => (
              <button
                key={kind}
                data-prompt={kind}
                onClick={() => onPrompt(translate(`${kind}Draft`))}
              >
                <WorkbenchIcon name={starterIcons[kind]} />
                {translate(`${kind}Starter`)}
              </button>
            ))}
          </div>
        )
      )}
    </div>
  );
}

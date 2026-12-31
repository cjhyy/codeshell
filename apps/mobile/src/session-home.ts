import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { ProviderFilter } from "./use-drawer-external-sessions";
import { projectForCwd } from "@codeshell/web/lib/format";

export type HomeFilter = {
  tab: "all" | "waiting" | "running" | "external";
  provider?: ProviderFilter;
  project?: string | null;
  query: string;
};
export const initialHome: HomeFilter = { tab: "all", query: "" };
export const scopeOf = (project: MobileProjectMeta) => project.id ?? project.path;

export function runtimeName(provider?: string) {
  if (provider === "codex") return "Codex";
  if (provider === "claude-code") return "Claude Code";
  return provider;
}

export type HomeSession = {
  session: MobileSessionMeta;
  project?: MobileProjectMeta;
  waiting: boolean;
  running: boolean;
  last: boolean;
};

type Directory = Pick<
  RemoteApp,
  "sessions" | "projects" | "approvals" | "activeSessionId" | "goalConsent"
> & { run: RemoteApp["chat"]["run"] };

// Only project the Host's directory and pending prompts. A missing activity is
// unknown, and a stale connection cannot confirm that work is still running.
export function homeDirectory(app: Directory, current: boolean, lastId?: string) {
  const projects = new Map(app.projects.filter((p) => p.id).map((p) => [p.id!, p]));
  const pending = new Set<string>();
  if (current) {
    for (const a of app.approvals) {
      const id = a.sessionId ?? app.activeSessionId;
      if (!a.roomId && id) pending.add(id);
    }
    if (app.goalConsent?.sessionId) pending.add(app.goalConsent.sessionId);
  }
  const rows: HomeSession[] = app.sessions.map((session) => {
    // Never reinterpret a missing explicit project as a different one sharing the path.
    const project = session.projectId
      ? projects.get(session.projectId)
      : projectForCwd(session.cwd, app.projects);
    const waiting = current && (!!session.awaitingApproval || pending.has(session.id));
    pending.delete(session.id);
    const running =
      current &&
      !waiting &&
      (session.activity
        ? session.activity.live === true
        : session.id === app.activeSessionId && app.run === "running");
    return { session, project, waiting, running, last: session.id === lastId };
  });
  const at = (r: HomeSession) =>
    r.session.lastActivityAt ?? r.session.createdAt ?? r.session.updatedAt;
  rows.sort((a, b) => at(b) - at(a) || Number(b.last) - Number(a.last));
  return { rows, unlisted: [...pending] };
}

export function filterHome(rows: HomeSession[], filter: HomeFilter, current: boolean) {
  const needle = filter.query.trim().toLowerCase();
  let waiting = 0;
  const items = rows.filter((row) => {
    const { session, project } = row;
    const scope = session.projectId ?? (project ? scopeOf(project) : null);
    if (filter.project !== undefined && filter.project !== scope) return false;
    if (
      needle &&
      ![
        session.title,
        session.preview,
        session.provider,
        runtimeName(session.provider),
        project?.name,
        session.cwd,
      ].some((value) => value?.toLowerCase().includes(needle))
    )
      return false;
    if (current && row.waiting) waiting++;
    return (
      !current ||
      filter.tab === "all" ||
      (filter.tab === "waiting" ? row.waiting : filter.tab === "running" && row.running)
    );
  });
  return { items, waiting };
}

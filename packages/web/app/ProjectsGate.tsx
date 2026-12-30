import { StudioLandscape } from "./SiteLandscape.js";
import { OneShotTaskPanel } from "./OneShotTaskPanel.js";
import { EnvironmentMenu } from "./EnvironmentMenu.js";
import React from "react";
import { api, ApiError } from "./auth.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { WebsiteDialog } from "./WebsiteDialog.js";
import { WebsiteWordmark } from "./WebsiteWordmark.js";
import { WebsiteSetupSteps } from "./WebsiteSetupSteps.js";
import "./projects.css";

import {
  parseSnapshot,
  validProject,
  type RuntimeProject,
  type ProjectSnapshot,
} from "./project-snapshot.js";
export type { RuntimeProject } from "./project-snapshot.js";

function selectedProject(): string | null {
  return new URL(window.location.href).searchParams.get("project");
}

function selectionUrl(id: string | null, keepSession = false): void {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set("project", id);
  else url.searchParams.delete("project");
  if (!keepSession) url.searchParams.delete("session");
  window.history.replaceState(window.history.state, "", url);
}

const labels: Record<RuntimeProject["status"], string> = {
  stopped: "已停止",
  starting: "正在启动",
  running: "运行中",
  stopping: "正在停止",
  error: "启动失败",
};

/** Authentication belongs to the control plane; each child owns one runtime. */
export function ProjectsGate({
  children,
  onAuthLost,
  accountControl,
  destinationControl,
  allowLegacy = true,
  autoEnterSingle = false,
  startCreatedProject = false,
  onSkipSetup,
  canRequest,
  picker,
}: {
  picker?: {
    open: boolean;
    suspended: boolean;
    title: string;
    preferred?: string;
    onSelect: (project: RuntimeProject | null) => void;
    onDismiss: () => void;
    leaveWorkspace: (action: () => void) => void;
  };
  children: (
    project: RuntimeProject | null,
    onBack?: () => void,
    linkedProjects?: ReadonlyMap<string, (session: string) => void>,
  ) => React.ReactNode;
  onAuthLost: () => void;
  accountControl?: React.ReactNode;
  destinationControl?: React.ReactNode;
  allowLegacy?: boolean;
  autoEnterSingle?: boolean;
  startCreatedProject?: boolean;
  onSkipSetup?: () => void;
  canRequest?: () => boolean;
}) {
  const [snapshot, setSnapshot] = React.useState<ProjectSnapshot | null>(null);
  const [legacy, setLegacy] = React.useState(false);
  const [active, setActive] = React.useState<RuntimeProject | null>(null);
  const [error, setError] = React.useState("");
  const [actionError, setActionError] = React.useState("");
  const [checking, setChecking] = React.useState(true);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [startingCreated, setStartingCreated] = React.useState(false);
  const [name, setName] = React.useState("");
  const [projectSearch, setProjectSearch] = React.useState("");
  const searchField = React.useRef<HTMLInputElement>(null);
  const [stopTarget, setStopTarget] = React.useState<RuntimeProject | null>(null);
  const stopDialog = React.useRef<HTMLDialogElement>(null);
  const desired = React.useRef(selectedProject());
  const autoEnter = React.useRef(autoEnterSingle);
  autoEnter.current = autoEnterSingle;
  const pickerRef = React.useRef(picker);
  pickerRef.current = picker;
  const [creating, setCreating] = React.useState(false);
  const nameField = React.useRef<HTMLInputElement>(null);
  React.useLayoutEffect(() => {
    if (creating) nameField.current?.focus();
  }, [creating]);
  const choosing = Boolean(picker && (picker.open || !active));
  React.useEffect(() => {
    if (choosing) return;
    setProjectSearch("");
    setCreating(false);
  }, [choosing]);
  const activeRef = React.useRef(active);
  const snapshotRef = React.useRef(snapshot);
  const lifecycle = React.useRef(0);
  const refreshRevision = React.useRef(0);
  const mutation = React.useRef<AbortController | null>(null);
  const authLost = React.useRef(onAuthLost);
  const legacyRef = React.useRef(false);
  const autoSelection = React.useRef(true);
  const requestAllowed = React.useRef(canRequest);
  requestAllowed.current = canRequest;
  authLost.current = onAuthLost;
  activeRef.current = active;
  snapshotRef.current = snapshot;

  const enter = React.useCallback((item: RuntimeProject) => {
    if (item.status !== "running") return;
    const keepSession = selectedProject() === item.id;
    setApiWorkspace(undefined);
    setApiProject(item.id);
    pickerRef.current?.onSelect(item);
    selectionUrl(item.id, keepSession);
    desired.current = null;
    autoSelection.current = false;
    activeRef.current = item;
    setActive(item);
    setError("");
    setActionError("");
  }, []);

  const back = React.useCallback(() => {
    desired.current = null;
    activeRef.current = null;
    setActive(null);
    setApiProject(null);
    setApiWorkspace(undefined);
    selectionUrl(null);
    pickerRef.current?.onSelect(null);
  }, []);

  const refresh = React.useCallback(
    async (signal?: AbortSignal) => {
      if (legacyRef.current) return;
      if (requestAllowed.current && !requestAllowed.current()) return;
      const revision = ++refreshRevision.current;
      const currentLifecycle = lifecycle.current;
      try {
        const next = parseSnapshot(await api<unknown>("/api/v1/projects", { signal }));
        if (
          signal?.aborted ||
          revision !== refreshRevision.current ||
          currentLifecycle !== lifecycle.current
        )
          return;
        setSnapshot(next);
        snapshotRef.current = next;
        setChecking(false);
        setError("");
        const current = activeRef.current;
        if (current) {
          const latest = next.projects.find((item) => item.id === current.id);
          if (!latest || latest.status !== "running" || latest.generation !== current.generation) {
            back();
            setError("项目运行状态已经变化，请重新打开项目。未发送的内容不会带入其他项目。");
          } else if (desired.current && desired.current !== current.id && next.available) {
            const requested = next.projects.find((item) => item.id === desired.current);
            if (requested?.status === "running") enter(requested);
          }
          return;
        }
        if (!desired.current) {
          const previous = pickerRef.current?.preferred;
          const preferred = previous && next.projects.find((item) => item.id === previous);
          if (
            preferred &&
            autoSelection.current &&
            next.available &&
            preferred.status === "running"
          ) {
            enter(preferred);
            return;
          }
          if (
            autoEnter.current &&
            autoSelection.current &&
            next.available &&
            next.projects.length === 1 &&
            next.projects[0]!.status === "running"
          )
            enter(next.projects[0]!);
          return;
        }
        const candidate = next.projects.find((item) => item.id === desired.current);
        if (!candidate) {
          autoSelection.current = false;
          desired.current = null;
          selectionUrl(null);
          setError("链接中的项目不存在或当前账号无权访问，请选择一个项目。");
        } else if (candidate.status === "running" && next.available) {
          enter(candidate);
        }
      } catch (cause) {
        if (
          signal?.aborted ||
          revision !== refreshRevision.current ||
          currentLifecycle !== lifecycle.current
        )
          return;
        setChecking(false);
        // Only an explicit 404 on the initial capability check enables legacy Hub.
        if (
          allowLegacy &&
          cause instanceof ApiError &&
          cause.status === 404 &&
          !snapshotRef.current
        ) {
          setApiProject(null);
          setApiWorkspace(undefined);
          legacyRef.current = true;
          setLegacy(true);
        } else if (cause instanceof ApiError && cause.status === 401) {
          authLost.current();
        } else {
          setError(cause instanceof Error ? cause.message : "无法读取项目，请重试。");
        }
      }
    },
    [back, enter, allowLegacy],
  );

  React.useEffect(() => {
    lifecycle.current++;
    const controller = new AbortController();
    void refresh(controller.signal);
    const focus = () => void refresh(controller.signal);
    const visible = () => {
      if (document.visibilityState === "visible") focus();
    };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visible);
    return () => {
      lifecycle.current++;
      controller.abort();
      mutation.current?.abort();
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visible);
      setApiProject(null);
      setApiWorkspace(undefined);
    };
  }, [refresh]);

  const transitioning = snapshot?.projects.some(
    (item) => item.status === "starting" || item.status === "stopping",
  );
  React.useEffect(() => {
    if (legacy || !snapshot) return;
    const controller = new AbortController();
    const timer = setInterval(
      () => void refresh(controller.signal),
      transitioning ? 2_000 : 10_000,
    );
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [legacy, !!snapshot, transitioning, refresh]);

  React.useEffect(() => {
    if (!stopTarget) return;
    const previous = document.activeElement as HTMLElement | null;
    const dialog = stopDialog.current;
    dialog?.showModal?.();
    return () => {
      dialog?.close?.();
      previous?.focus();
    };
  }, [stopTarget]);

  const change = async (operation: "create" | "start" | "stop", item?: RuntimeProject) => {
    if (requestAllowed.current && !requestAllowed.current()) return;
    if (mutation.current || (operation === "create" && !name.trim())) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(item?.id ?? "create");
    setError("");
    setActionError("");
    refreshRevision.current++;
    let created = false;
    try {
      const value = await api<{ project: RuntimeProject }>(
        operation === "create" ? "/api/v1/projects" : `/api/v1/projects/${item!.id}/${operation}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(operation === "create" ? { name: name.trim() } : {}),
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted) return;
      if (!validProject(value.project) || (item && item.id !== value.project.id))
        throw new Error("服务端返回了无效的项目状态，请刷新列表。");
      let next = value.project;
      if (operation === "create" && startCreatedProject) {
        // Creation and startup are separate operations. Keep the created
        // workspace visible even when startup fails, so retry cannot duplicate it.
        created = true;
        setProjectSearch("");
        const createdProject = next;
        setSnapshot((previous) =>
          previous
            ? {
                ...previous,
                projects: [
                  ...previous.projects.filter((entry) => entry.id !== createdProject.id),
                  createdProject,
                ],
              }
            : previous,
        );
        setName("");
        setStartingCreated(true);
        const started = await api<{ project: RuntimeProject }>(
          `/api/v1/projects/${next.id}/start`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        if (!validProject(started.project) || started.project.id !== next.id)
          throw new Error("服务端返回了无效的项目状态，请刷新列表。");
        next = started.project;
        desired.current = next.id;
        if (!pickerRef.current) selectionUrl(next.id);
        if (next.status === "running") enter(next);
      }
      setSnapshot((previous) =>
        previous
          ? {
              ...previous,
              projects: previous.projects.some((entry) => entry.id === next.id)
                ? previous.projects.map((entry) => (entry.id === next.id ? next : entry))
                : [...previous.projects, next],
            }
          : previous,
      );
      if (operation === "create") setName("");
      if (operation === "start") {
        desired.current = next.id;
        if (!pickerRef.current) selectionUrl(next.id);
        if (next.status === "running") enter(next);
      }
      if (operation === "stop") {
        if (desired.current === next.id) {
          desired.current = null;
          selectionUrl(null);
        }
        setStopTarget(null);
      }
      await refresh(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) authLost.current();
      else
        setActionError(
          (created ? "工作区已创建，启动尚未完成。 " : "") +
            (operation !== "stop" &&
            cause instanceof ApiError &&
            cause.status === 503 &&
            startCreatedProject
              ? picker
                ? "运行环境启动失败，请在项目旁重试。"
                : "云端运行环境未能启动，请点击「启动并打开」重试。"
              : cause instanceof Error
                ? cause.message
                : "项目操作失败，请重试。"),
        );
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) {
        setBusy(null);
        setStartingCreated(false);
      }
    }
  };

  if (legacy) return <React.Fragment key="single-project">{children(null)}</React.Fragment>;
  // Only link to projects in the authenticated directory that are already
  // running. Opening history must not start a worker or bypass the picker.
  const linkedProjects = new Map<string, (session: string) => void>();
  if (picker && active && !busy && snapshot?.available) {
    for (const item of snapshot.projects) {
      if (item.id === active.id || item.status !== "running") continue;
      linkedProjects.set(item.id, (session) => {
        const next = new URL(window.location.href);
        next.searchParams.set("project", item.id);
        next.searchParams.set("session", session);
        next.searchParams.delete("view");
        next.searchParams.delete("section");
        window.history.replaceState(window.history.state, "", next);
        enter(item);
      });
    }
  }
  const workspace = active && (
    <React.Fragment key={`${active.id}:${active.generation}`}>
      {error ? (
        <div className="project-connection-note" role="status">
          项目状态暂时无法刷新，当前工作台会保留。{error}
        </div>
      ) : null}
      {children(active, back, linkedProjects)}
    </React.Fragment>
  );

  if (workspace && !choosing) return <>{workspace}</>;
  const firstWorkspace = startCreatedProject && snapshot?.projects.length === 0;
  const projects = snapshot?.projects ?? [];
  const showSearch = (!!destinationControl || !!picker) && projects.length > 1;
  const query = showSearch ? projectSearch.trim().toLowerCase() : "";
  const visibleProjects = query
    ? projects.filter((item) => item.name.toLowerCase().includes(query))
    : projects;
  const leaveProject = (action: () => void) => {
    if (active && picker) picker.leaveWorkspace(action);
    else action();
  };
  const confirmation = stopTarget ? (
    <dialog
      className="project-stop-confirm"
      ref={stopDialog}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="project-stop-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) setStopTarget(null);
      }}
    >
      <h2 id="project-stop-title">停止 {stopTarget.name}？</h2>
      <p>正在运行的任务和面板进程会中断。项目文件和配置保留，可稍后重新启动。</p>
      <div className="library-actions">
        <button
          className="library-button primary"
          disabled={!!busy}
          onClick={() => setStopTarget(null)}
        >
          继续运行
        </button>
        <button
          className="library-button danger"
          disabled={!!busy}
          onClick={() => {
            const stop = () => void change("stop", stopTarget);
            if (stopTarget.id === active?.id) leaveProject(stop);
            else stop();
          }}
        >
          确认停止
        </button>
      </div>
    </dialog>
  ) : null;
  if (picker) {
    const create = firstWorkspace || creating;
    const dismiss = () => {
      // A delayed start may complete on the server. Closing the picker must
      // never switch the user's current project when a later poll sees it.
      if (active) {
        desired.current = null;
        mutation.current?.abort();
        mutation.current = null;
        setBusy(null);
        setStartingCreated(false);
        setActionError("");
      }
      picker.onDismiss();
    };
    return (
      <>
        {workspace}
        <WebsiteDialog
          variant="projects"
          suspended={picker.suspended}
          title={picker.title}
          onDismiss={dismiss}
        >
          {checking && (
            <p role="status" className="cloud-picker-status">
              正在读取项目…
            </p>
          )}
          {(error || actionError || (snapshot && !snapshot.available)) && (
            <div className="cloud-picker-error" role="alert">
              {actionError || error || "运行环境暂不可用。"}
              <button
                type="button"
                disabled={!!busy}
                onClick={() => {
                  setActionError("");
                  void refresh();
                }}
              >
                刷新
              </button>
            </div>
          )}
          {snapshot && (
            <>
              {showSearch && (
                <label className="cloud-picker-search">
                  <WorkbenchIcon name="search" />
                  <input
                    ref={searchField}
                    type="search"
                    aria-label="搜索项目"
                    placeholder="搜索项目"
                    value={projectSearch}
                    onChange={(event) => setProjectSearch(event.target.value)}
                  />
                </label>
              )}
              <div className="cloud-picker-list" aria-label="项目列表" role="group">
                {visibleProjects.map((item) => (
                  <div className="cloud-picker-row" key={item.id}>
                    <button
                      type="button"
                      className="cloud-picker-select"
                      aria-current={active?.id === item.id || undefined}
                      disabled={
                        !!busy ||
                        !snapshot.available ||
                        item.status === "starting" ||
                        item.status === "stopping"
                      }
                      onClick={() => {
                        if (active?.id === item.id) return dismiss();
                        leaveProject(() => {
                          if (item.status === "running") enter(item);
                          else void change("start", item);
                        });
                      }}
                    >
                      <WorkbenchIcon name="folder" />
                      <span>
                        {item.name}
                        {item.error && <small className="form-error">{item.error}</small>}
                      </span>
                      <small data-status={item.status}>
                        {busy === item.id
                          ? "处理中…"
                          : item.status === "running"
                            ? active?.id === item.id
                              ? "当前"
                              : labels.running
                            : item.status === "stopped"
                              ? "启动"
                              : item.status === "error"
                                ? "重试"
                                : labels[item.status]}
                      </small>
                    </button>
                    {item.status === "running" && (
                      <button
                        type="button"
                        className="cloud-picker-stop"
                        aria-label={`停止项目 ${item.name}`}
                        title="停止项目"
                        disabled={!!busy}
                        onClick={() => setStopTarget(item)}
                      >
                        <svg
                          aria-hidden="true"
                          width="16"
                          height="16"
                          viewBox="0 0 20 20"
                          stroke="currentColor"
                          fill="none"
                        >
                          <rect x="4" y="4" width="12" height="12" rx="3" strokeWidth="1.6" />
                        </svg>
                      </button>
                    )}
                  </div>
                ))}
                {query && !visibleProjects.length && (
                  <div className="cloud-picker-status">
                    没有匹配的项目
                    <button
                      onClick={() => {
                        setProjectSearch("");
                        searchField.current?.focus();
                      }}
                    >
                      清除搜索
                    </button>
                  </div>
                )}
              </div>
              {create ? (
                <form
                  className="cloud-picker-new"
                  onSubmit={(event) => {
                    event.preventDefault();
                    leaveProject(() => void change("create"));
                  }}
                >
                  <input
                    ref={nameField}
                    aria-label="项目名称"
                    placeholder="新项目名称"
                    required
                    maxLength={80}
                    value={name}
                    disabled={!!busy}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <button disabled={!!busy || !snapshot.available || !name.trim()} type="submit">
                    {busy === "create" ? (startingCreated ? "启动中…" : "创建中…") : "创建"}
                  </button>
                </form>
              ) : (
                <button
                  className="cloud-picker-add"
                  disabled={!!busy}
                  onClick={() => setCreating(true)}
                >
                  <WorkbenchIcon name="plus" /> 新建项目
                </button>
              )}
              {snapshot.oneShotTasks === true && <OneShotTaskPanel />}
            </>
          )}
          {confirmation}
        </WebsiteDialog>
      </>
    );
  }
  return (
    <main className={`projects-page${firstWorkspace ? " projects-first-workspace" : ""}`}>
      <header className="projects-header">
        <div className="projects-toolbar">
          {accountControl ? (
            <a className="projects-brand" href="/" aria-label="CodeShell 官网">
              <WebsiteWordmark />
            </a>
          ) : (
            <div className="auth-brand">
              CodeShell <span>Hub</span>
            </div>
          )}
          {destinationControl ?? <EnvironmentMenu />}
          {accountControl}
        </div>
        {destinationControl && <StudioLandscape className="project-landscape" />}
        <h1>
          {firstWorkspace
            ? onSkipSetup
              ? "云端项目"
              : "为第一个想法，建一个工作区"
            : accountControl
              ? "云端项目"
              : "你的项目"}
        </h1>
        <p>
          {firstWorkspace
            ? onSkipSetup
              ? "需要在云端保存项目文件或使用终端时，可以在这里创建项目。"
              : "账号已就绪。给工作区起个名字，我们会为你准备好独立的文件、对话和运行环境。"
            : "每个项目都有独立的文件、会话和运行环境。"}
        </p>
        {firstWorkspace && !onSkipSetup && <WebsiteSetupSteps current={2} />}
      </header>
      {checking ? <p role="status">正在读取项目…</p> : null}
      {error || actionError ? (
        <div className="form-error" role="alert">
          {actionError || error}
          <button
            className="library-button"
            onClick={() => {
              setActionError("");
              void refresh();
            }}
          >
            刷新项目
          </button>
        </div>
      ) : null}
      {snapshot ? (
        <>
          {snapshot.oneShotTasks === true && <OneShotTaskPanel />}
          {!snapshot.available ? (
            <div className="form-error" role="alert">
              {startCreatedProject ? (
                "云端执行环境暂时不可用，请稍后重试或联系管理员。"
              ) : (
                <>项目运行环境暂不可用。{snapshot.error || "请检查服务端 Docker 是否已启动。"}</>
              )}
              <button className="library-button" disabled={!!busy} onClick={() => void refresh()}>
                重试连接运行环境
              </button>
            </div>
          ) : null}
          <section
            className={firstWorkspace ? "project-first-create" : undefined}
            aria-label={firstWorkspace ? "创建第一个工作区" : "创建项目"}
          >
            {firstWorkspace ? (
              <div className="project-first-heading">
                <span className="project-first-icon" aria-hidden="true">
                  <WorkbenchIcon name="folder" />
                </span>
                <div>
                  <h2>{onSkipSetup ? "创建云端项目" : "从一个小目标开始"}</h2>
                  <p>给项目起个名字，创建后自动打开工作台。</p>
                </div>
              </div>
            ) : null}
            <form
              className="project-create"
              onSubmit={(event) => {
                event.preventDefault();
                void change("create");
              }}
            >
              <label>
                {firstWorkspace ? "工作区名称" : "新项目名称"}
                <input
                  disabled={!!busy}
                  value={name}
                  maxLength={80}
                  required
                  placeholder={firstWorkspace ? "例如：我的第一个工作区" : "例如：个人网站"}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <button
                className="library-button primary"
                disabled={!!busy || !name.trim() || (startCreatedProject && !snapshot.available)}
                type="submit"
              >
                {destinationControl && !busy && <WorkbenchIcon name="plus" />}
                {busy === "create"
                  ? startingCreated
                    ? "正在启动…"
                    : "正在创建…"
                  : startCreatedProject
                    ? "创建并打开"
                    : "创建项目"}
              </button>
            </form>
            {firstWorkspace ? (
              <div className="project-first-next">
                {onSkipSetup ? (
                  <>
                    <span>暂时不需要项目？</span>
                    <button
                      className="library-button"
                      type="button"
                      disabled={!!busy}
                      onClick={onSkipSetup}
                    >
                      直接聊天
                    </button>
                  </>
                ) : (
                  "下一步：连接你选择的模型，然后开始第一段对话。模型服务和 API Key 由你自行提供。"
                )}
              </div>
            ) : null}
          </section>
          {busy === "create" ? (
            <p className="project-progress" role="status">
              {startingCreated
                ? "工作区已创建，正在准备运行环境。完成后将自动打开工作台…"
                : "正在创建工作区，请稍候…"}
            </p>
          ) : null}
          {showSearch && (
            <div className="projects-filter">
              <div role="status">
                {query
                  ? `找到 ${visibleProjects.length} 个项目`
                  : `全部项目 · ${snapshot.projects.length}`}
              </div>
              <label>
                <WorkbenchIcon name="search" />
                <input
                  ref={searchField}
                  type="search"
                  aria-label="搜索项目"
                  placeholder="搜索项目"
                  value={projectSearch}
                  onChange={(event) => setProjectSearch(event.target.value)}
                />
              </label>
            </div>
          )}
          <section className="projects-grid" aria-label="项目列表">
            {query && !visibleProjects.length && (
              <p className="project-empty">
                没有匹配的项目
                <button
                  className="library-button"
                  onClick={() => {
                    setProjectSearch("");
                    searchField.current?.focus();
                  }}
                >
                  清除搜索
                </button>
              </p>
            )}
            {snapshot.projects.length === 0 && !firstWorkspace ? (
              <p className="project-empty">创建第一个项目，开始配置模型、添加技能和使用面板。</p>
            ) : null}
            {visibleProjects.map((item) => (
              <article className="project-card" key={item.id}>
                <div className="project-card-heading">
                  {destinationControl && <WorkbenchIcon name="folder" />}
                  <h2>{item.name}</h2>
                  <span className={`project-status ${item.status}`}>{labels[item.status]}</span>
                </div>
                <p className="project-date">
                  创建于 {new Date(item.createdAt).toLocaleDateString()}
                </p>
                {item.error ? (
                  <p className="form-error" role="alert">
                    {item.error}
                  </p>
                ) : null}
                <div className="library-actions">
                  <button
                    className="library-button primary"
                    disabled={
                      !!busy ||
                      !snapshot.available ||
                      item.status === "starting" ||
                      item.status === "stopping"
                    }
                    onClick={() =>
                      item.status === "running" ? enter(item) : void change("start", item)
                    }
                  >
                    {busy === item.id || item.status === "starting" || item.status === "stopping"
                      ? "正在处理…"
                      : item.status === "running"
                        ? "打开项目"
                        : "启动并打开"}
                  </button>
                  {item.status === "running" ? (
                    <button
                      className="library-button"
                      disabled={!!busy}
                      onClick={() => setStopTarget(item)}
                    >
                      停止项目
                    </button>
                  ) : null}
                </div>
              </article>
            ))}
          </section>
        </>
      ) : null}
      {confirmation}
    </main>
  );
}

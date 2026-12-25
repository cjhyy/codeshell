import { lstat, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import {
  actionVerbs,
  linkDisposition,
  NOTICE_ACTION_TTL_MS,
  NOTICE_OPEN_ITEM_TTL_MS,
  type NoticeActionRuntime,
  type NoticeActionVerb,
  type NoticeArtifact,
  type SessionNoticeActions,
} from "./pet-notice-action-codes.js";
import type { NoticeActionsPatch } from "./pet-notice-ledger.js";
import type { NoticeActionRecord } from "./pet-notice-types.js";

/**
 * Executes what Mimi asked for on an open item (a goal pause, a limit stop, a
 * failure, a result to open; her NoticeAction tool). She only names an item
 * and one of its actions; everything is rechecked here right before it acts:
 * the item is not expired, not used; the Session still exists and is not
 * running again; its Goal is still the one that stopped, at the same revision.
 * An action runs at most once (open may repeat). The result, or why nothing
 * was done, goes back to her.
 */

/** A Session's Goal as `agent/goalGet` reports it; null when it has none (cleared, ended). */
export interface NoticeLiveGoal {
  goalId?: string;
  revision?: number;
  paused: boolean;
}

/** Main's controls over work Sessions, long tasks and the desktop (pet-notice-action-controls.ts). */
export interface NoticeActionControls {
  /** Throws when the Goal cannot be read right now. */
  goal(sessionId: string, runtime: NoticeActionRuntime): Promise<NoticeLiveGoal | null>;
  /** "missing" is a confirmed deletion; "unknown" could not be read right now. */
  sessionState(
    sessionId: string,
    runtime: NoticeActionRuntime,
  ): "idle" | "running" | "archived" | "missing" | "unknown";
  /**
   * The owner's words (or a resent message) as the Session's next user turn.
   * An error with `uncertain: true` means it may have been accepted; with
   * `uncertain: false` it was not, for the reason in its message.
   */
  send(
    sessionId: string,
    runtime: NoticeActionRuntime,
    input: { text: string; displayText: string; clientMessageId: string; fromOwner?: true },
  ): Promise<void>;
  /**
   * Resume a paused Goal, only if it is still this one at this revision
   * (native `agent/goalUpdate paused:false` schedules its resume turn; an
   * external runtime sends its own); false when it was not.
   */
  resumeGoal(
    sessionId: string,
    runtime: NoticeActionRuntime,
    expected: { goalId: string; revision: number },
    fromOwner?: true,
  ): Promise<boolean>;
  /** Clear the Goal only if it is still this one; false when it was not. */
  deleteGoal(
    sessionId: string,
    runtime: NoticeActionRuntime,
    expected: { goalId: string; revision: number },
  ): Promise<boolean>;
  task(taskId: string): { status: string } | undefined | Promise<{ status: string } | undefined>;
  controlTask(
    taskId: string,
    action: "retry" | "cancel",
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  /** The text of the Session's last message from its user, for retry. */
  lastUserMessage(sessionId: string): Promise<string | undefined>;
  /** The Session's workspace root (files outside it are never opened). */
  workspace(sessionId: string): Promise<string | undefined>;
  /** Throws when the file could not be opened. */
  openPath(path: string): Promise<void>;
  /** Show the file in Finder / Explorer without opening it. */
  revealPath(path: string): void;
  openExternal(url: string): Promise<void>;
  /** Show the Session in a CodeShell window. */
  locateSession(sessionId: string): Promise<void> | void;
}

export interface NoticeActionRouter {
  actionRecord(
    code: string,
  ): NoticeActionRecord | undefined | Promise<NoticeActionRecord | undefined>;
  useAction(code: string, patch: NoticeActionsPatch): Promise<NoticeActionRecord | undefined>;
}

/** A notice item about one work Session (not an older build's put-off-able brief). */
type SessionActionRecord = NoticeActionRecord & { actions: SessionNoticeActions };

export interface NoticeActionExecutorDeps {
  router: NoticeActionRouter;
  controls: NoticeActionControls;
  /** Hosts open opens without asking besides GitHub / GitLab / Gitee / localhost. */
  openHosts?: () => readonly string[];
  now?: () => number;
  onError?: (error: unknown) => void;
}

export interface NoticeActionRequest {
  code: string;
  action: NoticeActionVerb;
  /** reply: the owner's words for the Session. */
  text?: string;
  /** open: which artifact (1-based) when the item has several. */
  index?: number;
  /** The Host's word, never Mimi's: the verified owner asked for this in their own IM chat. */
  fromOwner?: true;
}

export interface NoticeActionExecutor {
  /** Run one action on an open item, after rechecking it; what happened, in words. */
  execute(request: NoticeActionRequest): Promise<string>;
}

const GONE = "这件事已经结束了，没有执行。";
const EXPIRED = "这件事已过期（24 小时内有效），没有执行。";
const CLOSED = "这件事已经过时了（会话后来又有了进展），没有执行。";
const USED = "这件事已经处理过了，没有再执行。";
const BUSY = "这件事正在处理，请稍等。";
const NOT_ALLOWED = "这件事不能这样处理，没有执行。";
const GOAL_CHANGED = "这个 Goal 已经变了，没有动它。";
const GOAL_UNREADABLE = "现在读不到这个 Goal 的状态，没有动它。请稍后再试，或在电脑上处理。";
const RUNNING = "会话已经又在跑了，没有动它。";
const MISSING = "这个会话不在了，没有执行。";
const ARCHIVED = "这个会话已归档，没有执行。请先在电脑上恢复它。";
const UNREADABLE = "现在读不到这个会话的状态，没有执行。请稍后再试，或在电脑上处理。";
const OPENED = "在电脑上开好了。";
const FAILED = "没能执行，可能已在电脑上处理过。请在电脑上查看这个会话。";
const UNCONFIRMED = "已经提交，但还不能确认会话是否收到。请在电脑上查看这个会话。";
/** A stopped Session's next turn when the owner only said to go on. */
export const CONTINUE_TURN = { text: "请从上次停下的地方继续。", displayText: "继续" };
const MAX_REPLY = 12_000;
const TERMINAL_TASKS = new Set(["completed", "failed", "cancelled"]);
/**
 * File types opened with their default app. Anything else (scripts,
 * launchers, installers, bundles) is only shown in its folder.
 */
const OPENABLE = new Set(
  (
    "md markdown txt rtf pdf doc docx xls xlsx ppt pptx csv tsv pages numbers key odt ods odp " +
    "png jpg jpeg gif webp svg bmp tif tiff heic ico " +
    "html htm css scss less json jsonc yaml yml toml xml ini log " +
    "ts tsx js jsx mjs cjs py rb go rs java kt swift c h cc cpp hpp cs php sql vue svelte " +
    "mp3 wav m4a flac ogg aac mp4 mov m4v webm mkv avi"
  )
    .split(" ")
    .map((extension) => `.${extension}`),
);

/** Whether a file is opened (a document, image, text, page, media) or only shown in its folder. */
export function isOpenableFile(path: string): boolean {
  return OPENABLE.has(extname(path).toLowerCase());
}

function capped(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The real path of `target` when it is an existing regular file inside
 * `root`, reached segment by segment without following a symbolic link (the
 * rule `panel-app-bridge-workspace.ts` applies to Panel Apps); otherwise
 * undefined.
 */
export async function containedFile(root: string, target: string): Promise<string | undefined> {
  if (!isAbsolute(root) || !isAbsolute(target)) return undefined;
  try {
    const base = await realpath(root);
    const rel = [relative(root, target), relative(base, target)].find(
      (candidate) => candidate !== "" && !candidate.startsWith("..") && !isAbsolute(candidate),
    );
    if (!rel) return undefined;
    let current = base;
    for (const segment of rel.split(sep)) {
      if (!segment || segment === "." || segment === "..") return undefined;
      const candidate = join(current, segment);
      if ((await lstat(candidate)).isSymbolicLink()) return undefined;
      const canonical = await realpath(candidate);
      if (!within(base, canonical)) return undefined;
      current = canonical;
    }
    return (await lstat(current)).isFile() ? current : undefined;
  } catch {
    return undefined;
  }
}

/** One artifact as the owner reads it. */
export function artifactLine(artifact: NoticeArtifact, index: number): string {
  if (artifact.kind === "url") return `${index}. 链接 ${artifact.url}`;
  const name = basename(artifact.path);
  return `${index}. 文件 ${artifact.label ? `${artifact.label}（${name}）` : name}`;
}

/** What a notice item is about, in short; undefined for an older build's put-off-able brief. */
export function describeActionItem(
  record: NoticeActionRecord,
): { title?: string; text: string } | undefined {
  const { actions, facts } = record;
  if (actions.family === "notice") return undefined;
  const title = capped(facts.title, 200);
  const text =
    [capped(facts.question, 1_000), capped(facts.summary, 1_000), capped(facts.error, 500)]
      .filter((line): line is string => line !== undefined)
      .join("\n") || (record.kind === "session.done" ? "做完了" : "停下了");
  const reason =
    actions.reason === "goal_exhausted"
      ? "（Goal 额度用完）"
      : actions.reason === "limit"
        ? "（本轮额度用完）"
        : "";
  return { ...(title ? { title } : {}), text: `${text}${reason}` };
}

/** An open notice item as Mimi sees it with a message (untrusted text). */
export interface OpenNoticeItem {
  /** What her NoticeAction tool names it by; never shown to the owner. */
  ref: string;
  /** ①② in this conversation, when the owner saw one. */
  number?: number;
  kind: string;
  title?: string;
  text: string;
  sessionId: string;
  taskId?: string;
  artifacts?: string[];
  actions: NoticeActionVerb[];
  sentAt: number;
}

export function openNoticeItem(record: NoticeActionRecord): OpenNoticeItem | undefined {
  const { actions } = record;
  const about = describeActionItem(record);
  if (actions.family === "notice" || !about) return undefined;
  return {
    ref: actions.code,
    ...(actions.slot ? { number: actions.slot.ordinal } : {}),
    kind: record.kind,
    ...about,
    sessionId: actions.sessionId,
    ...(actions.taskId ? { taskId: actions.taskId } : {}),
    ...(actions.artifacts?.length
      ? { artifacts: actions.artifacts.map((artifact, index) => artifactLine(artifact, index + 1)) }
      : {}),
    actions: actionVerbs(actions),
    sentAt: record.createdAt,
  };
}

export function createNoticeActionExecutor(deps: NoticeActionExecutorDeps): NoticeActionExecutor {
  const { router, controls } = deps;
  const now = deps.now ?? Date.now;
  /** Records an action is running for (one at a time per notice). */
  const busy = new Set<string>();
  const use = (code: string) => router.useAction(code, { usedAt: now() });
  const clientMessageId = (code: string) => `pet-notice-action-${code.toLowerCase()}`;

  /** Undefined when the Session may be acted on; otherwise why not. */
  async function recheck(record: SessionActionRecord): Promise<string | undefined> {
    const { sessionId, runtime, goalId, revision, reason } = record.actions;
    const state = controls.sessionState(sessionId, runtime);
    if (state === "running") return RUNNING;
    if (state === "missing") return MISSING;
    if (state === "archived") return ARCHIVED;
    if (state === "unknown") return UNREADABLE;
    let live: NoticeLiveGoal | null;
    try {
      live = await controls.goal(sessionId, runtime);
    } catch {
      return GOAL_UNREADABLE;
    }
    // An exhausted Goal is closed: any Goal there now was set since.
    if (reason === "goal_exhausted") return live ? GOAL_CHANGED : undefined;
    if (goalId === undefined) return undefined;
    if (!live || live.goalId !== goalId || (revision !== undefined && live.revision !== revision))
      return GOAL_CHANGED;
    return undefined;
  }

  async function answer(
    record: SessionActionRecord,
    text: string | undefined,
    fromOwner: true | undefined,
  ) {
    const { code, sessionId, runtime } = record.actions;
    if (!text) return "没有要转达的话，没有发给会话。";
    if (text.length > MAX_REPLY) return "回复过长，请缩短后重试。";
    const blocked = await recheck(record);
    if (blocked) return blocked;
    await controls.send(sessionId, runtime, {
      text,
      displayText: text,
      clientMessageId: clientMessageId(code),
      ...(fromOwner && { fromOwner }),
    });
    await use(code);
    return "已把你的回复发给会话，它会接着做。";
  }

  async function resume(record: SessionActionRecord, fromOwner: true | undefined) {
    const { code, sessionId, runtime, reason, goalId } = record.actions;
    const blocked = await recheck(record);
    if (blocked) return blocked;
    // A paused Goal resumes through its own control (a fresh run, fresh counters).
    let live: NoticeLiveGoal | null = null;
    if (reason !== "goal_exhausted") {
      try {
        live = await controls.goal(sessionId, runtime);
      } catch {
        return GOAL_UNREADABLE;
      }
    }
    if (goalId && live && live.goalId !== goalId) return GOAL_CHANGED;
    if (live?.paused && live.goalId && live.revision !== undefined) {
      const expected = { goalId: live.goalId, revision: live.revision };
      if (!(await controls.resumeGoal(sessionId, runtime, expected, fromOwner)))
        return GOAL_CHANGED;
      await use(code);
      return "已让这个 Goal 接着做。";
    }
    // A stopped run cannot be extended in place (core's goalExtend needs a run
    // in flight): the next turn continues, and re-arms a Goal that is still live.
    await controls.send(sessionId, runtime, {
      ...CONTINUE_TURN,
      clientMessageId: clientMessageId(code),
      ...(fromOwner && { fromOwner }),
    });
    await use(code);
    return reason === "goal_exhausted"
      ? "已让会话接着做。原来的 Goal 已用完额度，这一轮不再由 Goal 驱动。"
      : "已让会话接着做。";
  }

  async function stop(record: SessionActionRecord) {
    const { code, sessionId, runtime, goalId, revision, taskId } = record.actions;
    const task = taskId ? await controls.task(taskId) : undefined;
    if (taskId && task && !TERMINAL_TASKS.has(task.status)) {
      const result = await controls.controlTask(taskId, "cancel");
      if (!result.ok) return `没能停止：${result.message}`;
      await use(code);
      return "已停止这个任务，不会再继续。";
    }
    const state = controls.sessionState(sessionId, runtime);
    if (state === "running") return RUNNING;
    if (state === "unknown") return UNREADABLE;
    if (goalId === undefined) {
      await use(code);
      return "它已经停了，不会自己再继续。";
    }
    let live: NoticeLiveGoal | null;
    try {
      live = await controls.goal(sessionId, runtime);
    } catch {
      return GOAL_UNREADABLE;
    }
    if (!live) {
      await use(code);
      return "这个 Goal 已经结束了，不会再自己继续。";
    }
    if (
      live.goalId !== goalId ||
      live.revision === undefined ||
      (revision !== undefined && live.revision !== revision)
    )
      return GOAL_CHANGED;
    if (!(await controls.deleteGoal(sessionId, runtime, { goalId, revision: live.revision })))
      return GOAL_CHANGED;
    await use(code);
    return "已停止这个 Goal，不会再自己继续。";
  }

  async function retry(record: SessionActionRecord, fromOwner: true | undefined) {
    const { code, sessionId, runtime, taskId } = record.actions;
    if (taskId) {
      const task = await controls.task(taskId);
      if (!task) return "这个任务已经不在了，没有重试。";
      if (task.status !== "failed" && task.status !== "interrupted")
        return "这个任务已经不是失败状态（可能已在别处重试），没有重试。";
      const result = await controls.controlTask(taskId, "retry");
      if (!result.ok) return `没能重试：${result.message}`;
      await use(code);
      return "已重新开始这个任务。";
    }
    const blocked = await recheck(record);
    if (blocked) return blocked;
    const text = await controls.lastUserMessage(sessionId);
    if (!text) return "找不到上一条消息，没法重试。";
    await controls.send(sessionId, runtime, {
      text,
      displayText: text,
      clientMessageId: clientMessageId(code),
      ...(fromOwner && { fromOwner }),
    });
    await use(code);
    return "已把上一条消息重新发给会话。";
  }

  async function openFile(record: SessionActionRecord, path: string) {
    const { sessionId } = record.actions;
    const root = await controls.workspace(sessionId);
    const target = root ? await containedFile(root, path) : undefined;
    if (!target) {
      await controls.locateSession(sessionId);
      return "这个文件不在会话的工作区里（或已经不在了），只在电脑上打开了这个会话。";
    }
    if (!isOpenableFile(target)) {
      // A script or launcher is never run from IM: show where it is.
      controls.revealPath(target);
      return "这类文件不会直接打开，已在电脑上显示它所在的文件夹。";
    }
    await controls.openPath(target);
    return OPENED;
  }

  async function open(record: SessionActionRecord, index: number | undefined) {
    const { code, sessionId, artifacts = [] } = record.actions;
    if (artifacts.length === 0) {
      await controls.locateSession(sessionId);
      return "在电脑上打开了这个会话。";
    }
    if (index === undefined && artifacts.length > 1)
      return [
        `这条有 ${artifacts.length} 项可以打开，要哪一个？`,
        ...artifacts.map((artifact, at) => artifactLine(artifact, at + 1)),
      ].join("\n");
    const chosen = index ?? 1;
    const artifact = artifacts[chosen - 1];
    if (!artifact) return `只有 ${artifacts.length} 项，要打开哪一个？`;
    if (artifact.kind === "file") return openFile(record, artifact.path);
    const link = linkDisposition(artifact.url, deps.openHosts?.() ?? []);
    if (!link) {
      await controls.locateSession(sessionId);
      return "这个链接不能直接打开，只在电脑上打开了这个会话。";
    }
    if (link.disposition === "open") {
      await controls.openExternal(artifact.url);
      return OPENED;
    }
    const confirm = { item: chosen, expiresAt: now() + NOTICE_ACTION_TTL_MS };
    if (!(await router.useAction(code, { confirm }))) return "没能记下这一步，没有打开。";
    return `还没打开：要先问主人是否打开 \`${link.host}\`，主人在下一条消息里同意后再打开。`;
  }

  async function confirmOpen(record: SessionActionRecord) {
    const { code, artifacts = [] } = record.actions;
    const confirm = record.actions.confirm;
    if (!confirm || confirm.usedAt !== undefined) return NOT_ALLOWED;
    if (now() >= confirm.expiresAt) return EXPIRED;
    const artifact = artifacts[confirm.item - 1];
    if (artifact?.kind !== "url") return NOT_ALLOWED;
    await controls.openExternal(artifact.url);
    await router.useAction(code, { confirm: { ...confirm, usedAt: now() } });
    return OPENED;
  }

  async function run(record: SessionActionRecord, request: NoticeActionRequest) {
    switch (request.action) {
      case "reply":
        return answer(record, request.text?.trim(), request.fromOwner);
      case "continue":
        return resume(record, request.fromOwner);
      case "stop":
        return stop(record);
      case "retry":
        return retry(record, request.fromOwner);
      case "open":
        return open(record, request.index);
      case "confirm":
        return confirmOpen(record);
    }
  }

  return {
    async execute(request) {
      const record = await router.actionRecord(request.code);
      if (!record) return GONE;
      const { actions } = record;
      if (now() >= actions.expiresAt) return EXPIRED;
      if (actions.family === "open" && now() - record.createdAt >= NOTICE_OPEN_ITEM_TTL_MS)
        return EXPIRED;
      if (actions.closedAt !== undefined) return CLOSED;
      if (actions.usedAt !== undefined && actions.family !== "open") return USED;
      if (actions.family === "notice" || !actionVerbs(actions).includes(request.action))
        return NOT_ALLOWED;
      if (busy.has(record.recordId)) return BUSY;
      busy.add(record.recordId);
      try {
        return await run(record as SessionActionRecord, request);
      } catch (error) {
        deps.onError?.(error);
        const { uncertain, message } = (error ?? {}) as { uncertain?: unknown; message?: string };
        if (uncertain === false) return `没能执行：${message}`;
        return uncertain === true ? UNCONFIRMED : FAILED;
      } finally {
        busy.delete(record.recordId);
      }
    },
  };
}

import type { FocusOrganizeResult } from "../../shared/focus-log.js";
import type { FocusOrganizeRead } from "../../shared/focus-settings.js";
import type { MimiProactiveAccess } from "../../shared/mimi-proactive-state.js";
import type { PetRuleAccess } from "../../shared/mimi-rules.js";
import type { PetLongTask } from "@cjhyy/code-shell-pet";
import type { PetProactiveStatus } from "../../shared/pet-notices.js";
import {
  MIMI_RECENT_RANGES,
  type MimiRecentExternalSession,
  type MimiRecentRange,
} from "../../shared/mimi-recent-sessions.js";
import { isFollowUpRule } from "./pet-follow-up-rules.js";
import type { NoticeRecord } from "./pet-notice-ledger.js";
import { hostTimezoneOffsetMin, isInQuietHours, type RouteDecision } from "./pet-notice-policy.js";
import type { ProactiveModelSource } from "./pet-proactive-models.js";
import type { PetNotificationSettings } from "./pet-notice-settings.js";
import type { NoticeSubmission } from "./pet-notice-types.js";
import { briefName, collectBrief, writeBrief } from "./pet-proactive-brief.js";
import {
  heartbeatPrecheck,
  judgeHeartbeat,
  type HeartbeatFact,
} from "./pet-proactive-heartbeat.js";
import {
  HEARTBEAT_INTERVAL_MIN,
  hostTimezone,
  inClockWindow,
  syncSystemSchedules,
} from "./pet-proactive-rules.js";
import {
  HEARTBEAT_JUDGE_CAP,
  HEARTBEAT_SAY_CAP,
  heartbeatToday,
  localDayIndex,
  localDayStart,
  type BriefKind,
} from "./pet-proactive-state.js";
import type { RuleScheduleDue } from "./pet-rule-schedule.js";
import type { SystemScheduleNoticeRule } from "./pet-rule-store.js";
import { dueAt, type RuleWakeOutcome } from "./pet-schedule-rule.js";
import type { DesktopPendingDecision, DesktopPetSession } from "./pet-state-aggregator.js";

/**
 * Mimi's proactive rules at work (design §10): the brief, heartbeat and
 * daily Focus organize occurrences the rule scheduler hands over, and keeping
 * the system rules in line with the settings. Every message goes through the
 * notice router (quiet hours, caps, digest, channel, pending queue),
 * addressed to the owner; the Focus organize sends none, it writes the log.
 */

const MINUTE = 60_000;
/** How far back a heartbeat looks at most. */
const HEARTBEAT_LOOKBACK_MS = 2 * 60 * MINUTE;
const NOTICE_SUMMARY_MAX = 600;

export interface PetProactiveDeps {
  rules: Pick<
    PetRuleAccess,
    "load" | "list" | "get" | "update" | "setSystemSchedule" | "activeForSession"
  >;
  state: MimiProactiveAccess;
  ledger: {
    load(): Promise<void>;
    changedSince(ms: number): NoticeRecord[] | Promise<NoticeRecord[]>;
    actionRecords(): NoticeRecord[] | Promise<NoticeRecord[]>;
  };
  tasks(): readonly PetLongTask[] | Promise<readonly PetLongTask[]>;
  sessions(): readonly DesktopPetSession[];
  pending(): readonly DesktopPendingDecision[];
  wasSessionViewedSince(sessionId: string, ms: number): boolean;
  settings(): PetNotificationSettings;
  /** `pet.focus.organize` with defaults; read on every sync, like `settings`. */
  focusOrganize(): FocusOrganizeRead;
  /**
   * Focus's organize: the same run as the 「整理」 button, which joins one
   * already in flight. Absent while Focus is not composed; an occurrence
   * then records that nothing ran.
   */
  organizeFocus?(trigger: "schedule"): Promise<FocusOrganizeResult>;
  onSettingsChange(listener: () => void): () => void;
  /**
   * The workbench's closure lines of finished desktop Sessions (summaries.json),
   * read for a morning brief. A failed read leaves them out.
   */
  closureSummaries?(): Promise<(sessionId: string) => string | undefined>;
  /** Claude Code / Codex sessions active within the last `sinceDays` (the workbench's list). */
  externalSessions?(sinceDays: MimiRecentRange): Promise<readonly MimiRecentExternalSession[]>;
  /**
   * Put a sent brief into Mimi's chat as a display-only message, so it is on
   * the desktop whichever outlet (IM, notification, digest) carried it.
   */
  showInChat?(input: { key: string; text: string }): Promise<void>;
  /** The notice router (`PetNoticeWiring.submitNotice`). */
  submit(notice: NoticeSubmission): Promise<RouteDecision>;
  /** Snapshot the effective provider for each question; native selections use auxiliary → main. */
  models: ProactiveModelSource;
  now?: () => number;
  timezoneOffsetMin?: (ms: number) => number;
  timezone?: () => string;
  modelTimeoutMs?: number;
  log(event: string, data: Record<string, unknown>): void;
}

export interface PetProactive {
  /** Carry out one claimed occurrence of a system schedule rule. */
  fire(rule: SystemScheduleNoticeRule, due: RuleScheduleDue): Promise<RuleWakeOutcome>;
  /** Write the system rules from the current settings (also on every settings change). */
  sync(): Promise<void>;
  start(): Promise<void>;
  status(): Promise<PetProactiveStatus>;
  dispose(): void;
}

function outcome(detail: string, status: RuleWakeOutcome["status"] = "notified"): RuleWakeOutcome {
  return { status, detail };
}

/** Why a scheduled organize stored nothing (the rule's record; the Focus tab says it to the owner). */
const ORGANIZE_FAILURES: Readonly<
  Record<Extract<FocusOrganizeResult, { status: "failed" }>["code"], string>
> = {
  busy: "另一个窗口正在整理，这次没有重复整理",
  full: "记录文件已经很大，定时整理已暂停；手动整理不受影响",
  "settings-unreadable": "无法读取设置，请稍后重试",
  "no-model": "没有可用的模型（Mimi 用 API 模型时要先选后台任务模型）",
  "model-unavailable": "设置里选的整理模型已不可用，没有换用其他模型",
  read: "读不到会话",
  "invalid-answer": "模型的回答格式不对",
  timeout: "模型没有按时回答",
  provider: "模型调用出错",
  storage: "保存记录出错",
};

/** One scheduled organize as the rule's occurrence outcome. */
export function organizeOutcome(result: FocusOrganizeResult): RuleWakeOutcome {
  if (result.status === "empty") return outcome("没有新内容，未调用模型。");
  if (result.status === "done")
    return outcome(
      `已整理 ${result.sessions} 个会话，记下 ${result.records} 条记录` +
        (result.left > 0 ? `，还有 ${result.left} 段待整理。` : "。"),
    );
  const detail = result.detail?.trim();
  return outcome(
    `整理失败：${ORGANIZE_FAILURES[result.code]}` +
      (detail ? `（${detail}）` : "") +
      (result.by === "external" ? "，没有改用 API 模型" : "") +
      "。" +
      (result.records > 0 ? `前面的批次已保存 ${result.records} 条记录。` : ""),
    "failed",
  );
}

export function createPetProactive(deps: PetProactiveDeps): PetProactive {
  const now = deps.now ?? Date.now;
  const offset = deps.timezoneOffsetMin ?? hostTimezoneOffsetMin;
  const timezone = deps.timezone ?? hostTimezone;
  let unsubscribe: (() => void) | undefined;
  let syncing: Promise<void> = Promise.resolve();
  /** Set by Mimi's start: nothing here runs on behalf of a Mimi that has not started. */
  let started = false;
  const onError = (event: string) => (error: unknown) =>
    deps.log(event, { error: error instanceof Error ? error.message : String(error) });

  const followUps = async () => (await deps.rules.list()).filter(isFollowUpRule);

  /** A source read that may fail: the brief is written without it. */
  async function optional<T>(event: string, read: (() => Promise<T>) | undefined) {
    if (!read) return undefined;
    try {
      return await read();
    } catch (error) {
      onError(event)(error);
      return undefined;
    }
  }

  /** The smallest workbench range that reaches back to `since`. */
  function rangeFor(since: number, at: number): MimiRecentRange {
    const days = (at - since) / (24 * 60 * MINUTE);
    return MIMI_RECENT_RANGES.find((range) => range >= days) ?? 7;
  }

  async function brief(kind: BriefKind, rule: SystemScheduleNoticeRule, due: RuleScheduleDue) {
    const name = briefName(kind);
    const settings = deps.settings();
    if (!settings.briefs[kind].enabled) return outcome(`${name}已关闭，未发送。`);
    const at = now();
    const zone = offset(at);
    const today = localDayIndex(at, zone);
    // Caught up after a sleep only on the day it was due.
    if (localDayIndex(due.occurrence, offset(due.occurrence)) !== today)
      return outcome(`错过了当天的${name}，未补发。`, "failed");
    const mark = (await deps.state.read()).briefs[kind];
    if (mark?.day === today) return outcome(`今天的${name}已经发过，未重复发送。`);
    await deps.ledger.load();
    const todayStart = localDayStart(today, zone);
    const since = mark?.sentAt ?? localDayStart(today - 1, zone);
    // What was worked on is the morning's alone.
    const [summaryOf, external] =
      kind === "morning"
        ? await Promise.all([
            optional("pet.proactive.brief_summaries_failed", deps.closureSummaries),
            optional(
              "pet.proactive.brief_external_failed",
              deps.externalSessions && (() => deps.externalSessions!(rangeFor(since, at))),
            ),
          ])
        : [undefined, undefined];
    const facts = collectBrief(
      kind,
      {
        since,
        now: at,
        todayStart,
        tomorrowStart: localDayStart(today + 1, zone),
        dayAfterStart: localDayStart(today + 2, zone),
      },
      {
        tasks: await deps.tasks(),
        sessions: deps.sessions(),
        pending: deps.pending(),
        followUps: await followUps(),
        items: await deps.ledger.actionRecords(),
        ...(summaryOf ? { summaryOf } : {}),
        ...(external ? { external } : {}),
      },
    );
    if (!facts) return outcome(`没有需要汇报的事，${name}未发送。`);
    const written = await writeBrief(
      facts,
      deps.models,
      { now: at, offsetMin: offset },
      {
        ...(deps.modelTimeoutMs !== undefined ? { timeoutMs: deps.modelTimeoutMs } : {}),
        onError: onError("pet.proactive.brief_model_failed"),
      },
    );
    // Also in Mimi's chat: an IM-only brief would otherwise leave the desktop
    // with nothing to show when the owner comes back. Display-only, no popup.
    // Written first, so its IM delivery is written back to it.
    const chatRow = `brief:${kind}:${today}`;
    const shown = deps.showInChat
      ? await deps
          .showInChat({ key: chatRow, text: `【${name}】\n${written.text}` })
          .then(() => true)
          .catch((error: unknown) => {
            onError("pet.proactive.brief_chat_failed")(error);
            return false;
          })
      : false;
    const decision = await deps.submit({
      kind: `brief.${kind}`,
      priority: "P1",
      // One per local day: a retimed or caught-up brief never goes out twice.
      dedupeKey: `brief:${kind}:${today}`,
      ruleIds: [rule.id],
      facts: {
        title: name,
        summary: written.text.slice(0, NOTICE_SUMMARY_MAX),
        // What each line pointed at, so Mimi can later say what the brief said (Notices).
        refs: facts.records.map(({ ref, type, status, title, sessionId }) => ({
          ref,
          type,
          status,
          title,
          ...(sessionId ? { sessionId } : {}),
        })),
      },
      body: written.text,
      ...(shown && { chatRow }),
      attention: "always",
      channel: "auto",
      target: { kind: "owner" },
      // "现在别说，明早再说": the owner may put it off.
      actions: { family: "notice" },
    });
    if (decision.outlet === "drop") {
      if (decision.reason === "duplicate") return outcome(`今天的${name}已经发过，未重复发送。`);
      // Not sent (the router was shutting down): not marked, so it may still go today.
      return outcome(`${name}未发出（${decision.reason}）。`, "failed");
    }
    await deps.state.change({ type: "markBrief", kind, at, day: today });
    deps.log("pet.proactive.brief_sent", {
      kind,
      records: facts.records.length,
      by: written.by,
      outlet: decision.outlet,
    });
    return outcome(`已发送${name}（${facts.records.length} 项，${decision.reason}）。`);
  }

  /** The one extra look a judgement asked for; never more than one pending. */
  async function armRecheck(minutes: number, at: number): Promise<boolean> {
    const settings = deps.settings();
    const when = at + minutes * MINUTE;
    if (!inClockWindow(settings.heartbeat.activeHours, when, offset(when))) return false;
    const current = await deps.rules.get("system-heartbeat-recheck");
    if (
      current?.state === "active" &&
      current.wake?.status === "scheduled" &&
      dueAt(current.wake) > at
    )
      return false;
    await deps.rules.setSystemSchedule("system-heartbeat-recheck", {
      when: { kind: "schedule", at: when, timezone: timezone(), missedPolicy: "skip" },
      state: "active",
    });
    return true;
  }

  async function heartbeat(rule: SystemScheduleNoticeRule, due: RuleScheduleDue) {
    const settings = deps.settings();
    if (!settings.heartbeat.enabled) return outcome("心跳已关闭。");
    const at = now();
    const zone = offset(at);
    if (
      !inClockWindow(settings.heartbeat.activeHours, at, zone) ||
      isInQuietHours(settings.quietHours, at, zone)
    )
      return outcome("不在活跃时段，未检查。");
    const [state] = await Promise.all([deps.state.read(), deps.ledger.load()]);
    const day = localDayIndex(at, zone);
    const beat = heartbeatToday(state.heartbeat, day);
    // Never further back than two hours (a long gap: switched off, asleep, capped).
    const since = Math.max(
      beat.lastAt ?? at - HEARTBEAT_INTERVAL_MIN * MINUTE,
      at - HEARTBEAT_LOOKBACK_MS,
    );
    const rules = await deps.rules.list();
    const activeRules = rules.filter((rule) => rule.state === "active");
    const watchAll = activeRules.some((rule) => rule.when.kind === "all-sessions");
    const watched = new Set(
      activeRules.flatMap((rule) => (rule.when.kind === "session" ? [rule.when.sessionId] : [])),
    );
    const facts = heartbeatPrecheck({
      now: at,
      since,
      seen: new Set(beat.seen),
      tasks: await deps.tasks(),
      recent: await deps.ledger.changedSince(since),
      followUps: rules.filter(isFollowUpRule),
      sessions: deps.sessions(),
      sessionWatched: (sessionId) => watchAll || watched.has(sessionId),
      wasSessionViewedSince: deps.wasSessionViewedSince,
    });
    /** Move the cursor past these facts: they are not new any more. */
    const advance = (said = false) =>
      deps.state.change({
        type: "advance",
        day,
        at,
        said,
        seen: facts.map((fact: HeartbeatFact) => fact.key),
      });
    if (facts.length === 0) {
      await advance();
      return outcome("没有新情况，未调用模型。");
    }
    // At a cap the facts are left as they are (not judged, not consumed).
    if (beat.judged >= HEARTBEAT_JUDGE_CAP)
      return outcome(`今天的判断次数已用完（${HEARTBEAT_JUDGE_CAP} 次），未调用模型。`);
    // Nothing could be said today anyway: no judgement is spent on it.
    if (beat.said >= HEARTBEAT_SAY_CAP)
      return outcome(`今天的心跳消息已达上限（${HEARTBEAT_SAY_CAP} 条），未调用模型。`);
    // Counted before the call, so a crash mid-call cannot get past the cap.
    if (!(await deps.state.change({ type: "reserveJudgement", day, since })))
      return outcome("今天的心跳次数已用完，未调用模型。");
    const context = { now: at, saidToday: beat.said, offsetMin: offset };
    const judgement = await judgeHeartbeat(facts, context, deps.models, {
      ...(deps.modelTimeoutMs !== undefined ? { timeoutMs: deps.modelTimeoutMs } : {}),
      onError: onError("pet.proactive.judge_model_failed"),
    });
    // No valid answer is "judge again later", never "nothing to say".
    if (!judgement) return outcome("这次没能判断，下次再看。", "failed");
    if (judgement.say) {
      if (!(await advance(true)))
        return outcome(`今天的心跳消息已达上限（${HEARTBEAT_SAY_CAP} 条），未发送。`);
      const decision = await deps.submit({
        kind: "heartbeat",
        priority: "P1",
        dedupeKey: `heartbeat:${due.key}`,
        ruleIds: [rule.id],
        facts: { title: "Mimi", summary: judgement.text },
        body: judgement.text,
        attention: "always",
        channel: "auto",
        target: { kind: "owner" },
        actions: { family: "notice" },
      });
      return outcome(`已提醒（${decision.reason}）。`);
    }
    // The recheck itself never asks for another: one extra look at most.
    if (
      judgement.recheckInMin !== undefined &&
      rule.id !== "system-heartbeat-recheck" &&
      (await armRecheck(judgement.recheckInMin, at))
    )
      return outcome(`暂不打扰，${judgement.recheckInMin} 分钟后再看。`);
    await advance();
    return outcome("暂不打扰。");
  }

  /**
   * The daily Focus organize: the run the 「整理」 button starts (joined if
   * one is in flight). Unlike a brief it has no "same day" limit: a run
   * caught up the next morning still reads what came in, and its records go
   * by the day each session was active.
   */
  async function organize(): Promise<RuleWakeOutcome> {
    // Focus reads the projects Mimi reports while she starts.
    if (!started) return outcome("Mimi 没有在运行，这次没有整理。", "failed");
    const settings = deps.focusOrganize();
    if (settings.unreadable) return outcome("设置读不出来，这次没有整理。", "failed");
    if (!settings.enabled) return outcome("每天整理 Focus 已关闭，这次没有整理。", "failed");
    if (!deps.organizeFocus) return outcome("Focus 还没准备好，这次没有整理。", "failed");
    const result = await deps.organizeFocus("schedule");
    deps.log("pet.proactive.focus_organized", {
      status: result.status,
      ...(result.status === "failed" ? { code: result.code } : {}),
    });
    return organizeOutcome(result);
  }

  const sync = (): Promise<void> => {
    const run = syncing
      .catch(() => undefined)
      .then(async () => {
        await deps.rules.load();
        await syncSystemSchedules(
          deps.rules,
          { ...deps.settings(), focusOrganize: deps.focusOrganize() },
          timezone(),
          deps.log,
        );
      });
    syncing = run.catch(onError("pet.proactive.sync_failed"));
    return run;
  };

  /** One heartbeat at a time: a recheck and a regular beat never race the caps. */
  let beating: Promise<unknown> = Promise.resolve();
  const oneBeat = (rule: SystemScheduleNoticeRule, due: RuleScheduleDue) => {
    const run = beating.catch(() => undefined).then(() => heartbeat(rule, due));
    beating = run.catch(() => undefined);
    return run;
  };

  return {
    async fire(rule, due) {
      // The host's timezone moved (travel, a settings change): retime the rules.
      if (rule.when.timezone !== timezone()) void sync().catch(() => undefined);
      if (rule.then.mode === "organize") return organize();
      return rule.then.mode === "compose" ? brief(rule.then.brief, rule, due) : oneBeat(rule, due);
    },
    sync,
    async start() {
      if (unsubscribe) return;
      started = true;
      unsubscribe = deps.onSettingsChange(() => {
        void sync().catch(() => undefined);
      });
      await deps.state.read().catch(onError("pet.proactive.state_load_failed"));
      await sync().catch(() => undefined);
    },
    async status() {
      const state = await deps.state.read();
      const at = now();
      const beat = heartbeatToday(state.heartbeat, localDayIndex(at, offset(at)));
      const day = (mark?: { day: number }) =>
        mark
          ? { lastSentDay: new Date(localDayStart(mark.day, 0)).toISOString().slice(0, 10) }
          : {};
      return {
        briefs: { morning: day(state.briefs.morning), evening: day(state.briefs.evening) },
        heartbeat: {
          judgedToday: beat.judged,
          saidToday: beat.said,
          judgeCap: HEARTBEAT_JUDGE_CAP,
          sayCap: HEARTBEAT_SAY_CAP,
          atJudgeCap: beat.judged >= HEARTBEAT_JUDGE_CAP,
          atSayCap: beat.said >= HEARTBEAT_SAY_CAP,
        },
      };
    },
    dispose() {
      started = false;
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}

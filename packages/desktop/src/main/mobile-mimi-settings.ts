import {
  externalSessionSources,
  externalSessionVisibility,
  externalSessionVisibilityKey,
} from "../shared/external-session-visibility.js";
import { SettingsManager } from "@cjhyy/code-shell-core";
import type {
  MobileMimiField,
  MobileMimiView,
  MimiFieldValue,
} from "../shared/mobile-mimi-settings.js";
import type { MimiPresenceOwner } from "./pet/mimi-presence-ipc.js";
import { parseMimiPresencePatch } from "./pet/mimi-presence-ipc.js";
import { MIMI_COMPANION_SIZE_OPTIONS } from "../shared/mimi-companion.js";
import {
  isPetChatModelKey,
  petChatModelKeyFromSettings,
  petDelegatedPermissionFromSettings,
  petPersonalizationFromSettings,
} from "../shared/pet-settings.js";
import {
  notificationsWriteProblem,
  petNotificationSettingsView,
} from "./pet/pet-notice-settings.js";
import type { PetNoticeControls } from "./pet/pet-notice-ipc.js";
import type { NativeImGateway } from "./desktop-host/im-gateway-client.js";

type Row = MobileMimiField;
const choices = (entries: Record<string, string>) =>
  Object.entries(entries).map(([value, label]) => ({ value, label }));
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const personas = { mimi: "Mimi", shiro: "Shiro", maki: "Maki" };
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const error = (message: string, status: 400 | 409 | 503 = 400) => ({ error: message, status });
const conflict = () => error("这项设置已被修改，请刷新后再保存。", 409);
const rawManager = () => new SettingsManager("", "full");

function preferenceFields(raw: Record<string, unknown>): Row[] {
  const pet = record(raw.pet);
  const persona = record(pet.persona);
  const notes = petNotificationSettingsView(raw);
  const personal = petPersonalizationFromSettings(raw);
  const rows: Row[] = [];
  const add = (
    group: Row["group"],
    id: string,
    label: string,
    kind: Row["kind"],
    value: MimiFieldValue,
    extra: Partial<Row> = {},
  ) => rows.push({ group, id, label, kind, value, ...extra });
  const visible = externalSessionVisibility(raw);
  for (const { runtimeId, label } of Object.values(externalSessionSources)) {
    add(
      "活动与记忆",
      externalSessionVisibilityKey(runtimeId),
      `显示外部 ${label} 会话`,
      "toggle",
      visible[runtimeId] === true,
    );
  }
  add(
    "活动与记忆",
    "memoryAutoExtract",
    "从已结束的话题提取记忆",
    "toggle",
    pet.memoryAutoExtract !== false,
  );
  add("对话", "chatModelKey", "对话模型", "choice", petChatModelKeyFromSettings(raw) ?? "", {
    options: [{ value: "", label: "跟随应用默认模型" }],
  });
  add(
    "对话",
    "delegatedPermissionMode",
    "委派任务的权限",
    "choice",
    petDelegatedPermissionFromSettings(raw),
    {
      options: choices({
        inherit: "跟随会话默认设置",
        auto: "自动处理低风险操作",
        ask: "每次询问",
      }),
    },
  );
  const textFields = [
    ["responseLanguage", "回复语言", 120],
    ["userProfile", "关于我", 2000],
    ["communicationStyle", "沟通风格", 2000],
    ["customInstructions", "自定义指令", 6000],
  ] as const;
  for (const [key, label, limit] of textFields)
    add("对话", "personalization." + key, label, "text", personal[key] ?? "", { limit });
  add(
    "角色设定",
    "persona.preset",
    "对话角色",
    "choice",
    typeof persona.preset === "string" ? persona.preset : "follow-character",
    { options: choices({ "follow-character": "跟随桌面角色", ...personas }) },
  );
  for (const [id, name] of Object.entries(personas)) {
    const fields = record(record(persona.overrides)[id]);
    for (const [key, label] of Object.entries({
      personality: "性格",
      speakingStyle: "说话方式",
      examples: "示例",
    })) {
      add(
        "角色设定",
        "persona.overrides." + id + "." + key,
        name + " · " + label,
        "text",
        typeof fields[key] === "string" ? fields[key] : "",
        { limit: 2000 },
      );
    }
  }
  const note = (
    id: string,
    label: string,
    kind: Row["kind"],
    value: MimiFieldValue,
    extra: Partial<Row> = {},
  ) => add("通知", "notifications." + id, label, kind, value, extra);
  note("quietHours.enabled", "启用免打扰", "toggle", notes.quietHours.enabled);
  note("quietHours.start", "免打扰开始", "time", notes.quietHours.start);
  note("quietHours.end", "免打扰结束", "time", notes.quietHours.end);
  note("maxPerHour", "普通推送上限（条/小时）", "number", notes.maxPerHour, { min: 1, max: 60 });
  note("maxP0PerHour", "决策推送上限（条/小时）", "number", notes.maxP0PerHour, {
    min: 1,
    max: 120,
  });
  note("mergeWindowSec", "通知合并时间（秒）", "number", notes.mergeWindowSec, {
    min: 0,
    max: 3600,
  });
  note("presenceIdleSec", "离开电脑判定时间（秒）", "number", notes.presenceIdleSec, {
    min: 30,
    max: 1800,
  });
  note("delegatedFromDesktop", "委派结果发送到", "choice", notes.delegatedFromDesktop, {
    options: choices({ auto: "自动选择", desktop: "只发到桌面" }),
  });
  note(
    "digestSlots",
    "摘要时刻（最多六个，用逗号分隔）",
    "text",
    (notes.digestSlots ?? []).join(", "),
    { limit: 64 },
  );
  note(
    "openHosts",
    "允许打开链接的域名（用逗号分隔）",
    "text",
    (notes.openHosts ?? []).join(", "),
    { limit: 8192 },
  );
  for (const [slot, label] of [
    ["morning", "晨间简报"],
    ["evening", "晚间回顾"],
  ] as const) {
    const brief = notes.briefs![slot];
    add("简报与心跳", "notifications.briefs." + slot + ".enabled", label, "toggle", brief.enabled);
    add("简报与心跳", "notifications.briefs." + slot + ".time", label + "时间", "time", brief.time);
  }
  const heartbeat = notes.heartbeat!;
  add(
    "简报与心跳",
    "notifications.heartbeat.enabled",
    "定期检查新动态",
    "toggle",
    heartbeat.enabled,
  );
  add(
    "简报与心跳",
    "notifications.heartbeat.activeHours.start",
    "活跃时段开始",
    "time",
    heartbeat.activeHours.start,
  );
  add(
    "简报与心跳",
    "notifications.heartbeat.activeHours.end",
    "活跃时段结束",
    "time",
    heartbeat.activeHours.end,
  );
  return rows;
}

function fieldValue(row: Row, value: unknown): value is MimiFieldValue {
  if (row.kind === "toggle") return typeof value === "boolean";
  if (row.kind === "number")
    return (
      typeof value === "number" && Number.isInteger(value) && value >= row.min! && value <= row.max!
    );
  if (typeof value !== "string") return false;
  if (row.id === "chatModelKey") return value === "" || isPetChatModelKey(value);
  if (row.kind === "choice" || row.kind === "rule")
    return row.options?.some((option) => option.value === value) === true;
  if (row.kind === "time") return timePattern.test(value);
  return row.kind === "text" && value.length <= (row.limit ?? 0);
}

/** The path comes exclusively from an allowlisted field. Fill required time pairs before validation. */
function putPreference(raw: Record<string, unknown>, row: Row, value: MimiFieldValue) {
  const pet = { ...record(raw.pet) };
  let parent = pet;
  const keys = row.id.split(".");
  const defaults = petNotificationSettingsView(raw);
  for (const [index, key] of keys.slice(0, -1).entries()) {
    const prefix = keys.slice(0, index + 1).join(".");
    const pair =
      prefix === "notifications.quietHours"
        ? defaults.quietHours
        : prefix === "notifications.heartbeat.activeHours"
          ? defaults.heartbeat!.activeHours
          : {};
    const child = { ...pair, ...record(parent[key]) };
    parent[key] = child;
    parent = child;
  }
  const key = keys.at(-1)!;
  if (row.id === "chatModelKey" && value === "") delete parent[key];
  else if (row.id === "notifications.openHosts" || row.id === "notifications.digestSlots")
    parent[key] = [
      ...new Set(
        String(value)
          .split(/[,，\s]+/)
          .filter(Boolean),
      ),
    ];
  else parent[key] = value;
  if (keys[0] === "notifications") {
    const problem = notificationsWriteProblem({ [keys[1]!]: record(pet.notifications)[keys[1]!] });
    if (problem) return false;
  }
  raw.pet = pet;
  return true;
}

export function createMobileMimiSettings(deps: {
  presence: Pick<MimiPresenceOwner, "snapshot" | "set">;
  controls(): PetNoticeControls | undefined;
  gateway: Pick<NativeImGateway, "status" | "start" | "stop">;
  changed(field: string): Promise<void>;
}) {
  async function runtimeFields(): Promise<Row[]> {
    const p = deps.presence.snapshot();
    const rows: Row[] = [
      {
        group: "外观",
        id: "presence.visible",
        label: "在桌面显示 Mimi",
        kind: "toggle",
        value: p.visible,
      },
      {
        group: "外观",
        id: "presence.mode",
        label: "显示方式",
        kind: "choice",
        value: p.mode,
        options: choices({ docked: "停靠", ...(p.movingAvailable ? { moving: "自由移动" } : {}) }),
      },
      {
        group: "外观",
        id: "presence.appearance",
        label: "桌面角色",
        kind: "choice",
        value: p.appearance,
        options: choices({ "mimi-sprite": "Mimi", "shiro-sprite": "Shiro", "maki-sprite": "Maki" }),
      },
      {
        group: "外观",
        id: "presence.size",
        label: "移动角色大小",
        kind: "choice",
        value: String(p.size),
        options: MIMI_COMPANION_SIZE_OPTIONS.map((n) => ({ value: String(n), label: n + " pt" })),
      },
    ];
    if (!p.movingAvailable || p.movingError || p.dockedError)
      rows.push({
        group: "外观",
        id: "presence.status",
        label: "桌面状态",
        kind: "status",
        value: p.movingError ?? p.dockedError ?? p.movingUnavailableReason ?? "当前仅支持停靠",
      });
    const [state, gateway] = await Promise.all([
      deps
        .controls()
        ?.getState()
        .catch(() => undefined),
      deps.gateway.status().catch(() => undefined),
    ]);
    if (state) {
      rows.push({
        group: "规则",
        id: "system.state",
        label: "通知所有会话的进度",
        kind: "toggle",
        value: state.systemRule.state === "active",
      });
      rows.push({
        group: "规则",
        id: "system.channel",
        label: "发送到",
        kind: "choice",
        value: state.systemRule.channel,
        options: [
          ...choices({ auto: "自动选择", desktop: "桌面" }),
          ...state.channels.map((c) => ({ value: c.id, label: c.label })),
        ],
      });
      for (const [event, label] of Object.entries({
        done: "任务完成",
        failed: "任务失败",
        blocked: "需要决定",
      }))
        rows.push({
          group: "规则",
          id: "system.events." + event,
          label,
          kind: "toggle",
          value: state.systemRule.events.some((e) => e === event),
        });
      const kindLabels = {
        "all-sessions": "所有会话",
        binding: "会话绑定",
        session: "会话提醒",
        schedule: "定时提醒",
        "system-brief": "定时简报",
        "system-heartbeat": "心跳检查",
        "system-focus": "每天整理 Focus",
      };
      const states = {
        active: "已启用",
        paused: "已暂停",
        completed: "已完成",
        spent: "已结束",
        cancelled: "已取消",
      };
      for (const rule of state.rules ?? [])
        rows.push({
          group: "规则",
          id: "rule." + rule.id,
          label:
            rule.title ||
            rule.sessionTitle ||
            (rule.brief === "morning"
              ? "晨间简报"
              : rule.brief === "evening"
                ? "晚间回顾"
                : kindLabels[rule.kind]),
          kind: rule.actions.length ? "rule" : "status",
          value: states[rule.state],
          version: rule.version,
          options: rule.actions.map((a) => ({
            value: a,
            label: { pause: "暂停", resume: "恢复", cancel: "取消规则" }[a],
          })),
        });
    } else
      rows.push({
        group: "规则",
        id: "rules.status",
        label: "通知规则",
        value: "桌面规则服务尚未就绪",
        kind: "status",
      });
    if (gateway) {
      rows.push({
        group: "消息连接",
        id: "gateway.running",
        label: "运行桌面消息网关",
        kind: "toggle",
        value: gateway.running,
      });
      const states = {
        disabled: "未启用",
        "needs-config": "待配置",
        ready: "已就绪",
        starting: "启动中",
        running: "运行中",
        retrying: "正在重试",
      };
      for (const c of gateway.channelStatuses)
        rows.push({
          group: "消息连接",
          id: "channel." + c.channel,
          label: c.channel,
          kind: "status",
          value: states[c.state],
        });
    } else
      rows.push({
        group: "消息连接",
        id: "gateway.status",
        label: "消息网关",
        kind: "status",
        value: "暂时无法读取",
      });
    return rows;
  }
  async function read(): Promise<MobileMimiView> {
    return {
      fields: [
        ...(await runtimeFields()),
        ...preferenceFields(rawManager().getRawForScope("user", "", { strict: true })),
      ],
    };
  }
  async function update(input: Record<string, unknown>, authorize: () => Promise<void>) {
    const { id, value, expected, version } = input;
    if (
      typeof id !== "string" ||
      Object.keys(input).some((k) => !["id", "value", "expected", "version"].includes(k))
    )
      return error("设置请求无效。");
    const manager = rawManager();
    const preference = preferenceFields(manager.getRawForScope("user", "", { strict: true })).find(
      (f) => f.id === id,
    );
    if (preference) {
      await authorize();
      if (!fieldValue(preference, value)) return error("请检查格式或允许的取值。");
      const stale = Symbol(),
        invalid = Symbol();
      try {
        manager.mutateSettingsForScope("user", "", (raw) => {
          if (preferenceFields(raw).find((f) => f.id === id)?.value !== expected) throw stale;
          if (!putPreference(raw, preference, value)) throw invalid;
        });
      } catch (e) {
        if (e === stale) return conflict();
        if (e === invalid) return error("请检查输入的时间或域名。");
        throw e;
      }
      await deps.changed(id);
      return;
    }
    const row = (await runtimeFields()).find((f) => f.id === id);
    if (!row || !fieldValue(row, value)) return error("设置不可用或取值无效。");
    await authorize();
    if (row.value !== expected || row.version !== version) return conflict();
    if (id.startsWith("presence.")) {
      if (
        !(await deps.presence.set(
          parseMimiPresencePatch({ [id.slice(9)]: id === "presence.size" ? Number(value) : value }),
        ))
      )
        return error("桌面未应用外观设置。", 503);
    } else if (id === "gateway.running") {
      const status = await (value ? deps.gateway.start() : deps.gateway.stop());
      if (status.running !== value) return error("消息网关未切换，请检查桌面端渠道配置。", 503);
    } else {
      const controls = deps.controls();
      if (!controls) return error("桌面规则服务尚未就绪。", 503);
      if (id === "system.state")
        await controls.setSystemRule({ state: value ? "active" : "paused" });
      else if (id === "system.channel") await controls.setSystemRule({ channel: String(value) });
      else if (id.startsWith("system.events.")) {
        const state = await controls.getState();
        const event = id.slice("system.events.".length) as "done" | "failed" | "blocked";
        await authorize();
        const events = new Set(state.systemRule.events);
        if (value) events.add(event);
        else events.delete(event);
        if (!events.size) return error("至少保留一种通知事件。");
        await controls.setSystemRule({ events: [...events] });
      } else if (row.kind === "rule" && row.version !== undefined) {
        const result = await controls.updateRule({
          ruleId: id.slice(5),
          expectedVersion: row.version,
          action: value as "pause" | "resume" | "cancel",
        });
        if (!result.ok) return conflict();
      }
    }
  }
  return { read, update };
}

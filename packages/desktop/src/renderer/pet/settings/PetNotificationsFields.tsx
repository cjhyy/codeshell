import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n";
import { writeSettings } from "../../settingsBus";
import { useTargetedDebouncedSave } from "../../settings/useTargetedDebouncedSave";
import type { PetApi } from "../../../preload/pet-api";
import {
  PET_NOTIFICATION_DIGEST_SLOTS_MAX,
  PET_NOTIFICATION_MAX_P0_PER_HOUR_RANGE,
  PET_NOTIFICATION_MAX_PER_HOUR_RANGE,
  PET_NOTIFICATION_MERGE_WINDOW_SEC_RANGE,
  PET_NOTIFICATION_PRESENCE_IDLE_SEC_RANGE,
  type PetNoticeChannel,
  type PetNoticeChannelReadiness,
  type PetNoticesState,
  type PetNotificationSettingsView,
  type PetProactiveStatus,
} from "@cjhyy/code-shell-pet/browser";

const HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

/** The editable part of `pet.notifications`, as the inputs hold it. */
export interface PetNotificationsDraft {
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  /** Input text; only an in-range integer is saved (same for the limits below). */
  maxPerHour: string;
  /** Decision pushes per hour. */
  maxP0PerHour: string;
  /** Seconds a burst of notices is merged into one digest. */
  mergeWindowSec: string;
  /** Seconds of system idle after which the owner counts as away. */
  presenceIdleSec: string;
  delegatedFromDesktop: "auto" | "desktop";
  /** Morning brief and evening wrap-up: on/off and local "HH:MM". */
  morningEnabled: boolean;
  morningTime: string;
  eveningEnabled: boolean;
  eveningTime: string;
  /** Heartbeat: on/off and its active window. */
  heartbeatEnabled: boolean;
  heartbeatStart: string;
  heartbeatEnd: string;
  /** Digest slots as typed (saved only when every one is a distinct "HH:MM"). */
  digestSlots: string[];
}

type IntegerField = "maxPerHour" | "maxP0PerHour" | "mergeWindowSec" | "presenceIdleSec";

const INTEGER_RANGES: Record<IntegerField, { min: number; max: number }> = {
  maxPerHour: PET_NOTIFICATION_MAX_PER_HOUR_RANGE,
  maxP0PerHour: PET_NOTIFICATION_MAX_P0_PER_HOUR_RANGE,
  mergeWindowSec: PET_NOTIFICATION_MERGE_WINDOW_SEC_RANGE,
  presenceIdleSec: PET_NOTIFICATION_PRESENCE_IDLE_SEC_RANGE,
};

function boundedInteger(text: string, { min, max }: { min: number; max: number }) {
  const value = /^\d+$/u.test(text.trim()) ? Number(text.trim()) : NaN;
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

export function notificationsDraft(view: PetNotificationSettingsView): PetNotificationsDraft {
  return {
    quietEnabled: view.quietHours.enabled,
    quietStart: view.quietHours.start,
    quietEnd: view.quietHours.end,
    maxPerHour: String(view.maxPerHour),
    maxP0PerHour: String(view.maxP0PerHour),
    mergeWindowSec: String(view.mergeWindowSec),
    presenceIdleSec: String(view.presenceIdleSec),
    delegatedFromDesktop: view.delegatedFromDesktop,
    morningEnabled: view.briefs?.morning.enabled ?? false,
    morningTime: view.briefs?.morning.time ?? DEFAULT_BRIEF_TIMES.morning,
    eveningEnabled: view.briefs?.evening.enabled ?? false,
    eveningTime: view.briefs?.evening.time ?? DEFAULT_BRIEF_TIMES.evening,
    heartbeatEnabled: view.heartbeat?.enabled ?? false,
    heartbeatStart: view.heartbeat?.activeHours.start ?? DEFAULT_ACTIVE_HOURS.start,
    heartbeatEnd: view.heartbeat?.activeHours.end ?? DEFAULT_ACTIVE_HOURS.end,
    digestSlots: [...(view.digestSlots ?? [])],
  };
}

/** Host defaults (main's `pet-notice-settings.ts`), for a view from an older main. */
const DEFAULT_BRIEF_TIMES = { morning: "09:00", evening: "18:30" } as const;
const DEFAULT_ACTIVE_HOURS = { start: "09:00", end: "22:00" } as const;

export function isClockTime(value: string): boolean {
  return HH_MM.test(value);
}

/** Digest slots are saved only as distinct, complete times, at most six (main drops the rest). */
export function digestSlotsValid(slots: readonly string[]): boolean {
  return (
    slots.length <= PET_NOTIFICATION_DIGEST_SLOTS_MAX &&
    slots.every(isClockTime) &&
    new Set(slots).size === slots.length
  );
}

/**
 * A key of `settings.pet.notifications`, down to the leaf the owner edits:
 * the three quiet-hours inputs share one, as do the heartbeat's two times;
 * a brief's switch and its time are separate, so switching it on does not
 * freeze its time at today's default.
 */
export type NotificationSettingKey =
  | IntegerField
  | "quietHours"
  | "delegatedFromDesktop"
  | "briefs.morning.enabled"
  | "briefs.morning.time"
  | "briefs.evening.enabled"
  | "briefs.evening.time"
  | "heartbeat.enabled"
  | "heartbeat.activeHours"
  | "digestSlots";

const FIELD_KEYS: Partial<Record<keyof PetNotificationsDraft, NotificationSettingKey>> = {
  quietEnabled: "quietHours",
  quietStart: "quietHours",
  quietEnd: "quietHours",
  morningEnabled: "briefs.morning.enabled",
  morningTime: "briefs.morning.time",
  eveningEnabled: "briefs.evening.enabled",
  eveningTime: "briefs.evening.time",
  heartbeatEnabled: "heartbeat.enabled",
  heartbeatStart: "heartbeat.activeHours",
  heartbeatEnd: "heartbeat.activeHours",
};

/** The stored setting a draft field belongs to. */
export function notificationSettingKey(field: keyof PetNotificationsDraft): NotificationSettingKey {
  return FIELD_KEYS[field] ?? (field as IntegerField | "delegatedFromDesktop" | "digestSlots");
}

/**
 * The settings patch for a draft: only the settings the owner `touched`, so an
 * untouched field keeps following the host default instead of being frozen at
 * today's value. A half-typed time or an out-of-range count is left out too,
 * so the stored value stays as it was until the input is valid.
 */
export function notificationsSettingsPatch(
  draft: PetNotificationsDraft,
  touched: ReadonlySet<NotificationSettingKey>,
): Record<string, unknown> {
  const notifications: Record<string, unknown> = {};
  if (touched.has("delegatedFromDesktop"))
    notifications.delegatedFromDesktop = draft.delegatedFromDesktop;
  if (touched.has("quietHours") && HH_MM.test(draft.quietStart) && HH_MM.test(draft.quietEnd))
    notifications.quietHours = {
      enabled: draft.quietEnabled,
      start: draft.quietStart,
      end: draft.quietEnd,
    };
  for (const field of Object.keys(INTEGER_RANGES) as IntegerField[]) {
    if (!touched.has(field)) continue;
    const value = boundedInteger(draft[field], INTEGER_RANGES[field]);
    if (value !== undefined) notifications[field] = value;
  }
  const briefs: Record<string, Record<string, unknown>> = {};
  for (const brief of ["morning", "evening"] as const) {
    const slot: Record<string, unknown> = {};
    if (touched.has(`briefs.${brief}.enabled`)) slot.enabled = draft[`${brief}Enabled`];
    const time = draft[`${brief}Time`];
    if (touched.has(`briefs.${brief}.time`) && isClockTime(time)) slot.time = time;
    if (Object.keys(slot).length > 0) briefs[brief] = slot;
  }
  if (Object.keys(briefs).length > 0) notifications.briefs = briefs;
  const heartbeat: Record<string, unknown> = {};
  if (touched.has("heartbeat.enabled")) heartbeat.enabled = draft.heartbeatEnabled;
  if (
    touched.has("heartbeat.activeHours") &&
    isClockTime(draft.heartbeatStart) &&
    isClockTime(draft.heartbeatEnd)
  )
    heartbeat.activeHours = { start: draft.heartbeatStart, end: draft.heartbeatEnd };
  if (Object.keys(heartbeat).length > 0) notifications.heartbeat = heartbeat;
  // The list replaces the stored one (arrays are not merged); empty = no fixed times.
  if (touched.has("digestSlots") && digestSlotsValid(draft.digestSlots))
    notifications.digestSlots = [...draft.digestSlots].sort();
  return { pet: { notifications } };
}

/** A draft and the settings edited in it, as one debounced write. */
interface PendingNotificationsWrite {
  draft: PetNotificationsDraft;
  touched: ReadonlySet<NotificationSettingKey>;
}

export type NoticesApi = Pick<
  PetApi,
  "getNoticesState" | "setSystemNoticeRule" | "onNoticesChanged"
>;
export type SettingsWriter = (scope: "user", patch: Record<string, unknown>) => Promise<void>;

function defaultApi(): NoticesApi | undefined {
  try {
    return window.codeshell?.pet;
  } catch {
    return undefined;
  }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// Survives page navigation: a new card reads after the previous card's flushed writes.
let notificationWrites: Promise<void> = Promise.resolve();

export interface PetNotificationsController {
  loadState: "loading" | "ready" | "error";
  loadError: string;
  channels: PetNoticeChannel[];
  systemRuleOn: boolean;
  openHosts: readonly string[];
  saveOpenHosts(hosts: string[]): Promise<void>;
  systemPending: boolean;
  systemError: string;
  draft: PetNotificationsDraft | null;
  /** Briefs' and heartbeat's state today, when main reports it. */
  proactive?: PetProactiveStatus;
  /** The owner's snooze end (epoch ms) while it still holds; absent otherwise. */
  snoozeUntil?: number;
  snoozeError: string;
  /** End the snooze now (writes only `snoozeUntil`, which main then forgets). */
  cancelSnooze(): void;
  saveError: string;
  update(patch: Partial<PetNotificationsDraft>): void;
  flush(): void;
  setSystemRule(on: boolean): void;
  reload(): void;
}

export function usePetNotificationsController({
  api = defaultApi(),
  write = writeSettings,
}: { api?: NoticesApi; write?: SettingsWriter } = {}): PetNotificationsController {
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");
  const [state, setState] = useState<PetNoticesState | null>(null);
  const [draft, setDraft] = useState<PetNotificationsDraft | null>(null);
  const [saveError, setSaveError] = useState("");
  const [systemPending, setSystemPending] = useState(false);
  const [systemError, setSystemError] = useState("");
  const [snoozeError, setSnoozeError] = useState("");
  // Re-render when a snooze ends by itself, so its line goes away.
  const [, setTick] = useState(0);
  const draftRef = useRef<PetNotificationsDraft | null>(null);
  // Settings the owner edited on this page; only these are written.
  const touched = useRef(new Set<NotificationSettingKey>());
  // An edit not yet written: a refresh must not overwrite what the owner typed.
  const dirty = useRef(false);
  const alive = useRef(false);
  const generation = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;

  const persist = (value: PendingNotificationsWrite) => {
    const operation = notificationWrites.then(() => {
      const patch = notificationsSettingsPatch(value.draft, value.touched);
      // Nothing valid to save yet (a half-typed time): leave the settings alone.
      const notifications = (patch.pet as { notifications: Record<string, unknown> }).notifications;
      return Object.keys(notifications).length === 0 ? undefined : write("user", patch);
    });
    notificationWrites = operation.catch(() => {});
    return operation.then(
      () => {
        if (draftRef.current === value.draft) dirty.current = false;
        if (alive.current) setSaveError("");
      },
      (cause: unknown) => {
        if (alive.current) setSaveError(errorText(cause));
        throw cause;
      },
    );
  };
  const { schedule, flush } = useTargetedDebouncedSave("user:pet-notifications", persist);

  const reload = useCallback(() => {
    const current = apiRef.current;
    const id = ++generation.current;
    if (!current?.getNoticesState) {
      setLoadError("unavailable");
      setLoadState("error");
      return;
    }
    void notificationWrites
      .then(() => current.getNoticesState!())
      .then(
        (next) => {
          if (!alive.current || id !== generation.current) return;
          setState(next);
          if (!dirty.current) {
            const fresh = notificationsDraft(next.settings);
            draftRef.current = fresh;
            setDraft(fresh);
          }
          setLoadState("ready");
        },
        (cause: unknown) => {
          if (!alive.current || id !== generation.current) return;
          setLoadError(errorText(cause));
          setLoadState((previous) => (previous === "ready" ? previous : "error"));
        },
      );
  }, []);

  useEffect(() => {
    alive.current = true;
    reload();
    const off = apiRef.current?.onNoticesChanged?.(reload);
    return () => {
      alive.current = false;
      generation.current += 1;
      off?.();
    };
  }, [reload]);

  const update = (patch: Partial<PetNotificationsDraft>): void => {
    if (!draftRef.current) return;
    const next = { ...draftRef.current, ...patch };
    for (const field of Object.keys(patch) as Array<keyof PetNotificationsDraft>)
      touched.current.add(notificationSettingKey(field));
    draftRef.current = next;
    dirty.current = true;
    setDraft(next);
    schedule({ draft: next, touched: new Set(touched.current) });
  };

  const storedSnooze = state?.settings.snoozeUntil;
  const snoozeUntil =
    typeof storedSnooze === "number" && storedSnooze > Date.now() ? storedSnooze : undefined;
  useEffect(() => {
    if (snoozeUntil === undefined) return;
    const timer = setTimeout(
      () => setTick((tick) => tick + 1),
      Math.min(snoozeUntil - Date.now() + 500, 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [snoozeUntil]);

  const cancelSnooze = (): void => {
    setSnoozeError("");
    // Its own write, queued behind pending edits: null deletes the stored key.
    const operation = notificationWrites.then(() =>
      write("user", { pet: { notifications: { snoozeUntil: null } } }),
    );
    notificationWrites = operation.catch(() => {});
    operation.then(
      () => {
        if (!alive.current) return;
        setState((latest) => {
          if (!latest) return latest;
          const { snoozeUntil: _ended, ...settings } = latest.settings;
          return { ...latest, settings };
        });
        reload();
      },
      (cause: unknown) => {
        if (alive.current) setSnoozeError(errorText(cause));
      },
    );
  };

  const setSystemRule = (on: boolean): void => {
    const current = apiRef.current;
    if (!current?.setSystemNoticeRule || !state || systemPending) return;
    const previous = state.systemRule;
    setSystemPending(true);
    setSystemError("");
    setState({ ...state, systemRule: { ...previous, state: on ? "active" : "paused" } });
    current.setSystemNoticeRule({ state: on ? "active" : "paused" }).then(
      (systemRule) => {
        if (!alive.current) return;
        setState((latest) => (latest ? { ...latest, systemRule } : latest));
        setSystemPending(false);
      },
      (cause: unknown) => {
        if (!alive.current) return;
        setState((latest) => (latest ? { ...latest, systemRule: previous } : latest));
        setSystemError(errorText(cause));
        setSystemPending(false);
      },
    );
  };

  return {
    loadState,
    loadError,
    channels: state?.channels ?? [],
    openHosts: state?.settings.openHosts ?? [],
    async saveOpenHosts(openHosts) {
      const operation = notificationWrites.then(() =>
        write("user", { pet: { notifications: { openHosts } } }),
      );
      notificationWrites = operation.catch(() => {});
      await operation;
      if (alive.current) {
        setState((previous) =>
          previous ? { ...previous, settings: { ...previous.settings, openHosts } } : previous,
        );
        reload();
      }
    },
    systemRuleOn: state?.systemRule.state === "active",
    systemPending,
    systemError,
    draft,
    ...(state?.proactive ? { proactive: state.proactive } : {}),
    ...(snoozeUntil !== undefined ? { snoozeUntil } : {}),
    snoozeError,
    cancelSnooze,
    saveError,
    update,
    flush,
    setSystemRule,
    reload,
  };
}

/** "HH:MM" for a snooze ending today, "MM-DD HH:MM" for one ending tomorrow (local time). */
export function snoozeClock(ms: number, now = Date.now()): string {
  const end = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
  return end.toDateString() === new Date(now).toDateString()
    ? clock
    : `${pad(end.getMonth() + 1)}-${pad(end.getDate())} ${clock}`;
}

const READINESS_VARIANT: Record<PetNoticeChannelReadiness, "success" | "warning" | "error"> = {
  ready: "success",
  unknown: "warning",
  unavailable: "error",
};

function LimitField({
  id,
  field,
  label,
  hint,
  unit,
  draft,
  controller,
}: {
  id: string;
  field: IntegerField;
  label: string;
  hint?: string;
  unit?: string;
  draft: PetNotificationsDraft;
  controller: PetNotificationsController;
}) {
  const range = INTEGER_RANGES[field];
  return (
    <div className="flex flex-wrap items-center gap-3" data-pet-notices-field={field}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <Label htmlFor={id}>{label}</Label>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          className="w-24"
          min={range.min}
          max={range.max}
          step={1}
          value={draft[field]}
          onChange={(event) =>
            controller.update({ [field]: event.target.value } as Partial<PetNotificationsDraft>)
          }
          onBlur={controller.flush}
        />
        {unit && <span className="text-xs text-muted-foreground">{unit}</span>}
      </div>
    </div>
  );
}

/**
 * The editable notification preferences. `onManageChannels` adds the jump to
 * the binding UI (Mimi settings › 消息连接); the advanced limits start folded.
 */
export function PetNotificationsFields({
  controller,
  onManageChannels,
  defaultAdvancedOpen = false,
}: {
  controller: PetNotificationsController;
  onManageChannels?: () => void;
  defaultAdvancedOpen?: boolean;
}) {
  const { t } = useT();
  const advancedId = useId();
  const [editedHosts, setEditedHosts] = useState<string>();
  const [savingHosts, setSavingHosts] = useState(false);
  const [hostsError, setHostsError] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(defaultAdvancedOpen);
  const { draft, loadState } = controller;
  const readiness: Record<PetNoticeChannelReadiness, string> = {
    ready: t("pet.notices.readyReady"),
    unknown: t("pet.notices.readyUnknown"),
    unavailable: t("pet.notices.readyUnavailable"),
  };
  if (loadState === "loading" || (loadState === "ready" && !draft))
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("ext.common.loading")}
      </p>
    );
  if (loadState === "error" || !draft)
    return (
      <div className="grid gap-2">
        <p role="alert" className="text-sm text-status-err [overflow-wrap:anywhere]">
          {t("ext.common.loadFailed", { error: controller.loadError })}
        </p>
        <Button type="button" className="justify-self-start" onClick={controller.reload}>
          {t("ext.common.retry")}
        </Button>
      </div>
    );
  return (
    <div className="grid min-w-0 gap-5 [&>*]:min-w-0">
      {controller.snoozeUntil !== undefined && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 px-3 py-2"
          data-pet-notices-snooze
        >
          <p className="min-w-0 flex-1 text-sm">
            {t("pet.notices.snoozedUntil", { time: snoozeClock(controller.snoozeUntil) })}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={controller.cancelSnooze}>
            {t("pet.notices.snoozeCancel")}
          </Button>
          {controller.snoozeError && (
            <p role="alert" className="w-full text-xs text-status-err [overflow-wrap:anywhere]">
              {t("pet.notices.snoozeCancelFailed", { error: controller.snoozeError })}
            </p>
          )}
        </div>
      )}
      <div className="grid gap-2" data-pet-notices-field="quiet-hours">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <Label htmlFor="pet-notices-quiet-enabled">{t("pet.notices.quietHoursLabel")}</Label>
            <p className="text-xs text-muted-foreground">{t("pet.notices.quietHoursHint")}</p>
          </div>
          <Switch
            id="pet-notices-quiet-enabled"
            checked={draft.quietEnabled}
            onCheckedChange={(checked) => controller.update({ quietEnabled: checked })}
            aria-label={t("pet.notices.quietHoursLabel")}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="time"
            className="w-32"
            aria-label={t("pet.notices.quietHoursStart")}
            data-pet-notices-input="quiet-start"
            value={draft.quietStart}
            disabled={!draft.quietEnabled}
            onChange={(event) => controller.update({ quietStart: event.target.value })}
            onBlur={controller.flush}
          />
          <span className="text-muted-foreground">–</span>
          <Input
            type="time"
            className="w-32"
            aria-label={t("pet.notices.quietHoursEnd")}
            data-pet-notices-input="quiet-end"
            value={draft.quietEnd}
            disabled={!draft.quietEnabled}
            onChange={(event) => controller.update({ quietEnd: event.target.value })}
            onBlur={controller.flush}
          />
        </div>
      </div>

      <LimitField
        id="pet-notices-max-per-hour"
        field="maxPerHour"
        label={t("pet.notices.maxPerHourLabel")}
        unit={t("pet.notices.maxPerHourUnit")}
        draft={draft}
        controller={controller}
      />

      <div className="flex flex-wrap items-center gap-3" data-pet-notices-field="delegated">
        <Label className="min-w-0 flex-1">{t("pet.notices.delegatedLabel")}</Label>
        <div className="w-64">
          <SimpleSelect
            size="sm"
            ariaLabel={t("pet.notices.delegatedLabel")}
            value={draft.delegatedFromDesktop}
            onChange={(value) => {
              if (value === "auto" || value === "desktop")
                controller.update({ delegatedFromDesktop: value });
            }}
            options={[
              { value: "auto", label: t("pet.notices.delegatedAuto") },
              { value: "desktop", label: t("pet.notices.delegatedDesktop") },
            ]}
          />
        </div>
      </div>

      <div className="grid gap-1" data-pet-notices-field="system-rule">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <Label htmlFor="pet-notices-system-rule">{t("pet.notices.systemRuleLabel")}</Label>
            <p className="text-xs text-muted-foreground">{t("pet.notices.systemRuleHint")}</p>
          </div>
          <Switch
            id="pet-notices-system-rule"
            checked={controller.systemRuleOn}
            disabled={controller.systemPending}
            onCheckedChange={controller.setSystemRule}
            aria-label={t("pet.notices.systemRuleLabel")}
          />
        </div>
        {controller.systemError && (
          <p role="alert" className="text-xs text-status-err [overflow-wrap:anywhere]">
            {t("pet.notices.systemRuleFailed", { error: controller.systemError })}
          </p>
        )}
      </div>

      <div className="grid gap-2" data-pet-notices-field="channels">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium">{t("pet.notices.channelsLabel")}</div>
          {onManageChannels && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-pet-notices-manage-channels
              onClick={onManageChannels}
            >
              {controller.channels.length === 0
                ? t("pet.notices.bindChannels")
                : t("pet.notices.manageChannels")}
            </Button>
          )}
        </div>
        {controller.channels.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("pet.notices.channelsEmpty")}</p>
        ) : (
          <ul className="grid min-w-0 gap-1.5">
            {controller.channels.map((channel) => (
              <li
                key={channel.id}
                data-pet-notices-channel={channel.id}
                className="flex min-w-0 items-center justify-between gap-3 text-sm"
              >
                <span className="min-w-0 truncate">{channel.label}</span>
                <Badge variant={READINESS_VARIANT[channel.ready]} data-ready={channel.ready}>
                  {readiness[channel.ready]}
                </Badge>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">{t("pet.notices.channelsNote")}</p>
      </div>

      <div
        className="rounded-xl border border-border/70"
        data-pet-notices-advanced={advancedOpen ? "open" : "collapsed"}
      >
        <Button
          type="button"
          variant="ghost"
          className="h-auto w-full justify-between rounded-xl px-3 py-2.5 text-left font-normal whitespace-normal"
          aria-expanded={advancedOpen}
          aria-controls={advancedOpen ? advancedId : undefined}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <span className="min-w-0 space-y-0.5">
            <span className="block text-sm font-medium">{t("pet.notices.advancedLabel")}</span>
            <span className="block text-xs text-muted-foreground">
              {t("pet.notices.advancedHint")}
            </span>
          </span>
          <ChevronDown
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              advancedOpen && "rotate-180",
            )}
            aria-hidden
          />
        </Button>
        {advancedOpen && (
          <div id={advancedId} className="grid gap-4 border-t border-border/60 px-3 py-3">
            <div className="grid gap-2">
              <Label htmlFor="pet-notices-open-hosts">{t("pet.notices.openHostsLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("pet.notices.openHostsHint")}</p>
              <div className="flex gap-2">
                <Input
                  id="pet-notices-open-hosts"
                  value={editedHosts ?? controller.openHosts.join(", ")}
                  disabled={savingHosts}
                  aria-invalid={Boolean(hostsError)}
                  onChange={(e) => {
                    setEditedHosts(e.target.value);
                    setHostsError("");
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={editedHosts === undefined || savingHosts}
                  onClick={async () => {
                    if (editedHosts === undefined) return;
                    const hosts = [
                      ...new Set(
                        editedHosts
                          .trim()
                          .toLowerCase()
                          .split(/[,，\s]+/u)
                          .filter(Boolean),
                      ),
                    ];
                    setSavingHosts(true);
                    try {
                      await controller.saveOpenHosts(hosts);
                      setEditedHosts(undefined);
                      setHostsError("");
                    } catch (error) {
                      setHostsError(errorText(error));
                    } finally {
                      setSavingHosts(false);
                    }
                  }}
                >
                  {t("pet.notices.saveHosts")}
                </Button>
              </div>
              {hostsError && (
                <p role="alert" className="text-xs text-status-err">
                  {t("pet.notices.saveFailed", { error: hostsError })}
                </p>
              )}
            </div>
            <LimitField
              id="pet-notices-max-p0-per-hour"
              field="maxP0PerHour"
              label={t("pet.notices.maxP0PerHourLabel")}
              hint={t("pet.notices.maxP0PerHourHint")}
              unit={t("pet.notices.maxPerHourUnit")}
              draft={draft}
              controller={controller}
            />
            <LimitField
              id="pet-notices-merge-window"
              field="mergeWindowSec"
              label={t("pet.notices.mergeWindowLabel")}
              hint={t("pet.notices.mergeWindowHint")}
              unit={t("pet.notices.secondsUnit")}
              draft={draft}
              controller={controller}
            />
            <LimitField
              id="pet-notices-presence-idle"
              field="presenceIdleSec"
              label={t("pet.notices.presenceIdleLabel")}
              hint={t("pet.notices.presenceIdleHint")}
              unit={t("pet.notices.secondsUnit")}
              draft={draft}
              controller={controller}
            />
          </div>
        )}
      </div>

      {controller.saveError ? (
        <p role="alert" className="text-sm text-status-err [overflow-wrap:anywhere]">
          {t("pet.notices.saveFailed", { error: controller.saveError })}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">{t("pet.notices.saveHint")}</p>
      )}
    </div>
  );
}

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type {
  ComputerUsePermissionKind,
  ComputerUsePermissionState,
  ComputerUseSettingsStatus,
} from "../../shared/computer-use";
import { useT } from "../i18n";
import { ProtectedAppsSettings } from "./ProtectedAppsSettings";
import {
  DEFAULT_MOTION_PROFILE,
  mergeProfile,
  validateProfile,
} from "../pet/live2d/motion-profile";

/** OS permission prompts are issued only by an explicit action in this card. */
export function ComputerUseSettings({
  onOpenMimiSettings,
}: { onOpenMimiSettings?: () => void } = {}) {
  const { t } = useT();
  const [status, setStatus] = useState<ComputerUseSettingsStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [turningOff, setTurningOff] = useState(false);
  const mounted = useRef(false);
  const generation = useRef(0);
  const reading = useRef<number | null>(null);
  const operation = useRef<string | null>(null);
  const refreshPending = useRef(false);

  const refresh = useCallback(async () => {
    if (!mounted.current) return;
    if (operation.current) {
      refreshPending.current = true;
      return;
    }
    if (reading.current !== null) return;
    const current = ++generation.current;
    reading.current = current;
    setRefreshing(true);
    setFailed(false);
    try {
      const next = await window.codeshell.computerUse.status();
      if (mounted.current && generation.current === current) setStatus(next);
    } catch {
      if (mounted.current && generation.current === current) setFailed(true);
    } finally {
      if (reading.current === current) reading.current = null;
      if (mounted.current && generation.current === current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const onFocus = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mounted.current = false;
      generation.current += 1;
      reading.current = null;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  /** Stop and resume never wait behind another settings operation. */
  async function controlInput(
    action: () => Promise<ComputerUseSettingsStatus | undefined> | undefined,
  ) {
    if (!operation.current) {
      // An older read must not undo what this shows.
      generation.current += 1;
      reading.current = null;
      setRefreshing(false);
    }
    setFailed(false);
    try {
      const next = await action();
      if (mounted.current && next) setStatus(next);
    } catch {
      if (mounted.current) setFailed(true);
    }
  }

  /** Neither does turning it off. */
  async function turnOff() {
    setTurningOff(true);
    await controlInput(() => window.codeshell.computerUse.setEnabled(false));
    if (mounted.current) setTurningOff(false);
  }

  async function perform(name: string, action: () => Promise<ComputerUseSettingsStatus | void>) {
    // A ref also locks same-frame double-clicks, before React updates disabled.
    if (operation.current || !status?.permissions.supported) return;
    operation.current = name;
    const current = ++generation.current;
    reading.current = null;
    setRefreshing(false);
    setBusy(name);
    setFailed(false);
    try {
      const next = await action();
      if (mounted.current && generation.current === current && next) setStatus(next);
    } catch {
      if (mounted.current && generation.current === current) setFailed(true);
    } finally {
      operation.current = null;
      if (mounted.current && generation.current === current) {
        setBusy(null);
        if (refreshPending.current) {
          refreshPending.current = false;
          void refresh();
        }
      }
    }
  }

  function permissionRow(kind: ComputerUsePermissionKind, state: ComputerUsePermissionState) {
    const granted = state === "granted";
    const unavailable = state === "unsupported";
    const canRequest = status?.permissions.screenRequestAvailable;
    return (
      <div key={kind} className="flex flex-wrap items-center justify-between gap-3 py-2">
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium">{t(`settingsX.computerUse.${kind}`)}</span>
          <span className="text-xs text-muted-foreground" role="status">
            {t(`settingsX.computerUse.state_${state}`)}
          </span>
        </div>
        {!granted && !unavailable && (
          <div className="flex flex-wrap gap-2">
            {canRequest && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!!busy || !status?.enabled}
                onClick={() =>
                  void perform(kind, () => window.codeshell.computerUse.requestPermission(kind))
                }
              >
                {t(`settingsX.computerUse.request_${kind}`)}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busy}
              onClick={() =>
                void perform(`settings-${kind}`, () =>
                  window.codeshell.computerUse.openSettings(kind),
                )
              }
            >
              {t(`settingsX.computerUse.open_${kind}`)}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <section className="mb-6 flex flex-col gap-3" aria-labelledby="computer-use-settings-title">
      <div className="flex items-center justify-between gap-3">
        <h3 id="computer-use-settings-title" className="m-0 text-[0.95rem] font-semibold">
          {t("settingsX.computerUse.title")}
        </h3>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!!busy || refreshing}
          onClick={() => void refresh()}
        >
          {t("settingsX.computerUse.refresh")}
        </Button>
      </div>
      <p className="m-0 text-xs text-muted-foreground">{t("settingsX.computerUse.description")}</p>
      {failed && (
        <p className="m-0 text-xs text-status-err" role="alert">
          {t("settingsX.computerUse.failed")}
        </p>
      )}
      {!status && refreshing && (
        <p className="m-0 text-xs text-muted-foreground" role="status">
          {t("settingsX.computerUse.loading")}
        </p>
      )}
      {status && !status.permissions.supported && (
        <p className="m-0 text-xs text-muted-foreground">
          {t("settingsX.computerUse.unsupported")}
        </p>
      )}
      {status?.permissions.supported && (
        <>
          {status.needsUpgradeConsent && (
            <div className="flex flex-col items-start gap-2 rounded-md border border-border p-3">
              <p className="m-0 text-sm">{t("settingsX.computerUse.upgradeConsent")}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void turnOff()}>
                {t("settingsX.computerUse.keepOff")}
              </Button>
            </div>
          )}
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
            {t("settingsX.computerUse.enable")}
            <Switch
              checked={status.enabled && !turningOff}
              disabled={!status.enabled && (!!busy || !status.driverAvailable)}
              onCheckedChange={(enabled) =>
                void (enabled
                  ? perform("enable", () => window.codeshell.computerUse.setEnabled(true))
                  : turnOff())
              }
            />
          </label>
          {status.offNotSaved && (
            <p className="m-0 text-xs text-status-err" role="alert">
              {t("settingsX.computerUse.offNotSaved")}
            </p>
          )}
          <p className="m-0 text-xs text-muted-foreground" role="status">
            {t(status.active ? "settingsX.computerUse.active" : "settingsX.computerUse.inactive")}
          </p>
          {status.input && (
            <div
              className="flex flex-col gap-2 rounded-lg border border-border p-3"
              data-computer-input-control
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium">{t("settingsX.computerUse.inputTitle")}</span>
                {status.input.stopped || status.input.foregroundHeld ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void controlInput(() => window.codeshell.computerUse.controlInput?.("resume"))
                    }
                  >
                    {t("settingsX.computerUse.inputResume")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() =>
                      void controlInput(() => window.codeshell.computerUse.controlInput?.("stop"))
                    }
                  >
                    {t("settingsX.computerUse.inputStop")}
                  </Button>
                )}
              </div>
              <p className="m-0 text-xs text-muted-foreground" role="status">
                {t(
                  status.input.stopped
                    ? "settingsX.computerUse.inputStopped"
                    : status.input.foregroundHeld
                      ? "settingsX.computerUse.inputForegroundHeld"
                      : "settingsX.computerUse.inputRunning",
                )}
                {status.input.userActive && !status.input.stopped
                  ? ` ${t("settingsX.computerUse.inputUserActive")}`
                  : ""}
              </p>
              {status.input.shortcutUnavailable ? (
                <p className="m-0 text-xs text-status-warn" role="alert" data-stop-shortcut-missing>
                  {t("settingsX.computerUse.inputShortcutUnavailable")}
                </p>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">
                  {t("settingsX.computerUse.inputShortcut")}
                </p>
              )}
              {status.active && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void controlInput(() =>
                        window.codeshell.computerUse.controlInput?.("forceStop"),
                      )
                    }
                  >
                    {t("settingsX.computerUse.inputForceStop")}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {t("settingsX.computerUse.inputForceStopHint")}
                  </span>
                </div>
              )}
            </div>
          )}
          {status.preferences && (
            <div
              className="flex flex-col gap-2 rounded-lg border border-border p-3"
              data-computer-work-preferences
            >
              <div className="text-sm font-medium">{t("settingsX.computerUse.workTitle")}</div>
              <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
                {t("settingsX.computerUse.workHighlights")}
                <Switch
                  checked={status.preferences.highlights}
                  disabled={!!busy}
                  data-work-highlights
                  onCheckedChange={(highlights) =>
                    void perform("preferences", () =>
                      window.codeshell.computerUse.setCompanion({ highlights }),
                    )
                  }
                />
              </label>
              <p className="m-0 text-xs text-muted-foreground">
                {t("settingsX.computerUse.workHighlightsHint")}
              </p>
              <div className="flex items-center justify-between gap-3 text-sm">
                {t("settingsX.computerUse.workMotion")}
                <div className="flex gap-1" role="radiogroup" data-work-motion>
                  {(["light", "standard", "rich"] as const).map((motion) => (
                    <Button
                      key={motion}
                      type="button"
                      size="sm"
                      role="radio"
                      aria-checked={status.preferences?.motion === motion}
                      variant={status.preferences?.motion === motion ? "default" : "outline"}
                      disabled={!!busy}
                      onClick={() =>
                        void perform("preferences", () =>
                          window.codeshell.computerUse.setCompanion({ motion }),
                        )
                      }
                    >
                      {t(
                        motion === "light"
                          ? "settingsX.computerUse.workMotionLight"
                          : motion === "rich"
                            ? "settingsX.computerUse.workMotionRich"
                            : "settingsX.computerUse.workMotionStandard",
                      )}
                    </Button>
                  ))}
                </div>
              </div>
              <MotionRulesEditor
                saved={status.preferences.motionProfile ?? ""}
                busy={!!busy}
                onSave={(motionProfile) =>
                  void perform("preferences", async () => {
                    const next = await window.codeshell.computerUse.setCompanion({ motionProfile });
                    if (motionProfile) await window.codeshell.computerUse.previewCompanion();
                    return next;
                  })
                }
              />
              <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
                {t("settingsX.computerUse.workYield")}
                <Switch
                  checked={status.preferences.yieldToUser}
                  disabled={!!busy}
                  data-work-yield
                  onCheckedChange={(yieldToUser) =>
                    void perform("preferences", () =>
                      window.codeshell.computerUse.setCompanion({ yieldToUser }),
                    )
                  }
                />
              </label>
              <p className="m-0 text-xs text-muted-foreground">
                {t("settingsX.computerUse.workYieldHint")}
              </p>
            </div>
          )}
          {status.preferences && (
            <ProtectedAppsSettings
              allowed={status.preferences.allowedProtectedApps}
              busy={!!busy}
              onChange={(app, allowed) =>
                void perform("protected", () =>
                  window.codeshell.computerUse.setProtectedApp(app, allowed),
                )
              }
            />
          )}
          {/* Mimi has one switch; its moving mode is configured on the Mimi page. */}
          <div
            className="flex flex-col gap-2 rounded-lg border border-border p-3"
            data-mimi-companion-settings
          >
            <div className="text-sm font-medium">{t("settingsX.computerUse.companionTitle")}</div>
            <p className="m-0 text-xs text-muted-foreground">
              {t("settingsX.computerUse.companionMoved")}
            </p>
            {status.companion && (
              <p className="m-0 text-xs text-muted-foreground" data-mimi-companion-status>
                {status.companion.enabled
                  ? t("settingsX.computerUse.companionStatusMoving")
                  : status.companion.available
                    ? t("settingsX.computerUse.companionStatusOff")
                    : (status.companion.error ?? t("settingsX.computerUse.companionStatusOff"))}
              </p>
            )}
            {onOpenMimiSettings && (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-open-mimi-settings
                  onClick={onOpenMimiSettings}
                >
                  {t("settingsX.computerUse.companionOpenSettings")}
                </Button>
              </div>
            )}
          </div>
          {!status.driverAvailable && (
            <p className="m-0 text-xs text-status-warn">
              {t("settingsX.computerUse.driverUnavailable")}
            </p>
          )}
          {!status.packaged && (
            <p className="m-0 text-xs text-muted-foreground">
              {t("settingsX.computerUse.development")}
            </p>
          )}
          <p className="m-0 text-xs text-muted-foreground">
            {t("settingsX.computerUse.permissionOwner")}
          </p>
          <div className="divide-y divide-border rounded-md border border-border px-3">
            {permissionRow("accessibility", status.permissions.accessibility)}
            {permissionRow("screenRecording", status.permissions.screenRecording)}
          </div>
          {!status.enabled && (
            <p className="m-0 text-xs text-muted-foreground">
              {t("settingsX.computerUse.enableFirst")}
            </p>
          )}
          {!status.permissions.screenRequestAvailable &&
            status.permissions.screenRecording !== "granted" && (
              <p className="m-0 text-xs text-muted-foreground">
                {t("settingsX.computerUse.screenSettingsHint")}
              </p>
            )}
          {(status.permissions.accessibility !== "granted" ||
            status.permissions.screenRecording !== "granted") && (
            // Ad-hoc signed builds: an update changes the helper's code hash, so
            // macOS keeps showing the old toggle while the grant no longer applies.
            <p className="m-0 text-xs text-muted-foreground">
              {t("settingsX.computerUse.staleGrantHint")}
            </p>
          )}
          {status.permissions.error && (
            <p className="m-0 text-xs text-status-warn" role="alert">
              {t("settingsX.computerUse.checkFailed")}
            </p>
          )}
          {(status.restartRequired || status.permissions.restartRequired) && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3">
              <p className="m-0 text-xs text-muted-foreground">
                {t("settingsX.computerUse.restartHint")}
              </p>
              <Button
                type="button"
                size="sm"
                disabled={!!busy}
                onClick={() =>
                  void perform("restart", () => window.codeshell.computerUse.restart())
                }
              >
                {t("settingsX.computerUse.restart")}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Edit the MotionProfile diff; checked with the same validator the character uses. */
function MotionRulesEditor(props: { saved: string; busy: boolean; onSave(text: string): void }) {
  const { t } = useT();
  const [text, setText] = useState(props.saved);
  const [report, setReport] = useState<string[] | "invalid" | null>(null);
  useEffect(() => setText(props.saved), [props.saved]);
  const check = (): string[] | null => {
    if (!text.trim()) return [];
    try {
      const diff = JSON.parse(text);
      if (!diff || typeof diff !== "object" || Array.isArray(diff)) return null;
      return validateProfile(mergeProfile(DEFAULT_MOTION_PROFILE, diff)).problems;
    } catch {
      return null;
    }
  };
  return (
    <details className="text-sm" data-work-rules>
      <summary className="cursor-pointer">{t("settingsX.computerUse.workRules")}</summary>
      <p className="m-0 my-1 text-xs text-muted-foreground">
        {t("settingsX.computerUse.workRulesHint")}
      </p>
      <textarea
        className="h-40 w-full rounded-md border border-border bg-transparent p-2 font-mono text-xs"
        spellCheck={false}
        value={text}
        placeholder='{ "rules": [ { "segment": "perform", "action": "click", "use": ["stomp", "impact-star@contact"] } ] }'
        onChange={(event) => {
          setText(event.target.value);
          setReport(null);
        }}
      />
      {report && (
        <p className="m-0 text-xs text-muted-foreground" role="status" data-work-rules-report>
          {report === "invalid"
            ? t("settingsX.computerUse.workRulesInvalid")
            : report.length
              ? report.slice(0, 6).join("；")
              : t("settingsX.computerUse.workRulesOk")}
        </p>
      )}
      <div className="mt-2 flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setReport(check() ?? "invalid")}
        >
          {t("settingsX.computerUse.workRulesCheck")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={props.busy || check() === null}
          onClick={() => props.onSave(text.trim())}
        >
          {t("settingsX.computerUse.workRulesSave")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={props.busy || !props.saved}
          onClick={() => props.onSave("")}
        >
          {t("settingsX.computerUse.workRulesReset")}
        </Button>
      </div>
    </details>
  );
}

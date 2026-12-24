import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  COMPUTER_PASSCODE_MIN_LENGTH,
  type DesktopRelayStatus,
} from "../../shared/device-relay.js";
import { useAccountFeature } from "../account/useAccountFeature";
import { useT } from "../i18n/I18nProvider";
import { AccountTrustedPhones } from "./AccountTrustedPhones";

/** Account binding is automatic. This switch grants only incoming remote access. */
export function AccountRemoteAccessSettings({
  identity,
  pending = false,
}: {
  identity: { origin: string; accountId: string };
  pending?: boolean;
}) {
  const { t } = useT();
  const feature = useAccountFeature("devices.directory");
  const relay = window.codeshell.mobileRemote?.relay;
  const [status, setStatus] = useState<DesktopRelayStatus>();
  const [passcode, setPasscode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [passcodeRevision, setPasscodeRevision] = useState(0);
  const active = useRef(false);
  const working = useRef(false);
  const statusRevision = useRef(0);
  useEffect(() => {
    active.current = true;
    let changed = false;
    const off = relay?.onStatus?.((next) => {
      changed = true;
      statusRevision.current++;
      if (active.current) setStatus(next);
    });
    void relay?.status?.().then(
      (next) => {
        if (active.current && !changed) setStatus(next);
      },
      (cause) => {
        if (active.current) setError(String(cause));
      },
    );
    return () => {
      active.current = false;
      off?.();
    };
  }, [relay]);
  const bound =
    status?.registered &&
    status.accountId === identity.accountId &&
    status.relayOrigin === identity.origin;
  const enabled = bound && status.remoteAccessEnabled === true;
  const perform = async (operation: () => Promise<unknown>) => {
    if (working.current || pending) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (cause) {
      if (active.current)
        setError(cause instanceof Error ? cause.message : t("settingsX.cloudAccount.failed"));
    } finally {
      try {
        const revision = statusRevision.current;
        const next = await relay?.status?.();
        if (active.current && revision === statusRevision.current && next) setStatus(next);
      } catch {
        // Keep the last observed status and the operation error until the next update.
      }
      working.current = false;
      if (active.current) setBusy(false);
    }
  };
  if (!relay || feature.state === "hidden") return null;
  return (
    <section
      className="space-y-3 rounded-lg border border-border p-4 text-sm"
      aria-label={t("settingsX.cloudAccount.remoteAccess")}
    >
      <h4 className="font-medium">{t("settingsX.cloudAccount.remoteAccess")}</h4>
      <p className="leading-6 text-muted-foreground">
        {t("settingsX.cloudAccount.remoteAccessHint")}
      </p>
      <label className="flex items-center justify-between gap-4">
        <span>{t("settingsX.cloudAccount.remoteAccessToggle")}</span>
        <Switch
          aria-label={t("settingsX.cloudAccount.remoteAccessToggle")}
          checked={!!enabled}
          disabled={pending || busy || !bound}
          onCheckedChange={(next) =>
            void perform(() =>
              next
                ? window.codeshell.mobileRemote.start({ mode: "relay" })
                : window.codeshell.mobileRemote.stop(),
            )
          }
        />
      </label>
      <p role="status" className="text-xs text-muted-foreground">
        {status?.message ||
          t(
            !bound
              ? "settingsX.cloudAccount.remoteAccessSyncing"
              : !enabled
                ? status.remoteAccessNeedsConsent
                  ? "settingsX.cloudAccount.remoteAccessNeedsConsent"
                  : "settingsX.cloudAccount.remoteAccessOff"
                : status.state === "ready"
                  ? "settingsX.cloudAccount.remoteAccessOn"
                  : "settingsX.adv.relayState_connecting",
          )}
      </p>
      {(!bound || (enabled && !["ready", "connecting"].includes(status.state))) && (
        <Button
          variant="outline"
          disabled={pending || busy}
          onClick={() => void perform(() => window.codeshell.cloudAccount.resume!())}
        >
          {t("settingsX.cloudAccount.remoteAccessRetry")}
        </Button>
      )}
      {bound && relay.configureComputerPasscode && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              passcode.length < COMPUTER_PASSCODE_MIN_LENGTH ||
              (enabled && status.state !== "ready")
            )
              return;
            const value = passcode;
            setPasscode("");
            void perform(async () => {
              if (!enabled) await window.codeshell.mobileRemote.start({ mode: "relay" });
              if (active.current) await relay.configureComputerPasscode!(value);
              if (active.current) setPasscodeRevision((revision) => revision + 1);
            });
          }}
        >
          <label className="block space-y-1">
            <span>{t("settingsX.cloudAccount.computerPasscode")}</span>
            <Input
              type="password"
              autoComplete="new-password"
              minLength={COMPUTER_PASSCODE_MIN_LENGTH}
              maxLength={128}
              value={passcode}
              disabled={pending || busy}
              onChange={(event) => setPasscode(event.target.value)}
              placeholder={t("settingsX.cloudAccount.computerPasscodePlaceholder")}
              className="max-w-xs"
            />
          </label>
          {passcode.length > 0 && passcode.length < COMPUTER_PASSCODE_MIN_LENGTH && (
            <p className="text-xs text-muted-foreground">
              {t("settingsX.cloudAccount.computerPasscodeTooShort", {
                min: String(COMPUTER_PASSCODE_MIN_LENGTH),
              })}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {t(
              enabled
                ? "settingsX.cloudAccount.passcodePhoneHint"
                : "settingsX.cloudAccount.passcodeEnableHint",
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              disabled={
                pending ||
                busy ||
                passcode.length < COMPUTER_PASSCODE_MIN_LENGTH ||
                (enabled && status.state !== "ready")
              }
            >
              {t(
                status.computerPasscodeEnabled
                  ? "settingsX.cloudAccount.rotatePasscode"
                  : "settingsX.cloudAccount.enablePasscode",
              )}
            </Button>
            {status.computerPasscodeEnabled && (
              <Button
                type="button"
                variant="outline"
                disabled={pending || busy}
                onClick={() => {
                  setPasscode("");
                  void perform(() => relay.configureComputerPasscode!(null));
                }}
              >
                {t("settingsX.cloudAccount.disablePasscode")}
              </Button>
            )}
          </div>
        </form>
      )}
      {bound && relay.trustedPhones && (
        <AccountTrustedPhones
          trustedPhones={relay.trustedPhones}
          reloadKey={`${status.hostId ?? ""}:${!!status.computerPasscodeEnabled}:${passcodeRevision}`}
          disabled={pending}
        />
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

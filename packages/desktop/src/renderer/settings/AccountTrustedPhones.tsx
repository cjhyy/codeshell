import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  DesktopRelayApi,
  DesktopTrustedPhone,
  DesktopTrustedPhones,
  DesktopTrustedPhonesRequest,
} from "../../shared/device-relay.js";
import { useConfirm } from "../ui/ConfirmDialog";
import { useT } from "../i18n/I18nProvider";

/** Phones the relay keeps trusted through this computer's passcode; each can be revoked here. */
export function AccountTrustedPhones({
  trustedPhones,
  reloadKey,
  disabled = false,
}: {
  trustedPhones: NonNullable<DesktopRelayApi["trustedPhones"]>;
  /** Changes whenever the passcode does, since the relay ends its phones then. */
  reloadKey: string;
  disabled?: boolean;
}) {
  const { t } = useT();
  const confirm = useConfirm();
  const [result, setResult] = useState<DesktopTrustedPhones>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  const request = useRef(0);
  const run = useCallback(
    async (input: DesktopTrustedPhonesRequest = {}) => {
      const id = ++request.current;
      setBusy(true);
      setError("");
      try {
        const next = await trustedPhones(input);
        if (active.current && id === request.current) setResult(next);
      } catch (cause) {
        if (active.current && id === request.current)
          setError(cause instanceof Error ? cause.message : t("settingsX.cloudAccount.failed"));
      } finally {
        if (active.current && id === request.current) setBusy(false);
      }
    },
    [trustedPhones, t],
  );
  useEffect(() => {
    active.current = true;
    void run();
    return () => {
      active.current = false;
    };
  }, [run, reloadKey]);
  const phoneLabel = (phone: DesktopTrustedPhone) =>
    phone.name ||
    t(
      phone.client === "native-app"
        ? "settingsX.cloudAccount.trustedPhoneApp"
        : phone.client === "browser"
          ? "settingsX.cloudAccount.trustedPhoneBrowser"
          : "settingsX.cloudAccount.trustedPhoneUnnamed",
    );
  const phones = result?.supported ? result.phones : [];
  return (
    <div className="space-y-2" aria-label={t("settingsX.cloudAccount.trustedPhones")}>
      <div className="flex items-center justify-between gap-2">
        <span>{t("settingsX.cloudAccount.trustedPhones")}</span>
        {phones.length > 1 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || busy}
            onClick={async () => {
              const ok = await confirm({
                title: t("settingsX.cloudAccount.revokeAllTrustedPhonesTitle"),
                message: t("settingsX.cloudAccount.revokeAllTrustedPhonesMsg"),
                confirmLabel: t("settingsX.cloudAccount.revokeAllTrustedPhones"),
                destructive: true,
              });
              if (ok) await run({ revokeAll: true });
            }}
          >
            {t("settingsX.cloudAccount.revokeAllTrustedPhones")}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {result?.supported === false
          ? t("settingsX.cloudAccount.trustedPhonesUnsupported")
          : result && !phones.length
            ? t("settingsX.cloudAccount.trustedPhonesEmpty")
            : t("settingsX.cloudAccount.trustedPhonesHint")}
      </p>
      {phones.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {phones.map((phone) => (
            <li key={phone.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <div className="truncate">{phoneLabel(phone)}</div>
                {phone.lastUsedAt !== undefined && (
                  <div className="text-xs text-muted-foreground">
                    {t("settingsX.cloudAccount.trustedPhoneLastUsed", {
                      time: new Date(phone.lastUsedAt).toLocaleString(),
                    })}
                  </div>
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={t("settingsX.cloudAccount.revokeTrustedPhoneAria", {
                  name: phoneLabel(phone),
                })}
                disabled={disabled || busy}
                onClick={() => void run({ revoke: phone.id })}
              >
                {t("settingsX.cloudAccount.revokeTrustedPhone")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

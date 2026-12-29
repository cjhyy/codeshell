import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import { useConfirm, usePrompt } from "../ui/DialogProvider";
import type { CloudAccountDevice, CloudAccountDevicesRequest } from "../../shared/cloud-account.js";

type Change =
  | { action: "list" }
  | { action: "rename"; id: string; name: string }
  | { action: "remove"; id: string };

/** Phones, browsers and computers signed in to this account; the service owns the list. */
export function CloudAccountDevices({
  identity,
  pending,
  current,
}: {
  identity: { origin: string; accountId: string };
  pending: boolean;
  current: () => boolean;
}) {
  const { t } = useT();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const [devices, setDevices] = useState<CloudAccountDevice[]>();
  const [removed, setRemoved] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  const allowed = () => active.current && current();
  const run = async (change: Change = { action: "list" }) => {
    setBusy(true);
    setError("");
    try {
      const request: CloudAccountDevicesRequest = { ...identity, ...change };
      const result = await window.codeshell.cloudAccount.manageDevices(request);
      if (allowed()) setDevices(result.devices);
      return true;
    } catch (cause) {
      if (allowed())
        setError(cause instanceof Error ? cause.message : t("settingsX.cloudAccount.failed"));
      return false;
    } finally {
      if (allowed()) setBusy(false);
    }
  };
  useEffect(() => {
    active.current = true;
    void run();
    return () => {
      active.current = false;
    };
  }, []);
  const remove = async (item: CloudAccountDevice) => {
    const computer = item.kind === "desktop" || item.kind === "cli";
    const approved = await confirm({
      title: t("settingsX.cloudAccount.deviceRemoveTitle", { name: item.name }),
      message: t(
        computer
          ? "settingsX.cloudAccount.deviceRemoveComputer"
          : "settingsX.cloudAccount.deviceRemoveOther",
      ),
      confirmLabel: t("settingsX.cloudAccount.deviceRemove"),
      destructive: true,
    });
    if (approved && allowed() && (await run({ action: "remove", id: item.id })) && allowed())
      setRemoved(item.name);
  };
  const rename = async (item: CloudAccountDevice) => {
    const name = await prompt({
      title: t("settingsX.cloudAccount.deviceRename"),
      message: t("settingsX.cloudAccount.deviceRenameHint"),
      defaultValue: item.name,
    });
    if (name?.trim() && allowed())
      await run({ action: "rename", id: item.id, name: name.trim().slice(0, 100) });
  };
  const disabled = pending || busy;
  return (
    <section
      className="space-y-3 border-t border-border pt-3"
      aria-label={t("settingsX.cloudAccount.devicesTitle")}
    >
      <p className="font-medium">{t("settingsX.cloudAccount.devicesTitle")}</p>
      <p className="text-muted-foreground">{t("settingsX.cloudAccount.devicesHint")}</p>
      <Button variant="outline" disabled={disabled} onClick={() => void run()}>
        {t("settingsX.cloudAccount.devicesRefresh")}
      </Button>
      {error && (
        <p role="alert" className="text-status-err">
          {error}
        </p>
      )}
      {removed && (
        <p role="status">
          {t("settingsX.cloudAccount.deviceRemoved", { name: removed })}{" "}
          <Button
            variant="outline"
            onClick={() => void window.codeshell.cloudAccount.openManagement("security")}
          >
            {t("settingsX.cloudAccount.deviceChangePassword")}
          </Button>
        </p>
      )}
      <ul className="space-y-2">
        {devices?.map((item) => (
          <li key={item.id} className="space-y-2 rounded border border-border p-3">
            <p className="break-all font-medium">
              {item.name}
              {item.current ? ` · ${t("settingsX.cloudAccount.deviceCurrent")}` : ""}
            </p>
            <p className="text-muted-foreground">
              {[
                t(`settingsX.cloudAccount.deviceKind_${item.kind}`),
                item.online
                  ? t("settingsX.cloudAccount.deviceOnline")
                  : t("settingsX.cloudAccount.deviceLastSeen", {
                      time: new Date(item.lastSeenAt ?? item.createdAt).toLocaleString(),
                    }),
                item.using.length
                  ? t("settingsX.cloudAccount.deviceUsing", { names: item.using.join(", ") })
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {!item.current && (
              <div className="flex gap-2">
                {item.kind !== "legacy" && (
                  <Button variant="outline" disabled={disabled} onClick={() => void rename(item)}>
                    {t("settingsX.cloudAccount.deviceRename")}
                  </Button>
                )}
                <Button variant="outline" disabled={disabled} onClick={() => void remove(item)}>
                  {t("settingsX.cloudAccount.deviceRemove")}
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

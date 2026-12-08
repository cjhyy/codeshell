import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CloudAccountStatus } from "../../shared/cloud-account.js";
import { useT } from "../i18n/I18nProvider";
import { SettingsMenu, type SettingsMenuProps } from "../settings/SettingsMenu";
import { useToast } from "../ui/ToastProvider";

type Props = Omit<SettingsMenuProps, "account" | "trigger" | "sidebarCollapsed"> & {
  onOpenAccountSettings: () => void;
};

/** Global account access stays visible even when no project or chat is open. */
export function AccountSidebarEntry({ onOpenAccountSettings, ...props }: Props) {
  const { t } = useT();
  const toast = useToast();
  const [status, setStatus] = useState<CloudAccountStatus>({ state: "signed-out" });
  // The saved account is read from the OS keyring after launch. Until the first
  // answer arrives, "not signed in" would be a guess, so show that it is being read.
  const [restoring, setRestoring] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const loggingOutRef = useRef(false);
  const statusRevisionRef = useRef(0);
  const signedInRevisionRef = useRef(0);
  const activeRef = useRef(false);
  const detailId = useId();

  useEffect(() => {
    let active = true;
    activeRef.current = true;
    let receivedStatus = false;
    const api = window.codeshell.cloudAccount;
    const unsubscribe = api.onStatus((next) => {
      if (!active) return;
      receivedStatus = true;
      statusRevisionRef.current += 1;
      if (next.state === "signed-in") signedInRevisionRef.current += 1;
      setStatus(next);
      setRestoring(false);
      setUnavailable(false);
    });
    // A status event can arrive while this first IPC request is still pending.
    // Its newer state must win over either a stale response or a late failure.
    // The ready Desktop main window explicitly resumes the saved account and device collaboration.
    void (api.resume ? api.resume() : api.status()).then(
      (next) => {
        if (!active || receivedStatus) return;
        setStatus(next);
        setRestoring(false);
      },
      () => {
        if (!active || receivedStatus) return;
        setRestoring(false);
        setUnavailable(true);
      },
    );
    return () => {
      active = false;
      activeRef.current = false;
      unsubscribe();
    };
  }, []);

  const username = status.account?.username;
  const name = status.account?.displayName || username;
  const label =
    name ||
    t(restoring ? "settingsX.cloudAccount.restoring" : "settingsX.cloudAccount.signInAccount");
  const accessibleLabel = name ? `${t("settingsX.cloudAccount.manage")}: ${name}` : label;
  const detail = restoring
    ? t("settingsX.cloudAccount.restoring")
    : unavailable
      ? t("settingsX.cloudAccount.unavailable")
      : status.state === "signed-in"
        ? t("settingsX.cloudAccount.signedIn")
        : status.state === "signing-in"
          ? t("settingsX.cloudAccount.signingIn")
          : status.state === "storage-error"
            ? t("settingsX.cloudAccount.storageError")
            : t("settingsX.cloudAccount.localMode");
  const logoutDisabled =
    loggingOut || status.state === "signing-in" || status.githubConnection?.state === "pending";
  const logout = async () => {
    if (loggingOutRef.current || logoutDisabled) return;
    loggingOutRef.current = true;
    setLoggingOut(true);
    const signedInRevision = signedInRevisionRef.current;
    try {
      const result = await window.codeshell.cloudAccount.logout();
      if (
        activeRef.current &&
        signedInRevision === signedInRevisionRef.current &&
        result.revocation === "unconfirmed"
      ) {
        toast({
          message: t("settingsX.cloudAccount.logoutUnconfirmed"),
          durationMs: 10_000,
        });
      }
      // Refresh services that do not emit an event, without overwriting a newer
      // account event that arrives while this local snapshot is in transit.
      const revision = statusRevisionRef.current;
      const next = await window.codeshell.cloudAccount.status().catch((error) => {
        if (revision !== statusRevisionRef.current) return undefined;
        throw error;
      });
      if (activeRef.current && revision === statusRevisionRef.current && next) {
        setStatus(next);
        setUnavailable(false);
      }
    } catch (error) {
      if (activeRef.current) {
        toast({
          message: error instanceof Error ? error.message : t("settingsX.cloudAccount.failed"),
          variant: "error",
        });
      }
    } finally {
      loggingOutRef.current = false;
      if (activeRef.current) setLoggingOut(false);
    }
  };

  return (
    <>
      <SettingsMenu
        {...props}
        account={{
          label,
          username,
          detail,
          onManage: onOpenAccountSettings,
          onLogout:
            status.account || status.state === "storage-error" ? () => void logout() : undefined,
          logoutDisabled,
        }}
        trigger={
          <Button
            type="button"
            variant="ghost"
            className="h-10 w-full min-w-0 justify-start gap-2.5 rounded-lg px-2 text-sm text-muted-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground"
            aria-label={accessibleLabel}
            aria-describedby={detailId}
            title={`${accessibleLabel}\n${detail}`}
          >
            <span
              className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted text-xs font-semibold text-foreground"
              aria-hidden
            >
              {name ? Array.from(name)[0]?.toUpperCase() : <UserRound size={14} />}
            </span>
            <span className="min-w-0 flex-1 truncate text-left text-foreground">{label}</span>
            <ChevronDown size={14} className="shrink-0" aria-hidden />
          </Button>
        }
      />
      <span id={detailId} className="sr-only">
        {detail}
      </span>
    </>
  );
}

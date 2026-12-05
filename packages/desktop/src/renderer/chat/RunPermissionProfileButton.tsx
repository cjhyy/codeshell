import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { RunPermissionProfile } from "@cjhyy/code-shell-core";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "../i18n/I18nProvider";

const approvalLabels = {
  default: "chat.permission.default",
  plan: "chat.permission.plan",
  acceptEdits: "chat.permission.acceptEdits",
  bypassPermissions: "chat.permission.bypass",
  dontAsk: "chat.permission.profileDontAsk",
  auto: "chat.permission.profileAuto",
} as const;

export function RunPermissionProfileButton({
  sessionId,
  busy,
}: {
  sessionId: string;
  busy: boolean;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<RunPermissionProfile | null | "error">();
  const read = window.codeshell?.readRunPermissionProfile;

  useEffect(() => {
    if (!open || !read) return;
    let current = true;
    void read(sessionId).then(
      (profile) => {
        if (current) setResult(profile);
      },
      () => {
        if (current) setResult("error");
      },
    );
    return () => {
      current = false;
    };
  }, [busy, open, read, sessionId]);

  if (!read) return null;
  const label = t("chat.permission.profileTitle");
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setResult(undefined);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 text-muted-foreground"
          aria-label={label}
          title={label}
        >
          <ShieldCheck size={15} />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" className="w-80 space-y-3 p-3 text-sm" aria-label={label}>
        <p className="font-medium">{label}</p>
        {result === undefined ? (
          <p role="status">{t("chat.permission.profileLoading")}</p>
        ) : result === null ? (
          <p>{t("chat.permission.profileEmpty")}</p>
        ) : result === "error" ? (
          <p role="status">{t("chat.permission.profileUnavailable")}</p>
        ) : (
          <PermissionProfileSummary profile={result} />
        )}
      </PopoverContent>
    </Popover>
  );
}

function PermissionProfileSummary({ profile }: { profile: RunPermissionProfile }) {
  const { t } = useT();
  const { sandbox } = profile;
  const sandboxChain = [
    ...new Set([sandbox.requestedMode, sandbox.effectiveMode, sandbox.backend]),
  ].join(" → ");
  const networkLabels = {
    allow: "chat.permission.profileNetworkAllow",
    deny: "chat.permission.profileNetworkDeny",
    unrestricted: "chat.permission.profileNetworkUnrestricted",
  } as const;
  const actualNetwork = t(networkLabels[sandbox.effectiveNetwork]);
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">{t("chat.permission.profileName")}</dt>
        <dd>
          {t(
            sandbox.name === "offline-shell"
              ? "chat.permission.profileOffline"
              : "chat.permission.profileConfigured",
          )}
        </dd>
        <dt className="text-muted-foreground">{t("chat.permission.profileApproval")}</dt>
        <dd>{t(approvalLabels[profile.planMode ? "plan" : profile.permissionMode])}</dd>
        <dt className="text-muted-foreground">{t("chat.permission.profileSandbox")}</dt>
        <dd className="font-mono">{sandboxChain}</dd>
        <dt className="text-muted-foreground">{t("chat.permission.profileNetwork")}</dt>
        <dd>
          {sandbox.requestedNetwork === sandbox.effectiveNetwork
            ? actualNetwork
            : t("chat.permission.profileNetworkResolved", {
                requested: t(networkLabels[sandbox.requestedNetwork]),
                effective: actualNetwork,
              })}
        </dd>
      </dl>
      {sandbox.managedOfflineShell && <p>{t("chat.permission.profileManaged")}</p>}
      <details>
        <summary>{t("chat.permission.profileTools", { count: profile.eligibleToolCount })}</summary>
        <ul className="mt-1 max-h-40 overflow-y-auto font-mono text-xs">
          {profile.eligibleTools.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
        {profile.eligibleTools.length < profile.eligibleToolCount && (
          <p>{t("chat.permission.profileToolLimit", { count: profile.eligibleTools.length })}</p>
        )}
      </details>
    </>
  );
}

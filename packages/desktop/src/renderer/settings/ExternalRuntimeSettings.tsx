import { useEffect, useRef, useState } from "react";
import type {
  RuntimeSettingsApi,
  RuntimeSettingsRow,
  RuntimeSettingsSnapshot,
} from "../../shared/runtime-settings";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import { useOptionalConfirm } from "../ui/DialogProvider";

type Row = Exclude<RuntimeSettingsRow, { state: "invalid" }>;
type Operation = keyof RuntimeSettingsApi;

export function ExternalRuntimeSettings() {
  const { t } = useT();
  const confirm = useOptionalConfirm();
  const api = typeof window === "undefined" ? undefined : window.codeshell?.runtimeSettings;
  const [snapshot, setSnapshot] = useState<RuntimeSettingsSnapshot>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<"unavailable" | "revoked">();
  const requestId = useRef(0);
  const pending = useRef(false);

  async function run(action: Operation, token?: string) {
    if (!api || pending.current) return;
    const id = ++requestId.current;
    pending.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const result =
        action === "list" || action === "refresh" ? await api[action]() : await api[action](token!);
      if (requestId.current !== id) return;
      setSnapshot(result);
      if (action === "revoke") setMessage("revoked");
    } catch {
      if (requestId.current !== id) return;
      setMessage("unavailable");
      setSnapshot(undefined);
      if (action !== "list") {
        const current = await api.list().catch(() => undefined);
        if (requestId.current === id) setSnapshot(current);
      }
    } finally {
      if (requestId.current === id) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    void run("list");
    return () => {
      requestId.current++;
      pending.current = false;
    };
  }, [api]);

  async function confirmAction(action: "approve" | "revoke", row: Row) {
    const current = requestId.current;
    const approved = await confirm({
      title: t(
        action === "approve" ? "runtimeSettings.confirmApprove" : "runtimeSettings.confirmRevoke",
      ),
      message: `${row.label} (${row.id}) · ${row.source}\n${row.protocol} · ${row.command}\nSHA-256 ${row.digest}\n\n${t(action === "approve" ? "runtimeSettings.risk" : "runtimeSettings.revokeNote")}${action === "approve" && row.structuredQuestions ? `\n\n${t("runtimeSettings.questionsScope")}` : ""}`,
      confirmLabel: t(
        action === "approve" && row.state === "approved"
          ? "runtimeSettings.approveQuestions"
          : `runtimeSettings.${action}`,
      ),
      destructive: action === "revoke",
    });
    if (approved && requestId.current === current) await run(action, row.token);
  }

  return (
    <section
      id="external-runtime-settings"
      aria-label={t("runtimeSettings.label")}
      className="space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t("runtimeSettings.intro")}</p>
        <Button variant="outline" disabled={!api || busy} onClick={() => void run("refresh")}>
          {t("runtimeSettings.refresh")}
        </Button>
      </div>
      <div role="status" aria-live="polite" className="text-sm">
        {message && t(`runtimeSettings.${message}`)}
        {!api && t("runtimeSettings.unavailable")}
      </div>
      <div aria-busy={busy} className="space-y-3">
        {snapshot?.rows.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("runtimeSettings.empty")}</p>
        )}
        {snapshot?.rows.map((row) => (
          <article
            aria-label={row.source || t("runtimeSettings.label")}
            key={row.source}
            className="space-y-2 rounded-lg border p-4"
          >
            <h3 className="font-medium">
              {row.state === "invalid" ? row.source || t("runtimeSettings.label") : row.label}
            </h3>
            <p className="text-sm font-medium">{t(`runtimeSettings.${row.state}`)}</p>
            {row.state === "invalid" ? (
              <p className="text-sm text-muted-foreground">{t(`runtimeSettings.${row.reason}`)}</p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  {t(`runtimeSettings.${row.availability}`)}
                </p>
                {row.isolation && (
                  <p className="text-sm text-muted-foreground">
                    {t("runtimeSettings.isolationLabel")}:{" "}
                    {t(`runtimeSettings.isolation-${row.isolation}`)}
                  </p>
                )}
                {row.structuredQuestions && (
                  <p className="text-sm text-muted-foreground">
                    {t("runtimeSettings.questionsLabel")}:{" "}
                    {t(`runtimeSettings.questions-${row.structuredQuestions}`)}
                  </p>
                )}
                {row.check && (
                  <p className="text-sm" role="status">
                    {t(`runtimeSettings.${row.check}`)}
                  </p>
                )}
                <details className="text-sm">
                  <summary className="cursor-pointer rounded-sm focus-visible:outline focus-visible:outline-2">
                    {t("runtimeSettings.review")}
                  </summary>
                  <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                    <dt>{t("runtimeSettings.source")}</dt>
                    <dd>
                      <code>external-runtimes/{row.source}</code>
                    </dd>
                    <dt>{t("runtimeSettings.identity")}</dt>
                    <dd>
                      <code>{row.id}</code>
                    </dd>
                    <dt>{t("runtimeSettings.digest")}</dt>
                    <dd className="break-all">
                      <code>{row.digest}</code>
                    </dd>
                    <dt>{t("runtimeSettings.protocol")}</dt>
                    <dd>
                      <code>{row.protocol}</code>
                    </dd>
                    <dt>{t("runtimeSettings.command")}</dt>
                    <dd>
                      <code>{row.command}</code>
                      <div>
                        {t(
                          row.argumentCount === 1
                            ? "runtimeSettings.argumentsOne"
                            : "runtimeSettings.arguments",
                          { count: row.argumentCount },
                        )}
                      </div>
                    </dd>
                    {row.version && (
                      <>
                        <dt>{t("runtimeSettings.version")}</dt>
                        <dd>{row.version}</dd>
                      </>
                    )}
                    {row.minimumVersion && (
                      <>
                        <dt>{t("runtimeSettings.requiredVersion")}</dt>
                        <dd>{row.minimumVersion}</dd>
                      </>
                    )}
                    <dt>{t("runtimeSettings.modelSource")}</dt>
                    <dd>{t(`runtimeSettings.${row.modelSource}`)}</dd>
                    <dt>{t("runtimeSettings.limits")}</dt>
                    <dd>
                      {[...row.options, ...row.capabilities].join(", ") ||
                        t("runtimeSettings.none")}
                    </dd>
                  </dl>
                  <p className="mt-2">{t("runtimeSettings.capabilityNote")}</p>
                  {row.isolation && <p className="mt-1">{t("runtimeSettings.acpScope")}</p>}
                  {row.structuredQuestions && (
                    <p className="mt-1">{t("runtimeSettings.questionsScope")}</p>
                  )}
                  <p className="mt-1">{t("runtimeSettings.risk")}</p>
                </details>
                <div className="flex flex-wrap gap-2">
                  {(row.state !== "approved" ||
                    row.structuredQuestions === "approval-required") && (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void confirmAction("approve", row)}
                    >
                      {t(
                        row.state === "approved"
                          ? "runtimeSettings.approveQuestions"
                          : "runtimeSettings.approve",
                      )}
                    </Button>
                  )}
                  {row.state === "approved" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run("test", row.token)}
                    >
                      {t("runtimeSettings.test")}
                    </Button>
                  )}
                  {row.approval && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void confirmAction("revoke", row)}
                    >
                      {t("runtimeSettings.revoke")}
                    </Button>
                  )}
                </div>
              </>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}

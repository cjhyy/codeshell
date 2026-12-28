import React, { useRef, useState } from "react";
import { LockKeyhole } from "lucide-react";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import { useT } from "../i18n/I18nProvider";
import { workbenchClient } from "../session-connection";

export function SessionWriterNotice({
  source,
  disabled,
  onFork,
}: {
  source: SessionDirectoryEntry;
  disabled: boolean;
  onFork: (child: string, text: string) => Promise<void>;
}) {
  const { t } = useT();
  const active = useRef(false);
  const [pending, setPending] = useState<"retry" | "fork">();
  const [notice, setNotice] = useState<"failed" | "occupied">();
  async function resolve(action: "retry" | "fork") {
    const client = workbenchClient();
    if (disabled || !client || active.current) return;
    active.current = true;
    setPending(action);
    setNotice(undefined);
    try {
      const result = await client.resolveWriter(source, action);
      if (result.kind === "forked") {
        // Only copy visible text. Files and delivery identities belong to the original.
        const unsent = client
          .localInputs(source.sessionId, source.projectId)
          .filter((row) => row.status === "unsent")
          .at(-1)?.input.displayText;
        await onFork(result.sessionId, typeof unsent === "string" ? unsent : "");
      } else if (result.kind !== "available") setNotice(result.kind);
    } catch {
      setNotice("failed");
    } finally {
      active.current = false;
      setPending(undefined);
    }
  }
  return (
    <section className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-3 rounded-xl border bg-muted/50 px-4 py-3 text-sm">
      <LockKeyhole aria-hidden size={17} className="text-muted-foreground" />
      <div className="min-w-48 flex-1" role="status">
        <div className="font-medium">{t("misc.app.writerTitle")}</div>
        <div className="mt-1 text-xs text-muted-foreground">
          {t(
            notice === "failed"
              ? "misc.app.writerFailed"
              : notice === "occupied"
                ? "misc.app.writerOccupied"
                : "misc.app.writerHelp",
          )}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={disabled || !!pending}
          onClick={() => void resolve("retry")}
          className="rounded-lg border px-3 py-1.5 hover:bg-muted disabled:opacity-50"
        >
          {t(pending === "retry" ? "misc.app.writerChecking" : "misc.app.writerRetry")}
        </button>
        <button
          type="button"
          disabled={disabled || !!pending}
          onClick={() => void resolve("fork")}
          className="rounded-lg bg-foreground px-3 py-1.5 text-background hover:opacity-90 disabled:opacity-50"
        >
          {t(pending === "fork" ? "misc.app.writerForking" : "misc.app.writerFork")}
        </button>
      </div>
    </section>
  );
}

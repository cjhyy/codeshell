import React from "react";
import type { PetLatestSessionResult } from "../../preload/types";
import { SessionNoticeBell } from "../topbar/SessionNoticeBell";
import { useT } from "../i18n";

type LatestResultState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "loaded"; value: PetLatestSessionResult | null };

/**
 * The session's latest assistant result, read once when an expanded row mounts.
 * A running session also offers its "tell me when there is a result" bell.
 */
export function PetSessionLatestResult({
  sessionId,
  running = false,
}: {
  sessionId: string;
  running?: boolean;
}) {
  const { t } = useT();
  const [result, setResult] = React.useState<LatestResultState>({ status: "loading" });
  React.useEffect(() => {
    const read = window.codeshell.pet.getLatestResult;
    if (!read) {
      setResult({ status: "error" });
      return;
    }
    let current = true;
    setResult({ status: "loading" });
    void read(sessionId).then(
      (value) => current && setResult({ status: "loaded", value }),
      () => current && setResult({ status: "error" }),
    );
    return () => {
      current = false;
    };
  }, [sessionId]);
  return (
    <div
      data-pet-work-latest-result={sessionId}
      className="max-h-48 overflow-y-auto rounded-md bg-muted/50 p-2"
    >
      {result.status === "loading" ? (
        <p className="text-xs text-muted-foreground">{t("pet.work.latestResultLoading")}</p>
      ) : result.status === "error" ? (
        <p className="text-xs text-muted-foreground">{t("pet.work.latestResultError")}</p>
      ) : result.value ? (
        <>
          <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
            {result.value.text}
          </p>
          {result.value.truncated && (
            <p className="mt-1 text-[11px] text-muted-foreground/80">
              {t("pet.work.latestResultTruncated")}
            </p>
          )}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t("pet.work.latestResultEmpty")}</p>
      )}
      {running && <SessionNoticeBell showLabel sessionId={sessionId} />}
    </div>
  );
}

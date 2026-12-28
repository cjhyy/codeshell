import { useEffect } from "react";
import { useT } from "../i18n";
import { onSessionsRestored } from "../session-connection";
import { useToast } from "../ui/ToastProvider";

/** The history keeps the detail of a notice, so a long list is cut there. */
const NAMED = 20;

/** Tells the user that Sessions come back after their directory was lost, and
 * which of them did not. */
export function useSessionsRestoredToast() {
  const { t } = useT();
  const toast = useToast();
  useEffect(
    () =>
      onSessionsRestored(({ more, restored, refused, legacy, replaced, physical }) => {
        if (more) return toast({ message: t("misc.session.restoring"), durationMs: 8_000 });
        const detail = [
          replaced && t("misc.session.restoreKept"),
          !physical && restored > 0 && t("misc.session.restoreLost"),
          ...refused
            .slice(0, NAMED)
            .map(({ sessionId, reason }) => `${sessionId}: ${t(`misc.session.refused.${reason}`)}`),
          refused.length > NAMED && "…",
          legacy > 0 && t("misc.session.restoreLegacy", { count: legacy }),
        ].filter(Boolean);
        toast({
          message: refused.length
            ? t("misc.session.restoredPartly", { count: restored, refused: refused.length })
            : t("misc.session.restored", { count: restored }),
          ...(detail.length && { detail: detail.join("\n") }),
          variant: refused.length ? "error" : "success",
          // It says what is missing, so it waits for the user.
          durationMs: refused.length ? 0 : 8_000,
        });
      }),
    [t, toast],
  );
}

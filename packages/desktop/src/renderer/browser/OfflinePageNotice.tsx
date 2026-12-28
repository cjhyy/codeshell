import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";

/** Above a local page that runs without the network. */
export function OfflinePageNotice({ onAllow }: { onAllow(): void }) {
  const { t } = useT();
  return (
    <div
      role="status"
      className="flex min-w-0 shrink-0 items-center justify-between gap-3 border-b border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground"
    >
      <span className="min-w-0">{t("panels.common.offlinePage")}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 shrink-0 px-2 text-xs"
        onClick={onAllow}
      >
        {t("panels.common.allowNetworkOnce")}
      </Button>
    </div>
  );
}

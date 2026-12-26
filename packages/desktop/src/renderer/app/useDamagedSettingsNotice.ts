import { useRef, useState } from "react";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";

// Written by Core's DamagedFileError. IPC and the Host port both keep it in the
// text, which is all that crosses the context bridge.
const MARKER = "DamagedFileError: ";

/** Tell this window, once per file, that a settings file is damaged. */
export function useDamagedSettingsNotice() {
  const toast = useToast();
  const { t } = useT();
  const latest = useRef({ toast, t });
  latest.current = { toast, t };
  const [notice] = useState(() => {
    const reported = new Set<string>();
    return {
      /** False for any other error. */
      report(error: unknown): boolean {
        const text = error instanceof Error ? error.message : String(error);
        const at = text.indexOf(MARKER);
        if (at < 0) return false;
        const detail = text.slice(at + MARKER.length);
        const file = detail.split(" is damaged: ", 1)[0]!;
        if (!reported.has(file)) {
          reported.add(file);
          latest.current.toast({
            message: latest.current.t("misc.app.settingsDamaged", { file }),
            detail,
            variant: "error",
          });
        }
        return true;
      },
      /** Every file could be read: name one again if it breaks later. */
      reset: () => reported.clear(),
    };
  });
  return notice;
}

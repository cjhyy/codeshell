import { Button } from "@/components/ui/button";
import { useT, type TFunction } from "../../i18n";
import type { ModelOption } from "../../chat/ModelPill";
import { INVALID_PET_MODEL_KEY } from "@cjhyy/code-shell-pet/browser";
import type { FocusAutoSettings } from "./useFocusOrganizeSettings";

/**
 * The model the line names: Mimi's (by its label when her list has it), the
 * chosen one by its label, or that the chosen one is gone.
 */
function modelText(
  t: TFunction,
  { modelKey, mimiModelKey }: FocusAutoSettings,
  options: readonly ModelOption[],
): string {
  // The app marks a model key it cannot resolve with an empty provider.
  if ((modelKey ?? mimiModelKey) === INVALID_PET_MODEL_KEY) return t("focus.auto.modelGone");
  const usable = options.filter((option) => option.provider !== "");
  if (modelKey === undefined) {
    const mimi = usable.find((option) => option.key === mimiModelKey);
    return mimi ? t("focus.auto.mimiModelNamed", { model: mimi.label }) : t("focus.auto.mimiModel");
  }
  // No list yet: say a model was chosen, never that it is gone.
  if (usable.length === 0) return t("focus.auto.chosenModel");
  const chosen = usable.find((option) => option.key === modelKey);
  return chosen ? t("focus.auto.model", { model: chosen.label }) : t("focus.auto.modelGone");
}

/**
 * Under the Focus header: whether organizing also runs by itself, when and
 * with which model, and the way to Mimi settings › 记忆 to change it.
 */
export function FocusAutoOrganize({
  settings,
  modelOptions = [],
  onChange,
}: {
  /** Null while unread or unreadable: no line. */
  settings: FocusAutoSettings | null;
  modelOptions?: readonly ModelOption[];
  onChange?: () => void;
}) {
  const { t } = useT();
  if (!settings) return null;
  return (
    <div
      data-focus-auto={settings.enabled ? "on" : "off"}
      className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
    >
      <span className="min-w-0 break-words">
        {settings.enabled
          ? t("focus.auto.on", {
              time: settings.time,
              model: modelText(t, settings, modelOptions),
            })
          : t("focus.auto.off")}
      </span>
      {onChange && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-focus-auto-change="true"
          aria-label={t("focus.auto.changeAria")}
          className="h-6 px-1.5 text-[11px]"
          onClick={onChange}
        >
          {t("focus.auto.change")}
        </Button>
      )}
    </div>
  );
}

import React from "react";
import {
  MIMI_COMPANION_QUICK_SIZES,
  type MimiCompanionState,
} from "../../../shared/mimi-companion";
import { useT } from "../../i18n";

/** The character's context menu: follow again, dock, size, stop/resume, close.
 * Every item is a request to the host; the character enforces nothing. */
export function CompanionMenu(props: {
  state: MimiCompanionState;
  menuRef: React.RefObject<HTMLDivElement | null>;
  close(): void;
}) {
  const { state, close } = props;
  const { t } = useT();
  const item = (label: string, run: () => void, extra: Record<string, string> = {}) => (
    <button
      type="button"
      role="menuitem"
      {...extra}
      onClick={() => {
        run();
        close();
      }}
    >
      {label}
    </button>
  );
  const held = state.control?.stopped || state.control?.foregroundHeld;
  return (
    <div
      ref={props.menuRef}
      className="mimi-companion__menu"
      role="menu"
      aria-label={t("pet.companion.menuLabel")}
    >
      {item(t("pet.companion.resumeFollowing"), () => window.mimiCompanion.resumeFollowing())}
      {item(t("pet.companion.dock"), () => window.mimiCompanion.presence("dock"), {
        "data-mimi-presence": "dock",
      })}
      <div className="mimi-companion__sizes" role="group" aria-label={t("pet.companion.sizes")}>
        {MIMI_COMPANION_QUICK_SIZES.map((option) => (
          <button
            key={option.size}
            type="button"
            role="menuitemradio"
            aria-checked={(state.chosenSize ?? state.size) === option.size}
            aria-label={t("pet.companion.sizeAria", {
              name: t(`pet.companion.size.${option.name}`),
              size: option.size,
            })}
            onClick={() => {
              window.mimiCompanion.resize(option.size);
              close();
            }}
          >
            {t(`pet.companion.size.${option.name}`)}
          </button>
        ))}
      </div>
      {held
        ? item(t("pet.companion.resumeComputer"), () => window.mimiCompanion.resumeComputer())
        : item(t("pet.companion.stopComputer"), () => window.mimiCompanion.stopComputer())}
      {item(t("pet.companion.close"), () => window.mimiCompanion.presence("close"), {
        "data-mimi-presence": "close",
      })}
    </div>
  );
}

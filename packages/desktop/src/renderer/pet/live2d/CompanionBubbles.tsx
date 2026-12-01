import React from "react";
import type { MimiCompanionApi, MimiCompanionState } from "../../../shared/mimi-companion";
import { useT } from "../../i18n";
import { spriteCharacter } from "./sprite-characters";

/** The work badge over her head: what needs the human first, then finished
 * work not yet seen, else a quiet "busy" dot. Opens the shared work list. */
export function CompanionBadge(props: {
  attention: NonNullable<MimiCompanionState["attention"]>;
  interaction: MimiCompanionApi["interaction"];
  onError(message: string): void;
}) {
  const { attention, interaction } = props;
  const { t } = useT();
  const count = attention.needsAction + attention.unread;
  return (
    <button
      type="button"
      className="mimi-companion__badge"
      data-attention={
        attention.needsAction > 0 ? "needs-action" : attention.unread > 0 ? "unread" : "running"
      }
      aria-label={
        count > 0 ? t("pet.companion.attentionCount", { count }) : t("pet.companion.attentionNone")
      }
      onPointerEnter={() => interaction("hover")}
      onPointerLeave={() => interaction("leave")}
      onClick={() => {
        void window.mimiCompanion
          .openActivity()
          .catch(() => props.onError(t("pet.companion.activityUnavailable")));
      }}
    >
      {count > 0 ? (count > 99 ? "99+" : count) : null}
    </button>
  );
}

/** Dropped on another app's window: offer to look at it in the chat. */
export function CompanionHandoff(props: {
  state: MimiCompanionState;
  interaction: MimiCompanionApi["interaction"];
  onError(message: string): void;
}) {
  const { state, interaction } = props;
  const { t } = useT();
  const name = spriteCharacter(state.appearance).name;
  const answer = (accept: boolean) => {
    void window.mimiCompanion
      .handoff(accept)
      .catch(() => props.onError(t("pet.companion.chatUnavailable")));
    if (!accept) interaction("leave");
  };
  return (
    <div
      className="mimi-companion__handoff"
      role="dialog"
      aria-label={t("pet.companion.handoffLabel", { name })}
      onPointerEnter={() => interaction("hover")}
      onPointerLeave={() => interaction("leave")}
    >
      <p>{t("pet.companion.handoffPrompt", { name, app: state.handoff?.app ?? "" })}</p>
      <div>
        <button type="button" onClick={() => answer(true)}>
          {t("pet.companion.handoffAccept")}
        </button>
        <button type="button" onClick={() => answer(false)}>
          {t("pet.companion.handoffDecline")}
        </button>
      </div>
    </div>
  );
}

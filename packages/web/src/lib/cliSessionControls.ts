import { loadUILanguage, type UILanguage } from "./uiLanguage.js";
import { translate, type WebTranslateParams } from "../i18n/translate.js";
import type { RemoteApp } from "../hooks/useRemoteApp.js";

/** One gate for both room settings; the Host remains the authority on changes. */
type RoomControls = Pick<
  RemoteApp,
  | "status"
  | "activeRoom"
  | "outputHistoryFailed"
  | "ccModeRequest"
  | "approvals"
  | "chat"
  | "turnQueue"
> & { loading: { roomHistory?: boolean } };

export function cliSessionControlBlock(
  app: RoomControls,
  language: UILanguage = loadUILanguage(),
): string | undefined {
  const reason = (
    key: keyof typeof import("../i18n/mobile.js").mobile.zh.mobile.cliControls,
    params?: WebTranslateParams,
  ) => translate(language, `mobile.cliControls.${key}`, params);
  if (app.status !== "online") return reason("connect");
  const room = app.activeRoom;
  if (!room) return reason("loadingSettings");
  if (room.observing) return reason("observe");
  if (app.outputHistoryFailed) return reason("recoverHistory");
  if (app.ccModeRequest?.switching)
    return app.ccModeRequest.modelKey !== undefined
      ? reason("switchingModel")
      : reason("switchingPermission");
  if (app.loading.roomHistory) return reason("loadingHistory");
  if (app.approvals.some((approval) => approval.roomId === room.id && !approval.asynchronous))
    return reason("pendingApprovals");
  if (app.chat.run === "running" || app.chat.run === "waiting") return reason("activeTask");
  const queued = app.turnQueue?.entries.length ?? 0;
  if (queued) return reason("queued", { queued });
  return undefined;
}

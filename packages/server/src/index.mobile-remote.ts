/** Mobile HTTP/WebSocket transport, rooms, uploads, pairing, and tunnels. */
export * from "./mobile-remote/access-passcode.js";
export type {
  AccountRelayAccessProvider,
  AccountRelayBinding,
  AccountRelayProject,
} from "./mobile-remote/account-relay-access.js";
export * from "./mobile-remote/cloudflared-binary.js";
export * from "./mobile-remote/mobile-attachments.js";
export {
  isRoomApprovalDecision,
  parseMobileClientEvent,
} from "./mobile-remote/mobile-client-event-validator.js";
export * from "./mobile-remote/mobile-chat-turn.js";
export {
  parseMobileWorkSessionInput,
  type MobileSessionInputFields,
} from "./mobile-remote/session-input-fields.js";
export * from "./mobile-remote/mobile-history.js";
export { isMobileImage } from "./mobile-remote/mobile-limits.js";
export * from "./mobile-remote/mobile-run-dispatch.js";
export * from "./mobile-remote/mobile-static.js";
export * from "./mobile-remote/mobile-upload-service.js";
export * from "./mobile-remote/pairing.js";
export * from "./mobile-remote/pending-approvals.js";
export * from "./mobile-remote/push-gateway.js";
export * from "./mobile-remote/remote-host-manager.js";
export * from "./external-room-compat.js";
export {
  RoomHistoryReader, RoomManager, RoomBusyError, RoomInputAcceptedError,
  RoomStateChangedError, ROOM_INPUT_ACCEPTED, isValidRoomId,
  buildAskUserUpdatedInput, askUserPrompt, roomTurnText, stripRoomAttachmentBlock,
  roomProcessLauncher,
  type RoomHistoryPage, type RoomHistoryRequest, type RoomPermissionMode,
  type RoomKind, type LinkedSessionTarget, type RoomMeta, type RoomOpenStatus,
  type RoomBusyReason, type RoomSessionOpenPlan, type RoomSessionOpenResult,
  type RoomMessage, type RoomInputReceipt, type RoomAgent, type RoomAgentFactory,
  type RoomManagerOptions,
} from "@cjhyy/code-shell-host/external-rooms";
export * from "./mobile-remote/trusted-device-store.js";
export * from "./mobile-remote/tunnel-manager.js";
export * from "./mobile-remote/turn-queue.js";
export * from "./mobile-remote/types.js";
export * from "./mobile-remote/viewer-identity.js";

export { desktopDefaultPermission } from "./mobile-remote/desktop-permission.js";

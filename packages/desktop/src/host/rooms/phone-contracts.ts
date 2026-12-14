import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";

export type AuthenticatedRoomPhoneEvent = MobileClientEvent & {
  deviceId?: string;
  viewerId?: string;
};

export interface RoomPhoneTransport {
  sendToViewer(viewerId: string, event: MobileServerEvent): void;
  sendToDevice(deviceId: string, event: MobileServerEvent): void;
  broadcast(event: MobileServerEvent): void;
  hasAuthenticatedViewer(viewerId: string, deviceId: string): boolean;
}

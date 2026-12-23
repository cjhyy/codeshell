import { RoomRecovery as SessionRoomRecovery } from "../session/client.js";
export type { WriterCheck } from "../session/client.js";

export class RoomRecovery extends SessionRoomRecovery {
  constructor() {
    super((callback, delay) => {
      const timer = setTimeout(callback, delay);
      return () => clearTimeout(timer);
    });
  }
}

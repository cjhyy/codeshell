import type { RemoteHostManager } from "@cjhyy/code-shell-server/mobile-remote";
import type { PowerSaveBlocker } from "electron";

export function bindMobileKeepAwake(
  remote: Pick<RemoteHostManager, "on" | "off" | "onlineDeviceIds">,
  blocker: Pick<PowerSaveBlocker, "start" | "stop">,
  onError: (error: unknown) => void,
): () => void {
  let blockerId: number | undefined;
  const update = (ids: string[]) => {
    try {
      if (ids.length && blockerId === undefined) {
        blockerId = blocker.start("prevent-app-suspension");
      } else if (!ids.length && blockerId !== undefined) {
        blocker.stop(blockerId);
        blockerId = undefined;
      }
    } catch (error) {
      onError(error);
    }
  };
  remote.on("online-change", update);
  update(remote.onlineDeviceIds());
  return () => {
    remote.off("online-change", update);
    update([]);
  };
}

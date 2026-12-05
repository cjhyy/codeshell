import type { DesktopHostClient } from "./desktop-host-client.js";
import type { IpcRenderer } from "electron";
import type { ProfileMemoryPromotionApi } from "../shared/profile-memory-promotion.js";

export function createProfileMemoryPromotionApi(
  ipc: Pick<IpcRenderer, "invoke">,
  host?: Pick<DesktopHostClient, "writeWorkbench">,
): ProfileMemoryPromotionApi {
  return {
    previewProfileMemoryPromotion: (input) => {
      const legacy = () => ipc.invoke("memory:previewProfilePromotion", input);
      return host ? host.writeWorkbench("memory/previewProfilePromotion", input, legacy) : legacy();
    },
    commitProfileMemoryPromotion: (input) => {
      const legacy = () => ipc.invoke("memory:commitProfilePromotion", input);
      return host ? host.writeWorkbench("memory/commitProfilePromotion", input, legacy) : legacy();
    },
  };
}

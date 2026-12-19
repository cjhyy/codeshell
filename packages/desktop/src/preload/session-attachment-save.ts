import type { IpcRenderer } from "electron";
import type { SessionAttachmentSaveBridge } from "../shared/session-attachment-save";

/** Saves one registered session original; the picked path never reaches the page. */
export function sessionAttachmentSaveBridge(
  ipc: Pick<IpcRenderer, "invoke">,
): SessionAttachmentSaveBridge {
  const step = (name: "pick" | "commit" | "release", value: unknown) =>
    ipc.invoke("sessionAttachments:save", name, value);
  return {
    pick: (address) => step("pick", address),
    commit: (ticket) => step("commit", ticket),
    release: (ticket) => step("release", ticket),
  };
}

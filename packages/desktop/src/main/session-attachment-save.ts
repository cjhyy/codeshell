import type { IpcMainInvokeEvent, WebContents } from "electron";
import type { DesktopHostIdentity } from "../shared/desktop-host-protocol.js";
import type {
  SessionAttachmentPick,
  SessionAttachmentWrite,
} from "../shared/session-attachment-save.js";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";

type Sender = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;
type Picked = { caller: DesktopHostIdentity; filePath: string; release(): void };

export interface SessionAttachmentSaveDeps {
  host: {
    callBusiness: CallShellBusiness;
    documentSignal(event: Sender): AbortSignal;
    workbenchIdentity(event: Sender): DesktopHostIdentity;
  };
  showSaveDialog(
    sender: WebContents,
    defaultPath: string,
  ): Promise<{ canceled: boolean; filePath?: string }>;
}

const MAX_PICKED = 16;

/**
 * Saves one registered session original. The renderer names the Item
 * attachment and later confirms its click; the picked path stays here and
 * only the Host, after rechecking the caller's own read, writes the bytes.
 */
export function sessionAttachmentSaves(deps: SessionAttachmentSaveDeps) {
  const { host } = deps;
  const picked = new Map<string, Picked>();
  const current = (event: Sender, caller: DesktopHostIdentity) => {
    try {
      return host.workbenchIdentity(event) === caller;
    } catch {
      return false;
    }
  };
  const releaser = (caller: DesktopHostIdentity, ticket: string) => () =>
    void host
      .callBusiness("sessionAttachments/release", { caller, ticket }, AbortSignal.timeout(10_000))
      .catch(() => undefined);
  const take = (event: Sender, ticket: unknown) => {
    const caller = host.workbenchIdentity(event);
    const entry = typeof ticket === "string" ? picked.get(ticket) : undefined;
    if (!entry || entry.caller !== caller) return;
    picked.delete(ticket as string);
    return entry;
  };
  return {
    async pick(event: Sender, address: unknown): Promise<SessionAttachmentPick> {
      const signal = host.documentSignal(event);
      const caller = host.workbenchIdentity(event);
      const prepared = await host.callBusiness(
        "sessionAttachments/prepare",
        { caller, address },
        signal,
      );
      if (prepared.status !== "ok") return { status: prepared.status };
      const { ticket } = prepared;
      const release = releaser(caller, ticket);
      let chosen: { canceled: boolean; filePath?: string };
      try {
        signal.throwIfAborted();
        chosen = await deps.showSaveDialog(event.sender, prepared.name);
      } catch (error) {
        release();
        throw error;
      }
      if (signal.aborted || !current(event, caller)) {
        release();
        return { status: "denied" };
      }
      if (chosen.canceled || !chosen.filePath) {
        release();
        return { status: "cancelled" };
      }
      if (picked.size >= MAX_PICKED) {
        const [oldest, entry] = picked.entries().next().value!;
        picked.delete(oldest);
        entry.release();
      }
      picked.set(ticket, { caller, filePath: chosen.filePath, release });
      signal.addEventListener(
        "abort",
        () => {
          if (picked.get(ticket)?.caller === caller && picked.delete(ticket)) release();
        },
        { once: true },
      );
      return { status: "picked", ticket };
    },
    async commit(event: Sender, ticket: unknown): Promise<SessionAttachmentWrite> {
      const signal = host.documentSignal(event);
      const entry = take(event, ticket);
      if (!entry) return { status: "denied" };
      return host.callBusiness(
        "sessionAttachments/write",
        { caller: entry.caller, ticket: ticket as string, filePath: entry.filePath },
        signal,
      );
    },
    async release(event: Sender, ticket: unknown): Promise<void> {
      take(event, ticket)?.release();
    },
  };
}

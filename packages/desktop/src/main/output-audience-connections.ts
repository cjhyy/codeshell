import type { BrowserWindow, WebFrameMain } from "electron";
import type { OutputAudiences, AudienceOutput, MobileOutput } from "../shared/output-audiences.js";

/** Main owns the connection and document grants. Host chooses which connections receive a frame. */
export class OutputAudienceConnections {
  private next = 0;
  private viewers = new Set<string>();
  private session?: string;
  private readonly windows = new Map<
    number,
    { frame: WebFrameMain; authorized(): boolean; revision: number }
  >();
  private mobileSink?: (output: MobileOutput, viewers: ReadonlySet<string>) => void;

  constructor(
    private readonly update: (bindings: OutputAudiences) => void,
    private readonly owner: (id: string) => number | undefined,
  ) {}

  setMobileSink(sink: (output: MobileOutput, viewers: ReadonlySet<string>) => void): void {
    this.mobileSink = sink;
  }

  setViewers(ids: readonly string[]): void {
    if (this.viewers.size === ids.length && ids.every((id) => this.viewers.has(id))) return;
    this.viewers = new Set(ids);
    this.sync();
  }

  setMimiSession(id: string): void {
    if (id === this.session) return;
    this.session = id;
    for (const binding of this.windows.values()) binding.revision = ++this.next;
    this.sync();
  }

  attach(window: BrowserWindow, allowed: () => boolean): void {
    const contents = window.webContents;
    const id = contents.id;
    const remove = () => {
      if (this.windows.delete(id)) this.sync();
    };
    const bind = () => {
      if (window.isDestroyed() || !allowed()) {
        remove();
        return;
      }
      const frame = contents.mainFrame;
      const authorized = () =>
        !window.isDestroyed() && !frame.isDestroyed() && contents.mainFrame === frame && allowed();
      this.windows.set(id, { frame, authorized, revision: ++this.next });
      this.sync();
    };
    contents.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument) remove();
    });
    contents.on("did-finish-load", bind);
    contents.on("render-process-gone", remove);
    window.once("closed", remove);
    bind();
  }

  private sync(): void {
    this.update({
      viewers: [...this.viewers],
      mimiSessionId: this.session,
      windows: [...this.windows].map(([id, binding]) => ({ id, revision: binding.revision })),
    });
  }

  deliver(outputs: AudienceOutput[]): void {
    for (const delivery of outputs) {
      try {
        if (delivery.target === "mimi") {
          const binding = this.windows.get(delivery.id);
          if (
            delivery.envelope.sessionId === this.session &&
            binding?.revision === delivery.revision &&
            binding.authorized()
          )
            binding.frame.send("agent:streamEvent", delivery.envelope);
        } else {
          const { output } = delivery;
          if (output.type === "owned" && this.owner(output.sessionId) !== output.ownerWebContentsId)
            continue;
          const current = new Set(delivery.viewers.filter((id) => this.viewers.has(id)));
          if (current.size) this.mobileSink?.(output, current);
        }
      } catch {
        // A disconnected native socket or frame cannot suppress another recipient.
      }
    }
  }
}

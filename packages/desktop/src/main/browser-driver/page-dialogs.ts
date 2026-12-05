import { randomUUID } from "node:crypto";
import type { BrowserPageDialog, BrowserResult } from "@cjhyy/code-shell-core";

const blocked =
  "A page dialog interrupted the operation. Observe its current state before continuing. Check the result of the preceding action before repeating it.";

/** One instance per granted debugger connection. A ref never transfers between targets. */
export class PageDialogs {
  private pending?: { dialog: BrowserPageDialog; session?: string; responding: boolean };
  private opened = new AbortController();
  constructor(
    private readonly allowed: (origin: string) => boolean,
    private readonly respond: (
      accept: boolean,
      text: string | undefined,
      session?: string,
    ) => Promise<unknown>,
  ) {}

  opening(type: BrowserPageDialog["type"], message: string, url: string, session?: string) {
    if (!["alert", "confirm", "prompt", "beforeunload"].includes(type)) return;
    let origin = "null";
    try {
      origin = new URL(url).origin;
    } catch {
      /* Opaque document */
    }
    this.pending = {
      dialog: { ref: randomUUID(), type, message: String(message).slice(0, 2048), origin },
      session,
      responding: false,
    };
    this.opened.abort(new Error(blocked));
    this.opened = new AbortController();
  }
  closing(session?: string) {
    if (this.pending?.session === session) this.pending = undefined;
  }
  get current(): BrowserPageDialog | undefined {
    const dialog = this.pending?.dialog;
    return dialog && this.allowed(dialog.origin) ? dialog : undefined;
  }
  /** Resume the caller as soon as the renderer blocks, without running queued actions. */
  async interruptible<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending) throw new Error(blocked);
    const { signal } = this.opened;
    let interrupt!: () => void;
    const opening = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener("abort", interrupt, { once: true });
    });
    try {
      return await Promise.race([opening, operation()]);
    } finally {
      signal.removeEventListener("abort", interrupt);
    }
  }
  async answer(ref: string, accept: boolean, text?: string): Promise<BrowserResult> {
    const pending = this.pending;
    if (!pending || this.current?.ref !== ref || pending.responding)
      return {
        ok: false,
        code: "STALE_SNAPSHOT",
        detail: "This dialog is no longer available. Observe the page again.",
      };
    if (
      typeof accept !== "boolean" ||
      (text !== undefined &&
        (!accept ||
          pending.dialog.type !== "prompt" ||
          typeof text !== "string" ||
          text.length > 4096))
    )
      return {
        ok: false,
        detail: "Text is only supported when accepting a prompt (up to 4096 characters).",
      };
    pending.responding = true;
    try {
      await this.respond(accept, text, pending.session);
      if (this.pending === pending) this.pending = undefined;
      return { ok: true, code: "OK" };
    } catch {
      if (this.pending === pending) {
        pending.dialog = { ...pending.dialog, ref: randomUUID() };
        pending.responding = false;
      }
      return {
        ok: false,
        detail: "Dialog response could not be confirmed. Observe the page again.",
      };
    }
  }
}

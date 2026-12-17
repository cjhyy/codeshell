import {
  sessionItemLimits as limits,
  sessionV3Notifications,
} from "@cjhyy/code-shell-core/session-v2";
import type { DirectoryNotice, LiveNotice } from "@cjhyy/code-shell-host/session-v2";

/** Directory and session streams share the socket's write completions. Never
 * count a reply, or the resync itself, as another outstanding notification. */
export class SessionNoticeFlow {
  private pending = 0;
  private paused = false;
  private closed = false;
  constructor(
    private opts: {
      current(): boolean;
      backlogged(): boolean;
      mobile?: boolean;
      write(line: string, drained: () => void): boolean;
      retire(): void;
    },
  ) {}
  private line(notice: DirectoryNotice | LiveNotice) {
    return JSON.stringify(
      this.opts.mobile
        ? { type: "session.v2.notification", ...notice }
        : { jsonrpc: "2.0", ...notice },
    );
  }
  close() {
    this.closed = true;
  }
  private drain() {
    if (!this.paused || this.pending || this.closed || !this.opts.current()) return;
    this.paused = false;
    this.opts.write(
      this.line({ method: "host/streamResync", params: { sessionIds: [] } }),
      () => {},
    );
  }
  resync() {
    if (this.closed || this.paused) return;
    this.paused = true;
    this.opts.retire();
    this.drain();
  }
  send(notice: DirectoryNotice | LiveNotice): boolean {
    if (this.closed || this.paused || !this.opts.current()) return false;
    if (notice.method === "host/streamResync") {
      this.resync();
      return true;
    }
    const line = this.line(notice);
    if (
      this.pending >= limits.notificationBacklog ||
      this.opts.backlogged() ||
      Buffer.byteLength(line) > limits.pageBytes ||
      !Object.hasOwn(sessionV3Notifications, notice.method) ||
      !sessionV3Notifications[notice.method].safeParse(notice.params).success
    ) {
      this.resync();
      return false;
    }
    this.pending++;
    if (
      !this.opts.write(line, () => {
        this.pending--;
        this.drain();
      })
    ) {
      this.pending--;
      this.resync();
      return false;
    }
    return true;
  }
}

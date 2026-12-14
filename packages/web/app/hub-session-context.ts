/** Shown when input is refused because the Session's history is not on screen. */
export const unreadHistoryNote =
  "此会话的已有记录尚未读取成功，暂不发送。已重新读取，显示记录后请再发送；草稿和附件已保留。";

/**
 * Which Session this page may continue without first reading its Host
 * history. The invariant: new input goes to a Session only while the context
 * on screen is its whole known context.
 *
 * - A pure draft (started on this page, never accepted, listed or run by the
 *   Host) has no Host context: its empty view is complete.
 * - Any other Session (a later catalog page, a link, or one of this page's
 *   own conversations once the Host took it) needs its history read for the
 *   current selection, or the input sent from this selection on screen.
 * - Selecting another Session, or clearing the view (another Host or
 *   project, an invalidated record), forgets what was shown.
 */
export class HubSessionContext {
  private readonly startedHere = new Set<string>();
  private readonly onHost = new Set<string>();
  private shown: string | null = null;

  constructor(initial?: string) {
    if (initial) this.startedHere.add(initial);
  }

  /** A new conversation created on this page. */
  start(id: string): void {
    this.startedHere.add(id);
    this.shown = null;
  }

  /** The Host accepted input for, or returned history of, this Session. */
  confirm(id: string): void {
    this.onHost.add(id);
  }

  isPureDraft(id: string, knownToHost: boolean): boolean {
    return this.startedHere.has(id) && !this.onHost.has(id) && !knownToHost;
  }

  /** Its context is on screen: history read for, or input sent from, this selection. */
  show(id: string): void {
    this.shown = id;
  }

  /** Another Session is selected, or the view was cleared. */
  forget(): void {
    this.shown = null;
  }

  needsHistory(id: string, knownToHost: boolean): boolean {
    return this.shown !== id && !this.isPureDraft(id, knownToHost);
  }
}

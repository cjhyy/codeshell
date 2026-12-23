import { compareOutputCursors } from "./outputJournalRecovery.js";

/**
 * Bounded display-coverage proof, independent of the evictable Main event suffix.
 * Streamed deltas are live-only (journaled later as merged runs), so an
 * uncursored delta is not unpaired output.
 */
const visible = new Set([
  "session_started",
  "stream_request_start",
  "tool_use_start",
  "tool_result",
  "tool_summary",
  "tombstone",
  "assistant_message",
  "turn_complete",
  "goal_set",
  "goal_updated",
  "goal_cleared",
  "goal_progress",
  "task_update",
  "agent_start",
  "agent_end",
  "background_agent_completed",
  "context_compact",
  "error",
  "session_user_message",
  "steer_injected",
]);
function validCursor(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value))
    return false;
  try {
    const cursor = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    return (
      typeof cursor.identity === "string" &&
      typeof cursor.hash === "string" &&
      /^[a-f0-9]{64}$/.test(cursor.identity) &&
      /^[a-f0-9]{64}$/.test(cursor.hash) &&
      Number.isSafeInteger(cursor.sequence) &&
      cursor.sequence > 0 &&
      Number.isSafeInteger(cursor.offset) &&
      cursor.offset > 0
    );
  } catch {
    return false;
  }
}
export class OutputCoverage {
  private lastCursor?: string;
  private blocked = false;
  private overflowed = false;
  private readonly inputs = new Set<string>();

  /** Stage observation before a Host publication; failure can discard this copy. */
  copy(): OutputCoverage {
    const proof = new OutputCoverage();
    proof.lastCursor = this.lastCursor;
    proof.blocked = this.blocked;
    proof.overflowed = this.overflowed;
    for (const id of this.inputs) proof.inputs.add(id);
    return proof;
  }
  observe(raw: unknown): void {
    if (this.overflowed) return;
    const event = raw as {
      type?: string;
      outputCursor?: unknown;
      runId?: unknown;
      clientMessageId?: unknown;
      agentId?: unknown;
      injected?: unknown;
      authority?: unknown;
      outputRecovery?: unknown;
    } | null;
    if (!event) return;
    if (event.outputCursor !== undefined) {
      const order = validCursor(event.outputCursor)
        ? this.lastCursor
          ? compareOutputCursors(event.outputCursor, this.lastCursor)
          : 1
        : undefined;
      if (order === undefined || order <= 0) {
        this.discardProof();
        return;
      }
      this.lastCursor = event.outputCursor as string;
      // A new Run does not remove historical errors or the current Goal from
      // the display reducer. Only explicit coverage can release their barrier.
      return;
    }
    if (!event.type || !visible.has(event.type)) return;
    // The notice that recording failed is not itself unrecorded output. It is
    // never journaled, so counting it would make every such failure permanent.
    if (
      event.outputRecovery === "incomplete" &&
      (event.type === "error" || event.type === "turn_complete")
    )
      return;
    if (
      ["session_user_message", "steer_injected"].includes(event.type) &&
      (event.agentId ||
        event.injected === true ||
        ["agent", "system", "policy"].includes(String(event.authority)))
    )
      return;
    if (event.type === "session_user_message") {
      const id = event.clientMessageId;
      if (typeof id !== "string" || !id.trim() || id.length > 512) this.blocked = true;
      else this.inputs.add(id);
      if (this.inputIds.length > 128 || this.memoryBytes > 32 * 1024) this.discardProof();
    } else this.blocked = true;
  }
  acknowledgeInputs(ids: readonly string[]): void {
    for (const id of ids) this.inputs.delete(id);
  }
  get inputIds(): string[] {
    return [...this.inputs];
  }
  get incomplete(): boolean {
    return this.blocked || this.overflowed;
  }
  get memoryBytes(): number {
    return this.inputIds.reduce((sum, id) => sum + new TextEncoder().encode(id).length, 0);
  }
  discardProof(): void {
    // Overflow never silently forgets a required identity or becomes success.
    this.overflowed = true;
    this.inputs.clear();
  }
}

/** Validate the authoritative final coverage join without exposing a partial candidate. */
export function assertOutputCoverage(
  proof: {
    unpaired?: boolean;
    inputIds?: string[];
    incarnation?: string;
    journalIdentity?: string;
  },
  page: { coverageIdentity?: string; coverageStart?: string },
  hasInput: (id: string) => boolean,
  options: { requireIdentity?: boolean } = {},
): void {
  if (proof.unpaired) throw new Error("Output recovery contains unpaired visible output");
  if (
    page.coverageIdentity !== undefined &&
    options.requireIdentity !== false &&
    (proof.incarnation === undefined || proof.journalIdentity === undefined)
  )
    throw new Error("Output recovery Session incarnation proof is unavailable");
  if (proof.incarnation !== undefined && proof.incarnation !== page.coverageIdentity)
    throw new Error("Output recovery Session incarnation changed");
  if (proof.journalIdentity !== undefined) {
    let pin: unknown;
    try {
      pin = JSON.parse(atob((page.coverageStart ?? "").replace(/-/g, "+").replace(/_/g, "/"))).hash;
    } catch {
      throw new Error("Output recovery journal pin is unpaired");
    }
    if (pin !== proof.journalIdentity) throw new Error("Output recovery journal pin changed");
  }
  const ids = proof.inputIds ?? [];
  if (
    !Array.isArray(ids) ||
    ids.length > 128 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 512) ||
    ids.reduce((sum, id) => sum + new TextEncoder().encode(id).length, 0) > 32 * 1024
  )
    throw new Error("Output recovery input identities are unpaired");
  if (ids.some((id) => !hasInput(id)))
    throw new Error("Output recovery input has no recorded anchor");
}

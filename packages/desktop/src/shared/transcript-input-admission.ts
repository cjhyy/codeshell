/** Folded pages and the raw-event context picker use the same physical input
 * identity. Only a later marker in this snapshot can admit an attempt. */
export class TranscriptInputAdmissions {
  private readonly markers = new Map<string, number>();

  observe(event: { type: string; data?: Record<string, unknown> } | null, index: number): void {
    if (event?.type !== "run_input_admitted") return;
    const id = event.data?.inputEventId;
    if (typeof id === "string" && id) this.markers.set(id, index);
  }

  pending(event: { type: string; id: string; data: Record<string, unknown> }, index: number) {
    return (
      event.type === "message" &&
      event.data.role === "user" &&
      event.data.pendingRunInput === true &&
      (this.markers.get(event.id) ?? -1) <= index
    );
  }
}

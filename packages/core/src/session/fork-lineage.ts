/** Provenance for a user-visible session fork. Optional on legacy sessions. */
export interface SessionForkLineage {
  sessionId: string;
  /** `selection` copies hand-picked source ranges verbatim; they may be non-adjacent. */
  mode: "full" | "summary" | "selection";
  fromEventId?: string;
  throughEventId?: string;
  sourceEventCount: number;
  createdAt: number;
}

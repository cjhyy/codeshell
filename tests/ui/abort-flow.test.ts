/**
 * Abort-flow integration — exercises the Phase 2/3 collaboration between
 * QueryGuard and chatStore on user-cancel:
 *  - commitInterruptedStreaming captures the partial assistant text + suffix
 *  - the Host's answer to the stop flips the guard to idle
 *  - a "late chunk" arriving after that does NOT cause a double-commit
 *    because the streaming flag is already cleared.
 */
import { test, expect } from "bun:test";
import { chatStore } from "../../packages/tui/src/ui/store.js";
import { QueryGuard } from "../../packages/tui/src/ui/query-guard.js";

function reset() {
  chatStore.setEntries([]);
}

test("a stopped turn + commitInterruptedStreaming yields a single interrupted entry", () => {
  reset();
  const g = new QueryGuard();
  const token = g.reserve()!;
  g.tryStart(new AbortController(), token);

  chatStore.append({ type: "assistant_text", text: "halfway", streaming: true });

  // Simulate Esc
  chatStore.commitInterruptedStreaming("\n\n[Request interrupted by user]");
  expect(g.getSnapshot()).toBe(true);
  g.endLocalResponse(token);

  const entries = chatStore.getEntries();
  const assistantEntries = entries.filter((e) => e.type === "assistant_text");
  expect(assistantEntries.length).toBe(1);
  const first = assistantEntries[0];
  if (first.type === "assistant_text") {
    expect(first.streaming).toBe(false);
    expect(first.text).toContain("halfway");
    expect(first.text).toContain("[Request interrupted by user]");
  }
  expect(g.getSnapshot()).toBe(false);
});

test("late chunk after the turn ended does not double-write the partial", () => {
  reset();
  const g = new QueryGuard();
  const token = g.reserve()!;
  g.tryStart(new AbortController(), token);

  chatStore.append({ type: "assistant_text", text: "first half", streaming: true });

  // User Esc — partial captured + suffix appended
  chatStore.commitInterruptedStreaming("\n\n[Request interrupted by user]");
  g.endLocalResponse(token);

  // Late chunk lands and engine's catch tries to commit again. Since the
  // streaming flag has been cleared, the second call is a no-op on the
  // assistant entry; the suffix appears exactly once.
  chatStore.commitInterruptedStreaming("\n\n[Request interrupted by user]");

  const entries = chatStore.getEntries();
  const assistantEntries = entries.filter((e) => e.type === "assistant_text");
  expect(assistantEntries.length).toBe(1);
  const first = assistantEntries[0];
  if (first.type === "assistant_text") {
    const occurrences = first.text.split("[Request interrupted by user]").length - 1;
    expect(occurrences).toBe(1);
  }
});

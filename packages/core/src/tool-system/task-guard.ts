/**
 * TaskGuard — nudges the model to update stale in_progress todos.
 *
 * Background: a TodoWrite snapshot is sticky in the model's working
 * memory only for the first few turns. After enough intervening tool
 * results (Read/Edit/Bash) the "I have an open todo" signal gets
 * diluted and the model finishes its work without rewriting the
 * snapshot — so the UI's pinned panel keeps showing an item as
 * in_progress even though the model considers it done.
 *
 * Same shape as InvestigationGuard.turnEnded: the turn loop polls at
 * the end of each turn; if anything is in_progress and hasn't been
 * touched in N turns, we emit a <system-reminder> that lands at the
 * top of the next turn.
 *
 * Remind once per id while it stays in_progress in the same snapshot.
 * Leaving in_progress clears both the age and the reminder flag.
 * TodoWrite replaces the entire snapshot even for an identical plan,
 * so position-based ids ("1", "2", …) start fresh on every write.
 */

import type { TaskInfo } from "../types.js";

const STALE_TURN_THRESHOLD = 3;

export class TaskGuard {
  /** Return the same array until TodoWrite emits a replacement snapshot. */
  private snapshotSource: () => TaskInfo[];
  private lastSnapshot?: TaskInfo[];
  private inProgress = new Map<string, { since: number; reminded: boolean }>();

  constructor(snapshotSource: () => TaskInfo[]) {
    this.snapshotSource = snapshotSource;
  }

  turnEnded(turnNumber: number): string | undefined {
    const tasks = this.snapshotSource();
    if (tasks !== this.lastSnapshot) {
      this.reset();
      this.lastSnapshot = tasks;
    }

    const openIds = new Set<string>();
    const stale: { task: TaskInfo; age: number }[] = [];
    for (const task of tasks) {
      if (task.status !== "in_progress") continue;
      openIds.add(task.id);
      const progress = this.inProgress.get(task.id);
      if (!progress) {
        this.inProgress.set(task.id, { since: turnNumber, reminded: false });
        continue;
      }

      const age = turnNumber - progress.since;
      if (progress.reminded || age < STALE_TURN_THRESHOLD) continue;
      progress.reminded = true;
      stale.push({ task, age });
    }
    for (const id of this.inProgress.keys()) {
      if (!openIds.has(id)) this.inProgress.delete(id);
    }

    if (stale.length === 0) return undefined;

    const lines = stale.map(
      ({ task, age }) => `  - "${task.subject}" (in_progress for ${age} turns)`,
    );

    return (
      `<system-reminder>You have ${stale.length === 1 ? "an open" : `${stale.length} open`} in_progress todo${stale.length === 1 ? "" : "s"} that ${stale.length === 1 ? "has" : "have"} not been updated recently:\n` +
      lines.join("\n") +
      `\nCall TodoWrite again with the updated snapshot — mark items completed when done, or drop them if abandoned. The UI's pinned panel keeps showing in_progress until the next TodoWrite arrives.</system-reminder>`
    );
  }

  reset(): void {
    this.lastSnapshot = undefined;
    this.inProgress.clear();
  }
}

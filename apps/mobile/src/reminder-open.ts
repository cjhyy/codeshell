// Generic notifications carry neither a source computer nor a task id. The
// identifier is used only for local deduplication, never as a navigation target.
export type Reminder = { owner?: string; expires: number };
export class ReminderOpens {
  private seen = new Set<string>();
  accept(id: string, date: number, now: number, owner?: string): Reminder | undefined {
    const received = date < 1e12 ? date * 1000 : date;
    const expires = received + 86400000;
    if (
      !id ||
      this.seen.has(id) ||
      !Number.isFinite(received) ||
      received > now + 60000 ||
      expires <= now
    )
      return;
    this.seen.add(id);
    if (this.seen.size > 64) this.seen.delete(this.seen.values().next().value!);
    return { owner, expires: Math.min(expires, now + 300000) };
  }
}

export function reminderDecision(
  reminder: Reminder,
  context: {
    now: number;
    owner?: string;
    online: boolean;
    enabled?: boolean;
    lost: boolean;
    active: boolean;
  },
) {
  const { now, owner, online, enabled, lost, active } = context;
  if (
    lost ||
    now >= reminder.expires ||
    (reminder.owner && owner && reminder.owner !== owner) ||
    (online && enabled !== true)
  )
    return "discard";
  return active && online && owner ? "confirm" : "wait";
}

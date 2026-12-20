/** Strip <system-reminder>…</system-reminder> blocks from tool output before
 *  rendering — they're context for the model, not status for the user. */
export function stripSystemReminders(s: string): string {
  const open = "<system-reminder>";
  const close = "</system-reminder>";
  let out = "";
  let from = 0;
  for (;;) {
    const start = s.indexOf(open, from);
    if (start < 0) break;
    const end = s.indexOf(close, start + open.length);
    if (end < 0) break;
    out += s.slice(from, start);
    from = end + close.length;
    while (from < s.length && !s[from]!.trim()) from += 1;
  }
  return out + s.slice(from);
}

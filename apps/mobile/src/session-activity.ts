/** Activity-aware Hosts report a durable run timestamp. Older Hosts sent directory mtimes. */
export function formatSessionActivity(at?: number, createdAt?: number): string {
  if (!at || !Number.isFinite(at)) return "活动时间未知";
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "活动时间未知";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${at === createdAt ? "创建于 " : ""}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Compact list time: today → HH:mm, yesterday → 昨天, this year → M月D日, older → YYYY/M/D. */
export function formatSessionListTime(at?: number, now: number = Date.now()): string {
  if (!at || !Number.isFinite(at)) return "";
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "";
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const startOfYesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  ).getTime();
  if (at >= startOfToday) {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (at >= startOfYesterday) return "昨天";
  if (date.getFullYear() === today.getFullYear())
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

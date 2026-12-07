/** Activity-aware Hosts report a durable run timestamp. Older Hosts sent directory mtimes. */
export function formatSessionActivity(at?: number, createdAt?: number): string {
  if (!at || !Number.isFinite(at)) return "活动时间未知";
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "活动时间未知";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${at === createdAt ? "创建于 " : ""}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

import { phoneText, type PhoneTranslate } from "./phone-messages";
/** Activity-aware Hosts report a durable run timestamp. Older Hosts sent directory mtimes. */
export function formatSessionActivity(
  at?: number,
  createdAt?: number,
  t: PhoneTranslate = phoneText,
): string {
  if (!at || !Number.isFinite(at)) return t("sessionUnknownTime");
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return t("sessionUnknownTime");
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${at === createdAt ? t("sessionCreatedAt") : ""}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Compact list time: today → HH:mm, yesterday → 昨天, this year → M月D日, older → YYYY/M/D. */
export function formatSessionListTime(
  at?: number,
  now: number = Date.now(),
  t: PhoneTranslate = phoneText,
): string {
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
  if (at >= startOfYesterday) return t("sessionYesterday");
  if (date.getFullYear() === today.getFullYear())
    return t("sessionMonthDay", { month: date.getMonth() + 1, day: date.getDate() });
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

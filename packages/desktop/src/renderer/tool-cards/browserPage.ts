/** Host part of a page address for compact labels; "" when it is not a URL. */
export function browserPageHost(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** Only the terminal renderer may emit controls around a hyperlink. */
export function sanitizeOsc8Url(url: string): string {
  return url.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
}

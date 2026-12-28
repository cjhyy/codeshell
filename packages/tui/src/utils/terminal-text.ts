/** Quote application data before adding terminal styles. Keep the original
 * values for submitted answers, machine-readable output and saved messages. */
function escapeControl(ch: string): string {
  return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
}

export function visible(value: string): string {
  return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, escapeControl);
}

export function terminalText(value: string): string {
  return value.replace(/\r\n|[\p{Cc}\p{Bidi_Control}]/gu, (ch) => {
    if (ch === "\r\n") return "\n";
    return ch === "\n" || ch === "\t" ? ch : escapeControl(ch);
  });
}

/** UTF-16 units of a final answer an external run's `turn_complete.text` carries. */
export const EXTERNAL_TERMINAL_TEXT_MAX = 32 * 1024;

export function boundedTerminalText(text: string): { text: string; textTruncated?: true } {
  if (text.length <= EXTERNAL_TERMINAL_TEXT_MAX) return { text };
  let end = EXTERNAL_TERMINAL_TEXT_MAX;
  // Never end on half a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: `${text.slice(0, end)}…`, textTruncated: true };
}

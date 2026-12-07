import type { OutgoingMessage } from "./channel.js";
import { markdownToPlainText } from "./plain-text.js";

/** ClawBot renders the original Markdown. Link buttons travel in the text item. */
export function formatWechatMessage({ text, button, textFormat }: OutgoingMessage): string {
  if (!button) return text;
  // Preserve the button bytes when retrying an older plain-text delivery.
  const label = textFormat === "plain" ? markdownToPlainText(button.text) : button.text;
  return `${text}\n\n${label}: ${button.url}`;
}

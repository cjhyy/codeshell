import type { ChannelButtonCapability, ChannelCapabilities, OutgoingMessage } from "./channel.js";
import { markdownToPlainText } from "./plain-text.js";

type Button = NonNullable<OutgoingMessage["button"]>;
type TextFormat = ChannelCapabilities["outbound"]["textFormat"];

export interface ChannelMessageFormat {
  button: ChannelButtonCapability;
  /** Omit to pass the original body through. */
  textFormat?: TextFormat;
  /** Optional channel-specific rendering of a complete Markdown body. */
  renderMarkdown?(source: string): string;
  /** Text representation when the transport needs to include a button inline. */
  buttonText?(button: Button, bodyFormat?: OutgoingMessage["textFormat"]): string;
}

function markdownLink(button: Button): string {
  return `[${button.text.replaceAll("]", "\\]")}](${button.url})`;
}

const nativeButton = { button: "native" } as const;
const markdownButton = { button: "link", buttonText: markdownLink } as const;

export const CHANNEL_MESSAGE_FORMATS = {
  telegram: nativeButton,
  discord: nativeButton,
  slack: { ...nativeButton, buttonText: markdownLink },
  lark: nativeButton,
  dingtalk: nativeButton,
  wecom: markdownButton,
  wechat: {
    button: "link",
    textFormat: "markdown",
    buttonText(button, bodyFormat) {
      // A notification resumed from an older plain-text checkpoint needs the original label.
      const label = bodyFormat === "plain" ? markdownToPlainText(button.text) : button.text;
      return `${label}: ${button.url}`;
    },
  },
  matrix: { button: "link", buttonText: (button) => button.text },
  mattermost: markdownButton,
  line: { ...nativeButton, buttonText: (button) => `${button.text}\n${button.url}` },
  whatsapp: nativeButton,
  teams: markdownButton,
} as const satisfies Record<string, ChannelMessageFormat>;

/** Third-party adapters may override a built-in channel's advertised text format. */
export function channelMessageFormat(
  channel: string,
  capabilities: ChannelCapabilities,
): ChannelMessageFormat {
  const formats: Readonly<Record<string, ChannelMessageFormat>> = CHANNEL_MESSAGE_FORMATS;
  const policy = Object.hasOwn(formats, channel) ? formats[channel] : undefined;
  return {
    ...policy,
    button: capabilities.outbound.button,
    textFormat: capabilities.outbound.textFormat,
  };
}

/** Format once, before chunking. Direct sends use the same policy as gateway replies. */
export function formatOutgoingMessage(
  message: OutgoingMessage,
  policy: ChannelMessageFormat,
): OutgoingMessage {
  if (message.textFormat) return message;
  if (policy.textFormat === "plain") {
    return { ...message, text: markdownToPlainText(message.text), textFormat: "plain" };
  }
  if (policy.renderMarkdown) {
    return { ...message, text: policy.renderMarkdown(message.text), textFormat: "markdown" };
  }
  return message;
}

export function textWithButton(
  message: OutgoingMessage,
  format: Required<Pick<ChannelMessageFormat, "buttonText">>,
): string {
  return message.button
    ? `${message.text}\n\n${format.buttonText(message.button, message.textFormat)}`
    : message.text;
}

/** Public SDK helper for callers that explicitly want a Markdown link. */
export function formatOutgoingMarkdown(text: string, button?: Button): string {
  return textWithButton({ text, button }, markdownButton);
}

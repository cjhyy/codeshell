import { describe, expect, test } from "bun:test";
import { BUILTIN_CHANNEL_CAPABILITIES, type OutgoingMessage } from "./channel.js";
import {
  CHANNEL_MESSAGE_FORMATS,
  channelMessageFormat,
  formatOutgoingMarkdown,
  formatOutgoingMessage,
  textWithButton,
} from "./message-format.js";

describe("outgoing channel formats", () => {
  const message: OutgoingMessage = {
    text: "> ~~旧~~ **新**\n\n```md\n**原样**\n```",
    button: { text: "查看", url: "https://example.test/report" },
  };

  test("covers every built-in channel and preserves its unmodified Markdown", () => {
    expect(Object.keys(CHANNEL_MESSAGE_FORMATS).sort()).toEqual(
      Object.keys(BUILTIN_CHANNEL_CAPABILITIES).sort(),
    );
    for (const [channel, capabilities] of Object.entries(BUILTIN_CHANNEL_CAPABILITIES)) {
      expect(formatOutgoingMessage(message, channelMessageFormat(channel, capabilities))).toBe(
        message,
      );
    }
  });

  test("a channel renderer sees the full source only once, including on retry", () => {
    const policy = {
      ...CHANNEL_MESSAGE_FORMATS.discord,
      renderMarkdown: (text: string) => `<${text}>`,
    };
    const formatted = formatOutgoingMessage(message, policy);
    expect(formatted).toEqual({ ...message, text: `<${message.text}>`, textFormat: "markdown" });
    const chunk = { ...formatted, text: formatted.text.slice(3) };
    expect(formatOutgoingMessage(chunk, policy)).toBe(chunk);
    expect(formatOutgoingMessage(message, CHANNEL_MESSAGE_FORMATS.wechat)).toBe(message);
  });

  test("a plain-only adapter can use literal Markdown punctuation in a prepared chunk", () => {
    const wechat = BUILTIN_CHANNEL_CAPABILITIES.wechat;
    const policy = channelMessageFormat("wechat", {
      ...wechat,
      outbound: { ...wechat.outbound, textFormat: "plain" },
    });
    const formatted = formatOutgoingMessage({ text: "`**literal**`" }, policy);
    expect(formatted).toEqual({ text: "**literal**", textFormat: "plain" });
    expect(formatOutgoingMessage(formatted, policy)).toBe(formatted);
  });

  test("uses each transport's fallback link and keeps the public Markdown helper compatible", () => {
    const button = { text: "报]告", url: "https://example.test/a" };
    const reply = { text: "结果", button };
    expect(textWithButton(reply, CHANNEL_MESSAGE_FORMATS.wechat)).toBe(
      "结果\n\n报]告: https://example.test/a",
    );
    expect(textWithButton(reply, CHANNEL_MESSAGE_FORMATS.matrix)).toBe("结果\n\n报]告");
    expect(CHANNEL_MESSAGE_FORMATS.line.buttonText(button)).toBe("报]告\nhttps://example.test/a");
    expect(textWithButton(reply, CHANNEL_MESSAGE_FORMATS.slack)).toBe(
      "结果\n\n[报\\]告](https://example.test/a)",
    );
    expect(formatOutgoingMarkdown(reply.text, button)).toBe(
      textWithButton(reply, CHANNEL_MESSAGE_FORMATS.teams),
    );
  });
});

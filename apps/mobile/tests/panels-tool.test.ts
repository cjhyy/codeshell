import "./react-native-fixture";
import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";

type Props = Record<string, any>;
let web: Props | undefined;
mock.module("react-native-webview", () => ({
  WebView: (props: Props) => {
    web = props;
    return null;
  },
}));
// The suite shares the first module's exports: name every one its files import.
mock.module("expo-crypto", () => ({
  randomUUID: () => "fixture-nonce",
  CryptoDigestAlgorithm: {},
  digest: async () => new ArrayBuffer(0),
}));
mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
const { PanelsTool } = await import("../src/PanelsTool");

const origin = "https://computer.example";

/** Opens the Panel page like a person does and returns what its WebView was given. */
async function openPanels(use: (web: Props) => void) {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  const reactProps = (node: any) =>
    node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!] ?? {};
  const all = (node: any): any[] => [node, ...Array.from(node.childNodes ?? []).flatMap(all)];
  web = undefined;
  try {
    await act(async () => {
      root.render(
        React.createElement(PanelsTool, {
          api: { read: async () => ({ panels: [] }) } as never,
          online: true,
          origin,
          cwd: "/work/project",
          onSubmit: async () => {},
        }),
      );
    });
    const label = phoneTranslate("zh", "managePanels");
    const row = all(container).find((node) => reactProps(node)["aria-label"]?.startsWith(label));
    expect(row).toBeDefined();
    await act(async () => reactProps(row).onClick());
    expect(web).toBeDefined();
    use(web!);
  } finally {
    await act(async () => root.unmount());
  }
}

test("the Panel page and its frames only open what the computer serves for Panels", async () => {
  await openPanels((view) => {
    const entry = view.source.uri as string;
    const opens = (url: string, isTopFrame?: boolean) =>
      view.onShouldStartLoadWithRequest({ url, isTopFrame });
    const file = `${origin}/api/v1/panel-assets/${"a".repeat(43)}/app/index.html`;
    expect(entry).toStartWith(`${origin}/mobile/?nativePanels=1&cwd=`);
    expect(opens(entry, true)).toBe(true);
    expect(opens(file, false)).toBe(true);
    // Android does not say which frame asks, and only asks about the page itself.
    expect(opens(entry)).toBe(true);
    for (const url of [
      "https://elsewhere.example/",
      `https://elsewhere.example${new URL(file).pathname}`,
      `https://user:pass@computer.example${new URL(file).pathname}`,
      `${origin}/api/v1/files`,
      entry,
    ])
      expect([url, opens(url, false)]).toEqual([url, false]);
    for (const url of ["https://elsewhere.example/", `${origin}/mobile/`, `${origin}/api/v1/files`])
      expect([url, opens(url, true)]).toEqual([url, false]);
  });
});

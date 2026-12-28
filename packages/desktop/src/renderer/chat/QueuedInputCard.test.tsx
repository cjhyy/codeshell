import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../i18n/I18nProvider";
import { ensureMiniDom } from "../test-utils/renderHook";
import { QueuedInputCard } from "./QueuedInputCard";

test("a message is not offered a place the queue cannot give it", () => {
  const moveUp = () => {};
  const arrows = (first: object) =>
    renderToStaticMarkup(
      <I18nProvider>
        <QueuedInputCard
          items={[
            { text: "one", hostQueued: true, moveUp, ...first },
            { text: "two", hostQueued: true, moveUp },
          ]}
          busy={false}
          onZoom={() => {}}
        />
      </I18nProvider>,
    ).split("↑").length - 1;
  expect(arrows({})).toBe(1);
  expect(arrows({ unconfirmed: true })).toBe(0);
});

test("only a delivery that ended without an answer is called unconfirmed", () => {
  const card = (item: object) =>
    renderToStaticMarkup(
      <I18nProvider>
        <QueuedInputCard
          items={[{ text: "one", unconfirmed: true, ...item }]}
          busy
          onRemove={() => {}}
          onZoom={() => {}}
        />
      </I18nProvider>,
    );
  // The Host marks a message unconfirmed while it is being delivered as well.
  const sending = card({ hostQueued: true });
  expect(sending).not.toContain("data-queued-unconfirmed");
  expect(sending).not.toContain("text-status-warn");
  // Taking it back mid-delivery cannot be promised.
  expect(sending).not.toContain("lucide-trash");
  expect(card({ hostQueued: true, removable: true })).toContain("data-queued-unconfirmed");
  expect(card({})).toContain("data-queued-unconfirmed");
});

test("a delivery that takes long says so without a warning", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  // The mini DOM's textContent leaves out child elements.
  const textOf = (node: Node): string =>
    node.childNodes.length
      ? Array.from(node.childNodes, textOf).join("")
      : (node.textContent ?? "");
  const text = () => textOf(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider>
          <QueuedInputCard
            items={[{ text: "one", hostQueued: true, unconfirmed: true }]}
            busy
            sendingNoteDelayMs={30}
            onZoom={() => {}}
          />
        </I18nProvider>,
      ),
    );
    expect(text()).toContain("one");
    expect(text()).not.toContain("正在送达");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(text()).toContain("正在送达");
  } finally {
    await act(async () => root.unmount());
  }
});

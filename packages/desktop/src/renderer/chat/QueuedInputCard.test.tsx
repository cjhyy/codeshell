import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../i18n/I18nProvider";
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

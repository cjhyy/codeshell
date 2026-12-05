import { expect, test } from "bun:test";
import { panelPointerPoint } from "./browser-panel-pointer.js";

test("panel and popout map guest CSS coordinates into their own zoomed webview", () => {
  expect(panelPointerPoint(120, 60, 1.25, 1)).toEqual({ x: 150, y: 75 });
  expect(panelPointerPoint(120, 60, 1, 1.25)).toEqual({ x: 96, y: 48 });
  expect(panelPointerPoint(0, 0, 2, 2)).toEqual({ x: 0, y: 0 });
  for (const invalid of [
    [-1, 0, 1, 1],
    [0, -1, 1, 1],
    [1, 1, 0, 1],
    [1, 1, 1, 0],
    [NaN, 0, 1, 1],
    [1, 1, 1, Infinity],
  ] as const)
    expect(panelPointerPoint(...invalid)).toBeUndefined();
});

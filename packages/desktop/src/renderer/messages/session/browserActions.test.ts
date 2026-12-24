import { test, expect } from "bun:test";
import { desktopBrowserActions } from "./browserActions";

// BrowserActivity re-reads its page title whenever its peer changes, showing
// the generic label meanwhile. The feed rebuilds its actions on every render
// (each keystroke in the composer), so a fresh peer per call made the card
// title flicker.
test("the desktop browser peer keeps one identity per Host", () => {
  const first = desktopBrowserActions("host-a");
  expect(desktopBrowserActions("host-a")).toBe(first);
  expect(desktopBrowserActions("host-b")).not.toBe(first);
  expect(desktopBrowserActions("host-b").hostId).toBe("host-b");
});

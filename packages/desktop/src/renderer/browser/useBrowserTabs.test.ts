import { describe, expect, test } from "bun:test";
import {
  OPEN_TAB_DEDUPE_WINDOW_MS,
  OPEN_TAB_MAX_PER_RATE_WINDOW,
  OPEN_TAB_RATE_WINDOW_MS,
  createGuestLinkGuardState,
  shouldAcceptGuestLinkRequest,
} from "./useBrowserTabs";
import { fileUrlForPath, localHtmlPathFromInput, pageAddress, resolveLocalPath } from "./localPage";

describe("shouldAcceptGuestLinkRequest", () => {
  test("dedupes disposition + URL while allowing a different disposition", () => {
    const state = createGuestLinkGuardState();
    const internal = { url: "https://example.com/", disposition: "internal-tab" } as const;
    const external = { url: "https://example.com/", disposition: "external" } as const;

    expect(shouldAcceptGuestLinkRequest(state, internal, 1000)).toBe(true);
    expect(shouldAcceptGuestLinkRequest(state, external, 1001)).toBe(true);
    expect(
      shouldAcceptGuestLinkRequest(state, internal, 1000 + OPEN_TAB_DEDUPE_WINDOW_MS - 1),
    ).toBe(false);
    expect(shouldAcceptGuestLinkRequest(state, internal, 1000 + OPEN_TAB_DEDUPE_WINDOW_MS)).toBe(
      true,
    );
  });

  test("rate-limits trusted gesture bursts and reopens the window later", () => {
    const state = createGuestLinkGuardState();

    for (let index = 0; index < OPEN_TAB_MAX_PER_RATE_WINDOW; index += 1) {
      expect(
        shouldAcceptGuestLinkRequest(
          state,
          { url: `https://example.com/${index}`, disposition: "external" },
          2000,
        ),
      ).toBe(true);
    }
    expect(
      shouldAcceptGuestLinkRequest(
        state,
        { url: "https://example.com/overflow", disposition: "external" },
        2000,
      ),
    ).toBe(false);
    expect(
      shouldAcceptGuestLinkRequest(
        state,
        { url: "https://example.com/after-window", disposition: "external" },
        2000 + OPEN_TAB_RATE_WINDOW_MS,
      ),
    ).toBe(true);
  });
});

describe("local page addresses", () => {
  test("a local page is named by its file path, across fresh preview origins", () => {
    const local = { path: "/Users/me/my site/index.html", src: "", offline: false };
    const first = pageAddress({ url: `cshtml://${"a".repeat(32)}/index.html#top`, local });
    const reopened = pageAddress({ url: `cshtml://${"b".repeat(32)}/index.html#top`, local });
    expect(first).toBe("file:///Users/me/my%20site/index.html#top");
    expect(reopened).toBe(first);
    expect(pageAddress({ url: `cshtml://${"a".repeat(32)}/docs/a%20b.html`, local })).toBe(
      "file:///Users/me/my%20site/docs/a%20b.html",
    );
  });

  test("anything that is not the page's preview origin keeps its own URL", () => {
    const local = { path: "/tmp/page.html", src: "", offline: false };
    expect(pageAddress({ url: "https://example.com/", local })).toBe("https://example.com/");
    expect(pageAddress({ url: "https://example.com/" })).toBe("https://example.com/");
  });

  test("file addresses and absolute .html paths round-trip; other input is not a local page", () => {
    expect(localHtmlPathFromInput(fileUrlForPath("/tmp/a b/页面.html"))).toBe("/tmp/a b/页面.html");
    expect(localHtmlPathFromInput("/tmp/report.htm")).toBe("/tmp/report.htm");
    expect(localHtmlPathFromInput(fileUrlForPath("C:\\work\\a.html"))).toBe("C:\\work\\a.html");
    expect(localHtmlPathFromInput("file:///etc/passwd")).toBeNull();
    expect(localHtmlPathFromInput("file://evil.example/x.html")).toBeNull();
    expect(localHtmlPathFromInput("report.html")).toBeNull();
    expect(localHtmlPathFromInput("https://example.com/a.html")).toBeNull();
  });

  test("relative references resolve against the conversation's directory only", () => {
    expect(resolveLocalPath("./out/index.html", "/repo/")).toBe("/repo/out/index.html");
    expect(resolveLocalPath("/abs/index.html", "/repo")).toBe("/abs/index.html");
    expect(resolveLocalPath("index.html", null)).toBeNull();
  });
});

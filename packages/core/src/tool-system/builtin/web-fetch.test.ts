import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { webFetchTool, webFetchToolRecorded, __setDnsLookupForTests } from "./web-fetch.js";

const realFetch = globalThis.fetch;

/** Stub fetch with a single non-redirect response. */
function stubFetch(opts: {
  status?: number;
  statusText?: string;
  contentType?: string;
  body?: string;
  location?: string;
}): void {
  const headers = new Headers();
  if (opts.contentType) headers.set("content-type", opts.contentType);
  if (opts.location) headers.set("location", opts.location);
  globalThis.fetch = (async () =>
    new Response(opts.body ?? "", {
      status: opts.status ?? 200,
      statusText: opts.statusText ?? "OK",
      headers,
    })) as unknown as typeof fetch;
}

beforeEach(() => {
  // Default: every host resolves to a public IP so non-SSRF tests proceed.
  __setDnsLookupForTests(async () => ["93.184.216.34"]);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  __setDnsLookupForTests(null);
});

describe("webFetchTool — validation & SSRF guards", () => {
  it("requires a url", async () => {
    expect(await webFetchTool({})).toContain("url is required");
  });

  it("rejects an invalid URL", async () => {
    expect(await webFetchTool({ url: "not a url" })).toContain("invalid URL");
  });

  it("refuses a non-http(s) protocol", async () => {
    expect(await webFetchTool({ url: "file:///etc/passwd" })).toMatch(/not allowed|refusing/);
  });

  it("refuses a blocked host (localhost)", async () => {
    const out = await webFetchTool({ url: "http://localhost:8080/x" });
    expect(out).toMatch(/block list|refusing/);
  });

  it("refuses when DNS resolves to a private/metadata IP (SSRF)", async () => {
    // The classic cloud-metadata SSRF target.
    __setDnsLookupForTests(async () => ["169.254.169.254"]);
    const out = await webFetchTool({ url: "http://evil.example.com/" });
    expect(out).toContain("refusing");
    expect(out).toContain("169.254.169.254");
  });

  it("refuses when DNS resolves to a loopback IP", async () => {
    __setDnsLookupForTests(async () => ["127.0.0.1"]);
    const out = await webFetchTool({ url: "http://sneaky.example.com/" });
    expect(out).toContain("refusing");
  });
});

describe("webFetchTool — successful fetch", () => {
  it("extracts text from HTML", async () => {
    stubFetch({
      contentType: "text/html",
      body: "<html><body><h1>Hello</h1><p>World</p></body></html>",
    });
    const out = await webFetchTool({ url: "https://example.com/" });
    expect(out).toContain("Hello");
    expect(out).toContain("World");
    expect(out).not.toContain("<h1>");
  });

  it("returns plain text bodies as-is", async () => {
    stubFetch({ contentType: "text/plain", body: "raw text content" });
    expect(await webFetchTool({ url: "https://example.com/x.txt" })).toBe("raw text content");
  });

  it("truncates to max_length", async () => {
    stubFetch({ contentType: "text/plain", body: "x".repeat(5000) });
    const out = await webFetchTool({ url: "https://example.com/", max_length: 100 });
    expect(out).toContain("content truncated");
    expect(out.length).toBeLessThan(400);
  });

  it("a negative max_length does NOT silently return all-but-last-N (floors to default)", async () => {
    // Regression: max_length:-5 used to hit text.slice(0, -5) = drop the last 5
    // chars + a misleading "truncated" suffix. Non-positive must floor to default.
    const body = "abcdefghij"; // 10 chars, well under default → returned whole
    stubFetch({ contentType: "text/plain", body });
    const out = await webFetchTool({ url: "https://example.com/", max_length: -5 });
    expect(out).toBe(body); // whole body, last chars NOT dropped
    expect(out).not.toContain("truncated");
  });

  it("surfaces an HTTP error status", async () => {
    stubFetch({ status: 404, statusText: "Not Found" });
    expect(await webFetchTool({ url: "https://example.com/missing" })).toContain("HTTP 404");
  });

  it("cancels a large response stream as soon as the raw byte budget is reached", async () => {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new TextEncoder().encode("x".repeat(128)));
        if (pulls === 100) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = (async () =>
      new Response(body, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      })) as unknown as typeof fetch;

    const out = await webFetchTool({ url: "https://example.com/large", max_length: 100 });

    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(100);
    expect(out.startsWith("x".repeat(100))).toBe(true);
    expect(out).toContain("content truncated");
  });

  it("does not emit a replacement character when the byte budget splits UTF-8", async () => {
    stubFetch({ contentType: "text/html; charset=utf-8", body: `<p>${"你".repeat(20)}</p>` });

    const out = await webFetchTool({ url: "https://example.com/utf8", max_length: 2 });

    expect(out).not.toContain("�");
    expect(out.startsWith("你")).toBe(true);
    expect(out).toContain("content truncated (showing first");
    expect(out).not.toContain("chars total");
  });

  it("returns the empty-content placeholder for an empty stream", async () => {
    stubFetch({ contentType: "text/plain", body: "" });
    expect(await webFetchTool({ url: "https://example.com/empty" })).toBe(
      "(page returned empty content)",
    );
  });

  it("surfaces a response stream error without returning partial content", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("connection reset while streaming"));
      },
    });
    globalThis.fetch = (async () =>
      new Response(body, { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;

    const out = await webFetchTool({ url: "https://example.com/broken-stream" });

    expect(out).toContain("Fetch error");
    expect(out).toContain("connection reset while streaming");
    expect(out).not.toContain("partial");
  });
});

describe("webFetchTool — extraction cost", () => {
  // Markup that is opened over and over and never finished.
  const unfinished: Record<string, string> = {
    script: "<script",
    style: "<style>",
    noscript: "<noscript ",
    title: "<title",
    "opened title": "<title>",
    main: "<main",
    article: "<article>",
    "content div": '<div class="content">',
    "content div tag": '<div class="content"',
    "content div id": '<div id="content" ',
    "div attribute": '<div class="',
    body: "<body",
    nav: "<nav",
    "page furniture": "<nav><header><footer><aside>",
    paragraph: "<p",
    "list item": "<li ",
    rule: "<hr",
    link: '<a href="x"',
    bracket: "<",
  };

  for (const [name, unit] of Object.entries(unfinished)) {
    it(`reads a 200 KB page of unfinished markup promptly (${name})`, async () => {
      const markup = unit.repeat(Math.ceil((200 * 1024) / unit.length));
      stubFetch({ contentType: "text/html", body: `<html><body>${markup}` });
      const startedAt = performance.now();
      const out = await webFetchTool({ url: "https://example.com/", max_length: 100_000 });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(out).not.toContain("Fetch error");
    });
  }

  it("keeps the text of a page whose tags never close", async () => {
    stubFetch({
      contentType: "text/html",
      body: "<TITLE>Notes</TITLE><nav>menu</nav><p>one<p>two<header>three<br>four <b",
    });
    expect(await webFetchTool({ url: "https://example.com/" })).toBe(
      "# Notes\n\nNotes\none\ntwothree\nfour <b",
    );
  });

  it("reads the marked content block, even when a class name contains a bracket", async () => {
    stubFetch({
      contentType: "text/html",
      body: '<body><div class="menu">menu</div><div class="[&>p]:mt-4 Content"><p>body</p></div>after</body>',
    });
    const out = await webFetchTool({ url: "https://example.com/" });
    expect(out).toContain("body");
    expect(out).not.toMatch(/menu|after/);
  });

  it("does not extract a page that finished loading after the run was stopped", async () => {
    const stop = new AbortController();
    globalThis.fetch = (async () => {
      const response = new Response("<p>late page</p>", {
        headers: { "content-type": "text/html" },
      });
      stop.abort();
      return response;
    }) as unknown as typeof fetch;
    const out = await webFetchTool({ url: "https://example.com/", __signal: stop.signal });
    expect(out).not.toContain("late page");
  });
});

describe("webFetchToolRecorded — the page that answered", () => {
  it("names the final address and title, and the addresses that led there", async () => {
    const hops: Record<string, Response> = {
      "https://example.com/short": new Response("", {
        status: 302,
        headers: { location: "/moved" },
      }),
      "https://example.com/moved": new Response("", {
        status: 301,
        headers: { location: "https://www.example.com/page" },
      }),
      "https://www.example.com/page": new Response(
        "<title>Error handling &amp; you</title><body>Hello</body>",
        { headers: { "content-type": "text/html" } },
      ),
    };
    globalThis.fetch = (async (url: URL) => hops[url.href]!) as unknown as typeof fetch;
    expect(await webFetchToolRecorded({ url: "https://example.com/short" })).toEqual({
      ok: true,
      result: "# Error handling & you\n\nHello",
      sources: [
        {
          url: "https://www.example.com/page",
          title: "Error handling & you",
          from: ["https://example.com/short", "https://example.com/moved"],
        },
      ],
    });
  });

  it("reports no page when none was opened", async () => {
    stubFetch({ status: 404, statusText: "Not Found" });
    expect(await webFetchToolRecorded({ url: "https://example.com/missing" })).toBe(
      "Error: HTTP 404 Not Found",
    );
  });
});

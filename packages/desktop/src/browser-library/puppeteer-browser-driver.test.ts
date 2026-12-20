import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import puppeteer from "puppeteer-core";
import type { Browser, Page } from "puppeteer-core/lib/puppeteer/puppeteer-core-browser.js";
import type { WebContents } from "electron";
import { BackgroundBrowserRuntime } from "../main/browser-driver/background-runtime.js";
import { InAppBrowserBackend } from "../main/browser-runtime/in-app-browser-backend.js";
import { PuppeteerBrowserDriver } from "./puppeteer-browser-driver.js";
import { encodeReadCursor, hashText, normalizePageText, parseReadCursor } from "./page-utils.js";

describe("shared browser page utilities", () => {
  test("normalizes line endings and spacing while preserving paragraph breaks", () => {
    expect(normalizePageText(" \tFirst  line\r\n \tSecond\r\r\rThird\f\v line  ")).toBe(
      "First line\nSecond\n\nThird line",
    );
    expect(normalizePageText("\r\n\t  ")).toBe("");
    expect(normalizePageText("段落一\n\n段落二")).toBe("段落一\n\n段落二");
  });

  test("encodes opaque document IDs and clamps chunk offsets", () => {
    expect(encodeReadCursor("文档:frame/a%", 12.9)).toBe("%E6%96%87%E6%A1%A3%3Aframe%2Fa%25:12");
    expect(parseReadCursor(encodeReadCursor("文档:frame/a%", 12.9))).toEqual({
      documentId: "文档:frame/a%",
      offset: 12,
    });
    expect(encodeReadCursor("doc", -4)).toBe("doc:0");
    expect(parseReadCursor("doc:0002")).toEqual({ documentId: "doc", offset: 2 });
  });

  test.each([
    "",
    "doc",
    ":1",
    "doc:",
    "%:1",
    "doc:-1",
    "doc:1.5",
    "doc: 1",
    "doc:9007199254740992",
  ])("rejects malformed or unsafe cursor %j", (cursor) =>
    expect(parseReadCursor(cursor)).toBeUndefined(),
  );

  test("retains deterministic eight-digit FNV-1a progress signatures", () => {
    expect(hashText("")).toBe("811c9dc5");
    expect(hashText("hello")).toBe("4f9f2cab");
    expect(hashText("hello!")).not.toBe(hashText("hello"));
  });
});

const executablePath = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((path): path is string => !!path && existsSync(path));
let browser: Browser;
async function startBrowser() {
  if (executablePath && !browser) {
    if (process.env.CI) {
      console.info(
        "Puppeteer integration browser:",
        executablePath,
        execFileSync(executablePath, ["--version"], { encoding: "utf8", timeout: 5000 }).trim(),
      );
    }
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      // Report the browser's own startup failure before Bun's 30s hook limit.
      timeout: 20_000,
      dumpio: Boolean(process.env.CI),
      // Chromium 141 clips compositor wheel hit tests to its native window
      // after screenshot() activates it. Keep that window larger than our
      // 1000×700 emulated test viewport. Production connects with viewport=null.
      args: ["--no-sandbox", "--window-size=1200,900"],
    });
  }
}
afterAll(async () => {
  await browser?.close();
});

async function withPage(run: (page: Page, driver: PuppeteerBrowserDriver) => Promise<void>) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 700 });
  const driver = new PuppeteerBrowserDriver(page, { actionTimeoutMs: 1500 });
  try {
    await run(page, driver);
  } finally {
    driver.dispose();
    await page.close();
  }
}

describe("Puppeteer exact-node BrowserBridge", () => {
  beforeAll(startBrowser);
  test.skipIf(!executablePath)(
    "an unresponsive cross-site child leaves the main page and its sibling readable, and recovers",
    async () => {
      await withPage(async (page, driver) => {
        await page.setRequestInterception(true);
        page.on("request", (request) => {
          const url = new URL(request.url());
          const body =
            url.hostname === "child.fixture-b.test"
              ? "<button>Paused child</button>"
              : url.pathname === "/sibling"
                ? "<button>Healthy sibling</button>"
                : '<button>Main document</button><iframe src="http://child.fixture-b.test/"></iframe><iframe src="/sibling"></iframe>';
          void request.respond({ status: 200, contentType: "text/html", body });
        });
        await page.goto("http://main.fixture-a.test/", { waitUntil: "load" });
        const frame = page.frames().find((f) => f.url() === "http://child.fixture-b.test/")!;
        expect(frame.client).not.toBe(page.mainFrame().client);
        const session = frame.client;
        await session.send("Debugger.enable");
        await session.send("Debugger.pause");
        try {
          const partial = await driver.snapshot();
          expect(partial.elements.map((el) => el.name)).toEqual([
            "Main document",
            "Healthy sibling",
          ]);
          expect(partial.warnings?.some((warning) => warning.includes("did not respond"))).toBe(
            true,
          );
          const repeat = await driver.snapshot();
          expect(repeat.warnings?.some((warning) => warning.includes("earlier observation"))).toBe(
            true,
          );
          expect(repeat.elements.map((el) => el.name)).toEqual([
            "Main document",
            "Healthy sibling",
          ]);
        } finally {
          await session.send("Debugger.resume");
          await session.send("Debugger.disable");
        }
        for (let attempt = 0; attempt < 20; attempt++) {
          const recovered = await driver.snapshot();
          if (recovered.elements.some((el) => el.name === "Paused child")) {
            expect(recovered.warnings).toBeUndefined();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error("Resumed child did not return to the snapshot");
      });
    },
    15_000,
  );
  test.skipIf(!executablePath)(
    "inserts at the current selection and preserves surrounding text",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent('<input aria-label="Draft" value="AB">');
        const ref = (await driver.snapshot()).elements[0]!.ref;
        await page.$eval("input", (field) => {
          field.focus();
          field.setSelectionRange(1, 1);
        });
        expect(await driver.insertText(ref, "中")).toMatchObject({ ok: true });
        expect(await page.$eval("input", (field) => field.value)).toBe("A中B");
      });
    },
  );
  test.skipIf(!executablePath)(
    "page text keeps a record title separate from the next form label",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent(
          "<h4>记录</h4><p>海图-<em>abc</em></p><label>备注<input></label><p hidden>已折叠</p>",
        );
        expect((await driver.readContent()).text).toMatch(/海图-abc\n+备注/);
        expect((await driver.readContent()).text).not.toContain("已折叠");
      });
    },
  );
  test.skipIf(!executablePath)(
    "mixed forms stay interactive across observations and explicit return, but unattended runs stop",
    async () => {
      await withPage(async (page, first) => {
        await page.setOfflineMode(true);
        await page.setContent(`<label>Name<input id="name"></label>
          <label>Manual<input type="password"></label><input autocomplete="one-time-code">`);
        let driver = first;
        const events: string[] = [];
        const runtime = new BackgroundBrowserRuntime({
          deps: {
            openHost: async () => ({
              webContents: { getURL: () => page.url() } as WebContents,
              show: () => events.push("show"),
              hide: () => events.push("hide"),
              close() {},
              isVisible: () => false,
              onClosed() {},
              loadURL: async () => {},
              executeJavaScript: async () => undefined as never,
              getCookies: async () => [],
            }),
            policy: () => ({ allowedDomains: [] }),
            createDriver: () => driver,
            resumeDriver: () => (driver = new PuppeteerBrowserDriver(page)),
            detach: () => events.push("detach"),
          },
        });
        const backend = new InAppBrowserBackend({
          targetPool: runtime,
          partitionForProfile: () => "fixture",
        });
        const lease = await backend.acquire({ profileId: "fixture", ownerId: "interactive" });
        const { bridge } = lease;
        try {
          const snap = await bridge.snapshot();
          expect(events).toEqual([]);
          expect(snap.needsHuman).toBeUndefined();
          const [name, password, code] = snap.elements;
          for (const field of [password!, code!]) {
            expect(field).toMatchObject({ sensitive: true, requiresHumanInput: true });
            expect(await bridge.type(field.ref, "ignored")).toMatchObject({ code: "NEEDS_HUMAN" });
          }
          expect((await bridge.type(name!.ref, "Ada")).ok).toBe(true);
          const fresh = (await bridge.snapshot()).elements[0]!.ref;
          expect((await bridge.insertText!(fresh, " A")).ok).toBe(true);
          expect(events).toEqual([]);
          expect((await bridge.requestHumanTakeover!()).ok).toBe(true);
          expect(events).toContain("show");
          expect((await bridge.type(fresh, "ignored")).ok).toBe(false);
          lease.hide();
          expect((await bridge.resumeControl!()).ok).toBe(true);
          expect((await bridge.type(fresh, "ignored")).code).toBe("STALE_SNAPSHOT");
          events.length = 0;
          const resumed = await bridge.snapshot();
          expect(resumed.elements[0]!.value).toBe("Ada A");
          expect((await bridge.type(resumed.elements[0]!.ref, "Lee")).ok).toBe(true);
          expect(await page.$eval("#name", (el: HTMLInputElement) => el.value)).toBe("Lee");
          expect(events).toEqual([]);
          lease.release();
          runtime.closeAll();

          driver = new PuppeteerBrowserDriver(page);
          const job = runtime.acquire({ ownerId: "job", partition: "job", unattended: true });
          events.length = 0;
          const login = await job.bridge.snapshot();
          expect(login.needsHuman).toBeTruthy();
          expect(events).toEqual(["detach"]);
          expect((await job.bridge.type(login.elements[0]!.ref, "ignored")).ok).toBe(false);
          job.release();
        } finally {
          lease.release();
          runtime.closeAll();
          driver.dispose();
        }
      });
    },
  );

  test.skipIf(!executablePath)(
    "manual fields reject actions without receiving events",
    async () => {
      await withPage(async (page, driver) => {
        await page.setOfflineMode(true);
        await page.setContent(`<label tabindex="0">Card<input autocomplete="section-x CC-NUMBER"></label>
        <textarea autocomplete="cc-csc">fixture-private</textarea>
        <select autocomplete="cc-exp-month"><option>fixture-private</option></select>
        <div contenteditable autocomplete="one-time-code">fixture-private</div>
        <script>for (const event of ["focusin","click","keydown","input","change","mouseover"])
          document.addEventListener(event, () => document.body.dataset.received = event)</script>`);
        const snap = await driver.snapshot();
        expect(JSON.stringify(snap)).not.toContain("fixture-private");
        expect((await driver.readContent()).text).not.toContain("fixture-private");
        for (const { ref } of snap.elements) {
          for (const result of [
            await driver.click(ref),
            await driver.hover(ref),
            await driver.type(ref, "ignored"),
            await driver.insertText(ref, "ignored"),
            await driver.pressKey("A", ref),
            await driver.selectOption(ref, "ignored"),
          ])
            expect(result).toMatchObject({ ok: false, code: "NEEDS_HUMAN", retryable: false });
          expect((await driver.screenshot(ref)).ok).toBe(false);
        }
        expect((await driver.screenshot()).ok).toBe(false);
        expect(await page.evaluate(() => document.body.dataset.received)).toBeUndefined();
      });
    },
  );

  test.skipIf(!executablePath)(
    "rechecks live field kind and actual focus before keyboard input",
    async () => {
      await withPage(async (page, driver) => {
        await page.setOfflineMode(true);
        await page.setContent(`<input id="name"><input id="manual" type="password">
          <input onfocus="document.getElementById('manual').focus()"><div id="host"></div>`);
        const [name, manual, redirect] = (await driver.snapshot()).elements;
        await page.$eval("#name", (el) => el.setAttribute("autocomplete", "one-time-code"));
        expect((await driver.type(name!.ref, "ignored")).code).toBe("NEEDS_HUMAN");
        await page.$eval("#manual", (el) => el.removeAttribute("type"));
        expect((await driver.click(manual!.ref)).code).toBe("NEEDS_HUMAN");
        await page.focus("#manual");
        expect((await driver.pressKey("A")).code).toBe("NEEDS_HUMAN");
        await page.$eval("#manual", (el) => el.setAttribute("type", "password"));
        expect((await driver.insertText(redirect!.ref, "ignored")).ok).toBe(false);
        expect((await driver.pressKey("A", redirect!.ref)).ok).toBe(false);
        expect((await driver.pressKey("A")).code).toBe("NEEDS_HUMAN");
        await page.$eval("#host", (el) => {
          const root = el.attachShadow({ mode: "open" });
          root.innerHTML = '<input autocomplete="cc-csc">';
          root.querySelector("input")!.focus();
        });
        expect((await driver.pressKey("A")).code).toBe("NEEDS_HUMAN");
        expect(await page.$$eval("input", (nodes) => nodes.every((el) => !el.value))).toBe(true);
      });
    },
  );

  test.skipIf(!executablePath)(
    "a child frame cannot keep typing after a parent field takes focus",
    async () => {
      await withPage(async (page, driver) => {
        await page.setOfflineMode(true);
        await page.setContent('<input type="password"><iframe></iframe>');
        const child = page.frames()[1]!;
        await child.setContent('<input aria-label="Name">');
        const ref = (await driver.snapshot()).elements.find((item) => item.name === "Name")!.ref;
        expect((await driver.type(ref, "Ada")).ok).toBe(true);
        await child.$eval("input", (field) => {
          field.onfocus = () => window.parent.document.querySelector("input")!.focus();
          field.blur();
        });
        expect((await driver.type(ref, "ignored")).ok).toBe(false);
        expect(await page.$eval("input", (field) => field.value)).toBe("");
        expect(await child.$eval("input", (field) => field.value)).toBe("Ada");
      });
    },
  );

  test.skipIf(!executablePath)(
    "a field that changes during the input gate or covers a button cannot receive input",
    async () => {
      await withPage(async (page) => {
        await page.setOfflineMode(true);
        await page.setContent(`<button style="position:absolute;inset:0">Submit</button>
          <input style="position:absolute;inset:0;width:100%;height:100%"
            onclick="this.dataset.clicked='yes'">`);
        const guarded = new PuppeteerBrowserDriver(page, {
          beforeInput: async () => {
            await page.$eval("input", (el) => el.setAttribute("autocomplete", "new-password"));
          },
        });
        try {
          const [button, field] = (await guarded.snapshot()).elements;
          expect((await guarded.type(field!.ref, "ignored")).code).toBe("NEEDS_HUMAN");
          expect((await guarded.click(button!.ref)).code).toBe("NEEDS_HUMAN");
          expect(await page.$eval("input", (el) => [el.value, el.dataset.clicked])).toEqual([
            "",
            null,
          ]);
        } finally {
          guarded.dispose();
        }
      });
    },
  );

  test.skipIf(!executablePath)("only structural signals redact form values", async () => {
    await withPage(async (page, driver) => {
      const tokens = ["current-password", "new-password", "one-time-code", "cc-number", "cc-csc"];
      await page.setContent(
        '<input type="password" value="fixture-secret-password">' +
          tokens
            .map(
              (token) =>
                `<input autocomplete="section-test ${token}" value="fixture-secret-${token}">`,
            )
            .join("") +
          '<label>Code <textarea autocomplete="ONE-TIME-CODE">fixture-secret-original</textarea></label>' +
          '<input aria-label="Password" value="plain-example">',
      );
      await page.$eval("textarea", (field) => {
        field.value = "fixture-secret-current";
      });
      const snapshot = await driver.snapshot();
      expect(snapshot.elements.filter((element) => element.sensitive)).toHaveLength(7);
      expect(JSON.stringify(snapshot)).not.toContain("fixture-secret");
      expect(snapshot.elements.at(-1)).toMatchObject({ name: "Password", value: "plain-example" });
      expect((await driver.readContent()).text).not.toContain("fixture-secret");
    });
  });

  test.skipIf(!executablePath)(
    "waits for delayed visible text and a disappearing loading indicator",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent(
          '<div id="loading">Loading</div><section id="results" hidden>Loaded</section><div hidden>Secret hidden text</div>',
        );
        await page.evaluate(() => {
          setTimeout(() => {
            document.getElementById("loading")!.remove();
            document.getElementById("results")!.hidden = false;
          }, 150);
        });
        expect(
          await driver.waitForLoad(2000, { selector: "#results", text: "Loaded" }),
        ).toMatchObject({ ok: true });
        expect(
          await driver.waitForLoad(1000, { selector: "#loading", state: "hidden" }),
        ).toMatchObject({ ok: true });
        expect(await driver.waitForLoad(100, { text: "Secret hidden text" })).toMatchObject({
          ok: false,
          code: "TIMEOUT",
        });
        expect(await driver.waitForLoad(1000, { selector: "[" })).toMatchObject({
          ok: false,
          code: "FAILED",
        });
        expect(await driver.waitForLoad(Number.NaN)).toMatchObject({ ok: true });
        expect((await driver.snapshot()).detail).toBeUndefined();
        await page.setContent('<div style="position:fixed">Fixed-position result</div>');
        expect(await driver.waitForLoad(1000, { text: "Fixed-position result" })).toMatchObject({
          ok: true,
        });
      });
    },
  );

  test.skipIf(!executablePath)(
    "observes a usable DOM while an unrelated resource is still loading",
    async () => {
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          if (new URL(request.url).pathname === "/pending") return new Promise<Response>(() => {});
          return new Response('<button>Ready control</button><img src="/pending">', {
            headers: { "content-type": "text/html" },
          });
        },
      });
      try {
        await withPage(async (page, driver) => {
          await page.goto(`http://127.0.0.1:${server.port}`, { waitUntil: "domcontentloaded" });
          expect(await page.evaluate(() => document.readyState)).toBe("interactive");
          const result = await driver.waitForLoad(1000);
          expect(result.ok).toBe(true);
          expect(result.detail).toContain("dynamic content may still be loading");
          expect((await driver.snapshot()).elements.some((el) => el.name === "Ready control")).toBe(
            true,
          );
        });
      } finally {
        server.stop(true);
      }
    },
  );

  test.skipIf(!executablePath)(
    "finds native editing hosts and buttons after a large ARIA table",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent(`<div role="table">${'<div role="row"><div role="cell">Row</div></div>'.repeat(300)}</div>
        <div contenteditable aria-label="Empty editor">old</div>
        <div contenteditable="plaintext-only" aria-label="Plain editor">old</div>
        <button onclick="this.textContent='Done'">End button</button>`);
        const snapshot = await driver.snapshot();
        expect(snapshot.elements.map((element) => element.name)).toEqual([
          "Empty editor",
          "Plain editor",
          "End button",
        ]);
        for (const name of ["Empty editor", "Plain editor"]) {
          const field = snapshot.elements.find((element) => element.name === name)!;
          expect(field.role).toBe("textbox");
          expect(await driver.type(field.ref, "updated")).toMatchObject({ ok: true });
        }
        expect(
          await page.$$eval("[contenteditable]", (elements) =>
            elements.map((element) => (element as HTMLElement).innerText),
          ),
        ).toEqual(["updated", "updated"]);
        expect(await driver.click(snapshot.elements[2]!.ref)).toMatchObject({ ok: true });
        expect(await page.$eval("button", (element) => element.textContent)).toBe("Done");
      });
    },
  );

  test.skipIf(!executablePath)(
    "keeps independent media budgets across frames and never serializes inline bodies",
    async () => {
      await withPage(async (page, driver) => {
        const links = Array.from(
          { length: 650 },
          (_, index) => `<a href="https://example.test/${index}">Link</a>`,
        ).join("");
        const svg = (label: string) =>
          `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><!--${label}--><rect width="20" height="10" fill="blue"/></svg>`)}`;
        await page.setContent(
          `${links}<img alt="Main image" src="${svg("main")}"><video src="data:video/mp4;base64,AA=="></video><iframe></iframe>`,
        );
        await page.frames()[1]!
          .setContent(`${links}<img alt="Large inline" src="${svg("PRIVATE_INLINE_BODY".repeat(4000))}">
        ${Array.from({ length: 220 }, (_, index) => `<img alt="Child ${index}" src="${svg(String(index))}">`).join("")}
        ${Array.from({ length: 220 }, (_, index) => `<video src="data:video/mp4,child-${index}"></video>`).join("")}`);
        const extracted = await driver.extractLinks();
        expect(extracted.ok).toBe(true);
        expect(extracted.links.length).toBe(200);
        expect(extracted.images.length).toBe(200);
        expect(extracted.videos.length).toBe(200);
        expect(extracted.truncated).toBe(true);
        expect(JSON.stringify(extracted)).not.toContain("PRIVATE_INLINE_BODY");
        expect(
          extracted.images.every(
            (image) => image.url.startsWith("inline:") && image.url.length < 120,
          ),
        ).toBe(true);
        const inline = extracted.images.find((image) => image.alt === "Large inline")!;
        expect((await driver.fetchImages([inline.ref!]))[0]).toMatchObject({
          ok: true,
          mediaType: "image/png",
        });
      });
    },
    20_000,
  );

  test.skipIf(!executablePath)(
    "fills input, textarea and contenteditable, selects labels, releases modifiers and masks secrets",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent(`<input aria-label="Name" value="old"><textarea aria-label="Notes">old</textarea>
        <div contenteditable="true" aria-label="Editor">old</div><input type="password" aria-label="Password" value="secret">
        <select aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select>
        <input type="date" aria-label="Date" value="2026-09-09"><input type="number" aria-label="Count" value="123">
        <button onclick="this.dataset.clicked='yes'">Save</button>`);
        const snapshot = await driver.snapshot();
        const ref = (name: string) =>
          snapshot.elements.find((element) => element.name === name)!.ref;
        expect(snapshot.elements.find((element) => element.name === "Password")).toMatchObject({
          sensitive: true,
          value: undefined,
        });
        for (const name of ["Name", "Notes", "Editor"])
          expect(await driver.type(ref(name), "新的内容\nSecond")).toMatchObject({ ok: true });
        expect(await page.$eval("input", (element) => element.value)).toBe("新的内容 Second");
        expect(await page.$eval("textarea", (element) => element.value)).toBe("新的内容\nSecond");
        expect(
          await page.$eval("[contenteditable]", (element) => (element as HTMLElement).innerText),
        ).toBe("新的内容\nSecond");
        expect(await driver.type(ref("Name"), "")).toMatchObject({ ok: true });
        expect(await page.$eval("input", (element) => element.value)).toBe("");
        expect(await driver.selectOption(ref("Choice"), "Beta")).toMatchObject({ ok: true });
        expect(await page.$eval("select", (element) => element.value)).toBe("b");
        expect(await driver.type(ref("Date"), "2026-01-01")).toMatchObject({ ok: true });
        expect(await page.$eval("input[type=date]", (element) => element.value)).toBe("2026-01-01");
        expect(await driver.type(ref("Date"), "invalid")).toMatchObject({ ok: false });
        expect(await driver.type(ref("Count"), "456")).toMatchObject({ ok: true });
        expect(await page.$eval("input[type=number]", (element) => element.value)).toBe("456");
        expect(await driver.pressKey("Control+a", ref("Notes"))).toMatchObject({ ok: true });
        // Command+A on macOS must reach the editor as selectAll, not a bare keypress.
        await page.$eval("input", (element) => {
          element.value = "select me";
          element.setSelectionRange(0, 0);
        });
        expect(await driver.pressKey("ControlOrMeta+a", ref("Name"))).toMatchObject({ ok: true });
        expect(
          await page.$eval("input", (element) => [element.selectionStart, element.selectionEnd]),
        ).toEqual([0, 9]);
        expect(await driver.click(ref("Save"))).toMatchObject({ ok: true });
        expect(await page.$eval("button", (element) => element.dataset.clicked)).toBe("yes");
        const down = spyOn(page.keyboard, "down"),
          up = spyOn(page.keyboard, "up");
        const press = spyOn(page.keyboard, "press").mockRejectedValueOnce(
          new Error("fixture input failure"),
        );
        expect(await driver.pressKey("Control+Shift+A")).toMatchObject({
          ok: false,
          retryable: false,
        });
        expect(down.mock.calls.map(([key]) => key)).toEqual(["Control", "Shift"]);
        expect(up.mock.calls.map(([key]) => key)).toEqual(["Shift", "Control"]);
        press.mockRestore();
        down.mockRestore();
        up.mockRestore();
      });
    },
    20_000,
  );

  test.skipIf(!executablePath)(
    "never retargets an identical replacement or a ref from an older snapshot/document",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent('<button onclick="window.hits=(window.hits||0)+1">Same</button>');
        const first = await driver.snapshot();
        await page.$eval("button", (element) => element.replaceWith(element.cloneNode(true)));
        expect(await driver.click(first.elements[0]!.ref)).toMatchObject({
          code: "STALE_SNAPSHOT",
          staleRef: true,
        });
        expect(await page.evaluate(() => (window as any).hits ?? 0)).toBe(0);
        const second = await driver.snapshot();
        expect(await driver.click(second.elements[0]!.ref)).toMatchObject({ ok: true });
        await driver.snapshot();
        expect(await driver.click(second.elements[0]!.ref)).toMatchObject({
          code: "STALE_SNAPSHOT",
        });
        const current = await driver.snapshot();
        expect(await driver.navigate("data:text/html,<button>Same</button>")).toMatchObject({
          ok: true,
          code: "NAVIGATION",
        });
        expect(await driver.click(current.elements[0]!.ref)).toMatchObject({
          code: "STALE_SNAPSHOT",
        });
        expect((await driver.snapshot()).documentId).not.toBe(current.documentId);
      });
    },
  );

  test.skipIf(!executablePath)(
    "keeps two authorized pages isolated and disposes without closing either",
    async () => {
      await withPage(async (page, driver) => {
        const secondPage = await browser.newPage();
        const second = new PuppeteerBrowserDriver(secondPage, { documentNamespace: "same-grant" });
        try {
          await page.setContent("<button>First</button>");
          await secondPage.setContent("<button>Second</button>");
          const a = await driver.snapshot(),
            b = await second.snapshot();
          expect(await driver.click(b.elements[0]!.ref)).toMatchObject({ code: "STALE_SNAPSHOT" });
          expect(await second.click(a.elements[0]!.ref)).toMatchObject({ code: "STALE_SNAPSHOT" });
          expect(await driver.switchTab((await second.listTabs())[0]!.tabId)).toMatchObject({
            code: "BLOCKED",
          });
          expect((await driver.listTabs()).length).toBe(1);
          driver.dispose();
          expect(await driver.click(a.elements[0]!.ref)).toMatchObject({ code: "BLOCKED" });
          expect(await driver.scroll("down")).toMatchObject({ code: "BLOCKED" });
          expect(page.isClosed()).toBe(false);
          expect(await second.click(b.elements[0]!.ref)).toMatchObject({ ok: true });
        } finally {
          second.dispose();
          await secondPage.close();
        }
      });
    },
  );

  test.skipIf(!executablePath)(
    "supports open shadow DOM and cross-origin frames for actions/read/extract/images",
    async () => {
      const pixel =
        "data:image/svg+xml," +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>',
        );
      const child = `<main>Frame text <a href="/child-link">Child link</a><button onclick="this.textContent='Clicked'">Frame button</button><img alt="Frame image" src="${pixel}"></main>`;
      const server = Bun.serve({
        port: 0,
        hostname: "0.0.0.0",
        fetch(request) {
          return new Response(
            new URL(request.url).pathname === "/child"
              ? child
              : `<main>Main text</main><div id="host"></div><iframe src="http://localhost:${server.port}/child"></iframe>`,
            { headers: { "Content-Type": "text/html" } },
          );
        },
      });
      try {
        await withPage(async (page, driver) => {
          await page.goto(`http://127.0.0.1:${server.port}`);
          await page.$eval("#host", (element) => {
            element.attachShadow({ mode: "open" }).innerHTML =
              "<button onclick=\"this.textContent='Shadow clicked'\">Shadow button</button><p>Shadow text</p>";
          });
          const snapshot = await driver.snapshot();
          expect(snapshot.detail).toBeUndefined();
          const frameRef = snapshot.elements.find(
            (element) => element.name === "Frame button",
          )!.ref;
          expect(await driver.click(frameRef)).toMatchObject({ ok: true });
          expect(
            await driver.click(
              snapshot.elements.find((element) => element.name === "Shadow button")!.ref,
            ),
          ).toMatchObject({ ok: true });
          const read = await driver.readContent();
          expect(read.text).toContain("Frame text");
          expect(read.text).toContain("Shadow text");
          const extract = await driver.extractLinks();
          expect(extract.links.some((link) => link.url.endsWith("/child-link"))).toBe(true);
          const image = extract.images.find((image) => image.alt === "Frame image")!;
          expect((await driver.fetchImages([image.ref!]))[0]).toMatchObject({
            ok: true,
            mediaType: "image/png",
          });
          await page
            .frames()
            .find((frame) => frame.url().includes("/child"))!
            .goto(`http://localhost:${server.port}/child?again`);
          expect(await driver.click(frameRef)).toMatchObject({ code: "STALE_SNAPSHOT" });
        });
      } finally {
        server.stop(true);
      }
    },
    20_000,
  );

  test.skipIf(!executablePath)(
    "chunks frame text, rejects stale cursors and bounds screenshots at DPR 2",
    async () => {
      await withPage(async (page, driver) => {
        await page.setViewport({ width: 1000, height: 700, deviceScaleFactor: 2 });
        await page.setContent(
          `<main>${"Content ".repeat(500)}</main><button style="width:100px;height:40px">Capture</button>`,
        );
        const read = await driver.readContent({ maxChars: 256 });
        expect(read.text.length).toBe(256);
        expect(read.done).toBe(false);
        expect((await driver.readContent({ cursor: read.nextCursor })).ok).toBe(true);
        const screenshot = await driver.screenshot();
        expect(screenshot.ok).toBe(true);
        const dimensions = await page.evaluate(async (source) => {
          const image = new Image();
          image.src = source;
          await image.decode();
          return { width: image.width, height: image.height };
        }, `data:${screenshot.mediaType};base64,${screenshot.base64}`);
        expect(Math.max(dimensions.width, dimensions.height)).toBeLessThanOrEqual(1568);
        expect(dimensions.width / dimensions.height).toBeCloseTo(1000 / 700, 2);
        const snapshot = await driver.snapshot();
        expect((await driver.screenshot(snapshot.elements[0]!.ref)).ok).toBe(true);
        await driver.navigate("data:text/html,<main>new</main>");
        expect(await driver.readContent({ cursor: read.nextCursor })).toMatchObject({
          code: "STALE_CURSOR",
        });
      });
    },
  );

  test.skipIf(!executablePath)(
    "abort cancels waiting actions and blocks queued actions without closing the page",
    async () => {
      await withPage(async (page) => {
        const controller = new AbortController();
        const driver = new PuppeteerBrowserDriver(page, { signal: controller.signal });
        await page.setContent("<button disabled>Waiting</button>");
        const ref = (await driver.snapshot()).elements[0]!.ref;
        const action = driver.click(ref);
        const queued = driver.navigate("data:text/html,should-not-open");
        setTimeout(() => controller.abort(), 30);
        expect((await action).ok).toBe(false);
        expect(await queued).toMatchObject({ code: "BLOCKED" });
        expect(page.url()).toBe("about:blank");
        expect(page.isClosed()).toBe(false);
      });
    },
  );
});

describe("Puppeteer scrolling delegates input to the library", () => {
  beforeAll(startBrowser);
  test.skipIf(!executablePath)(
    "finds a nested panel outside the viewport center and proves end-of-content",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent(
          `<style>body{margin:0;overflow:hidden}main{position:absolute;left:600px;top:100px;width:350px;height:550px;overflow:auto}</style><main><div style="height:2000px">Rows</div></main>`,
        );
        const wheel = spyOn(page.mouse, "wheel");
        expect(await driver.scroll("down", 0)).toMatchObject({
          ok: true,
          scroll: { target: "element" },
        });
        expect(wheel).toHaveBeenCalledTimes(1);
        expect(await page.$eval("main", (element) => element.scrollTop)).toBeGreaterThan(100);
        expect(await page.evaluate(() => scrollY)).toBe(0);
        await page.$eval("main", (element) => {
          element.scrollTop = element.scrollHeight;
        });
        expect(await driver.scroll("down")).toMatchObject({
          code: "NO_PROGRESS",
          scroll: { atEnd: true },
        });
        wheel.mockRestore();
      });
    },
  );

  for (const paintDelay of [0, 250]) {
    test.skipIf(!executablePath)(
      `delivers one trusted canvas wheel and observes painting delayed by ${paintDelay}ms`,
      async () => {
        await withPage(async (page, driver) => {
          await page.setContent(`<style>body{margin:0;overflow:hidden}canvas{position:absolute;left:580px;top:80px;width:400px;height:550px}</style><canvas width="400" height="550"></canvas>
          <script>const c=document.querySelector('canvas'),ctx=c.getContext('2d');ctx.fillStyle='red';ctx.fillRect(0,0,400,550);c.addEventListener('wheel',e=>{window.trusted=e.isTrusted;window.wheelCount=(window.wheelCount||0)+1;setTimeout(()=>{ctx.fillStyle='blue';ctx.fillRect(0,0,400,550)},${paintDelay})})</script>`);
          const wheel = spyOn(page.mouse, "wheel");
          try {
            const result = await driver.scroll("down", 450);
            const delivery = await page.evaluate(() => ({
              trusted: (window as any).trusted,
              wheelCount: (window as any).wheelCount,
            }));
            expect({ ...result, ...delivery }).toMatchObject({
              ok: true,
              trusted: true,
              wheelCount: 1,
              contentChanged: true,
              scroll: { target: "canvas", positionKnown: false },
            });
            expect(wheel).toHaveBeenCalledTimes(1);
          } finally {
            wheel.mockRestore();
          }
        });
      },
    );
  }

  test.skipIf(!executablePath)(
    "scrolls frame content and detects navigation even when observation is interrupted",
    async () => {
      await withPage(async (page, driver) => {
        await page.setContent(
          `<style>body{margin:0;overflow:hidden}iframe{position:absolute;left:560px;top:80px;width:400px;height:550px}</style><iframe></iframe>`,
        );
        await page
          .frames()[1]!
          .setContent(
            '<style>body{margin:0;overflow:hidden}main{height:500px;overflow:auto}</style><main><div style="height:2000px">Frame rows</div></main>',
          );
        expect(await driver.scroll("down", 400)).toMatchObject({
          ok: true,
          scroll: { target: "element", y: 400 },
        });
        const original = page.evaluate.bind(page);
        let observed = 0;
        const interrupted = spyOn(page, "evaluate").mockImplementation(async (...args: any[]) => {
          if (typeof args[0] === "string" && ++observed === 2) {
            await page.goto("data:text/html,after-navigation");
            throw new Error("Execution context was destroyed");
          }
          return original(...(args as [any]));
        });
        expect(await driver.scroll("down", 100)).toMatchObject({
          code: "NAVIGATION",
          documentChanged: true,
          retryable: true,
        });
        interrupted.mockRestore();
      });
    },
  );
});

/** Browser activity cards rendered through the real MessageStream projection
 * with production Tailwind, in headless Chrome. Synthetic records only.
 * node scripts/run-isolated-node-smoke.mjs <this fixture> [--output /absolute/path]
 * Only data and Host callbacks are mocked. No engine, no network, no window.
 */
/* global window, document, getComputedStyle */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const option = (key) => {
  const index = process.argv.indexOf(key);
  return index < 0 ? undefined : process.argv[index + 1];
};
assert.ok(process.env.CODE_SHELL_TEST_HOME, "Use scripts/run-isolated-node-smoke.mjs");
const desktop = fileURLToPath(new URL("../../..", import.meta.url));
const renderer = path.join(desktop, "src/renderer");
const output = option("--output") || "/tmp/codeshell-browser-activity-visual";
await mkdir(output, { recursive: true });
const require = createRequire(path.join(desktop, "package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright");
const tw = createRequire(require.resolve("@tailwindcss/vite"));
const { compile } = tw("@tailwindcss/node");
const { Scanner } = tw("@tailwindcss/oxide");

const source = `
import React from 'react';import {createRoot} from 'react-dom/client';
import {MessageStream} from './MessageStream';import {I18nProvider} from './i18n/I18nProvider';
import {saveUILanguage} from './uiLanguage';import {applyTheme,saveTheme} from './theme';
const signup='https://signup.fixture.test/register',docs='https://docs.fixture.test/guide';
const receipt={id:'00000000-0000-4000-8000-000000000001',reason:'verification',state:'waiting',title:'Fixture Account · Create account',url:signup};
const tool=(id,toolName,args,result,status='succeeded')=>({kind:'tool',id,toolName,args:JSON.stringify(args),result,status,startedAt:1000,endedAt:1100});
const say=(id,text)=>({kind:'assistant',id,done:true,text});
const scenarios={
 handoff:[{kind:'user',id:'u',text:'Open the sign-up page.'},tool('nav','browser_navigate',{url:signup},'Navigated'),say('narration','NARRATION: the site is open, checking the form.'),tool('observe','browser_observe',{mode:'snapshot'},'Fixture'),tool('handoff','browser_act',{action:'request_takeover',reason:'verification'},'Browser handoff: '+JSON.stringify(receipt)),say('final','FINAL: please finish the verification in the browser.')],
 ordinary:[{kind:'user',id:'u',text:'Read the guide.'},tool('nav','browser_navigate',{url:docs},'Navigated'),say('narration','NARRATION: opened, reading it now.'),tool('observe','browser_observe',{mode:'read'},'Guide text'),say('final','FINAL: the guide explains setup.')],
 separate:[{kind:'user',id:'u',text:'Compare two pages.'},tool('nav-a','browser_navigate',{url:docs},'Navigated'),tool('bash','Bash',{command:'echo between'},'between'),tool('nav-b','browser_navigate',{url:'https://other.fixture.test/'},'Navigated'),say('final','FINAL: compared both.')],
};
let state='waiting';
const root=createRoot(document.getElementById('root'));let generation=0;
window.renderFixture=({lang='zh',theme='light',scenario='handoff'}={})=>{
 saveUILanguage(lang);saveTheme(theme);applyTheme(theme);state='waiting';
 window.calls=[];
 window.codeshell={log(){},
  browserActivity:async()=>({title:'Fixture guide',url:docs,thumbnail:'/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=='}),
  browserTakeover:async(_s,_i,action)=>{window.calls.push(action);if(action==='cancel')state='cancelled';if(action==='return')state='returned';return {...receipt,state};}};
 const id=++generation;
 root.render(<I18nProvider key={id}><main data-generation={id} data-owned-pane className="fixed inset-0 flex min-w-0 flex-col bg-background text-foreground"><MessageStream messages={scenarios[scenario]} liveTurnActive={false} turnEpoch={1} engineSessionId="fixture-session"/></main></I18nProvider>);
 return id;
};`;

const bundle = await build({
  stdin: { contents: source, resolveDir: renderer, loader: "tsx" },
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  logLevel: "error",
  tsconfig: path.join(desktop, "tsconfig.json"),
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".wav": "empty" },
});
const cssPath = path.join(renderer, "styles/tailwind.css");
const compiled = await compile(await readFile(cssPath, "utf8"), {
  base: path.dirname(cssPath),
  from: cssPath,
  onDependency() {},
});
const scanner = new Scanner({
  sources: [{ base: renderer, pattern: "**/*.{ts,tsx,html}", negated: false }],
});
const css = compiled.build([
  ...scanner.scan(),
  ...scanner.scanFiles([{ content: source, extension: "tsx" }]),
]);
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  args: ["--disable-background-networking", "--disable-component-update", "--no-pings"],
});
const results = [];
const errors = [];
const blocked = [];
let failure;
try {
  for (const width of [780, 360]) {
    const context = await browser.newContext({
      reducedMotion: "reduce",
      serviceWorkers: "block",
      viewport: { width, height: 560 },
    });
    await context.route("**/*", (route) =>
      route.request().url() === "https://browser-activity.fixture.test/"
        ? route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><html><meta charset="utf-8"><body><div id="root"></div></body></html>',
          })
        : (blocked.push(route.request().url()), route.abort()),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("https://browser-activity.fixture.test/");
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });

    const mount = async (config) => {
      const generation = await page.evaluate((props) => window.renderFixture(props), config);
      await page.locator(`[data-generation="${generation}"]`).waitFor();
      await page.getByText(/^FINAL:/).waitFor();
      await page.waitForTimeout(80);
    };
    const measure = async (label) =>
      page.evaluate((label) => {
        const pane = document.querySelector("[data-owned-pane]");
        const cards = [...document.querySelectorAll("[data-browser-activity]")];
        const visible = (node) => {
          const box = node.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== "hidden";
        };
        const scroller = pane.querySelector(".cs-chat-transcript")?.parentElement ?? pane;
        return {
          label,
          viewport: window.innerWidth,
          documentScroll: document.documentElement.scrollWidth,
          scrollerOverflow: scroller.scrollWidth - scroller.clientWidth,
          text: pane.innerText,
          cards: cards.map((card) => {
            const box = card.getBoundingClientRect();
            const style = getComputedStyle(card);
            return {
              state: card.dataset.browserState,
              handoff: card.dataset.browserHandoff ?? null,
              height: Math.round(box.height),
              left: Math.round(box.left),
              right: Math.round(box.right),
              overflow: card.scrollWidth - card.clientWidth,
              border: style.borderTopWidth + " " + style.borderTopColor,
              background: style.backgroundColor,
              images: card.querySelectorAll("img").length,
              buttons: [...card.querySelectorAll("button")].filter(visible).map((button) => {
                const b = button.getBoundingClientRect();
                return {
                  text: button.innerText.replace(/\s+/g, " ").trim(),
                  inside: b.left >= box.left - 0.5 && b.right <= box.right + 0.5,
                  inViewport: b.left >= 0 && b.right <= window.innerWidth,
                  clipped: button.scrollWidth > button.clientWidth + 1,
                };
              }),
            };
          }),
          processHeaders: document.querySelectorAll(".cs-process-heading").length,
          focus: document.activeElement?.hasAttribute("data-tool-group-heading")
            ? "card-heading"
            : document.activeElement?.tagName,
        };
      }, label);
    const shot = async (name) => {
      const file = path.join(output, `${name}.png`);
      await page.screenshot({ path: file, clip: { x: 0, y: 0, width, height: 300 } });
      return file;
    };
    const check = (result) => {
      assert.ok(result.documentScroll <= result.viewport + 1, result.label + ": page overflow");
      assert.ok(result.scrollerOverflow <= 1, result.label + ": transcript overflow");
      for (const card of result.cards) {
        assert.ok(card.overflow <= 1, result.label + ": card overflow " + JSON.stringify(card));
        assert.ok(card.right <= result.viewport, result.label + ": card clipped");
        assert.equal(card.images, 0, result.label + ": collapsed card shows a picture");
        for (const button of card.buttons) {
          assert.ok(button.inside && button.inViewport, result.label + ": " + button.text);
          assert.ok(!button.clipped, result.label + ": clipped label " + button.text);
        }
      }
      return result;
    };

    for (const [lang, theme] of [
      ["zh", "light"],
      ["en", "dark"],
    ]) {
      const tag = `${width}-${lang}-${theme}`;
      const cancelName = lang === "zh" ? "取消接管" : "Cancel handoff";
      const returnName = lang === "zh" ? "完成，交还" : "Done, return control";
      const primaryName = lang === "zh" ? "去验证" : "Complete verification";

      // Waiting handoff: one card, actions visible without opening anything.
      await mount({ lang, theme, scenario: "handoff" });
      const waiting = check(await measure(`waiting ${tag}`));
      assert.equal(waiting.cards.length, 1, "one card for one browser task");
      assert.equal(waiting.cards[0].handoff, "waiting");
      assert.equal(waiting.processHeaders, 0, "browser-only turn has no process header");
      assert.deepEqual(
        waiting.cards[0].buttons.slice(1).map((button) => button.text),
        [primaryName, returnName, cancelName],
      );
      assert.ok(!waiting.text.includes("NARRATION"), "progress narration stays in details");
      assert.equal(waiting.text.split("FINAL:").length - 1, 1, "reply renders once");
      waiting.png = await shot(`waiting-${tag}`);

      // Expand: narration and steps appear once, inside the same card.
      await page.locator("[data-browser-activity] [data-tool-group-heading]").click();
      const expanded = await measure(`expanded ${tag}`);
      assert.equal(expanded.cards.length, 1);
      assert.equal(expanded.text.split("NARRATION").length - 1, 1, "narration renders once");
      assert.equal(expanded.cards[0].images, 0, "a handoff card never shows a page picture");
      expanded.png = await shot(`expanded-${tag}`);
      await page.locator("[data-browser-activity] [data-tool-group-heading]").click();

      // Real click: cancel settles the same card into its title line; focus stays.
      await page.getByRole("button", { name: cancelName, exact: true }).click();
      await page.locator("[data-browser-handoff=cancelled]").waitFor();
      const cancelled = check(await measure(`cancelled ${tag}`));
      assert.equal(cancelled.cards.length, 1);
      assert.equal(cancelled.cards[0].buttons.length, 1, "only the title line remains");
      assert.equal(cancelled.focus, "card-heading");
      assert.equal(cancelled.text.split("Fixture Account").length - 1, 1, "title shown once");
      assert.ok(!cancelled.text.includes("signup.fixture.test"), "no bare address");
      cancelled.png = await shot(`cancelled-${tag}`);

      await mount({ lang, theme, scenario: "handoff" });
      await page.getByRole("button", { name: returnName, exact: true }).click();
      await page.locator("[data-browser-handoff=returned]").waitFor();
      const returned = check(await measure(`returned ${tag}`));
      assert.equal(returned.cards[0].buttons.length, 1);
      returned.png = await shot(`returned-${tag}`);

      // Ordinary visit: one line; its picture only after opening.
      await mount({ lang, theme, scenario: "ordinary" });
      const ordinary = check(await measure(`ordinary ${tag}`));
      assert.equal(ordinary.cards.length, 1);
      assert.ok(ordinary.text.includes("Fixture guide"));
      await page.locator("[data-browser-activity] [data-tool-group-heading]").press("Enter");
      const opened = await measure(`ordinary-open ${tag}`);
      assert.equal(opened.cards[0].images, 1, "picture appears on demand");

      // A different tool between two browser steps keeps them separate.
      await mount({ lang, theme, scenario: "separate" });
      const separate = check(await measure(`separate ${tag}`));
      assert.equal(separate.cards.length, 2, "independent browser tasks stay apart");
      assert.equal(separate.processHeaders, 1, "the other tool keeps its process header");
      separate.png = await shot(`separate-${tag}`);

      for (const result of [waiting, expanded, cancelled, returned, ordinary, opened, separate])
        results.push({ ...result, text: undefined });
    }
    await context.close();
  }
  assert.deepEqual(errors, []);
} catch (error) {
  failure = error;
} finally {
  await browser.close();
  await writeFile(
    path.join(output, "measurements.json"),
    JSON.stringify({ results, errors, blocked, failure: failure?.message }, null, 2),
  );
}
for (const result of results)
  console.log(
    result.label.padEnd(26),
    JSON.stringify(
      result.cards.map(({ state, height, overflow, images, buttons, border }) => ({
        state,
        height,
        overflow,
        images,
        buttons: buttons.length,
        border,
      })),
    ),
    result.png ?? "",
  );
console.log("measurements:", path.join(output, "measurements.json"));
if (failure) throw failure;

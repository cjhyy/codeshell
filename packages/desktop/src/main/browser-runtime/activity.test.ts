import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import type { WebContents } from "electron";
import { readBrowserActivity, recordBrowserActivity } from "./activity.js";

const sessionId = "browser-activity-fixture";
const directory = join(sessionsRoot(), sessionId);
afterEach(() => rm(directory, { recursive: true, force: true }));

test("stores bounded user-only previews keyed to the same session and tool call", async () => {
  await mkdir(directory, { recursive: true });
  const thumbnail = Buffer.from([255, 216, 255, 217]);
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: 20, height: 20 }),
    resize: () => ({ toJPEG: () => thumbnail }),
  };
  const contents = {
    isDestroyed: () => false,
    getURL: () => "https://example.test/local?token=fixture#fragment",
    getTitle: () => "Local fixture",
    capturePage: async () => image,
  } as unknown as WebContents;
  for (let i = 0; i < 9; i++) {
    const activityId = "tool-" + i;
    await recordBrowserActivity(
      sessionId,
      { action: "snapshot", activityId },
      contents,
      '{"url":"https://example.test/local","elements":[]}',
      () => true,
    );
    expect(await readBrowserActivity(sessionId, [activityId])).toMatchObject({
      title: "Local fixture",
      url: "https://example.test/local",
    });
  }
  expect(await readBrowserActivity(sessionId, ["tool-0"])).toBeNull();
  expect(await readBrowserActivity("foreign-session", ["tool-8"])).toBeNull();
  const serialized = await readFile(join(directory, "browser-activity.json"), "utf8");
  expect(JSON.parse(serialized)).toHaveLength(6);
  expect(serialized).not.toContain("token=fixture");
  expect(serialized.length).toBeLessThan(6 * 35_000 + 512);
});

test("manual fields suppress subsequent previews until a clean observation", async () => {
  await mkdir(directory, { recursive: true });
  let captures = 0;
  const contents = {
    isDestroyed: () => false,
    getURL: () => "https://fixture.test/",
    getTitle: () => "Form",
    capturePage: async () => {
      captures++;
      return undefined;
    },
  } as unknown as WebContents;
  const record = (action: "snapshot" | "click", reply: object) =>
    recordBrowserActivity(
      sessionId,
      { action, activityId: "form" },
      contents,
      JSON.stringify(reply),
      () => true,
    );
  for (const field of [{ sensitive: true }, { requiresHumanInput: true }]) {
    await record("snapshot", { elements: [field] });
    await record("click", { ok: true });
    await record("snapshot", { elements: [], warnings: ["partial"] });
    expect(await readBrowserActivity(sessionId, ["form"])).toBeNull();
  }
  expect(captures).toBe(0);
  await record("snapshot", { elements: [] });
  expect(await readBrowserActivity(sessionId, ["form"])).toMatchObject({ title: "Form" });
});

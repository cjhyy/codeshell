import "./react-native-fixture";
import { afterEach, expect, mock, test } from "bun:test";
import { browserRemotePlatform, configureRemotePlatform } from "@codeshell/web/lib/platform";
import { DisplayStore } from "../src/display-state";
import { phoneText } from "../src/phone-messages";

mock.module("expo/fetch", () => ({ fetch: async () => Response.error() }));
const { workbenchApi } = await import("../src/workbench-api");

afterEach(() => configureRemotePlatform(browserRemotePlatform));

test("a missing thumbnail offers an on-demand original without losing access to the chat", async () => {
  const calls: string[] = [];
  let status = 200;
  configureRemotePlatform({
    ...browserRemotePlatform,
    gateway: true,
    requireAccountRelay: true,
    fetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes("variant=thumbnail")) return new Response(null, { status: 410 });
      return new Response("abc", {
        status,
        headers: { "content-length": "3", "content-type": "image/png" },
      });
    },
  });
  const api = workbenchApi("https://desktop.local", new DisplayStore("paired"));
  const lost: number[] = [];
  api.onAccessLost((value) => lost.push(value));
  const input = { sessionId: "mimi", seq: 4, index: 0 };
  const { signal } = new AbortController();
  await expect(api.readSessionAttachment(input, signal, "thumbnail")).rejects.toThrow(
    phoneText("tapForOriginal"),
  );
  expect(calls).toHaveLength(1);
  expect((await api.readSessionAttachment(input, signal)).bytes.byteLength).toBe(3);
  expect(calls[1]).not.toContain("variant");
  status = 410;
  await expect(api.readSessionAttachment(input, signal)).rejects.toThrow(
    phoneText("originalChanged"),
  );
  expect(lost).toEqual([]);
  status = 403;
  await expect(api.readSessionAttachment(input, signal)).rejects.toThrow();
  expect(lost).toEqual([403]);
});

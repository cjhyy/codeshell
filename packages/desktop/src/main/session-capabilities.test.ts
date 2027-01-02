import { expect, test } from "bun:test";
import { nativeSessionCapabilities } from "@cjhyy/code-shell-host/session-v2";
import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { DesktopSessionRuntime } from "./desktop-host/session-runtime.js";
import { readModelCapabilities } from "./mobile-remote/session-runtime.js";
import {
  boundCapabilities,
  externalSessionCapabilities,
  modelCapabilities,
} from "./session-capabilities.js";

const LOCAL = "external-runtime/codex-app-server/local.sample";
const codex = builtinExternalRuntimes.get("codex")!;
const local = { ...codex, permissions: "runtime-owned" as const, options: ["plan"] };

function host(known: boolean) {
  const runtime = new DesktopSessionRuntime(new Map(), {
    hostId: async () => "host",
    workspace: (_target, _ctx, read) => read("/work"),
    descriptor: (key) =>
      key.startsWith("codex/") ? codex : known ? (local as unknown as typeof codex) : undefined,
    view: () => undefined,
  });
  return {
    window: (model: string | null) => runtime.capabilities(model, "/work"),
    phone: (model: string | null) =>
      readModelCapabilities(
        { modelCapabilities: async (key, cwd) => runtime.capabilities(key, cwd) },
        model,
        "/work",
      ),
  };
}

test.each([null, "native-model", "codex/gpt-6.4", "external-runtime/bad", LOCAL])(
  "a window and a phone read the same capabilities for %s",
  async (model) => {
    for (const known of [true, false]) {
      const { window, phone } = host(known);
      expect(await phone(model)).toEqual(window(model));
    }
  },
);

test("no runtime answers for an unknown key, and a bound one keeps only the basics", async () => {
  expect(host(false).window(LOCAL)).toBeNull();
  expect(modelCapabilities(LOCAL)).toBeNull();
  expect(modelCapabilities("codex/gpt-6.4")).toEqual(externalSessionCapabilities(codex));
  expect(await readModelCapabilities({}, undefined)).toEqual({
    ...nativeSessionCapabilities(),
    append: false,
    // Its Goal owner proves the tools before every operation.
    goal: true,
    quickChat: false,
    effort: false,
    compact: false,
  });
  expect(boundCapabilities(externalSessionCapabilities(codex), false).goal).toBe(false);
});

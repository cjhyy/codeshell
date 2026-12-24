import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as host from "./index.extension-host.js";
import * as extension from "./index.extension.js";
import * as internal from "./index.internal.js";
import * as sdk from "./index.js";

test("the host-service entry lists reviewed names and shares their identity", () => {
  const source = readFileSync(new URL("./index.extension-host.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/export \*/);
  const known = { ...sdk, ...internal } as Record<string, unknown>;
  for (const [name, value] of Object.entries(host)) {
    if (name in known) expect(value, name).toBe(known[name]);
    expect(extension, `${name} already belongs to /extension`).not.toHaveProperty(name);
  }
  for (const name of ["Engine", "ToolExecutor", "PermissionClassifier"])
    expect(host).not.toHaveProperty(name);
});

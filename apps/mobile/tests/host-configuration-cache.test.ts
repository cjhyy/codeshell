import { expect, test } from "bun:test";
import {
  cachedHostConfiguration,
  rememberHostConfiguration,
  type HostConfiguration,
} from "../src/host-configuration";
import { DisplayStore } from "../src/display-state";
import type { WorkbenchApi } from "../src/workbench-api";

const snapshot = (path: string) => ({ workspace: { path } }) as unknown as HostConfiguration;

test("returning to Settings reuses the last snapshot for the same computer and workspace", () => {
  const computer = { display: new DisplayStore("computer") } as WorkbenchApi;
  expect(cachedHostConfiguration(computer, "/api/v1/configuration", "/repo")).toBeNull();
  const value = snapshot("/repo");
  rememberHostConfiguration(computer, "/api/v1/configuration", "/repo", value);
  expect(cachedHostConfiguration(computer, "/api/v1/configuration", "/repo")).toBe(value);
});

test("another computer, workspace or the global scope never sees that snapshot", () => {
  const computer = { display: new DisplayStore("computer") } as WorkbenchApi;
  rememberHostConfiguration(computer, "/api/v1/configuration", "/repo", snapshot("/repo"));
  expect(
    cachedHostConfiguration(
      { display: new DisplayStore("computer") } as WorkbenchApi,
      "/api/v1/configuration",
      "/repo",
    ),
  ).toBeNull();
  expect(cachedHostConfiguration(computer, "/api/v1/configuration", "/other")).toBeNull();
  expect(cachedHostConfiguration(computer, "/api/v1/configuration/global", "/repo")).toBeNull();
  expect(cachedHostConfiguration(computer, "/api/v1/configuration", undefined)).toBeNull();
});

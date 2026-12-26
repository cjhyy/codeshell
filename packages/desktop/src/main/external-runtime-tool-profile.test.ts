import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as coding from "@cjhyy/code-shell-capability-coding/capability";
import { BUILTIN_TOOLS } from "@cjhyy/code-shell-core";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import * as threadOwnership from "../host/composition/codex-thread-writer.js";
import { createCodingModule as createWorkerCodingModule } from "./coding-capability-module.js";
import {
  type createExternalMainToolDispatch,
  createExternalRuntimeToolSurface,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

afterEach(() => {
  mock.restore();
  // The worker module installs Desktop's trust decisions for the process.
  setProjectTrustResolver(null);
});

function unexpected(): never {
  throw new Error("Tool assembly must not execute a tool or create a writer");
}

function surfaceOptions() {
  const dispatch = mock<typeof createExternalMainToolDispatch>(() => unexpected);
  return {
    hostToolsEnabled: true,
    planMode: false,
    sessionId: "offline-assembly",
    createMainToolDispatch: dispatch,
    mainToolBindings: () => ({
      cwd: "/synthetic/project",
      sessionId: "offline-assembly",
      settingsScope: "full" as const,
    }),
    captureMainToolAuthority: () => () => true,
    mimiHost: () => undefined,
    readGoal: () => undefined,
    assertActive: unexpected,
  };
}

test("the default external catalog keeps the Coding definitions, order and Main dispatch", () => {
  const options = surfaceOptions();
  const { registry } = createExternalRuntimeToolSurface(options);
  const [catalog, bindings, authority] = options.createMainToolDispatch.mock.calls[0]!;
  const expected = [...BUILTIN_TOOLS, ...coding.CODING_TOOLS];

  expect(catalog).toEqual(expected);
  expect(registry.listTools()).toEqual(expected.map((tool) => tool.definition.name));
  expect(bindings).toBe(options.mainToolBindings);
  expect(authority).toBe(options.captureMainToolAuthority);
  expect(options.createMainToolDispatch).toHaveBeenCalledTimes(1);
  for (const tool of expected) {
    expect(registry.getTool(tool.definition.name)).toBe(tool.definition);
    expect(registry.getExposure(tool.definition.name)).toBe(tool.exposure);
  }
});

test("external surfaces forward each writer to the public factory and only replace DriveAgent execution", () => {
  const factory = spyOn(coding, "createCodingModule");
  const writerA = mock(unexpected);
  const writerB = mock(unexpected);
  const first = surfaceOptions();
  const second = surfaceOptions();
  createExternalRuntimeToolSurface({ ...first, codexThreadWriter: writerA });
  createExternalRuntimeToolSurface({ ...second, codexThreadWriter: writerB });

  expect(factory.mock.calls).toEqual([[writerA], [writerB]]);
  expect(writerA).not.toHaveBeenCalled();
  expect(writerB).not.toHaveBeenCalled();

  const [catalogA] = first.createMainToolDispatch.mock.calls[0]!;
  const [catalogB] = second.createMainToolDispatch.mock.calls[0]!;
  const expected = [...BUILTIN_TOOLS, ...coding.CODING_TOOLS];
  expect(catalogA.map(({ definition }) => definition.name)).toEqual(
    expected.map(({ definition }) => definition.name),
  );
  expect(catalogB.map(({ definition }) => definition.name)).toEqual(
    expected.map(({ definition }) => definition.name),
  );
  expect(catalogA.filter(({ definition }) => definition.name === "DriveAgent")).toHaveLength(1);
  expected.forEach((tool, index) => {
    const a = catalogA[index]!;
    const b = catalogB[index]!;
    expect(a.definition).toBe(tool.definition);
    expect(b.definition).toBe(tool.definition);
    expect(a.exposure).toBe(tool.exposure);
    expect(b.exposure).toBe(tool.exposure);
    if (tool.definition.name === "DriveAgent") {
      expect(a.execute).not.toBe(tool.execute);
      expect(b.execute).not.toBe(tool.execute);
      expect(b.execute).not.toBe(a.execute);
    } else {
      expect(a).toBe(tool);
      expect(b).toBe(tool);
    }
  });
});

test("an explicit capability catalog keeps its own exposure and bypasses the default factory", () => {
  const options = surfaceOptions();
  const factory = spyOn(coding, "createCodingModule");
  const writer = mock(unexpected);
  const catalog = coding.CODING_TOOLS.filter(({ definition }) => definition.name === "DriveAgent");
  const { registry, exposure } = createExternalRuntimeToolSurface({
    ...options,
    codexThreadWriter: writer,
    toolProfile: {
      id: "offline-explicit",
      catalog,
      instructions: "",
      context: {},
      services: () => undefined,
      visibility: () => ({}),
    },
  });

  expect(factory).not.toHaveBeenCalled();
  expect(writer).not.toHaveBeenCalled();
  expect(options.createMainToolDispatch).not.toHaveBeenCalled();
  expect(registry.listTools()).toEqual(["DriveAgent"]);
  expect(exposure.toolNames).toEqual(new Set(["DriveAgent"]));
  expect(registry.getTool("DriveAgent")).toBe(catalog[0]!.definition);
});

test("each Engine worker captures its own legacy directory and defers its writer", () => {
  const stub = { launch: unexpected, bind: unexpected, assertCurrent: unexpected };
  const createWriter = spyOn(threadOwnership, "desktopCodexThreadWriter").mockReturnValue(stub);
  const factory = spyOn(coding, "createCodingModule");
  const env = process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES;
  try {
    process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES = "/synthetic/rooms-a";
    createWorkerCodingModule();
    process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES = "/synthetic/rooms-b";
    createWorkerCodingModule();
    delete process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES;
    createWorkerCodingModule();
  } finally {
    if (env === undefined) delete process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES;
    else process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES = env;
  }

  expect(createWriter).not.toHaveBeenCalled();
  expect(factory).toHaveBeenCalledTimes(3);
  for (const [writer] of factory.mock.calls) expect(writer?.()).toBe(stub);
  expect(createWriter.mock.calls).toEqual([
    [undefined, "/synthetic/rooms-a"],
    [undefined, "/synthetic/rooms-b"],
    [undefined, undefined],
  ]);
});

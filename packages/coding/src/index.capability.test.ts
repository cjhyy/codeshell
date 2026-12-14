import { expect, mock, test } from "bun:test";
import { CODING_TOOLS, createCodingModule } from "./index.capability.js";

function catalog(module: ReturnType<typeof createCodingModule>) {
  return module.engine?.tools?.map(({ tool }) => tool) ?? [];
}

function usesDefaultCatalog(module: ReturnType<typeof createCodingModule>) {
  const tools = catalog(module);
  return tools.length === CODING_TOOLS.length &&
    tools.every((tool, index) => tool === CODING_TOOLS[index]);
}

function unexpectedWriter(): never {
  throw new Error("A writer must stay deferred during module construction");
}

test("the Coding factory is a zero-arity callback with the default catalog", () => {
  expect(createCodingModule.length).toBe(0);
  expect(usesDefaultCatalog(createCodingModule())).toBe(true);
  expect(usesDefaultCatalog(createCodingModule(undefined))).toBe(true);
});

test("array mapping leaves both string and function elements out of the Coding catalog", () => {
  const first = mock(unexpectedWriter);
  const second = mock(unexpectedWriter);
  const strings = ["a", "b"].map(createCodingModule);
  const functions = [first, second].map(createCodingModule);

  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  expect(strings.map(usesDefaultCatalog)).toEqual([true, true]);
  expect(functions.map(usesDefaultCatalog)).toEqual([true, true]);
});

test("direct writer factories remain deferred and give each Coding module its own executor", () => {
  const writerA = mock(unexpectedWriter);
  const writerB = mock(unexpectedWriter);
  const toolsA = catalog(createCodingModule(writerA));
  const toolsB = catalog(createCodingModule(writerB));
  const names = CODING_TOOLS.map(({ definition }) => definition.name);

  expect(writerA).not.toHaveBeenCalled();
  expect(writerB).not.toHaveBeenCalled();
  expect(toolsA.map(({ definition }) => definition.name)).toEqual(names);
  expect(toolsB.map(({ definition }) => definition.name)).toEqual(names);

  for (const [index, original] of CODING_TOOLS.entries()) {
    const a = toolsA[index]!;
    const b = toolsB[index]!;
    expect(a.definition).toBe(original.definition);
    expect(b.definition).toBe(original.definition);
    if (original.definition.name === "DriveAgent") {
      expect(a.execute).not.toBe(original.execute);
      expect(b.execute).not.toBe(original.execute);
      expect(a.execute).not.toBe(b.execute);
    } else {
      expect(a).toBe(original);
      expect(b).toBe(original);
    }
  }
  expect(usesDefaultCatalog(createCodingModule())).toBe(true);
});

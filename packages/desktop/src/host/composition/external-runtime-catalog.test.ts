import { expect, test } from "bun:test";
import { warmExternalRuntimeCatalog } from "./external-runtime-catalog.js";

test("startup discovers built-in models once, and only while the feature is on", async () => {
  const searches: Array<string | undefined> = [];
  const directory = {
    models: {
      list: async (searchPath?: string) => {
        searches.push(searchPath);
        throw new Error("discovery is best effort");
      },
    },
  };
  warmExternalRuntimeCatalog(directory, () => false, 0);
  await Bun.sleep(5);
  expect(searches).toEqual([]);
  warmExternalRuntimeCatalog(directory, () => true, 0);
  await Bun.sleep(5);
  expect(searches).toEqual([process.env.PATH ?? ""]);
});

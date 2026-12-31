import { expect, test } from "bun:test";
import { runPetAutoArchive } from "./mimi-archive.js";

test("enabled scheduled continuations protect only their target from auto archive", async () => {
  const archived: string[] = [];
  await runPetAutoArchive(
    { refreshCatalog: async () => {} } as never,
    {
      listAllDiskSessions: async () =>
        ["active", "paused", "idle"].map((engineSessionId) => ({
          engineSessionId,
          status: "completed",
          updatedAt: 1,
        })) as never,
      archiveDiskSession: async (id: string) => {
        archived.push(id);
      },
    } as never,
    async () => [
      { enabled: true, resumeSessionId: "active" },
      { enabled: false, resumeSessionId: "paused" },
    ],
  );
  expect(archived).toEqual(["paused", "idle"]);
});

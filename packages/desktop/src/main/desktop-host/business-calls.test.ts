import { expect, test } from "bun:test";
import { HostBusinessCalls, claimBusinessCommit } from "../../host/composition/business-calls.js";
test("withdrawal fences a late commit but keeps acknowledged work", async () => {
  let committed = 0;
  const wait = Promise.withResolvers<void>();
  const calls = new HostBusinessCalls({
    "sessions/deleteFiles": async (_, grant) => {
      await wait.promise;
      claimBusinessCommit(grant.permit);
      committed++;
    },
  });
  const patch = { sessionId: "s" };
  const pending = calls.run("1", "sessions/deleteFiles", patch);
  calls.revoke("1");
  wait.resolve();
  await expect(pending).rejects.toThrow("revoked");
  expect(committed).toBe(0);
  await calls.run("2", "sessions/deleteFiles", patch);
  calls.revoke("2");
  expect(committed).toBe(1);
  await expect(calls.run("3", "__proto__", {})).rejects.toThrow("Unknown");
});

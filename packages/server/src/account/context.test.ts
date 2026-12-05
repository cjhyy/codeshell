import { expect, test } from "bun:test";
import { nativeContextInput, readOrPatchNativeContext } from "./context.js";
import type { CloudAccountRequest } from "./http.js";

const subject = {
  accountOrigin: "https://example.test",
  accountId: "11111111-1111-4111-8111-111111111111",
};
const root = "22222222-2222-4222-8222-222222222222";
const current = {
  schemaVersion: 1,
  scope: { kind: "account" },
  revision: "new",
  status: "ready",
  data: { themeMode: "light" },
};
const raw = {
  op: "patch",
  subject,
  root,
  revision: "old",
  mutationId: "33333333-3333-4333-8333-333333333333",
  patch: { themeMode: null, uiLanguage: "zh" },
};
test("native input permits only bounded account-scoped display mutations", () => {
  expect(nativeContextInput(raw)).toEqual(raw);
  for (const input of [
    { ...raw, patch: {} },
    { ...raw, patch: { role: "admin" } },
    { ...raw, patch: { themeMode: "unknown" } },
    { ...raw, root: "" },
    { ...raw, revision: 'bad"header' },
    { ...raw, subject: { ...subject, scope: "other" } },
    { ...raw, token: "extra" },
    { op: "read", subject, headers: {} },
  ])
    expect(() => nativeContextInput(input)).toThrow();
});
test("only validated public preference data crosses back to the desktop", async () => {
  let seen: CloudAccountRequest | undefined;
  const result = await readOrPatchNativeContext(
    async (input) => {
      seen = input;
      return { error: "context_revision_mismatch", module: current, ignored: "private" };
    },
    nativeContextInput(raw),
    root,
    "test-token",
    new AbortController().signal,
  );
  expect(seen).toMatchObject({
    method: "PATCH",
    path: "/api/v1/account/context/modules/codeshell.ui.preferences",
    preferenceRevision: "old",
    body: { expectedRootSessionId: root, expectedAccountId: subject.accountId, patch: raw.patch },
  });
  expect(result).toEqual({
    op: "patch",
    subject,
    root,
    conflict: true,
    module: { status: "ready", revision: "new", data: { themeMode: "light" } },
  });
  await expect(
    readOrPatchNativeContext(
      async () => ({
        version: 1,
        subject: { ...subject, accountId: root },
        contextRevision: "x",
        modules: {},
      }),
      { op: "read", subject },
      root,
      "test-token",
      new AbortController().signal,
    ),
  ).rejects.toThrow();
});

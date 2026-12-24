import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import {
  writeExternalRuntimeBinding,
  writeExternalRuntimeConfirmation,
} from "./external-runtime-binding.js";
import {
  bindingProof,
  resolveRuntimeBinding,
  type BindingRecord,
} from "./external-runtime-binding-identity.js";

const cwd = "/fixture";
const revision = "15ac85bd-7378-4e65-a2cb-e0d11d8e24dc";
const original = {
  kind: "acp",
  runtimeId: "adapter-one",
  runtimeRevision: revision,
  cwd,
  runtimeSessionId: " exact \t",
} satisfies BindingRecord;
function expectUnavailable(resolve: () => unknown) {
  let failure: unknown;
  try {
    resolve();
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({ code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE" });
}
const created: string[] = [];

afterEach(() => {
  for (const id of created.splice(0))
    rmSync(join(sessionsRoot(), id), { recursive: true, force: true });
});

function businessSession() {
  const id = crypto.randomUUID();
  new SessionManager().create(cwd, "external-runtime/acp/adapter-one/", "acp", id);
  created.push(id);
  return id;
}

test("reads a compatible unowned v1 record without inventing ACP establishment from a model choice", () => {
  const id = businessSession();
  expect(resolveRuntimeBinding(id, original, true, false)).toBeUndefined();
  writeExternalRuntimeBinding(id, original);
  expect(resolveRuntimeBinding(id, original, true, true)).toBe(original.runtimeSessionId);
});

test.each([
  ["runtime", { runtimeId: "adapter-two" }],
  ["approval", { runtimeRevision: "036bc82e-903a-42b5-a92e-69ea39e21740" }],
  ["cwd", { cwd: "/fixture-replaced" }],
  ["exact ID", { runtimeSessionId: original.runtimeSessionId.trim() }],
] as const)("confirmed identity refuses a changed %s in the sidecar", (_label, change) => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, { ...original, ownerSessionId: id, ...change });
  writeExternalRuntimeConfirmation(id, {
    version: 1,
    ownerSessionId: id,
    active: bindingProof(original),
  });
  expectUnavailable(() => resolveRuntimeBinding(id, original, true, false));
  expectUnavailable(() => resolveRuntimeBinding(id, { ...original, ...change }, true, true));
});

test("an unconfirmed provider record is never accepted as an active binding", () => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, { ...original, ownerSessionId: id });
  writeExternalRuntimeConfirmation(id, {
    version: 1,
    ownerSessionId: id,
    pending: [bindingProof(original)],
  });
  expectUnavailable(() => resolveRuntimeBinding(id, original, true, false));
  expectUnavailable(() => resolveRuntimeBinding(id, original, true, true));
});

test("an ownership mismatch in the confirmation cannot authorize a sidecar", () => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, original);
  writeExternalRuntimeConfirmation(id, {
    version: 1,
    ownerSessionId: businessSession(),
    active: bindingProof(original),
  });
  expectUnavailable(() => resolveRuntimeBinding(id, original, true, false));
});

test("a confirmed non-ACP binding gives the ordinary ACP selection a separate target", () => {
  const id = businessSession();
  const claude = {
    kind: "claude-code",
    cwd,
    model: "sonnet",
    runtimeSessionId: "claude-fixture",
  } satisfies BindingRecord;
  new SessionManager().updateSessionState(id, {
    externalAcpBinding: {
      runtimeId: original.runtimeId,
      cwd,
      sessionIdDigest: bindingProof(original).sessionIdDigest,
    },
  });
  writeExternalRuntimeBinding(id, { ...claude, ownerSessionId: id });
  writeExternalRuntimeConfirmation(id, {
    version: 1,
    ownerSessionId: id,
    active: bindingProof(claude),
  });
  expect(resolveRuntimeBinding(id, claude, true, true)).toBe("claude-fixture");
  expect(resolveRuntimeBinding(id, original, true, false)).toBeUndefined();
  expectUnavailable(() => resolveRuntimeBinding(id, original, true, true));
});

import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import {
  inspectExternalRuntimeBinding,
  writeExternalRuntimeBinding,
} from "./external-runtime-binding.js";
import {
  resolveRuntimeBinding,
  takeExternalProfileSwitch,
} from "./external-runtime-binding-identity.js";
import { NO_PERSONA_PROFILE_BASIS } from "./external-runtime-profile-choice.js";

const cwd = "/fixture";
const jade = "a".repeat(64);
const amber = "b".repeat(64);
const created: string[] = [];

afterEach(() => {
  for (const id of created.splice(0))
    rmSync(join(sessionsRoot(), id), { recursive: true, force: true });
});

function businessSession() {
  const id = crypto.randomUUID();
  new SessionManager().create(cwd, "external-runtime/codex/gpt-5", "codex", id);
  created.push(id);
  return id;
}

const record = (profileBasis?: string) => ({
  kind: "codex" as const,
  cwd,
  model: "gpt-5",
  runtimeSessionId: "thread-1",
  ...(profileBasis ? { profileBasis } : {}),
});

test("the persona basis survives a cold read of the binding sidecar", () => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, record(jade));
  expect(inspectExternalRuntimeBinding(id)?.profileBasis).toBe(jade);
  expect(() => writeExternalRuntimeBinding(id, record("not-a-digest"))).toThrow(/invalid/);
  expect(inspectExternalRuntimeBinding(id)?.profileBasis).toBe(jade);
});

test("the same basis resumes; a switched basis starts a visible new thread", () => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, record(jade));
  const target = { kind: "codex" as const, cwd, model: "gpt-5" };
  expect(resolveRuntimeBinding(id, { ...target, profileBasis: jade }, true, false)).toBe(
    "thread-1",
  );
  expect(takeExternalProfileSwitch(id)).toBeUndefined();
  expect(
    resolveRuntimeBinding(id, { ...target, profileBasis: amber }, true, false),
  ).toBeUndefined();
  expect(takeExternalProfileSwitch(id)).toBe("changed");
  expect(takeExternalProfileSwitch(id)).toBeUndefined();
  // History and the old record are untouched by the decision itself.
  expect(inspectExternalRuntimeBinding(id)?.runtimeSessionId).toBe("thread-1");
});

test("a required continuation across a persona switch fails by name", () => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, record(jade));
  let failure: unknown;
  try {
    resolveRuntimeBinding(
      id,
      { kind: "codex", cwd, model: "gpt-5", profileBasis: amber },
      true,
      true,
    );
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({ code: "EXTERNAL_RUNTIME_PROFILE_CHANGED" });
});

test("a legacy binding without evidence resumes only a persona-free selection", () => {
  const id = businessSession();
  writeExternalRuntimeBinding(id, record());
  const target = { kind: "codex" as const, cwd, model: "gpt-5" };
  expect(
    resolveRuntimeBinding(id, { ...target, profileBasis: NO_PERSONA_PROFILE_BASIS }, true, false),
  ).toBe("thread-1");
  expect(resolveRuntimeBinding(id, { ...target, profileBasis: jade }, true, false)).toBeUndefined();
  expect(takeExternalProfileSwitch(id)).toBe("legacy");
  // A target computed without a basis (described runtimes) keeps the old rule.
  expect(resolveRuntimeBinding(id, target, true, false)).toBe("thread-1");
});

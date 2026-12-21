import { expect, test } from "bun:test";

import type { SessionUiAuthority } from "../sessionUiAuthority";
import { createAuthoritySignal, prepareAttachmentWhenReady } from "./attachmentAuthorityWait";

function authority(
  sessionId: string,
  rootStatus: SessionUiAuthority["rootStatus"],
  extra: Partial<SessionUiAuthority> = {},
): SessionUiAuthority {
  const ok = rootStatus === "ok";
  return {
    configurationTarget: { sessionId },
    configurationAvailable: ok,
    mainRoot: ok ? "/w" : null,
    mainRootId: ok ? "root" : null,
    workspaceRoot: ok ? "/w" : null,
    projectId: ok ? "p" : null,
    rootStatus,
    ...extra,
  };
}

function prepareFrom(signal: ReturnType<typeof createAuthoritySignal>, sessionId: string) {
  return () => {
    const current = signal.current();
    return current.configurationAvailable &&
      "sessionId" in current.configurationTarget &&
      current.configurationTarget.sessionId === sessionId &&
      current.workspaceRoot
      ? { cwd: current.workspaceRoot, sessionId }
      : null;
  };
}

test("waits for the same Session's loading authority and then prepares once", async () => {
  const signal = createAuthoritySignal(authority("a", "loading"));
  let prepares = 0;
  const prepare = prepareFrom(signal, "a");
  const result = prepareAttachmentWhenReady({
    prepare: () => {
      prepares += 1;
      return prepare();
    },
    isCurrent: () => true,
    liveEngineSessionId: () => "a",
    signal,
  });
  await Promise.resolve();
  signal.publish(authority("a", "ok"));
  expect(await result).toEqual({ cwd: "/w", sessionId: "a" });
  expect(prepares).toBe(2);
});

test("stops when the selection is no longer current while waiting", async () => {
  const signal = createAuthoritySignal(authority("a", "loading"));
  let current = true;
  const result = prepareAttachmentWhenReady({
    prepare: prepareFrom(signal, "a"),
    isCurrent: () => current,
    liveEngineSessionId: () => "a",
    signal,
  });
  current = false;
  signal.publish(authority("a", "ok"));
  expect(await result).toBeNull();
});

test("stops when navigation moved to another Session", async () => {
  const signal = createAuthoritySignal(authority("a", "loading"));
  let live = "a";
  const result = prepareAttachmentWhenReady({
    prepare: prepareFrom(signal, "a"),
    isCurrent: () => true,
    liveEngineSessionId: () => live,
    signal,
  });
  live = "b";
  signal.publish(authority("b", "ok"));
  expect(await result).toBeNull();
});

test("retries a failed lookup exactly once before giving up", async () => {
  let retries = 0;
  const signal = createAuthoritySignal(authority("a", "unavailable"));
  const failed = (): SessionUiAuthority =>
    authority("a", "unavailable", {
      retryWorkspaceAuthority: async () => {
        retries += 1;
        queueMicrotask(() => signal.publish(failed()));
      },
    });
  signal.publish(failed());
  const result = await prepareAttachmentWhenReady({
    prepare: prepareFrom(signal, "a"),
    isCurrent: () => true,
    liveEngineSessionId: () => "a",
    signal,
  });
  expect(result).toBeNull();
  expect(retries).toBe(1);
});

test("a retried lookup that recovers is used", async () => {
  const signal = createAuthoritySignal(
    authority("a", "unavailable", {
      retryWorkspaceAuthority: async () => {
        queueMicrotask(() => signal.publish(authority("a", "ok")));
      },
    }),
  );
  const result = await prepareAttachmentWhenReady({
    prepare: prepareFrom(signal, "a"),
    isCurrent: () => true,
    liveEngineSessionId: () => "a",
    signal,
  });
  expect(result).toEqual({ cwd: "/w", sessionId: "a" });
});

test("a resolved missing workspace and project fallbacks fail without waiting", async () => {
  for (const settled of [
    authority("a", "dir_missing"),
    { ...authority("a", "loading"), configurationTarget: { projectId: "p" } },
  ]) {
    const signal = createAuthoritySignal(settled);
    const result = await prepareAttachmentWhenReady({
      prepare: prepareFrom(signal, "a"),
      isCurrent: () => true,
      liveEngineSessionId: () => "a",
      signal,
      timeoutMs: 60_000,
    });
    expect(result).toBeNull();
  }
});

test("gives up after the deadline when the lookup never settles", async () => {
  const signal = createAuthoritySignal(authority("a", "loading"));
  const started = Date.now();
  const result = await prepareAttachmentWhenReady({
    prepare: prepareFrom(signal, "a"),
    isCurrent: () => true,
    liveEngineSessionId: () => "a",
    signal,
    timeoutMs: 20,
  });
  expect(result).toBeNull();
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("drafts never wait", async () => {
  const signal = createAuthoritySignal(authority("a", "loading"));
  const result = await prepareAttachmentWhenReady({
    prepare: () => null,
    isCurrent: () => true,
    liveEngineSessionId: () => null,
    signal,
    timeoutMs: 60_000,
  });
  expect(result).toBeNull();
});

import { afterEach, describe, expect, test } from "bun:test";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import type { SessionSummary } from "../../shared/workbench-session";
import { directoryRow } from "../test-utils/directory.fixture";
import {
  clearDesktopModelChoices,
  existingSessionModelRoute,
  hasDesktopModelChoice,
  holdsWorkbenchRoute,
  moveDesktopModelChoice,
  noteDesktopModelChoice,
  panelBindingModelKey,
  pendingDesktopModelChoice,
  SESSION_MODEL_RESELECT,
  sessionRowModel,
} from "./sessionModelRoute";

const bucket = "p::s";
function listed(settings: SessionDirectoryEntry["settings"], effective = settings): SessionSummary {
  return {
    id: "s",
    engineSessionId: "s",
    title: "s",
    createdAt: 1,
    updatedAt: 1,
    directory: { ...directoryRow("s"), settings, effective },
  };
}
const unlisted: SessionSummary = { id: "s", title: "s", createdAt: 1, updatedAt: 1 };

afterEach(() => clearDesktopModelChoices());

describe("sessionRowModel", () => {
  test("an explicit Session setting outranks the effective default", () => {
    expect(sessionRowModel(listed({ model: "chosen" }, { model: "default" }).directory)).toBe(
      "chosen",
    );
    expect(sessionRowModel(listed({}, { model: "default" }).directory)).toBe("default");
    expect(sessionRowModel(listed({}).directory)).toBeNull();
    expect(sessionRowModel(undefined)).toBeNull();
  });

  test("a 0.8.0 runtime key opens on the model that replaced it", () => {
    expect(sessionRowModel(listed({ model: "codex/gpt-5.1-codex-max" }).directory)).toBe(
      "codex/gpt-5.6-sol",
    );
  });
});

describe("existingSessionModelRoute", () => {
  test("a listed Session with a model never waits or asks to reselect", () => {
    const row = listed({ model: "codex/gpt-6.3-astra" });
    expect(existingSessionModelRoute(bucket, row, undefined)).toEqual({
      key: "codex/gpt-6.3-astra",
    });
    // A stale renderer override never outranks the Host row.
    expect(existingSessionModelRoute(bucket, row, "older")).toEqual({
      key: "codex/gpt-6.3-astra",
    });
  });

  test("a pick shows at once and gives way to the row once the Host confirms it", () => {
    noteDesktopModelChoice(bucket, "picked", "codex/gpt-6.3-astra");
    expect(
      existingSessionModelRoute(bucket, listed({ model: "codex/gpt-6.3-astra" }), "picked"),
    ).toEqual({ key: "picked" });
    expect(pendingDesktopModelChoice(bucket, "picked")).toBe("picked");
    expect(existingSessionModelRoute(bucket, listed({ model: "picked" }), "picked")).toEqual({
      key: "picked",
    });
    expect(hasDesktopModelChoice(bucket, "picked")).toBe(false);
  });

  test("another client moving the row elsewhere supersedes an unconfirmed pick", () => {
    noteDesktopModelChoice(bucket, "picked", "before");
    expect(existingSessionModelRoute(bucket, listed({ model: "phone" }), "picked")).toEqual({
      key: "phone",
    });
    expect(hasDesktopModelChoice(bucket, "picked")).toBe(false);
  });

  test("a Session the Host has not listed yet keeps its local choice, else waits", () => {
    expect(existingSessionModelRoute(bucket, unlisted, "first-run")).toEqual({ key: "first-run" });
    expect(existingSessionModelRoute(bucket, unlisted, undefined)).toEqual({ reason: "loading" });
    expect(existingSessionModelRoute(bucket, undefined, undefined)).toEqual({ reason: "loading" });
  });

  test("only a listed Session without any model asks to reselect", () => {
    expect(existingSessionModelRoute(bucket, listed({}), undefined)).toEqual({
      reason: "reselect",
    });
    noteDesktopModelChoice(bucket, "picked");
    expect(existingSessionModelRoute(bucket, listed({}), "picked")).toEqual({ key: "picked" });
  });
});

test("materializing a draft moves only its explicit pick and frees the shared draft slot", () => {
  const draft = "p::_none_";
  noteDesktopModelChoice(draft, "picked");
  moveDesktopModelChoice(draft, bucket);
  expect(hasDesktopModelChoice(bucket, "picked")).toBe(true);
  expect(hasDesktopModelChoice(draft, "picked")).toBe(false);
  moveDesktopModelChoice(draft, "p::next");
  expect(hasDesktopModelChoice("p::next", "picked")).toBe(false);
});

describe("holdsWorkbenchRoute", () => {
  test("only a loading route can hold, and only its own captured model", () => {
    expect(holdsWorkbenchRoute({ key: "a" }, false, bucket, "a")).toBe(false);
    expect(holdsWorkbenchRoute({ reason: "loading", held: { key: "a" } }, false, bucket, "a")).toBe(
      true,
    );
    expect(holdsWorkbenchRoute({ reason: "loading", held: { key: "a" } }, false, bucket, "b")).toBe(
      false,
    );
    noteDesktopModelChoice(bucket, "draft-pick");
    expect(holdsWorkbenchRoute({ reason: "loading" }, true, bucket, "draft-pick")).toBe(true);
    expect(holdsWorkbenchRoute({ reason: "loading" }, true, bucket, "other")).toBe(false);
  });
});

describe("panelBindingModelKey", () => {
  test("a Session awaiting reselection binds Panel Apps without a model", () => {
    expect(panelBindingModelKey(SESSION_MODEL_RESELECT, "default-model")).toBeNull();
    expect(panelBindingModelKey(SESSION_MODEL_RESELECT, null)).toBeNull();
  });

  test("a recorded Session model wins, and an unopened Session uses the default", () => {
    expect(panelBindingModelKey("codex/gpt", "default-model")).toBe("codex/gpt");
    expect(panelBindingModelKey(undefined, "default-model")).toBe("default-model");
    expect(panelBindingModelKey(undefined, null)).toBeNull();
  });
});

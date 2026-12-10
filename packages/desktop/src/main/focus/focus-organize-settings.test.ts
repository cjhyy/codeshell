import { describe, expect, test } from "bun:test";
import { createFocusOrganizeSettings } from "./focus-organize-settings.js";

/** The user settings layer, counting how often it is read. */
function source(initial: Record<string, unknown>) {
  let organize = initial;
  let failure: Error | undefined;
  let clock = 1_000;
  const reads: number[] = [];
  const logs: string[] = [];
  const settings = createFocusOrganizeSettings({
    readSettings: () => {
      reads.push(clock);
      if (failure) throw failure;
      return { pet: { focus: { organize } } };
    },
    now: () => clock,
    log: (event) => logs.push(event),
  });
  return {
    settings,
    reads,
    logs,
    write: (next: Record<string, unknown>) => (organize = next),
    fail: (error: Error | undefined) => (failure = error),
    advance: (ms: number) => (clock += ms),
  };
}

describe("main's reads of the Focus organize settings", () => {
  test("one read serves the reads a change fans out to; a settings change reads again", () => {
    const f = source({ enabled: true, time: "21:00" });
    expect(f.settings.read()).toEqual({ enabled: true, time: "21:00" });
    f.advance(1_000);
    f.write({ enabled: false, time: "21:00" });
    // Sync, then each window's rule list, all within a moment.
    expect(f.settings.read().enabled).toBe(true);
    expect(f.reads).toHaveLength(1);
    f.settings.changed();
    expect(f.settings.read()).toEqual({ enabled: false, time: "21:00" });
    expect(f.reads).toHaveLength(2);
  });

  test("kept only briefly: a change nobody announced shows within seconds", () => {
    const f = source({ enabled: true });
    f.settings.read();
    f.write({ enabled: true, time: "06:30" });
    f.advance(4_999);
    expect(f.settings.read().time).toBe("22:30");
    f.advance(1);
    expect(f.settings.read().time).toBe("06:30");
    expect(f.reads).toHaveLength(2);
  });

  test("a failed read stands in the defaults, flagged, is logged, and is never kept", () => {
    const f = source({ enabled: true, time: "21:00" });
    f.fail(new Error("EACCES"));
    expect(f.settings.read()).toEqual({ enabled: false, time: "22:30", unreadable: true });
    expect(f.logs).toEqual(["pet.focus.settings_read_failed"]);
    f.fail(undefined);
    expect(f.settings.read()).toEqual({ enabled: true, time: "21:00" });
    expect(f.reads).toHaveLength(2);
  });

  test("what a caller does with a read does not reach the next caller", () => {
    const f = source({ enabled: true });
    const first = f.settings.read();
    first.enabled = false;
    expect(f.settings.read().enabled).toBe(true);
  });
});

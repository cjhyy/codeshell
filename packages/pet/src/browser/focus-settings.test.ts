import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FOCUS_ORGANIZE_TIME,
  focusOrganizeFromSettings,
  focusOrganizeSettingsPatch,
  isFocusOrganizeTime,
} from "./focus-settings.js";

const organize = (value: unknown) => ({ pet: { focus: { organize: value } } });

describe("pet.focus.organize", () => {
  test("defaults: off, 22:30, following Mimi", () => {
    for (const settings of [undefined, null, {}, { pet: {} }, organize(null), organize([])])
      expect(focusOrganizeFromSettings(settings)).toEqual({
        enabled: false,
        time: DEFAULT_FOCUS_ORGANIZE_TIME,
      });
    expect(DEFAULT_FOCUS_ORGANIZE_TIME).toBe("22:30");
  });

  test("each field falls back on its own", () => {
    expect(
      focusOrganizeFromSettings(organize({ enabled: true, time: "07:05", modelKey: "main" })),
    ).toEqual({ enabled: true, time: "07:05", modelKey: "main" });
    // A switch that is not exactly true is off; a bad time is the default; a bad key remains unavailable.
    expect(
      focusOrganizeFromSettings(organize({ enabled: "yes", time: "7:05", modelKey: " main" })),
    ).toEqual({ enabled: false, time: "22:30", modelKey: "" });
    expect(
      focusOrganizeFromSettings(organize({ enabled: true, time: "24:00", modelKey: "" })),
    ).toEqual({ enabled: true, time: "22:30", modelKey: "" });
  });

  test("a null explicitly clears the override and leaves the other fields intact", () => {
    expect(focusOrganizeFromSettings(organize({ enabled: true, time: "19:15", modelKey: null })))
      .toEqual({ enabled: true, time: "19:15" });
  });

  test("times are a whole 24-hour clock time", () => {
    for (const time of ["00:00", "09:30", "23:59"]) expect(isFocusOrganizeTime(time)).toBe(true);
    for (const time of ["24:00", "9:30", "09:60", "09:30:00", "", 930])
      expect(isFocusOrganizeTime(time)).toBe(false);
  });
});

describe("a settings change", () => {
  test("writes only the fields given", () => {
    expect(focusOrganizeSettingsPatch({ enabled: true })).toEqual(organize({ enabled: true }));
    expect(focusOrganizeSettingsPatch({ time: "06:45" })).toEqual(organize({ time: "06:45" }));
    expect(focusOrganizeSettingsPatch({ modelKey: "codex/gpt-6.1-sol" })).toEqual(
      organize({ modelKey: "codex/gpt-6.1-sol" }),
    );
    // null deletes the key in the settings write: back to following Mimi.
    expect(focusOrganizeSettingsPatch({ modelKey: null })).toEqual(organize({ modelKey: null }));
    expect(focusOrganizeSettingsPatch({})).toEqual(organize({}));
  });

  test("refuses a value the settings schema would drop, instead of writing it", () => {
    expect(() => focusOrganizeSettingsPatch({ time: "7:00" })).toThrow(
      "invalid Focus organize time",
    );
    expect(() => focusOrganizeSettingsPatch({ modelKey: " main " })).toThrow(
      "invalid Focus organize model",
    );
    expect(() => focusOrganizeSettingsPatch({ enabled: "on" as never })).toThrow(
      "invalid Focus organize switch",
    );
  });
});

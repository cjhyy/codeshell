import { afterEach, describe, expect, test } from "bun:test";
import {
  FOCUS_LIMITS,
  focusDay,
  focusLogCall,
  focusShiftDay,
  focusViewQuery,
  focusWeekBody,
  focusWeekday,
} from "./focus-log.js";
import {
  focusWeekdayName,
  focusWeekRequest,
  focusWeekStart,
  focusWeekStartOf,
} from "./focus-week.js";

/** The seven days of the week that starts on `monday`. */
const weekDays = (monday: string) =>
  Array.from({ length: 7 }, (_, index) => focusShiftDay(monday, index));

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

/** A local wall-clock moment in the zone set for the test. */
function local(year: number, month: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute).getTime();
}

describe("Focus week window", () => {
  test("a day's weekday is named from its date alone, in English, whatever the clock's zone", () => {
    // Read through a local clock, a date would fall on the day before west of UTC.
    for (const zone of ["Pacific/Kiritimati", "America/Los_Angeles", "Asia/Shanghai"]) {
      process.env.TZ = zone;
      expect(weekDays("2026-12-07").map(focusWeekdayName)).toEqual([
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
        "Sunday",
      ]);
      expect(focusWeekdayName("2026-12-05")).toBe("Saturday");
      // Across a year.
      expect(focusWeekdayName("2026-12-31")).toBe("Thursday");
      expect(focusWeekdayName("2027-01-01")).toBe("Friday");
    }
  });

  test("a week runs from Monday to Sunday by the owner's calendar", () => {
    process.env.TZ = "Asia/Shanghai";
    // Tuesday 2026-12-08.
    expect(focusWeekStart(local(2026, 12, 8, 15), "this")).toBe("2026-12-07");
    expect(focusWeekStart(local(2026, 12, 8, 15), "last")).toBe("2026-11-30");
    // Monday 00:00 starts the new week; Sunday 23:59 still belongs to the old one.
    expect(focusWeekStart(local(2026, 12, 7, 0, 0))).toBe("2026-12-07");
    expect(focusWeekStart(local(2026, 12, 6, 23, 59))).toBe("2026-11-30");
    // Across a month and a year.
    expect(focusWeekStart(local(2027, 1, 2, 10))).toBe("2026-12-28");
    expect(weekDays("2026-12-28")).toEqual([
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ]);
  });

  test("the local day decides the week, so the same moment can fall in two different weeks", () => {
    // Monday 2026-12-07 01:00 in Shanghai is still Sunday evening in Los Angeles.
    const moment = Date.UTC(2026, 11, 6, 17);
    process.env.TZ = "Asia/Shanghai";
    expect(focusWeekStart(moment)).toBe("2026-12-07");
    process.env.TZ = "America/Los_Angeles";
    expect(focusWeekStart(moment)).toBe("2026-11-30");
  });

  test("a week with a daylight-saving change is counted in days, not in 168 hours", () => {
    process.env.TZ = "America/New_York";
    // Clocks went forward on Sunday 2026-03-08: that week is 167 hours long.
    const monday = local(2026, 3, 2, 0);
    const nextMonday = local(2026, 3, 9, 0);
    expect((nextMonday - monday) / 3_600_000).toBe(167);
    // 168 hours after Monday 00:00 is already Monday 01:00 of the next week ...
    expect(focusDay(monday + 168 * 3_600_000)).toBe("2026-03-09");
    // ... and the last minutes of that Sunday still belong to the week.
    expect(focusWeekStart(local(2026, 3, 8, 23, 30))).toBe("2026-03-02");
    expect(focusWeekStart(nextMonday)).toBe("2026-03-09");
    expect(focusWeekStart(local(2026, 3, 9, 0, 30), "last")).toBe("2026-03-02");
    expect(weekDays("2026-03-02").at(-1)).toBe("2026-03-08");

    // Clocks went back on Sunday 2026-11-01: that week is 169 hours long.
    expect((local(2026, 11, 2, 0) - local(2026, 10, 26, 0)) / 3_600_000).toBe(169);
    expect(focusWeekStart(local(2026, 11, 1, 23, 30))).toBe("2026-10-26");
    // 168 hours after Monday 00:00 is still Sunday 23:00 of the same week.
    expect(focusDay(local(2026, 10, 26, 0) + 168 * 3_600_000)).toBe("2026-11-01");
    expect(focusWeekStart(local(2026, 11, 2, 0, 0))).toBe("2026-11-02");
  });

  test("a calendar day's week is found by the same count, whatever the zone", () => {
    for (const tz of ["America/New_York", "Asia/Shanghai"]) {
      process.env.TZ = tz;
      for (const day of weekDays("2026-12-07")) {
        expect(focusWeekStartOf(day)).toBe("2026-12-07");
        expect(focusWeekStartOf(day, "last")).toBe("2026-11-30");
      }
      // Across a month and a year.
      expect(focusWeekStartOf("2027-01-01")).toBe("2026-12-28");
      expect(focusWeekStartOf("2026-03-01", "last")).toBe("2026-02-16");
    }
  });

  test("calendar days move by whole days whatever the zone", () => {
    for (const tz of ["America/New_York", "Europe/Berlin", "Australia/Lord_Howe"]) {
      process.env.TZ = tz;
      expect(focusShiftDay("2026-03-28", 2)).toBe("2026-03-30");
      expect(focusShiftDay("2026-03-01", -1)).toBe("2026-02-28");
      expect(focusWeekday("2026-12-07")).toBe(1);
      expect(focusWeekday("2026-12-13")).toBe(0);
    }
  });
});

describe("Focus week requests and stored reports", () => {
  test("a window asks for this or last week's report, or the status", () => {
    expect(focusWeekRequest("status")).toBe("status");
    expect(focusWeekRequest({ action: "start", week: "last" })).toEqual({
      action: "start",
      week: "last",
    });
    for (const bad of [
      "start",
      { action: "start" },
      { action: "start", week: "2026-12-07" },
      { action: "start", week: "this", lang: "en" },
      { action: "stop", week: "this" },
      ["status"],
      null,
    ])
      expect(() => focusWeekRequest(bad)).toThrow("Invalid Focus week request");
  });

  test("a stored report starts on a Monday, says something and fits the limit", () => {
    const body = {
      week: "2026-12-07",
      text: "  总述\r\n\n### 0.12 发版\n\n收尾\u0007了  ",
      by: "external",
    };
    expect(focusWeekBody(body)).toEqual({
      week: "2026-12-07",
      text: "总述\n\n### 0.12 发版\n\n收尾 了",
      by: "external",
    });
    expect(focusLogCall({ type: "week", week: body })).toEqual({
      type: "week",
      week: focusWeekBody(body),
    });
    const bad = (patch: object) => () => focusWeekBody({ ...body, ...patch });
    expect(bad({ week: "2026-12-08" })).toThrow("Invalid Focus week");
    expect(bad({ week: "2026-02-30" })).toThrow("Invalid Focus day");
    expect(bad({ text: " \n " })).toThrow("Invalid Focus week");
    expect(bad({ text: "x".repeat(FOCUS_LIMITS.week + 1) })).toThrow("Invalid Focus week");
    expect(focusWeekBody({ ...body, text: "x".repeat(FOCUS_LIMITS.week) }).text).toHaveLength(
      FOCUS_LIMITS.week,
    );
    expect(bad({ by: "local" })).toThrow("Invalid Focus week");
    expect(bad({ at: 1 })).toThrow("Invalid Focus week");
    expect(() => focusLogCall({ type: "week", week: body, extra: 1 })).toThrow(
      "Invalid Focus call",
    );
  });

  test("the week view reads the report written last, or one week's by its Monday", () => {
    expect(focusViewQuery({ view: "week" })).toEqual({ view: "week" });
    expect(focusViewQuery({ view: "week", week: "2026-12-07" })).toEqual({
      view: "week",
      week: "2026-12-07",
    });
    for (const bad of [
      { view: "week", week: "2026-12-08" },
      { view: "week", week: "this" },
      { view: "week", week: null },
      { view: "week", week: "2026-12-07", limit: 1 },
    ])
      expect(() => focusViewQuery(bad)).toThrow();
    expect(() => focusViewQuery({ view: "week", week: "2026-12-08" })).toThrow(
      "Invalid Focus view",
    );
  });
});

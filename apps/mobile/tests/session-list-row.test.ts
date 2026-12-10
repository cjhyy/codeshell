import { expect, test } from "bun:test";
import { formatSessionListTime } from "../src/session-activity";
import { avatarColors, avatarLabel } from "../src/session-avatar";

test("list times read as today's clock, 昨天, a month/day, or a dated year", () => {
  const now = new Date(2026, 11, 10, 15, 30).getTime();
  expect(formatSessionListTime(new Date(2026, 11, 10, 9, 5).getTime(), now)).toBe("09:05");
  expect(formatSessionListTime(new Date(2026, 11, 10, 0, 0).getTime(), now)).toBe("00:00");
  expect(formatSessionListTime(new Date(2026, 11, 9, 23, 59).getTime(), now)).toBe("昨天");
  expect(formatSessionListTime(new Date(2026, 11, 8, 12).getTime(), now)).toBe("12月8日");
  expect(formatSessionListTime(new Date(2025, 2, 4).getTime(), now)).toBe("2025/3/4");
  // A year boundary: 1 Jan's yesterday is 31 Dec of the previous year.
  const newYear = new Date(2027, 0, 1, 8).getTime();
  expect(formatSessionListTime(new Date(2026, 11, 31, 22).getTime(), newYear)).toBe("昨天");
  expect(formatSessionListTime(undefined, now)).toBe("");
  expect(formatSessionListTime(Number.NaN, now)).toBe("");
});

test("avatar labels abbreviate project names and colours are stable per key", () => {
  expect(avatarLabel("codeshell")).toBe("Co");
  expect(avatarLabel("code-shell")).toBe("CS");
  expect(avatarLabel("quantLab")).toBe("QL");
  expect(avatarLabel("my cool project")).toBe("MCP");
  expect(avatarLabel("个人学习笔记")).toBe("个人");
  expect(avatarLabel("  ")).toBe("?");
  expect(avatarLabel("x")).toBe("X");
  expect(avatarColors("project:/a")).toEqual(avatarColors("project:/a"));
  expect(avatarColors("project:/a").background).toMatch(/^hsl\(\d+, 55%, 80%\)$/);
  const hues = new Set(
    ["a", "b", "c", "d", "e", "f"].map((k) => avatarColors("project:" + k).background),
  );
  expect(hues.size).toBeGreaterThan(1);
});

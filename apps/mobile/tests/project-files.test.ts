import { expect, test } from "bun:test";
import { checkDirectory, downloadLimit } from "../src/project-files";

const file = { kind: "file", name: "报告 #1.txt", path: "dist/报告 #1.txt", size: 18 };

test("file browsing accepts only direct children of the requested project directory", () => {
  const directory = { kind: "directory", name: "dist", path: "dist", size: 0 };
  expect(checkDirectory({ path: "", files: [directory], truncated: true }, "")).toEqual({
    path: "",
    files: [directory],
    truncated: true,
  });
  expect(checkDirectory({ path: "dist", files: [file] }, "dist")).toEqual({
    path: "dist",
    files: [file],
    truncated: false,
  });
  expect(() => checkDirectory({ path: "elsewhere", files: [] }, "dist")).toThrow();
  expect(() => checkDirectory({ path: "../dist", files: [] }, "../dist")).toThrow();
  expect(() => checkDirectory(null, "")).toThrow();
});

test("an unsupported file cannot escape the destination or hide valid sibling downloads", () => {
  const files = [
    file,
    null,
    ...["..", ".", "", "/path", "x/y", "x\\y", "bad\nname", "bad\0name"].map((name) => ({
      ...file,
      name,
      path: "dist/" + name,
    })),
    { ...file, path: "elsewhere/" + file.name },
    { ...file, size: -1 },
    { ...file, size: 1.5 },
    { ...file, kind: "symlink" },
  ];
  expect(checkDirectory({ path: "dist", files }, "dist")).toEqual({
    path: "dist",
    files: [file],
    truncated: true,
  });
  expect(downloadLimit).toBe(20 * 1024 * 1024);
});

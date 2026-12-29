import { expect, test } from "bun:test";
import {
  checkDirectory,
  downloadLimit,
  checkPreview,
  listedFiles,
  type ProjectEntry,
} from "../src/project-files";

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

test("folder search is case insensitive, keeps directories first and never reorders the snapshot", () => {
  const list: ProjectEntry[] = [
    { kind: "file", name: "a.txt", path: "a.txt", size: 10, modifiedAt: 9 },
    { kind: "directory", name: "out", path: "out", size: 0 },
    { kind: "file", name: "B.TxT", path: "B.TxT", size: 21, modifiedAt: 8 },
  ];
  expect(listedFiles(list, " txt ", "bySize")).toEqual([list[2], list[0]]);
  expect(listedFiles(list, "", "byModified")).toEqual([list[1], list[0], list[2]]);
  expect(listedFiles(list, "", "bySize")).toEqual([list[1], list[2], list[0]]);
  expect(list.map((f) => f.name)).toEqual(["a.txt", "out", "B.TxT"]);
});

test("previews validate the listing identity and reject mismatched payloads", () => {
  const entry: ProjectEntry = { ...file, kind: "file" };
  const data = { ...entry, kind: "text", content: "Release checklist\n", truncated: true };
  expect(checkPreview(data, entry)).toEqual({
    kind: "text",
    content: data.content,
    truncated: true,
  });
  for (const kind of ["image", "binary"])
    expect(checkPreview({ ...data, kind }, entry)).toEqual({ kind });
  for (const change of [
    { name: "outside" },
    { path: "../report" },
    { size: 13 },
    { kind: "html" },
    { content: 1 },
    { content: "x".repeat(512 * 1024 + 1) },
  ])
    expect(() => checkPreview({ ...data, ...change }, entry)).toThrow();
});

import { stagedPath, withFixedUuid } from "../../../../tests/helpers/staged-file-faults.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  humanRepoDir,
  listHumanRepoDetails,
  listHumanRepos,
  readAllHumanRepoEntries,
  removeHumanRepo,
} from "./catalog-store.js";

const repos = [
  { repo: "acme/first", addedAt: 1 },
  { repo: "acme/second", addedAt: 2 },
];
let home: string;
let file: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "catalog-unreadable-")));
  file = join(home, "human-repos.json");
  previousHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
  writeFileSync(file, JSON.stringify({ repos }));
  mkdirSync(humanRepoDir("acme/first"), { recursive: true });
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

/** Neither the list, nor the settings page, nor a removal may take it for an empty registry. */
function expectRefused(reason: RegExp) {
  expect(listHumanRepos).toThrow(reason);
  expect(listHumanRepoDetails).toThrow(reason);
  expect(() => removeHumanRepo("acme/first")).toThrow(reason);
  expect(existsSync(humanRepoDir("acme/first"))).toBe(true);
  // The rest of the catalog stays usable and says why these are missing.
  const catalog = readAllHumanRepoEntries();
  expect(catalog.entries).toEqual([]);
  expect(catalog.errors.join("\n")).toMatch(reason);
}

function expectUsable() {
  removeHumanRepo("acme/first");
  expect(listHumanRepos()).toEqual([repos[1]!]);
  expect(existsSync(humanRepoDir("acme/first"))).toBe(false);
}

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a registry that cannot be opened keeps every repository",
  () => {
    chmodSync(file, 0o000);
    try {
      expectRefused(/EACCES/);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ repos });
    expectUsable();
  },
);

test("a damaged registry is kept with one copy, and named", () => {
  for (const damaged of ['{"repos":[{"repo":"acme/fi', "[]", '{"repos":{}}']) {
    writeFileSync(file, damaged);
    expectRefused(/human-repos\.json is damaged/);
    expect(readFileSync(file, "utf8")).toBe(damaged);
    const copies = readdirSync(home).filter((name) => name.startsWith("human-repos.json.corrupt-"));
    expect(copies.map((name) => readFileSync(join(home, name), "utf8"))).toEqual([damaged]);
    for (const name of copies) rmSync(join(home, name));
  }
  writeFileSync(file, JSON.stringify({ repos }));
  expectUsable();
});

test("entries this version cannot use, or beyond its limit, survive a change", () => {
  const unusable = [{ repo: "gitlab:acme/other", addedAt: 3 }, "acme/bare", { addedAt: 4 }];
  const more = Array.from({ length: 40 }, (_, index) => ({ repo: `acme/r${index}`, addedAt: 5 }));
  writeFileSync(file, JSON.stringify({ repos: [...repos, ...unusable, ...more] }));
  removeHumanRepo("acme/first");
  expect(listHumanRepos()).toEqual([repos[1]!, ...more]);
  expect(JSON.parse(readFileSync(file, "utf8")).repos).toEqual([repos[1], ...more, ...unusable]);
});

test("a removal that cannot be saved removes nothing", async () => {
  // Nothing can be staged beside the file, as on a full disk.
  writeFileSync(stagedPath(file), "");
  await withFixedUuid(async () => {
    expect(() => removeHumanRepo("acme/first")).toThrow(/EEXIST/);
  });
  rmSync(stagedPath(file));
  expect(listHumanRepos()).toEqual(repos);
  expect(existsSync(humanRepoDir("acme/first"))).toBe(true);
  expectUsable();
});

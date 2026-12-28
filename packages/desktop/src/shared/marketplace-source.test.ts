import { expect, test } from "bun:test";
import { isOfficialMarketplace, sameMarketplaceSource } from "./marketplace-source.js";

test("marketplace provenance compares the repository used for cloning", () => {
  const official = { source: "github" as const, repo: "cjhyy/mimi-plugins" };
  const git = (url: string) => ({ source: "git" as const, url });
  expect(sameMarketplaceSource(official, git("git@github.com:Cjhyy/mimi-plugins.git"))).toBe(true);
  expect(sameMarketplaceSource(official, git("https://github.com/cjhyy/mimi-plugins"))).toBe(true);
  expect(isOfficialMarketplace(git("https://example.invalid/cjhyy/mimi-plugins.git"))).toBe(false);
  expect(isOfficialMarketplace(git("/tmp/cjhyy/mimi-plugins.git"))).toBe(false);
  expect(sameMarketplaceSource(git("/tmp/Repo.git"), git("/tmp/repo.git"))).toBe(false);
  // For a github shorthand the cloner appends its own extension.
  expect(isOfficialMarketplace({ ...official, repo: official.repo + ".git" })).toBe(false);
});

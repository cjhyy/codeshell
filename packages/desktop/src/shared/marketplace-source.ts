import type { MarketplaceSource } from "../preload/types.js";

// GitHub repository names are case insensitive. Other servers and local paths
// may be case sensitive. Don't present a suffix or directory as a GitHub origin.
export function githubMarketplaceRepo(source: MarketplaceSource): string | undefined {
  const value = source.source === "github" ? source.repo : source.url;
  const match =
    source.source === "github"
      ? /^([a-z0-9._-]+\/[a-z0-9._-]+)$/i.exec(value)
      : /^(?:https:\/\/github\.com\/|git@github\.com:)([a-z0-9._-]+\/[a-z0-9._-]+)$/i.exec(value);
  if (source.source === "github") return match?.[1];
  return match?.[1]?.replace(/\.git$/i, "");
}

export function isOfficialMarketplace(source: MarketplaceSource): boolean {
  return githubMarketplaceRepo(source)?.toLowerCase() === "cjhyy/mimi-plugins";
}

export function sameMarketplaceSource(a: MarketplaceSource, b: MarketplaceSource): boolean {
  const repo = githubMarketplaceRepo(a);
  if (repo) return repo.toLowerCase() === githubMarketplaceRepo(b)?.toLowerCase();
  return a.source === "git" && b.source === "git" && a.url === b.url;
}

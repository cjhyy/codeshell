import type { MaskedCredentialView } from "../credentials/types";

export const savedGitHubLink: MaskedCredentialView = {
  id: "saved-github-link",
  type: "link",
  label: "Saved GitHub Link",
  storeScope: "user",
  hasSecret: true,
  meta: { linkProvider: "github", linkExecutionRuntime: "local" },
};

export const savedCredentialRows = (scenario: string): MaskedCredentialView[] => {
  if (
    scenario.startsWith("github-first-") ||
    ["github-connect-unavailable", "github-connect-legacy"].includes(scenario)
  ) {
    if (scenario !== "github-first-unrelated") return [];
    return [
      { ...savedGitHubLink, type: "token" },
      { ...savedGitHubLink, storeScope: "project" },
      { ...savedGitHubLink, id: "figma-link", meta: { linkProvider: "figma" } },
    ];
  }
  if (scenario === "github-existing-server")
    return [
      { ...savedGitHubLink, meta: { oauthProvider: "github", linkExecutionRuntime: "server" } },
    ];
  if (scenario === "github-existing-legacy")
    return [{ ...savedGitHubLink, id: "github-oauth", type: "oauth", meta: undefined }];
  const state = scenario.replace("github-existing-", "");
  if (["expired", "invalid", "missing"].includes(state))
    return [
      {
        ...savedGitHubLink,
        type: "oauth",
        hasSecret: state !== "missing",
        oauthStatus: { state: state as "expired" | "invalid" | "missing" },
      },
    ];
  return [savedGitHubLink];
};

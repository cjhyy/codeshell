import { asRecord, pathSegmentParam, stringParam } from "./parameters.js";
import { githubIssueIdentity } from "./github-issue-state.js";

/** Fixed GitHub semantics live beside the provider, not in the generic controller. */
export function githubCreateIssueParameters(input: Record<string, unknown>) {
  const owner = pathSegmentParam(input, "owner", { required: true, maxLength: 100 })!;
  const repo = pathSegmentParam(input, "repo", { required: true, maxLength: 100 })!;
  const title = stringParam(input, "title", { required: true, maxLength: 256 })!;
  const body = stringParam(input, "body", { maxLength: 20_000 });
  return { owner, repo, title, ...(body ? { body } : {}) };
}

export function githubCreatedIssueObservation(
  value: unknown,
  params: ReturnType<typeof githubCreateIssueParameters>,
  issueNumber: number,
) {
  const identity = githubIssueIdentity(value, {
    owner: params.owner,
    repo: params.repo,
    issue_number: issueNumber,
  });
  if (!identity) return undefined;
  const issue = asRecord(value);
  return {
    ...identity,
    titleMatches: issue?.title === params.title,
    bodyMatches: (issue?.body ?? "") === (params.body ?? ""),
  };
}
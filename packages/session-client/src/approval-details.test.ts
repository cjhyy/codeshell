import { expect, test } from "bun:test";
import { approvalDetails, approvalText } from "./approval-details.js";

test("keeps ordinary phrases distinct and masks assignments and switches", () => {
  const plain = "docs/token count.md to docs/token budget.md and password reset";
  expect(approvalText(plain)).toBe(plain);
  expect(approvalText("token password=abc")).toBe("token password=[REDACTED]");
  expect(approvalText('secret: abc password = "two words" --access-token xyz --api-key=a')).toBe(
    "secret: [REDACTED] password = [REDACTED] --access-token [REDACTED] --api-key=[REDACTED]",
  );
});

test("the same redaction applies to the headline, description and parameter list", () => {
  const details = approvalDetails(
    {
      command: "npx",
      args: ["-y", "review-this", "--api-key", "key-value"],
      env: { NAME: "env-value" },
      env_vars: ["GITHUB_TOKEN"],
      url: "https://user:pass@repo.example/?token=query-value",
      headers: { Authorization: "Bearer auth-value" },
      options: [{ client_secret: "client-value" }],
    },
    "Run npx --token=cli-value",
  );
  expect(details.summary).toContain("review-this");
  for (const fact of [
    "env_vars",
    "GITHUB_TOKEN",
    "NAME",
    "--api-key",
    "repo.example",
    "Authorization",
  ])
    expect(details.parameters).toContain(fact);
  for (const secret of [
    "key-value",
    "env-value",
    "user:pass",
    "query-value",
    "auth-value",
    "client-value",
    "cli-value",
  ])
    expect(JSON.stringify(details)).not.toContain(secret);
});

test("invisible characters are explicit in both field names and contents", () => {
  const details = approvalDetails({ ["i\u202en"]: "ok", command: "echo\u200b ok" }, "Test\u2066");
  expect(details.parameters).toContain("\\u{202e}");
  expect(details.summary).toContain("\\u{200b}");
  expect(details.description).toContain("\\u{2066}");
  expect(JSON.stringify(details)).not.toMatch(/[\u200b\u202e\u2066]/);
});

test("large and unsupported payloads never appear to be complete", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  expect(approvalDetails(cycle).tooLong).toBe(true);
  expect(approvalDetails({ content: "字".repeat(350_000) }).tooLong).toBe(true);
  const big = approvalDetails({ content: "字".repeat(300_000) + "tail" });
  expect(big.tooLong).toBe(false);
  expect(big.parameters).toContain("tail");
});

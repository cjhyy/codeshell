import { beforeAll as installHostFixture } from "bun:test";
import { installTestLinkProviders } from "../../../../tests/helpers/link-providers.js";
installHostFixture(installTestLinkProviders);
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialStore } from "../credentials/store.js";
import { localCredentialAccess, setDefaultCredentialAccess } from "../credentials/access.js";
import {
  beginRemoteLinkAuthorization,
  completeRemoteLinkAuthorization,
  executeRemoteLinkAction,
  type RemoteLinkExecutionDiagnostic,
} from "./remote.js";
import { linkActionTool } from "./link-action-tool.js";
import type { ToolContext } from "../tool-system/context.js";
let root: string;
let previousHome: string | undefined;
let server: ReturnType<typeof createServer>;
let issuer: string;
let requests: Array<{ path: string; body: any; authorization?: string }>;
let tokenMode: "ok" | "lost" | "delay";
let release: (() => void) | undefined;
let actionWait: Promise<void> | undefined;
let clock: number;
let actionStatus: number;
let actionErrorCode: string;
let tokenStatus: number;
let actionErrorBody: unknown;
let stalledError: boolean;
let scopes: string[];
const connectionId = "12345678-1234-1234-1234-123456789abc";
const grantId = "12345678-1234-1234-1234-123456789def";
beforeEach(async () => {
  previousHome = process.env.HOME;
  root = mkdtempSync(join(tmpdir(), "remote-link-"));
  process.env.HOME = join(root, "home");
  clock = Date.now();
  actionStatus = 200;
  actionErrorCode = "provider might echo DOWNSTREAM-ACCESS here";
  tokenStatus = 200;
  actionErrorBody = undefined;
  stalledError = false;
  scopes = ["github:list_repositories", "github:list_issues", "github:get_issue"];
  requests = [];
  tokenMode = "ok";
  actionWait = undefined;
  server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const raw = Buffer.concat(parts).toString();
    const body = req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")
      ? Object.fromEntries(new URLSearchParams(raw))
      : raw
        ? JSON.parse(raw)
        : {};
    requests.push({ path: req.url!, body, authorization: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/oauth/token") {
      if (tokenMode === "lost") {
        req.socket.destroy();
        return;
      }
      if (tokenMode === "delay")
        await new Promise<void>((done) => {
          release = done;
        });
      if (tokenStatus !== 200) {
        res.statusCode = tokenStatus;
        res.end(JSON.stringify({ error: "invalid_grant", message: "private DOWNSTREAM-ACCESS" }));
        return;
      }
      res.end(
        JSON.stringify({
          access_token: "DOWNSTREAM-ACCESS",
          refresh_token: "ROTATING-" + requests.length,
          expires_in: 900,
          token_type: "Bearer",
          scope: scopes.join(" "),
        }),
      );
    } else if (req.url === "/api/v1/data/authorization") {
      res.end(
        JSON.stringify({
          version: 1,
          grantId,
          connectionId,
          providerId: "github",
          account: { id: "1", login: "alice" },
          scopes,
          repositories: ["owner/repo"],
        }),
      );
    } else {
      if (actionWait) await actionWait;
      if (actionStatus !== 200) {
        res.statusCode = actionStatus;
        if (stalledError) {
          res.write('{"error":');
          return;
        }
        res.end(
          JSON.stringify(
            actionErrorBody ?? { error: actionErrorCode, privateDynamicKey: "DOWNSTREAM-ACCESS" },
          ),
        );
        return;
      }
      const result = req.url?.endsWith("list_repositories")
        ? [{ full_name: "owner/repo", id: 1, unrelated: "omit" }]
        : req.url?.endsWith("list_issues")
          ? [
              { number: 1, title: "Issue" },
              { number: 2, pull_request: {} },
            ]
          : {
              number: body.number,
              title: "Issue",
              body: "Untrusted external content",
              extra: "omit",
            };
      res.end(JSON.stringify({ result }));
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  release?.();
  release = undefined;
  setDefaultCredentialAccess(null);
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});
async function connect() {
  const attempt = beginRemoteLinkAuthorization(
    { issuer, clientId: "registered-client", redirectUri: "http://localhost:4900/callback" },
    clock,
  );
  const credential = await completeRemoteLinkAuthorization(
    attempt,
    `${attempt.configuration.redirectUri}?code=one&state=${attempt.state}`,
    "remote-github",
    "GitHub via Link",
    { now: clock },
  );
  const store = new CredentialStore(root);
  store.save("user", credential);
  return { credential, store, attempt };
}
const input = (action = "list_repositories", params = {}) => ({
  cwd: root,
  id: "remote-github",
  scope: "full" as const,
  grantId,
  action,
  params,
});
test("PKCE exchange discovers the selected account and restricts action shapes without exposing tokens", async () => {
  const { credential, attempt } = await connect();
  expect(new URL(attempt.authorizationUrl).searchParams.get("code_challenge_method")).toBe("S256");
  expect(requests[0]?.body.code_verifier).toBe(attempt.verifier);
  expect(credential.meta).toMatchObject({
    recordSchemaVersion: 2,
    linkRecipeId: "broker-oauth",
    linkAccountLabel: "alice",
    linkRemoteConnectionId: connectionId,
    agentExposable: false,
  });
  for (const field of ["linkExecutionBackend", "linkExecutionRuntime", "linkAuthSource"])
    expect(credential.meta).not.toHaveProperty(field);
  expect(JSON.stringify(credential.meta)).not.toContain("DOWNSTREAM");
  expect(await executeRemoteLinkAction(input())).toEqual({
    repositories: [{ id: 1, full_name: "owner/repo" }],
  });
  expect(
    await executeRemoteLinkAction(input("list_issues", { owner: "Owner", repo: "Repo" })),
  ).toEqual({ issues: [{ number: 1, title: "Issue" }] });
  expect(requests.at(-1)?.body).toEqual({ repository: "owner/repo", state: "open", page: 1 });
  expect(
    await executeRemoteLinkAction(
      input("get_issue", { owner: "owner", repo: "repo", issue_number: 7 }),
    ),
  ).toEqual({ number: 7, title: "Issue", body: "Untrusted external content" });
  await expect(
    executeRemoteLinkAction(
      input("get_issue", { owner: "other", repo: "private", issue_number: 7 }),
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
  for (const purpose of ["use", "mcp", "link"] as const)
    await expect(
      localCredentialAccess.resolveValue!({ cwd: root, id: credential.id, scope: "full", purpose }),
    ).rejects.toThrow("Host-owned");
  await expect(
    localCredentialAccess.resolveOAuthAccess!({
      id: credential.id,
      scope: "full",
      serverUrl: "https://mcp.example/mcp",
    }),
  ).rejects.toThrow("MCP");
  expect(localCredentialAccess.envExposures(root, "full")).toEqual({});
  expect(localCredentialAccess.listMasked(root, "full")[0]?.secretHint).toBe("****");
});
test("concurrent actions rotate a refresh token once and persist its replacement before use", async () => {
  const { store } = await connect();
  clock += 16 * 60_000;
  const result = await Promise.all(
    Array.from({ length: 4 }, () => executeRemoteLinkAction(input(), { now: () => clock })),
  );
  expect(result).toHaveLength(4);
  expect(requests.filter((request) => request.body.grant_type === "refresh_token")).toHaveLength(1);
  expect(store.resolve("remote-github")?.meta?.linkRemoteState).toBe("connected");
});
test("uncertain rotation persists reconnect status and never resends the old refresh token", async () => {
  const { store } = await connect();
  clock += 16 * 60_000;
  tokenMode = "lost";
  await expect(executeRemoteLinkAction(input(), { now: () => clock })).rejects.toMatchObject({
    code: "refresh_outcome_unknown",
  });
  expect(store.resolve("remote-github")?.meta?.linkRemoteState).toBe("reconnect");
  tokenMode = "ok";
  await expect(executeRemoteLinkAction(input(), { now: () => clock })).rejects.toMatchObject({
    code: "reconnect",
  });
  expect(requests.filter((request) => request.body.grant_type === "refresh_token")).toHaveLength(1);
});
test("a refresh that could not connect leaves the saved connection usable", async () => {
  const { store } = await connect();
  clock += 16 * 60_000;
  const saved = store.resolve("remote-github");
  await new Promise<void>((done) => server.close(() => done()));
  const reported: RemoteLinkExecutionDiagnostic[] = [];
  await expect(
    executeRemoteLinkAction(input(), {
      now: () => clock,
      onDiagnostic: (event) => reported.push(event),
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(store.resolve("remote-github")).toEqual(saved);
  expect(reported.at(-1)).toEqual({
    stage: "token_refresh",
    outcome: "failed",
    code: "unavailable",
    reason: "not_sent",
  });
  await new Promise<void>((done) => server.listen(Number(new URL(issuer).port), "127.0.0.1", done));
  await expect(executeRemoteLinkAction(input(), { now: () => clock })).resolves.toHaveProperty(
    "repositories",
  );
  expect(requests.filter((request) => request.body.grant_type === "refresh_token")).toHaveLength(1);
});
test("disconnect during refresh cannot revive a credential and an orphaned refresh is never replayed", async () => {
  const { store, credential } = await connect();
  clock += 16 * 60_000;
  tokenMode = "delay";
  const task = executeRemoteLinkAction(input(), { now: () => clock });
  while (!release) await new Promise((done) => setTimeout(done, 5));
  store.remove("user", credential.id);
  release();
  await expect(task).rejects.toMatchObject({ code: "changed" });
  expect(store.resolve(credential.id)).toBeUndefined();
  store.save("user", {
    ...credential,
    meta: { ...credential.meta, linkRemoteState: "refreshing" },
  });
  await expect(executeRemoteLinkAction(input(), { now: () => clock })).rejects.toMatchObject({
    code: "busy",
  });
  expect(requests.filter((request) => request.body.grant_type === "refresh_token")).toHaveLength(1);
});
test("scope and connection selection do not fall back to another account", async () => {
  const { store } = await connect();
  store.save("user", {
    id: "local-github",
    type: "link",
    label: "Local",
    secret: "PAT-NEVER-SENT",
    meta: {
      linkProvider: "github",
      linkExecutionRuntime: "local",
      linkLastVerifiedAt: new Date(clock + 1000).toISOString(),
    },
  });
  const context = { cwd: root, settingsScope: "full" } as ToolContext;
  expect(
    JSON.parse(await linkActionTool({ provider: "github", action: "list_repositories" }, context))
      .kind,
  ).toBe("connection_required");
  const result = JSON.parse(
    await linkActionTool(
      { provider: "github", action: "list_repositories", connectionId: "remote-github" },
      context,
    ),
  );
  expect(result).toMatchObject({
    kind: "action_result",
    runtime: "server",
    connectionId: "remote-github",
    data: { repositories: [{ full_name: "owner/repo" }] },
  });
  store.patch("user", "remote-github", {
    meta: { ...store.resolve("remote-github")!.meta, linkRemoteState: "reconnect" },
  });
  expect(
    JSON.parse(await linkActionTool({ provider: "github", action: "list_repositories" }, context))
      .kind,
  ).toBe("connection_required");
  const count = requests.length;
  await expect(executeRemoteLinkAction({ ...input(), scope: "project" })).rejects.toMatchObject({
    code: "changed",
  });
  expect(requests).toHaveLength(count);
});
test("a project store that cannot be read makes the caller name the connection it means", async () => {
  await connect();
  mkdirSync(join(root, ".code-shell"));
  writeFileSync(join(root, ".code-shell", "credentials.json"), "<<<<<<< ours");
  const run = async (selection = {}) =>
    JSON.parse(
      await linkActionTool({ provider: "github", action: "list_repositories", ...selection }, {
        cwd: root,
        settingsScope: "full",
      } as ToolContext),
    );
  const sent = requests.length;
  expect(await run()).toMatchObject({
    kind: "connection_required",
    connections: [{ id: "remote-github" }],
  });
  expect(requests).toHaveLength(sent);
  expect((await run({ connectionId: "remote-github" })).kind).toBe("action_result");
});
test("mismatched callbacks and insecure issuers are rejected before any request", async () => {
  expect(() =>
    beginRemoteLinkAuthorization({
      issuer: "http://remote.example",
      clientId: "id",
      redirectUri: "http://localhost/cb",
    }),
  ).toThrow();
  const attempt = beginRemoteLinkAuthorization({
    issuer,
    clientId: "id",
    redirectUri: "http://localhost/cb",
  });
  for (const url of [
    "http://other/cb?code=one",
    "http://localhost/cb?code=one&state=wrong",
    `http://localhost/cb?code=a&code=b&state=${attempt.state}`,
  ])
    await expect(completeRemoteLinkAuthorization(attempt, url, "id", "label")).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

test("removing a connection while a provider is responding discards the result", async () => {
  const { store, credential } = await connect();
  let finish!: () => void;
  actionWait = new Promise<void>((done) => {
    finish = done;
  });
  const running = executeRemoteLinkAction(input());
  while (!requests.some((request) => request.path.endsWith("list_repositories")))
    await new Promise((done) => setTimeout(done, 5));
  store.remove("user", credential.id);
  finish();
  await expect(running).rejects.toMatchObject({ code: "changed" });
});

test("a consumed authorization attempt cannot exchange its code twice", async () => {
  const { attempt } = await connect();
  const count = requests.length;
  await expect(
    completeRemoteLinkAuthorization(
      attempt,
      `${attempt.configuration.redirectUri}?code=one&state=${attempt.state}`,
      "other",
      "Other",
    ),
  ).rejects.toMatchObject({ code: "reconnect" });
  expect(requests).toHaveLength(count);
});

test("a narrowed token cannot execute removed actions and cannot expand again", async () => {
  const { store } = await connect();
  clock += 16 * 60_000;
  scopes = ["github:list_repositories"];
  await expect(
    executeRemoteLinkAction(input("get_issue", { owner: "owner", repo: "repo", issue_number: 1 }), {
      now: () => clock,
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(store.resolve("remote-github")?.meta?.linkCapabilityIds).toEqual([
    "github.list_repositories",
  ]);
  clock += 16 * 60_000;
  scopes.push("github:get_issue");
  await expect(executeRemoteLinkAction(input(), { now: () => clock })).rejects.toMatchObject({
    code: "refresh_outcome_unknown",
  });
});

test("remote revocation becomes reconnect status and never leaks provider error bodies", async () => {
  const { store } = await connect();
  actionStatus = 401;
  await expect(executeRemoteLinkAction(input())).rejects.toMatchObject({ code: "reconnect" });
  expect(store.resolve("remote-github")?.meta?.linkRemoteState).toBe("reconnect");
  const count = requests.length;
  try {
    await executeRemoteLinkAction(input());
  } catch (error) {
    expect(String(error)).not.toContain("DOWNSTREAM-ACCESS");
  }
  expect(requests).toHaveLength(count);
});

test("action 400 is a parameter failure, retains the grant and records only a reviewed broker code", async () => {
  const { store, credential } = await connect();
  const diagnostic: RemoteLinkExecutionDiagnostic[] = [];
  actionStatus = 400;
  actionErrorCode = "invalid_parameters";
  await expect(
    executeRemoteLinkAction(input(), { store, onDiagnostic: (event) => diagnostic.push(event) }),
  ).rejects.toMatchObject({
    code: "invalid_request",
    httpStatus: 400,
    brokerErrorCode: "invalid_parameters",
  });
  expect(store.resolve(credential.id)).toEqual(credential);
  expect(diagnostic).toContainEqual({
    stage: "action",
    outcome: "failed",
    code: "invalid_request",
    httpStatus: 400,
    brokerErrorCode: "invalid_parameters",
  });
  expect(diagnostic.some((event) => event.stage === "state_write")).toBe(false);
  expect(JSON.stringify(diagnostic)).not.toContain("DOWNSTREAM");
  expect(JSON.stringify(diagnostic)).not.toContain("privateDynamicKey");
  actionStatus = 200;
  await expect(executeRemoteLinkAction(input(), { store })).resolves.toMatchObject({
    repositories: [{ full_name: "owner/repo" }],
  });
});

test("action 401 records reviewed upstream reauthorization and invalidates the current grant", async () => {
  const { store } = await connect();
  const diagnostic: RemoteLinkExecutionDiagnostic[] = [];
  actionStatus = 401;
  actionErrorCode = "upstream_reauthorization_required";
  await expect(
    executeRemoteLinkAction(input(), { store, onDiagnostic: (event) => diagnostic.push(event) }),
  ).rejects.toMatchObject({
    code: "reconnect",
    httpStatus: 401,
    brokerErrorCode: "upstream_reauthorization_required",
  });
  expect(store.resolve(input().id)?.meta?.linkRemoteState).toBe("reconnect");
  expect(diagnostic).toContainEqual({
    stage: "action",
    outcome: "failed",
    code: "reconnect",
    httpStatus: 401,
    brokerErrorCode: "upstream_reauthorization_required",
  });
  expect(JSON.stringify(diagnostic)).not.toContain("DOWNSTREAM");
});

for (const status of [400, 401])
  test(`refresh ${status} still requires reconnection and never replays the old rotation`, async () => {
    const { store } = await connect();
    clock += 16 * 60_000;
    tokenStatus = status;
    const diagnostic: RemoteLinkExecutionDiagnostic[] = [];
    await expect(
      executeRemoteLinkAction(input(), {
        store,
        now: () => clock,
        onDiagnostic: (event) => diagnostic.push(event),
      }),
    ).rejects.toMatchObject({
      code: "reconnect",
      httpStatus: status,
      brokerErrorCode: "invalid_grant",
    });
    expect(store.resolve(input().id)?.meta?.linkRemoteState).toBe("reconnect");
    expect(diagnostic).toContainEqual({
      stage: "token_refresh",
      outcome: "failed",
      code: "reconnect",
      httpStatus: status,
      brokerErrorCode: "invalid_grant",
    });
    const count = requests.length;
    await expect(
      executeRemoteLinkAction(input(), { store, now: () => clock }),
    ).rejects.toMatchObject({ code: "reconnect" });
    expect(requests).toHaveLength(count);
    expect(JSON.stringify(diagnostic)).not.toContain("DOWNSTREAM");
  });

test("terminal preflight binding and scope errors mark the same saved grant before any request", async () => {
  const { store, credential } = await connect();
  for (const [changes, reason] of [
    [{ issuer: "https://other.example" }, "binding_mismatch"],
    [{ scope: "github:list_repositories github:list_repositories" }, "scope_mismatch"],
  ] as const) {
    const broken = {
      ...credential,
      secret: JSON.stringify({ ...JSON.parse(credential.secret!), ...changes }),
    };
    store.save("user", broken);
    const count = requests.length;
    const diagnostic: RemoteLinkExecutionDiagnostic[] = [];
    await expect(
      executeRemoteLinkAction(input(), { store, onDiagnostic: (event) => diagnostic.push(event) }),
    ).rejects.toMatchObject({ code: "reconnect", reason });
    expect(store.resolve(credential.id)?.meta?.linkRemoteState).toBe("reconnect");
    expect(store.resolve(credential.id)?.secret).toBe(broken.secret);
    expect(requests).toHaveLength(count);
    expect(diagnostic).toContainEqual({
      stage: "preflight",
      outcome: "failed",
      code: "reconnect",
      reason,
    });
  }
});

test("a preflight CAS cannot overwrite a grant installed after the reviewed record", async () => {
  const { store, credential } = await connect();
  store.save("user", {
    ...credential,
    secret: JSON.stringify({ ...JSON.parse(credential.secret!), issuer: "https://other.example" }),
  });
  const replacement = {
    ...credential,
    meta: { ...credential.meta, linkRemoteGrantId: "22345678-1234-1234-1234-123456789def" },
  };
  const compare = store.compareAndSwap.bind(store);
  store.compareAndSwap = (scope, id, expected, next, retirement) => {
    store.save(scope, replacement);
    return compare(scope, id, expected, next, retirement);
  };
  const count = requests.length;
  await expect(executeRemoteLinkAction(input(), { store })).rejects.toMatchObject({
    code: "changed",
    reason: "cas_mismatch",
  });
  expect(store.resolve(credential.id)).toEqual(replacement);
  expect(requests).toHaveLength(count);
});

test("undecryptable custody is never rewritten to mark a terminal preflight failure", async () => {
  const { store, credential } = await connect();
  const path = join(process.env.HOME!, ".code-shell", "credentials.json");
  const disk = JSON.parse(readFileSync(path, "utf8"));
  disk.credentials.find((entry) => entry.id === credential.id).secret =
    "enc:foreign:PRIVATE-CIPHERTEXT";
  writeFileSync(path, JSON.stringify(disk), { mode: 0o600 });
  const before = readFileSync(path, "utf8");
  const diagnostic: RemoteLinkExecutionDiagnostic[] = [];
  const count = requests.length;
  await expect(
    executeRemoteLinkAction(input(), { store, onDiagnostic: (event) => diagnostic.push(event) }),
  ).rejects.toMatchObject({ code: "reconnect", reason: "secret_unavailable" });
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(requests).toHaveLength(count);
  expect(diagnostic).toContainEqual({
    stage: "state_write",
    outcome: "skipped",
    state: "reconnect",
    code: "reconnect",
    reason: "secret_unavailable",
  });
  expect(JSON.stringify(diagnostic)).not.toContain("PRIVATE-CIPHERTEXT");
});

test("a delayed action 401 cannot invalidate a later successful installation", async () => {
  const { store, credential } = await connect();
  actionStatus = 401;
  let finish!: () => void;
  actionWait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const running = executeRemoteLinkAction(input(), { store });
  while (!requests.some((request) => request.path.endsWith("list_repositories")))
    await new Promise((resolve) => setTimeout(resolve, 5));
  const replacement = {
    ...credential,
    meta: { ...credential.meta, linkRemoteGrantId: "22345678-1234-1234-1234-123456789def" },
  };
  store.save("user", replacement);
  finish();
  await expect(running).rejects.toMatchObject({ code: "changed" });
  expect(store.resolve(credential.id)).toEqual(replacement);
});

test("a failed in-flight refresh cannot overwrite a later successful installation", async () => {
  const { store, credential } = await connect();
  clock += 16 * 60_000;
  tokenMode = "delay";
  tokenStatus = 401;
  const running = executeRemoteLinkAction(input(), { store, now: () => clock });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  const replacement = {
    ...credential,
    secret: JSON.stringify({
      ...JSON.parse(credential.secret!),
      accessToken: "NEW-GRANT-ACCESS",
      refreshToken: "NEW-GRANT-REFRESH",
      expiresAt: new Date(clock + 60_000).toISOString(),
    }),
    meta: { ...credential.meta, linkRemoteGrantId: "22345678-1234-1234-1234-123456789def" },
  };
  store.save("user", replacement);
  release();
  await expect(running).rejects.toMatchObject({ code: "changed" });
  expect(store.resolve(credential.id)).toEqual(replacement);
});

test("unknown and oversized broker error bodies never enter execution diagnostics", async () => {
  const { store, credential } = await connect();
  actionStatus = 400;
  for (const body of [
    { error: "privateBrokerCode", message: "DOWNSTREAM-ACCESS" },
    { error: "invalid_parameters", privateDynamicKey: "PRIVATE".repeat(1000) },
  ]) {
    actionErrorBody = body;
    const diagnostic: RemoteLinkExecutionDiagnostic[] = [];
    await expect(
      executeRemoteLinkAction(input(), { store, onDiagnostic: (event) => diagnostic.push(event) }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      httpStatus: 400,
      brokerErrorCode: undefined,
    });
    expect(store.resolve(credential.id)).toEqual(credential);
    const serialized = JSON.stringify(diagnostic);
    for (const secret of ["privateBrokerCode", "DOWNSTREAM-ACCESS", "privateDynamicKey", "PRIVATE"])
      expect(serialized).not.toContain(secret);
  }
});

test("a stalled broker error body cannot hide its HTTP status or delay recovery", async () => {
  const { store, credential } = await connect();
  actionStatus = 400;
  stalledError = true;
  const start = Date.now();
  await expect(executeRemoteLinkAction(input(), { store })).rejects.toMatchObject({
    code: "invalid_request",
    httpStatus: 400,
  });
  expect(Date.now() - start).toBeLessThan(2000);
  expect(store.resolve(credential.id)).toEqual(credential);
  actionStatus = 200;
  stalledError = false;
  await expect(executeRemoteLinkAction(input(), { store })).resolves.toHaveProperty("repositories");
});

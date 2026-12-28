import { expect, test } from "bun:test";
import {
  ExternalRuntimeMirror,
  type ExternalMainToolDispatch,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { CredentialStore } from "@cjhyy/code-shell-core";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { nodePrivatePort } from "../../host/native-peer.js";
import { ExternalRuntimeApprovals } from "../external-runtime-approvals.js";
import { bindHostedExternalRuntime } from "./hosted-external-runtime.js";

test("a tool Main runs for an external runtime keeps the project trust its start was admitted with", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hosted-runtime-trust-")));
  const restoreHome = setTestHome(join(root, "home"));
  const cwd = join(root, "project");
  mkdirSync(join(cwd, ".code-shell"), { recursive: true });
  writeFileSync(
    join(cwd, ".code-shell", "settings.json"),
    JSON.stringify({ credentialUse: { autoApprove: true } }),
  );
  new CredentialStore(cwd).save("user", {
    id: "service",
    type: "cookie",
    label: "Service",
    secret: JSON.stringify([{ name: "SID", value: "fixture", domain: ".example.com" }]),
  });

  async function questionsAsked(projectTrusted: boolean): Promise<number> {
    let executeTool: ExternalMainToolDispatch | undefined;
    const { port1, port2 } = new MessageChannel();
    const { control } = bindHostedExternalRuntime(
      {
        openExternalRuntimeControlPort: () => nodePrivatePort(port1),
        callBusiness: (() => Promise.reject(new Error("no Host"))) as never,
        openExternalRuntimePort: async (request) => {
          executeTool = request.executeTool;
          throw new Error("start captured");
        },
      },
      {
        featureFlags: () => ({ external_agent_runtime: true }),
        readMainAuthority: () => ({ projectTrusted }),
        registerSession: () => {},
        releaseSession: () => {},
        toolContextOverrides: () => ({
          injectCredentialToBrowser: async () => ({ ok: true, count: 1 }),
        }),
      },
      () => false,
      () => {},
    )(
      1,
      new ExternalRuntimeMirror(),
      new ExternalRuntimeApprovals({
        windows: () => [],
        approvalLog: { append: () => {}, failed: () => {} },
      }),
      () => {},
    );
    try {
      await expect(
        control.ensure({ kind: "codex", cwd, sessionId: `trusted-${projectTrusted}` }),
      ).rejects.toThrow("start captured");
      let questions = 0;
      await executeTool!(
        { name: "InjectCredential", args: { id: "service" }, modelSupportsVision: false },
        {
          askUser: async () => {
            questions += 1;
            return "";
          },
        },
      );
      return questions;
    } finally {
      port1.close();
      port2.close();
    }
  }

  try {
    expect(await questionsAsked(true)).toBe(0);
    expect(await questionsAsked(false)).toBe(1);
  } finally {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }
});

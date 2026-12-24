import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  parseRuntimeSettingsRequest,
  type RuntimeSettingsRow,
  type RuntimeSettingsSnapshot,
} from "../../shared/runtime-settings.js";
import type { BusinessMethods } from "./business-calls.js";
import { claimBusinessCommit } from "./business-calls.js";
import type { ExternalRuntimeDirectory } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

type Inspection = ReturnType<ExternalRuntimeDirectory["inspect"]>[number];

export function externalRuntimeSettingsOperation(
  directory: ExternalRuntimeDirectory,
  isEnabled: () => boolean,
  dataRoot: string,
  ready: Promise<void> = Promise.resolve(),
): BusinessMethods["external-runtime/settings"] {
  // A Host restart and every approval mutation expire outstanding reviews, including
  // the pending → approved → revoked cycle with unchanged descriptor bytes.
  let signingKey = randomBytes(32);
  const checks = new Map<string, "preflight" | "discovery" | "failed">();
  const pending = new Map<string, AbortController>();
  const tokenFor = (row: Extract<Inspection, { review: unknown }>) =>
    createHmac("sha256", signingKey)
      .update(
        JSON.stringify([row.review, row.approvalRevision, row.readiness.executable, isEnabled()]),
      )
      .digest("hex");

  function snapshot(): RuntimeSettingsSnapshot {
    return {
      rows: directory.inspect().map((row): RuntimeSettingsRow => {
        if (!("review" in row)) {
          const reason =
            row.reason === "Conflicting runtime ID"
              ? "id-conflict"
              : row.reason === "Malformed runtime JSON"
                ? "malformed-json"
                : row.reason === "Unsupported runtime protocol"
                  ? "unsupported-protocol"
                  : row.source
                    ? "invalid-file"
                    : "invalid-directory";
          return { source: row.source, state: "invalid", reason };
        }
        const { review, descriptor, state, readiness } = row;
        const token = tokenFor(row);
        return {
          source: review.source,
          id: review.id,
          digest: review.digest,
          label: descriptor.displayName,
          protocol: descriptor.protocol,
          command: descriptor.launch.command,
          argumentCount: descriptor.launch.args.length,
          minimumVersion: descriptor.minimumVersion,
          version: readiness.version,
          modelSource: descriptor.modelSource,
          options: descriptor.options,
          capabilities: Object.keys(descriptor.capabilities).filter(
            (key) => descriptor.capabilities[key as keyof typeof descriptor.capabilities] === true,
          ),
          state,
          approval: !!row.approvalRevision,
          token,
          availability: isEnabled() ? readiness.availability : "flag-off",
          check: checks.get(token),
          ...("isolation" in row ? { isolation: row.isolation } : {}),
          ...("structuredQuestions" in row ? { structuredQuestions: row.structuredQuestions } : {}),
        };
      }),
    };
  }
  function selected(token: string) {
    for (const row of directory.inspect()) {
      if ("review" in row && tokenFor(row) === token) return row;
    }
    throw new Error("External runtime review is stale; refresh and check the current description");
  }

  return async (request, grant) => {
    const input = parseRuntimeSettingsRequest(request);
    await ready;
    grant.assertCurrent();
    if (input.action === "list" || input.action === "refresh") {
      if (input.action === "refresh") directory.invalidateModels();
      return snapshot();
    }
    if (!("token" in input)) throw new Error("External runtime review required");
    const chosen = selected(input.token);
    if (input.action === "approve" || input.action === "revoke") {
      if (
        (input.action === "approve" &&
          chosen.state === "approved" &&
          !(
            "structuredQuestions" in chosen && chosen.structuredQuestions === "approval-required"
          )) ||
        (input.action === "revoke" && !chosen.approvalRevision)
      )
        throw new Error("External runtime approval has already changed");
      claimBusinessCommit(grant.permit);
      if (input.action === "approve")
        directory.approve(chosen.review, chosen.approvalRevision ?? null);
      else directory.revoke(chosen.review.source, chosen.approvalRevision!);
      signingKey = randomBytes(32);
      checks.clear();
      return snapshot();
    }
    if (chosen.state !== "approved")
      throw new Error("External runtime requires current local approval");
    const executable = chosen.readiness.executable;
    if (!isEnabled() || !executable) return snapshot();
    const home = mkdtempSync(join(dataRoot, ".runtime-check-"));
    pending.get(input.token)?.abort(new Error("External runtime check was replaced"));
    const check = new AbortController();
    pending.set(input.token, check);
    const signal = AbortSignal.any([grant.signal, check.signal]);
    try {
      // ACP runs only behind the Host boundary; its fixed self-check runs first.
      if (chosen.descriptor.protocol === "acp") await directory.verifyAcpIsolation();
      signal.throwIfAborted();
      const admission = await directory.admit(chosen.review.id, home, undefined, false, {
        home,
        signal,
        executable,
        assertCurrent: () => {
          selected(input.token);
        },
      });
      signal.throwIfAborted();
      selected(input.token);
      admission.assertCurrent();
      if (admission.discoverModels) await admission.discoverModels(false);
      admission.assertCurrent();
      signal.throwIfAborted();
      selected(input.token);
      checks.set(input.token, admission.discoverModels ? "discovery" : "preflight");
    } catch {
      signal.throwIfAborted();
      selected(input.token);
      checks.set(input.token, "failed");
    } finally {
      if (pending.get(input.token) === check) pending.delete(input.token);
      rmSync(home, { recursive: true, force: true });
    }
    if (checks.size > 128) checks.delete(checks.keys().next().value!);
    return snapshot();
  };
}

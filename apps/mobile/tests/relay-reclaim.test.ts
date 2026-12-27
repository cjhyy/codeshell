import { describe, expect, test } from "bun:test";
import { AccountWebError } from "@codeshell/account-ui/account-api";
import type { WebsiteComputer } from "@codeshell/account-ui/website-devices";
import {
  classifyReclaimFailure,
  forgetsRememberedPasscode,
  reclaimRememberedComputer,
  rememberedForTarget,
  type ReclaimSteps,
  type RememberedComputer,
} from "../src/remembered-reclaim";
import { RelayClaimError } from "../src/relay-session";
import type { HostTarget } from "../src/host-target";

const hostId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-0000000000e1";
const origin = `https://${hostId}.relay.fixture.test`;
const computer: WebsiteComputer = {
  hostId,
  environmentId,
  name: "Studio",
  online: true,
  revoked: false,
  publicOrigin: origin,
};
const remembered: RememberedComputer = {
  hostId,
  environmentId,
  publicOrigin: origin,
  passcode: "correct horse",
};
const relayTarget: HostTarget = { origin, relay: { name: "Studio", environmentId } };
const linkTarget: HostTarget = { origin, accountRelay: {} };

function steps(overrides: Partial<ReclaimSteps> = {}, calls: string[] = []): ReclaimSteps {
  return {
    accountId: async () => (calls.push("session"), "account-1"),
    readRemembered: async () => (calls.push("keychain"), remembered),
    forget: async (accountId, id) => void calls.push(`forget:${accountId}:${id}`),
    listComputers: async () => (calls.push("list"), [computer]),
    claimWithPasscode: async (_host, passcode) => {
      calls.push("passcode:" + passcode);
      return `${origin}/__relay/claim#${"t".repeat(43)}`;
    },
    claimRelay: async (host) => {
      calls.push("claim:" + host.publicOrigin);
    },
    ...overrides,
  };
}

describe("remembered passcode re-claim", () => {
  test("classifies definitive and transient failures", () => {
    const account = (code: string, status = 409) => new AccountWebError("x", status, code);
    expect(classifyReclaimFailure(account("computer_passcode_incorrect", 401))).toEqual({
      outcome: "rejected",
      reason: "computer_passcode_incorrect",
    });
    expect(classifyReclaimFailure(account("computer_passcode_off"))).toEqual({
      outcome: "transient",
      reason: "computer_passcode_off",
    });
    expect(classifyReclaimFailure(account("computer_passcode_wait", 429)).outcome).toBe(
      "transient",
    );
    expect(classifyReclaimFailure(account("computer_offline", 503)).outcome).toBe("transient");
    expect(classifyReclaimFailure(new AccountWebError("network")).outcome).toBe("transient");
    expect(classifyReclaimFailure(account("authentication_required", 401))).toEqual({
      outcome: "rejected",
      reason: "account_signed_out",
    });
    expect(classifyReclaimFailure(account("feature_disabled", 403)).outcome).toBe("rejected");
    expect(classifyReclaimFailure(new TypeError("Network request failed"))).toEqual({
      outcome: "transient",
      reason: "network",
    });
    expect(classifyReclaimFailure(new RelayClaimError("x", 503)).outcome).toBe("transient");
    expect(classifyReclaimFailure(new RelayClaimError("x", 401)).outcome).toBe("rejected");
    expect(classifyReclaimFailure(new RelayClaimError("mismatch")).outcome).toBe("rejected");
  });

  test("only a definitive wrong passcode forgets the remembered passcode", () => {
    expect(
      forgetsRememberedPasscode(new AccountWebError("x", 401, "computer_passcode_incorrect")),
    ).toBe(true);
    expect(forgetsRememberedPasscode(new AccountWebError("x", 409, "computer_passcode_off"))).toBe(
      false,
    );
    expect(forgetsRememberedPasscode(new AccountWebError("x", 429, "computer_passcode_wait"))).toBe(
      false,
    );
    expect(forgetsRememberedPasscode(new TypeError("Network request failed"))).toBe(false);
  });

  test("matches cookie relay and native link targets of the remembered computer", () => {
    expect(rememberedForTarget(remembered, relayTarget)).toBe(true);
    expect(rememberedForTarget(remembered, linkTarget)).toBe(true);
    expect(
      rememberedForTarget(remembered, { origin, relay: { name: "x", environmentId: hostId } }),
    ).toBe(false);
    expect(
      rememberedForTarget(remembered, { origin: "https://other.fixture.test", accountRelay: {} }),
    ).toBe(false);
    expect(rememberedForTarget(remembered, { origin })).toBe(false);
    expect(rememberedForTarget(undefined, linkTarget)).toBe(false);
  });

  test.each([relayTarget, linkTarget])(
    "recovers %o with the remembered passcode",
    async (target) => {
      const calls: string[] = [];
      const result = await reclaimRememberedComputer(
        target,
        steps({}, calls),
        new AbortController().signal,
      );
      expect(result).toEqual({ outcome: "recovered" });
      expect(calls).toEqual([
        "session",
        "keychain",
        "list",
        "passcode:correct horse",
        "claim:" + origin,
      ]);
    },
  );

  test.each([relayTarget, linkTarget])(
    "after this phone was deleted on the computer, %o only forgets the remembered passcode",
    async (target) => {
      const calls: string[] = [];
      const signal = new AbortController().signal;
      expect(await reclaimRememberedComputer(target, steps({}, calls), signal, true)).toEqual({
        outcome: "rejected",
        reason: "phone_removed",
      });
      expect(calls).toEqual(["session", "keychain", "forget:account-1:" + hostId]);
      const locked = steps({ forget: () => Promise.reject(new Error("keychain locked")) });
      expect(await reclaimRememberedComputer(target, locked, signal, true)).toEqual({
        outcome: "transient",
        reason: "keychain_unavailable",
      });
    },
  );

  test("a restarting computer or relay is transient, never a re-verification", async () => {
    const signal = new AbortController().signal;
    expect(
      await reclaimRememberedComputer(
        relayTarget,
        steps({ listComputers: async () => [{ ...computer, online: false }] }),
        signal,
      ),
    ).toEqual({ outcome: "transient", reason: "computer_offline" });
    expect(
      await reclaimRememberedComputer(
        linkTarget,
        steps({
          claimWithPasscode: async () => {
            throw new AccountWebError("off", 409, "computer_passcode_off");
          },
        }),
        signal,
      ),
    ).toEqual({ outcome: "transient", reason: "computer_passcode_off" });
    expect(
      await reclaimRememberedComputer(
        relayTarget,
        steps({
          claimRelay: async () => {
            throw new RelayClaimError("offline", 503);
          },
        }),
        signal,
      ),
    ).toEqual({ outcome: "transient", reason: "claim_status_503" });
  });

  test("definitive failures ask the user", async () => {
    const signal = new AbortController().signal;
    const outcome = async (target: HostTarget, overrides: Partial<ReclaimSteps>) =>
      reclaimRememberedComputer(target, steps(overrides), signal);
    expect(await outcome(relayTarget, { readRemembered: async () => undefined })).toEqual({
      outcome: "rejected",
      reason: "no_remembered_passcode",
    });
    expect(await outcome(relayTarget, { accountId: async () => undefined })).toEqual({
      outcome: "rejected",
      reason: "account_signed_out",
    });
    expect(await outcome({ origin, relay: { name: "Studio", environmentId: hostId } }, {})).toEqual(
      { outcome: "rejected", reason: "computer_mismatch" },
    );
    expect(
      await outcome(linkTarget, {
        listComputers: async () => [{ ...computer, environmentId: hostId }],
      }),
    ).toEqual({ outcome: "rejected", reason: "computer_mismatch" });
    expect(await outcome(linkTarget, { listComputers: async () => [] })).toEqual({
      outcome: "rejected",
      reason: "computer_removed",
    });
    expect(
      await outcome(relayTarget, {
        listComputers: async () => [{ ...computer, revoked: true }],
      }),
    ).toEqual({ outcome: "rejected", reason: "computer_revoked" });
    expect(
      await outcome(relayTarget, {
        claimWithPasscode: async () => {
          throw new AccountWebError("wrong", 401, "computer_passcode_incorrect");
        },
      }),
    ).toEqual({ outcome: "rejected", reason: "computer_passcode_incorrect" });
  });

  test("an aborted attempt rethrows instead of reporting an outcome", async () => {
    const abort = new AbortController();
    const attempt = reclaimRememberedComputer(
      relayTarget,
      steps({
        listComputers: async () => {
          abort.abort();
          throw new TypeError("aborted");
        },
      }),
      abort.signal,
    );
    await expect(attempt).rejects.toBeDefined();
  });
});

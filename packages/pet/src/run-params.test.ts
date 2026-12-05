import { describe, expect, test } from "bun:test";
import { PET_BEHAVIOR_PROFILE } from "./profile.js";
import {
  PET_PENDING_NOTICE_BODY_MAX,
  PET_PENDING_NOTICES_MAX,
  petRunOptionsFrom,
  validatePetRunParams,
} from "./run-params.js";

describe("validatePetRunParams", () => {
  test("accepts only bounded stable voice context", () => {
    const validate = (stableContext: unknown) =>
      validatePetRunParams({ behaviorMode: "pet", kind: "pet", profileParams: { stableContext } });
    expect(validate("x".repeat(16_000))).toBeNull();
    expect(validate("x".repeat(16_001))).toContain("profileParams.stableContext");
    expect(validate({ tone: "hello" })).toContain("profileParams.stableContext");
  });
  test("does not claim behavior modes or session kinds owned by other extensions", () => {
    expect(validatePetRunParams({ behaviorMode: "review", kind: "review-session" })).toBeNull();
  });

  test("validates canonical profile params using Engine's override precedence", () => {
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        petRuntimeContext: '{"legacy":true}',
        profileParams: { runtimeContext: "not-json" },
      }),
    ).toBe("profileParams.runtimeContext must be valid JSON");

    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          runtimeContext: '{"pending":[]}',
          workspaces: [{ id: "workspace-a", name: "Alpha" }],
        },
      }),
    ).toBeNull();
  });

  test("accepts bounded Host objects and keeps legacy runtime input string-only", () => {
    const run = (profileParams: Record<string, unknown>) =>
      validatePetRunParams({ behaviorMode: "pet", kind: "pet", profileParams });
    expect(run({ runtimeContext: { version: 1 }, ledgerContext: { workspaces: [] } })).toBeNull();
    expect(run({ runtimeContext: [], ledgerContext: {} })).toContain("runtimeContext");
    expect(run({ runtimeContext: { text: "<".repeat(6_000) } })).toContain("runtimeContext");
    expect(run({ ledgerContext: { text: "<".repeat(22_000) } })).toContain("ledgerContext");
    expect(run({ runtimeContext: { pendingNotices: [{ body: "missing kind" }] } })).toContain(
      "pendingNotices",
    );
    expect(
      validatePetRunParams({ behaviorMode: "pet", kind: "pet", petRuntimeContext: {} }),
    ).toContain("petRuntimeContext");
  });

  test("bounds pendingNotices in the runtime context", () => {
    const run = (pendingNotices: unknown) =>
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { runtimeContext: JSON.stringify({ pendingNotices }) },
      });
    expect(
      run([
        { kind: "session.done", title: "修登录", body: "「修登录」做完了" },
        { kind: "session.blocked", body: "等你决定" },
      ]),
    ).toBeNull();
    const invalid = "profileParams.runtimeContext.pendingNotices is invalid";
    expect(run({})).toBe(invalid);
    expect(
      run(Array.from({ length: PET_PENDING_NOTICES_MAX + 1 }, () => ({ kind: "k", body: "b" }))),
    ).toBe(invalid);
    expect(run([{ kind: "session.done" }])).toBe(invalid);
    expect(run([{ kind: "session.done", body: "x".repeat(PET_PENDING_NOTICE_BODY_MAX + 1) }])).toBe(
      invalid,
    );
    expect(run([{ kind: "session.done", body: "ok", extra: 1 }])).toBe(invalid);
    expect(run([{ kind: "", body: "ok" }])).toBe(invalid);
    expect(run([{ kind: "session.done", title: 3, body: "ok" }])).toBe(invalid);
  });

  test("rejects malformed canonical workspaces", () => {
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          workspaces: [
            { id: "duplicate", name: "One" },
            { id: "duplicate", name: "Two" },
          ],
        },
      }),
    ).toBe("profileParams.workspaces contains an invalid or duplicate Workspace");
  });

  test("rejects malformed canonical reusable Sessions", () => {
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          reusableSessions: [
            { id: "duplicate", workspaceId: "workspace-a", name: "One" },
            { id: "duplicate", workspaceId: "workspace-a", name: "Two" },
          ],
        },
      }),
    ).toBe("profileParams.reusableSessions contains an invalid or duplicate reusable Session");
  });

  test("accepts a reusable Session lastActiveAt timestamp and rejects malformed ones", () => {
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          workspaces: [{ id: "workspace-a", name: "Alpha" }],
          reusableSessions: [
            { id: "session-a", workspaceId: "workspace-a", name: "Recent", lastActiveAt: 1_000 },
          ],
        },
      }),
    ).toBeNull();

    for (const lastActiveAt of ["yesterday", Number.NaN, -5, {}]) {
      expect(
        validatePetRunParams({
          behaviorMode: "pet",
          kind: "pet",
          profileParams: {
            workspaces: [{ id: "workspace-a", name: "Alpha" }],
            reusableSessions: [
              { id: "session-a", workspaceId: "workspace-a", name: "Bad", lastActiveAt },
            ],
          },
        }),
      ).toBe("profileParams.reusableSessions contains an invalid or duplicate reusable Session");
    }
  });

  test("rejects reusable Sessions outside the closed Workspace set", () => {
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          workspaces: [{ id: "workspace-a", name: "Alpha" }],
          reusableSessions: [
            { id: "session-b", workspaceId: "workspace-b", name: "Wrong workspace" },
          ],
        },
      }),
    ).toBe("profileParams.reusableSessions contains a Session outside the closed Workspace set");
  });

  test("rejects contradictory Pet identity and leading/trailing opaque ids", () => {
    expect(validatePetRunParams({ behaviorMode: "pet", kind: "work" })).toBe(
      "behaviorMode=pet requires kind=pet",
    );
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { workspaces: [{ id: " workspace-a ", name: "Alpha" }] },
      }),
    ).toBe("profileParams.workspaces contains an invalid or duplicate Workspace");
  });

  test("rejects malformed or duplicate host-action capability declarations", () => {
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { hostActions: ["mobileRemote", "memory"] },
      }),
    ).toBeNull();
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { hostActions: ["mobileRemote", "mobileRemote"] },
      }),
    ).toBe("profileParams.hostActions contains an invalid or duplicate host-action kind");
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { hostActions: ["shell"] },
      }),
    ).toBe("profileParams.hostActions contains an invalid or duplicate host-action kind");
  });

  test("accepts only a bounded GatewayReply route paired with its host action", () => {
    const gatewayReply = {
      button: "native",
      attachments: ["image", "file", "audio", "video"],
      maxTextLength: 8_000,
      maxAttachments: 4,
      maxAttachmentBytes: 10 * 1024 * 1024,
    };
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { hostActions: ["gatewayReply"], gatewayReply },
      }),
    ).toBeNull();
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { hostActions: ["gatewayReply"] },
      }),
    ).toBe("the gatewayReply host action requires profileParams.gatewayReply");
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { gatewayReply },
      }),
    ).toBe("profileParams.gatewayReply requires the gatewayReply host action");
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          hostActions: ["gatewayReply"],
          gatewayReply: { ...gatewayReply, attachments: ["archive"] },
        },
      }),
    ).toBe("profileParams.gatewayReply contains an invalid Gateway route capability");
  });

  test("accepts only a bounded Gateway discovery catalog containing the current channel", () => {
    const gateway = {
      currentChannel: "teams",
      channels: [
        {
          channel: "teams",
          capabilities: {
            inbound: { text: true, attachments: ["image", "file", "audio", "video"] },
            outbound: {
              text: true,
              maxTextLength: 8_000,
              button: "link",
              attachments: ["image"],
              maxAttachments: 4,
              maxAttachmentBytes: 1024 * 1024,
            },
          },
        },
        {
          channel: "line",
          capabilities: {
            inbound: { text: true, attachments: ["image", "file", "audio", "video"] },
            outbound: {
              text: true,
              maxTextLength: 8_000,
              button: "native",
              attachments: [],
            },
          },
        },
      ],
    };
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { gateway },
      }),
    ).toBeNull();
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { gateway: { ...gateway, currentChannel: "slack" } },
      }),
    ).toBe("profileParams.gateway contains an invalid Gateway capability catalog");
  });

  test("validates Needs follow-up snapshots and opaque proactive destinations", () => {
    const followUp = {
      id: "followup-one",
      title: "发布准备",
      text: "整理发布说明",
      workspace: "codeshell",
      kind: "derived-session",
      terminalAt: 2,
      sessionSelector: "session-one",
      workspaceId: "workspace-one",
    };
    const target = {
      id: "owner-one",
      channel: "wechat",
      label: "微信",
      maxTextLength: 8_000,
      attachments: ["image", "file"],
      maxAttachments: 2,
      maxAttachmentBytes: 10 * 1024 * 1024,
    };
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { followUps: [followUp], outboundTargets: [target] },
      }),
    ).toBeNull();
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { followUps: [followUp, followUp] },
      }),
    ).toContain("invalid or duplicate follow-up");
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          outboundTargets: [{ ...target, id: " raw\nowner " }],
        },
      }),
    ).toContain("invalid or duplicate destination");
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          outboundTargets: [
            {
              ...target,
              maxAttachments: undefined,
              maxAttachmentBytes: undefined,
            },
          ],
        },
      }),
    ).toContain("invalid or duplicate destination");
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: {
          outboundTargets: [{ ...target, attachments: ["image", "image"] }],
        },
      }),
    ).toContain("invalid or duplicate destination");

    const options = petRunOptionsFrom({ outboundTargets: [target] });
    expect(options.outboundTargets[0]).toEqual(target);
    expect(Object.isFrozen(options.outboundTargets[0]?.attachments)).toBe(true);

    // Readiness: "unknown" is carried, "ready" is the default, anything else fails.
    expect(
      petRunOptionsFrom({ outboundTargets: [{ ...target, proactiveReady: "unknown" }] })
        .outboundTargets[0],
    ).toEqual({ ...target, proactiveReady: "unknown" });
    expect(
      petRunOptionsFrom({ outboundTargets: [{ ...target, proactiveReady: "ready" }] })
        .outboundTargets[0],
    ).toEqual(target);
    expect(
      validatePetRunParams({
        behaviorMode: "pet",
        kind: "pet",
        profileParams: { outboundTargets: [{ ...target, proactiveReady: "maybe" }] },
      }),
    ).toContain("invalid or duplicate destination");
  });
});

describe("Pet behavior profile inputs", () => {
  test("normalizes and freezes valid direct Engine-hosted profile params", () => {
    const options = petRunOptionsFrom({
      workspaces: [
        {
          id: "workspace-a",
          name: " Alpha\nWorkspace ",
          description: " first line\nsecond line ",
        },
      ],
    });

    expect(options).toEqual({
      workspaces: [
        {
          id: "workspace-a",
          name: "Alpha Workspace",
          description: "first line second line",
        },
      ],
      reusableSessions: [],
      hostActionKinds: [],
      maxPendingDelegations: 8,
      followUps: [],
      outboundTargets: [],
    });
    expect(Object.isFrozen(options)).toBe(true);
    expect(Object.isFrozen(options.workspaces)).toBe(true);
    expect(Object.isFrozen(options.workspaces[0])).toBe(true);
  });

  test("accepts a non-empty string sessionsRootDir", () => {
    const options = petRunOptionsFrom({ sessionsRootDir: "/custom/sessions" });
    expect(options.sessionsRootDir).toBe("/custom/sessions");
  });

  test("ignores a missing or non-string sessionsRootDir", () => {
    expect(petRunOptionsFrom({}).sessionsRootDir).toBeUndefined();
    expect(petRunOptionsFrom({ sessionsRootDir: "" }).sessionsRootDir).toBeUndefined();
    expect(petRunOptionsFrom({ sessionsRootDir: 42 }).sessionsRootDir).toBeUndefined();
    expect(petRunOptionsFrom({ sessionsRootDir: null }).sessionsRootDir).toBeUndefined();
  });

  test("trims reusable Sessions inactive for more than 180 days", () => {
    const now = Date.now();
    const staleAt = now - 181 * 24 * 60 * 60 * 1000;
    const freshAt = now - 24 * 60 * 60 * 1000;
    const options = petRunOptionsFrom({
      workspaces: [{ id: "workspace-a", name: "Alpha" }],
      reusableSessions: [
        { id: "fresh", workspaceId: "workspace-a", name: "Fresh", lastActiveAt: freshAt },
        { id: "stale", workspaceId: "workspace-a", name: "Stale", lastActiveAt: staleAt },
        { id: "undated", workspaceId: "workspace-a", name: "No timestamp" },
      ],
    });

    expect(options.reusableSessions.map((session) => session.id)).toEqual(["fresh", "undated"]);
    expect(options.reusableSessions[0]?.lastActiveAt).toBe(freshAt);
  });

  test("fails closed on a malformed reusable Session lastActiveAt", () => {
    const options = petRunOptionsFrom({
      workspaces: [{ id: "workspace-a", name: "Alpha" }],
      reusableSessions: [
        { id: "bad", workspaceId: "workspace-a", name: "Bad", lastActiveAt: "yesterday" },
      ],
    });

    expect(options.workspaces).toEqual([]);
    expect(options.reusableSessions).toEqual([]);
  });

  test("publishes the immutable GatewayReply route to tool visibility and run services", () => {
    const gateway = {
      currentChannel: "teams",
      channels: [
        {
          channel: "teams",
          capabilities: {
            inbound: { text: true, attachments: ["image", "file", "audio", "video"] },
            outbound: {
              text: true,
              maxTextLength: 8_000,
              button: "link",
              attachments: ["image"],
              maxAttachments: 4,
              maxAttachmentBytes: 1024 * 1024,
            },
          },
        },
      ],
    };
    const profileParams = {
      hostActions: ["gatewayReply"],
      gateway,
      gatewayReply: {
        button: "link",
        attachments: ["image"],
        maxTextLength: 8_000,
        maxAttachments: 2,
        maxAttachmentBytes: 1_024,
      },
    };
    expect(PET_BEHAVIOR_PROFILE.buildVisibilityMeta?.(profileParams)).toMatchObject({
      petHostActionKinds: ["gatewayReply"],
      petGateway: gateway,
      petGatewayReply: profileParams.gatewayReply,
    });
    const services = PET_BEHAVIOR_PROFILE.createRunServices?.({
      profileParams,
      reportResult: () => undefined,
    });
    expect(services).toMatchObject({
      petGateway: gateway,
      petGatewayReply: profileParams.gatewayReply,
    });
    expect(Object.isFrozen((services as { petGateway: unknown }).petGateway)).toBe(true);
    expect(Object.isFrozen((services as { petGatewayReply: unknown }).petGatewayReply)).toBe(true);
  });

  test("fails closed before exposing malformed direct Engine-hosted profile params", () => {
    const profileParams = {
      workspaces: [{ id: "workspace-a", name: "Alpha" }],
      reusableSessions: [{ id: "orphan", workspaceId: "workspace-b", name: "Must not leak" }],
    };

    expect(PET_BEHAVIOR_PROFILE.buildVisibilityMeta?.(profileParams)).toEqual({
      petWorkspaces: [],
      petReusableSessions: [],
      petHostActionKinds: [],
      petFollowUps: true,
      petOutboundTargets: [],
    });
    expect(
      PET_BEHAVIOR_PROFILE.buildVisibilityMeta?.({ hostActions: ["mobileRemote", "shell"] }),
    ).toMatchObject({ petHostActionKinds: [] });
    expect(
      PET_BEHAVIOR_PROFILE.buildVisibilityMeta?.({ hostActions: ["gatewayReply"] }),
    ).toMatchObject({ petHostActionKinds: [] });
  });
});

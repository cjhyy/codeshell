import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspaceProfile } from "../profile/store.js";
import type { SessionMessageTarget } from "../session/session-message.js";
import { SessionManager } from "../session/session-manager.js";
import type { WorkOrderPort, WorkOrderRequest } from "../session/work-order.js";
import { teamControlTool } from "../tool-system/builtin/team-control.js";
import type { ToolContext } from "../tool-system/context.js";
import type { SessionState } from "../types.js";
import type { EngineRunOptions } from "./run-types.js";
import { RunSessionMessages } from "./run-session-messages.js";

const slot = "s-bot-00000000-0000-4000-8000-000000000001";

test("a confirmed invitation outlives the turn whose first order never reached the Host", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "invited-")));
  const before = process.env.CODE_SHELL_HOME;
  try {
    process.env.CODE_SHELL_HOME = join(root, "home");
    for (const name of ["lead", "web", "audit"])
      saveWorkspaceProfile({ name, label: name, basePreset: "general" });
    const sessions = join(root, "sessions");
    const { state: created } = new SessionManager(sessions).create(
      root,
      "model",
      "provider",
      "lead",
    );
    new SessionManager(sessions).saveStateOrUpdateFields(created, {
      workspaceProfile: "lead",
      sessionMessagePlan: {
        teamId: "team.example",
        members: ["web"],
        inviteSlots: [slot],
        group: {
          name: "Release",
          leadOnly: true,
          roster: ["lead", "web"].map((name) => ({ profileName: name, label: name })),
        },
      },
    });

    /** One worker, which knows only what is on disk. */
    const worker = (decide: (request: Omit<WorkOrderRequest, "epoch">) => void) => {
      const manager = new SessionManager(sessions);
      const state: SessionState = manager.readSessionState("lead")!;
      const messages = new RunSessionMessages();
      messages.setOrders({
        decide: async (_source, request) => {
          decide(request);
          return { status: "accepted", version: 1 };
        },
        notify: () => {},
      } as WorkOrderPort);
      const router = async () => ({ messageId: "sent", status: "queued" as const });
      const turn = (targets: string[]) => {
        const options = {
          sessionMessageTargets: targets.map(
            (sessionId): SessionMessageTarget => ({
              sessionId,
              title: sessionId,
              workspaceRoot: root,
            }),
          ),
        } as EngineRunOptions;
        const service = messages.forTurn(manager, router, state, options, undefined)!;
        const control = messages.control(manager, router, state, options, service, (next) =>
          manager.saveStateOrUpdateFields(state, { sessionMessagePlan: next }),
        );
        return { service, control };
      };
      return { manager, turn };
    };

    const first = worker(() => {
      throw Error("The worker is gone.");
    });
    const { control } = first.turn(["web"]);
    const outcome = await teamControlTool(
      { action: "invite", profile: "audit", message: "check" },
      {
        teamControl: control,
        askUser: async (_question, options) => {
          options?.onOutcome?.({ status: "answered" } as never);
          return "邀请并派单";
        },
      } as ToolContext,
    );
    expect(outcome).toContain("The worker is gone.");
    const kept = first.manager.readSessionState("lead")!.sessionMessagePlan!;
    expect(kept.members).toEqual(["web", slot]);
    expect(kept.inviteSlots).toEqual([]);

    const asked: Omit<WorkOrderRequest, "epoch">[] = [];
    const next = worker((request) => asked.push(request));
    await next.turn(["web", slot]).service.send({ targetSessionId: slot, message: "check" });
    expect(asked).toMatchObject([
      { targetSessionId: slot, invitedProfile: "audit", allowed: ["web", slot] },
    ]);
    // An input that leaves the new member out does not offer it.
    await expect(
      next.turn(["web"]).service.send({ targetSessionId: slot, message: "check" }),
    ).rejects.toThrow("not in the host-authorized project list");
    expect(asked.at(-1)).toMatchObject({ targetSessionId: slot, allowed: ["web"] });
  } finally {
    if (before === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = before;
    rmSync(root, { recursive: true, force: true });
  }
});

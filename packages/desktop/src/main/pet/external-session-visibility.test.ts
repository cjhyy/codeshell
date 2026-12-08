import { describe, expect, test } from "bun:test";
import { externalSessionCwdEnabled } from "@cjhyy/code-shell-capability-coding/orchestration";
import {
  resolveExternalDiscoveryScopes,
  resolveExternalSessionVisibility,
  sendExternalSessionProjects,
  touchesExternalSessionVisibility,
} from "./external-session-visibility";

describe("resolveExternalSessionVisibility", () => {
  test("defaults off and lets project on/off override the global baseline", () => {
    expect(resolveExternalSessionVisibility("codex", {})).toBe(false);
    expect(
      resolveExternalSessionVisibility(
        "codex",
        { pet: { showExternalCodexSessions: false } },
        { capabilityOverrides: { pet: { showExternalCodexSessions: "on" } } },
      ),
    ).toBe(true);
    expect(
      resolveExternalSessionVisibility(
        "claude",
        { pet: { showExternalClaudeSessions: true } },
        { capabilityOverrides: { pet: { showExternalClaudeSessions: "off" } } },
      ),
    ).toBe(false);
  });

  test("missing/inherit project values preserve the global value", () => {
    const user = { pet: { showExternalCodexSessions: true } };
    expect(resolveExternalSessionVisibility("codex", user, {})).toBe(true);
    expect(
      resolveExternalSessionVisibility("codex", user, {
        capabilityOverrides: { pet: { showExternalCodexSessions: "inherit" } },
      }),
    ).toBe(true);
  });

  test("detects only relevant user/project patches", () => {
    expect(
      touchesExternalSessionVisibility("user", {
        pet: { showExternalCodexSessions: true },
      }),
    ).toBe(true);
    expect(
      touchesExternalSessionVisibility("project", {
        capabilityOverrides: { pet: { showExternalClaudeSessions: "off" } },
      }),
    ).toBe(true);
    expect(
      touchesExternalSessionVisibility("project", {
        capabilityOverrides: { skills: { demo: "off" } },
      }),
    ).toBe(false);
  });
});

describe("resolveExternalDiscoveryScopes", () => {
  test("a source with every effective setting off is never read", () => {
    const scopes = resolveExternalDiscoveryScopes({}, new Map([["/work/a", {}]]));
    expect(scopes).toEqual({ codex: null, claude: null });
  });

  test("project overrides decide their own sessions and the baseline covers the rest", () => {
    const on = { capabilityOverrides: { pet: { showExternalCodexSessions: "on" } } };
    const off = { capabilityOverrides: { pet: { showExternalCodexSessions: "off" } } };
    const onlyA = resolveExternalDiscoveryScopes(
      {},
      new Map([
        ["/work/a/", on],
        ["/work/b/", {}],
      ]),
    );
    expect(onlyA.claude).toBeNull();
    expect(
      onlyA.codex?.projectRoots.filter((root) => root.enabled).map((root) => root.cwd),
    ).toEqual(["/work/a"]);
    expect(externalSessionCwdEnabled("/work/a/packages/app", onlyA.codex!)).toBe(true);
    expect(externalSessionCwdEnabled("/work/b/packages/app", onlyA.codex!)).toBe(false);
    expect(externalSessionCwdEnabled("/elsewhere", onlyA.codex!)).toBe(false);

    const allButA = resolveExternalDiscoveryScopes(
      { pet: { showExternalCodexSessions: true } },
      new Map([
        ["/work/a", off],
        ["/work/b", {}],
      ]),
    );
    expect(externalSessionCwdEnabled("/work/a/packages/app", allButA.codex!)).toBe(false);
    expect(externalSessionCwdEnabled("/work/b/packages/app", allButA.codex!)).toBe(true);
    expect(externalSessionCwdEnabled("/elsewhere", allButA.codex!)).toBe(true);
  });

  test("nested sessions follow the longest registered ancestor", () => {
    const override = (value: string) => ({
      capabilityOverrides: { pet: { showExternalCodexSessions: value } },
    });
    const scopes = resolveExternalDiscoveryScopes(
      {},
      new Map([
        ["/work/repo/", override("off")],
        ["/work/repo/packages/app/", override("on")],
      ]),
    );
    expect(externalSessionCwdEnabled("/work/repo/packages/app/src", scopes.codex!)).toBe(true);
    expect(externalSessionCwdEnabled("/work/repo/packages/other", scopes.codex!)).toBe(false);
  });
});

describe("sending the project list to the external-session readers", () => {
  test("a list that could not be read is never sent as an empty one", async () => {
    const sent: string[][] = [];
    const send = async (projectCwds: string[]) => {
      sent.push(projectCwds);
    };
    await sendExternalSessionProjects(async () => {
      throw Error("project registry unavailable");
    }, send);
    expect(sent).toEqual([]);
    await sendExternalSessionProjects(async () => [{ path: "/work/a" }, { path: "/work/b" }], send);
    await sendExternalSessionProjects(async () => [], send);
    expect(sent).toEqual([["/work/a", "/work/b"], []]);
  });
});

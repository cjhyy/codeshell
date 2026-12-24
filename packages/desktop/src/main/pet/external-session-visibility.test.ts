import { describe, expect, test } from "bun:test";
import { externalSessionCwdEnabled } from "@cjhyy/code-shell-capability-coding/orchestration";
import { externalSessionReaders } from "../../host/composition/external-session-readers.js";
import {
  resolveExternalDiscoveryScopes,
  resolveExternalSessionVisibility,
} from "@cjhyy/code-shell-pet/host";
import {
  sendExternalSessionProjects,
  watchExternalSessionProjects,
  touchesExternalSessionVisibility,
} from "./external-session-visibility";
import { externalSessionsHidden } from "@cjhyy/code-shell-pet/browser";

const off = { pet: { externalSessions: { visible: { codex: false, "claude-code": false } } } };

describe("resolveExternalSessionVisibility", () => {
  test("defaults on, stays off once turned off, and lets a project override the baseline", () => {
    expect(resolveExternalSessionVisibility("codex", {})).toBe(true);
    expect(resolveExternalSessionVisibility("claude", {}, {})).toBe(true);
    expect(resolveExternalSessionVisibility("codex", off)).toBe(false);
    expect(
      resolveExternalSessionVisibility(
        "codex",
        { pet: { externalSessions: { visible: { codex: false } } } },
        { capabilityOverrides: { pet: { "externalSessions.visible.codex": "on" } } },
      ),
    ).toBe(true);
    expect(
      resolveExternalSessionVisibility(
        "claude",
        { pet: { externalSessions: { visible: { "claude-code": true } } } },
        { capabilityOverrides: { pet: { "externalSessions.visible.claude-code": "off" } } },
      ),
    ).toBe(false);
  });

  test("missing/inherit project values preserve the global value", () => {
    const user = { pet: { externalSessions: { visible: { codex: true } } } };
    expect(resolveExternalSessionVisibility("codex", user, {})).toBe(true);
    expect(
      resolveExternalSessionVisibility("codex", user, {
        capabilityOverrides: { pet: { "externalSessions.visible.codex": "inherit" } },
      }),
    ).toBe(true);
  });

  test("detects only relevant user/project patches", () => {
    expect(
      touchesExternalSessionVisibility("user", {
        pet: { externalSessions: { visible: { codex: true } } },
      }),
    ).toBe(true);
    expect(
      touchesExternalSessionVisibility("project", {
        capabilityOverrides: { pet: { "externalSessions.visible.claude-code": "off" } },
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
  test("settings that could not be read keep the source hidden", () => {
    expect(
      resolveExternalDiscoveryScopes(
        externalSessionReaders,
        externalSessionsHidden("user"),
        new Map(),
      ),
    ).toEqual({
      codex: null,
      claude: null,
    });
    const scopes = resolveExternalDiscoveryScopes(
      externalSessionReaders,
      {},
      new Map([["/work/a", externalSessionsHidden("project")]]),
    );
    expect(externalSessionCwdEnabled("/work/a", scopes.codex!)).toBe(false);
    expect(externalSessionCwdEnabled("/work/a", scopes.claude!)).toBe(false);
  });

  test("a source with every effective setting off is never read", () => {
    const scopes = resolveExternalDiscoveryScopes(
      externalSessionReaders,
      off,
      new Map([["/work/a", {}]]),
    );
    expect(scopes).toEqual({ codex: null, claude: null });
  });

  test("project overrides decide their own sessions and the baseline covers the rest", () => {
    const on = { capabilityOverrides: { pet: { "externalSessions.visible.codex": "on" } } };
    const hidden = { capabilityOverrides: { pet: { "externalSessions.visible.codex": "off" } } };
    const onlyA = resolveExternalDiscoveryScopes(
      externalSessionReaders,
      off,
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
      externalSessionReaders,
      { pet: { externalSessions: { visible: { codex: true } } } },
      new Map([
        ["/work/a", hidden],
        ["/work/b", {}],
      ]),
    );
    expect(externalSessionCwdEnabled("/work/a/packages/app", allButA.codex!)).toBe(false);
    expect(externalSessionCwdEnabled("/work/b/packages/app", allButA.codex!)).toBe(true);
    expect(externalSessionCwdEnabled("/elsewhere", allButA.codex!)).toBe(true);
  });

  test("nested sessions follow the longest registered ancestor", () => {
    const override = (value: string) => ({
      capabilityOverrides: { pet: { "externalSessions.visible.codex": value } },
    });
    const scopes = resolveExternalDiscoveryScopes(
      externalSessionReaders,
      off,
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
  test("local and hosted project changes report every root, including removals", async () => {
    const hosted = new Set<() => Promise<void>>();
    let local: (() => void) | undefined;
    const reports: string[][] = [];
    let roots = [{ path: "/primary" }, { path: "/secondary" }];
    const changed = () =>
      sendExternalSessionProjects(
        async () => (roots.length ? [{ path: "/primary", roots }] : []),
        async (paths) => {
          reports.push(paths);
        },
      );
    const stop = watchExternalSessionProjects(
      (listener) => {
        local = listener;
        return () => {
          local = undefined;
        };
      },
      hosted,
      changed,
      () => {
        throw Error("unexpected failure");
      },
    );
    for (const report of hosted) await report();
    roots = roots.slice(0, 1);
    local!();
    await Promise.resolve();
    roots = [];
    for (const report of hosted) await report();
    expect(reports).toEqual([["/primary", "/secondary"], ["/primary"], []]);
    stop();
    expect(local).toBeUndefined();
    expect(hosted.size).toBe(0);
  });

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
    await sendExternalSessionProjects(
      async () => [{ path: "/work/a", roots: [{ path: "/work/a" }, { path: "/work/c" }] }],
      send,
    );
    await sendExternalSessionProjects(async () => [], send);
    expect(sent).toEqual([["/work/a", "/work/b"], ["/work/a", "/work/c"], []]);
  });
});

test("renamed runtime visibility ignores retired fields and preserves project inheritance", () => {
  const user = {
    pet: {
      showExternalClaudeSessions: false,
      externalSessions: { visible: { codex: true, "local-fixture": true } },
    },
  };
  expect(resolveExternalSessionVisibility("claude", user)).toBe(true);
  expect(
    resolveExternalSessionVisibility("codex", user, {
      capabilityOverrides: { pet: { showExternalCodexSessions: "off" } },
    }),
  ).toBe(true);
  expect(
    resolveExternalSessionVisibility("codex", user, {
      capabilityOverrides: { pet: { "externalSessions.visible.codex": "off" } },
    }),
  ).toBe(false);
});

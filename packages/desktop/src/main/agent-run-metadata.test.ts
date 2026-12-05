import { describe, expect, test } from "bun:test";
import {
  AgentRunMetadataError,
  prepareAgentRunMetadata,
  resolveCredentialSessionCwd,
} from "./agent-run-metadata.js";
import { createWorkspaceContext } from "@cjhyy/code-shell-core/internal";

const projectContext = createWorkspaceContext({
  projectId: "p1",
  projectRevision: 3,
  sessionMainRootId: "r1",
  roots: [
    { id: "r1", path: "/primary", role: "primary" },
    { id: "r2", path: "/secondary", role: "secondary" },
  ],
});

function baseDeps() {
  return {
    isProjectTrusted: (cwd: string) => cwd === "/primary" || cwd === "/repo",
    isNoRepoCwd: (cwd: string) => cwd === "/no-repo",
    lookupSession: () => undefined,
    resolveExactRoot: (cwd: string) =>
      cwd === "/primary" || cwd === "/secondary"
        ? {
            cwd,
            trustCwd: cwd,
            projectId: "p1",
            mainRootId: cwd === "/primary" ? "r1" : "r2",
            projectPrimaryRootId: "r1",
            workspaceContext:
              cwd === "/primary"
                ? projectContext
                : createWorkspaceContext({
                    projectId: "p1",
                    projectRevision: 3,
                    sessionMainRootId: "r2",
                    roots: [
                      { id: "r1", path: "/primary", role: "secondary" },
                      { id: "r2", path: "/secondary", role: "primary" },
                    ],
                  }),
          }
        : undefined,
    resolveProjectRun: () => ({
      cwd: "/primary",
      trustCwd: "/primary",
      projectId: "p1",
      mainRootId: "r1",
      projectPrimaryRootId: "r1",
      workspaceContext: projectContext,
    }),
    hostReservation: () => undefined,
  };
}

describe("prepareAgentRunMetadata", () => {
  const meta = { origin: "renderer" as const, producer: "agent:msg" };
  test("background cancellation cannot bypass the task inbox through renderer RPC", () => {
    const line = JSON.stringify({
      method: "agent/backgroundWorkCancel",
      params: { sessionId: "s1", kind: "shell", id: "job1" },
    });
    expect(() => prepareAgentRunMetadata(line, meta, baseDeps())).toThrow("host authority");
    expect(() =>
      prepareAgentRunMetadata(line, { origin: "mobile", producer: "remote" }, baseDeps()),
    ).toThrow("host authority");
    expect(
      prepareAgentRunMetadata(line, { origin: "host", producer: "task-inbox" }, baseDeps()).outLine,
    ).toBe(line);
  });
  test("subagent controls require the authorized mobile producer", () => {
    const line = JSON.stringify({ method: "agent/subagentControl", params: { action: "inspect" } });
    expect(() => prepareAgentRunMetadata(line, meta, baseDeps())).toThrow(
      "selected mobile Session",
    );
    expect(() =>
      prepareAgentRunMetadata(line, { origin: "mobile", producer: "mobile-chat" }, baseDeps()),
    ).toThrow("selected mobile Session");
    expect(
      prepareAgentRunMetadata(line, { origin: "mobile", producer: "mobile-subagent" }, baseDeps())
        .outLine,
    ).toBe(line);
  });
  test("strips main-only browser routing fields and injects main-owned trust", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "agent/run",
      params: {
        cwd: "/repo",
        sessionId: "s1",
        bucket: "repo::s1",
        browserPartition: "persist:browser:repo::s1",
        projectTrusted: true,
        prompt: "hi",
      },
    });

    const prepared = prepareAgentRunMetadata(line, meta, {
      ...baseDeps(),
      isNoRepoCwd: (cwd) => cwd === "/repo",
    });
    expect(prepared).toMatchObject({
      cwd: "/repo",
      sessionId: "s1",
      bucket: "repo::s1",
      browserPartition: "persist:browser:repo::s1",
    });
    const out = JSON.parse(prepared.outLine) as {
      params: Record<string, unknown>;
    };
    expect(out.params.bucket).toBeUndefined();
    expect(out.params.browserPartition).toBeUndefined();
    expect(out.params.projectTrusted).toBe(true);
    expect(out.params.prompt).toBe("hi");
  });

  test("main-owned trust fails closed when cwd is absent or untrusted", () => {
    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({ method: "agent/run", params: { sessionId: "s1", projectTrusted: true } }),
        meta,
        { ...baseDeps(), isNoRepoCwd: () => true, isProjectTrusted: () => true },
      ),
    ).toThrow(/requires an authorized cwd/);

    const untrusted = prepareAgentRunMetadata(
      JSON.stringify({
        method: "agent/run",
        params: { sessionId: "s2", cwd: "/repo", projectTrusted: true },
      }),
      meta,
      { ...baseDeps(), isNoRepoCwd: () => true, isProjectTrusted: () => false },
    );
    expect(JSON.parse(untrusted.outLine).params.projectTrusted).toBe(false);
  });

  test("non-run object frames pass through", () => {
    const query = JSON.stringify({ method: "agent/query", params: { sessionId: "s1" } });
    expect(prepareAgentRunMetadata(query, meta, baseDeps()).outLine).toBe(query);
  });

  test("all origins reject malformed JSON instead of forwarding it to the worker", () => {
    for (const origin of ["renderer", "mobile", "host"] as const) {
      for (const line of ["", " \t ", "{not json", '{"method":', "{}{}", "{} trailing"]) {
        expect(() =>
          prepareAgentRunMetadata(line, { origin, producer: "frame-test" }, baseDeps()),
        ).toThrow(AgentRunMetadataError);
      }
    }
  });

  test("all origins reject non-string IPC payloads and non-object JSON frames", () => {
    const payloads: unknown[] = [null, [], {}, undefined, 1, true];
    const jsonValues = ["null", "[]", '[{"method":"agent/query"}]', "1", "true", '"text"'];
    for (const origin of ["renderer", "mobile", "host"] as const) {
      const frameMeta = { origin, producer: "frame-test" };
      for (const payload of payloads) {
        expect(() => prepareAgentRunMetadata(payload as string, frameMeta, baseDeps())).toThrow(
          AgentRunMetadataError,
        );
      }
      for (const line of jsonValues) {
        expect(() => prepareAgentRunMetadata(line, frameMeta, baseDeps())).toThrow(
          AgentRunMetadataError,
        );
      }
    }
  });

  test("all origins reject a second physical frame containing private batch authority", () => {
    const ordinary = JSON.stringify({
      jsonrpc: "2.0",
      id: "ordinary-query",
      method: "agent/query",
      params: { sessionId: "s1" },
    });
    const privateFrames = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: "operation-batch-authority-request",
        method: "desktop/operationBatch",
        params: { phase: "resolve" },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: "operation-batch-authority-reply",
        result: { kind: "batch", index: 0, count: 2 },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: "trusted-batch-run",
        method: "agent/run",
        params: {
          sessionId: "s1",
          cwd: "/repo",
          operationBatchToken: "00000000-0000-4000-8000-000000000001",
        },
      }),
    ];
    for (const origin of ["renderer", "mobile", "host"] as const) {
      for (const separator of ["\n", "\r", "\r\n"]) {
        for (const privateFrame of privateFrames) {
          for (const line of [
            ordinary + separator + privateFrame,
            privateFrame + separator + ordinary,
          ]) {
            expect(() =>
              prepareAgentRunMetadata(
                line,
                { origin, producer: "frame-test" },
                {
                  ...baseDeps(),
                  isNoRepoCwd: () => true,
                  isTrustedOperationBatchRequest: () => true,
                },
              ),
            ).toThrow(AgentRunMetadataError);
          }
        }
      }
    }
  });

  test("all origins reject leading and trailing physical line breaks", () => {
    const query = JSON.stringify({ method: "agent/query", params: { sessionId: "s1" } });
    for (const origin of ["renderer", "mobile", "host"] as const) {
      for (const separator of ["\n", "\r", "\r\n"]) {
        for (const line of [separator + query, query + separator, separator + query + separator]) {
          expect(() =>
            prepareAgentRunMetadata(line, { origin, producer: "frame-test" }, baseDeps()),
          ).toThrow(AgentRunMetadataError);
        }
      }
    }
  });

  test("all origins allow spaces and tabs around one object frame", () => {
    const query = JSON.stringify({ method: "agent/query", params: { sessionId: "s1" } });
    const line = ` \t${query}\t `;
    for (const origin of ["renderer", "mobile", "host"] as const) {
      const prepared = prepareAgentRunMetadata(
        line,
        { origin, producer: "frame-test" },
        baseDeps(),
      );
      expect(prepared.outLine).toBe(line);
      expect(prepared.parsed).toEqual(JSON.parse(query));
    }
  });

  test("all origins preserve JSON-escaped line breaks inside a legal Run frame", () => {
    const prompt = "first line\nsecond line\r\nthird line";
    const line = JSON.stringify({
      method: "agent/run",
      params: { sessionId: "s1", cwd: "/repo", prompt },
    });
    expect(line.includes("\n")).toBe(false);
    expect(line.includes("\r")).toBe(false);
    for (const origin of ["renderer", "mobile", "host"] as const) {
      const prepared = prepareAgentRunMetadata(
        line,
        { origin, producer: "frame-test" },
        { ...baseDeps(), isNoRepoCwd: () => true },
      );
      expect(JSON.parse(prepared.outLine).params.prompt).toBe(prompt);
      expect(prepared.outLine.includes("\n")).toBe(false);
      expect(prepared.outLine.includes("\r")).toBe(false);
    }
  });

  test("records trusted origin metadata and strips renderer-supplied workspace authority", () => {
    const prepared = prepareAgentRunMetadata(
      JSON.stringify({
        method: "agent/run",
        params: { sessionId: "s1", cwd: "/repo", workspaceContext: { projectId: "forged" } },
      }),
      meta,
      { ...baseDeps(), isNoRepoCwd: () => true, isProjectTrusted: () => false },
    );
    expect(prepared.meta).toEqual(meta);
    expect(JSON.parse(prepared.outLine).params.workspaceContext).toBeUndefined();
  });

  test("projectId makes Main replace cwd and rejects unknown projects", () => {
    const line = JSON.stringify({
      method: "agent/run",
      params: { projectId: "p1", sessionId: "s1", cwd: "/forged" },
    });
    const prepared = prepareAgentRunMetadata(line, meta, {
      isProjectTrusted: (cwd) => cwd === "/primary",
      ...baseDeps(),
    });
    expect(JSON.parse(prepared.outLine).params).toMatchObject({
      projectId: "p1",
      sessionId: "s1",
      cwd: "/primary",
      projectTrusted: true,
    });
    expect(() =>
      prepareAgentRunMetadata(line, meta, {
        ...baseDeps(),
        resolveProjectRun: () => {
          throw new Error("project not found");
        },
      }),
    ).toThrow(/project not found/);
  });

  test("injects a complete authoritative context for a project run", () => {
    const prepared = prepareAgentRunMetadata(
      JSON.stringify({ method: "agent/run", params: { sessionId: "new", projectId: "p1" } }),
      meta,
      baseDeps(),
    );
    const params = JSON.parse(prepared.outLine).params;
    expect(params.workspaceContext).toEqual(projectContext);
    expect(params.cwd).toBe("/primary");
    expect(prepared.tentative).toMatchObject({ cwd: "/primary", projectId: "p1" });
  });

  test("new project runs pass rootId to Main authority and never trust a supplied cwd", () => {
    const secondaryContext = createWorkspaceContext({
      projectId: "p1",
      projectRevision: 3,
      sessionMainRootId: "r2",
      roots: [
        { id: "r1", path: "/primary", role: "secondary" },
        { id: "r2", path: "/secondary", role: "primary" },
      ],
    });
    const seen: unknown[][] = [];
    const prepared = prepareAgentRunMetadata(
      JSON.stringify({
        method: "agent/run",
        params: {
          sessionId: "new-secondary",
          projectId: "p1",
          rootId: "r2",
          cwd: "/forged",
        },
      }),
      { origin: "mobile", producer: "mobile-chat" },
      {
        ...baseDeps(),
        resolveProjectRun: (...args: unknown[]) => {
          seen.push(args);
          return {
            cwd: "/secondary",
            trustCwd: "/secondary",
            projectId: "p1",
            mainRootId: "r2",
            projectPrimaryRootId: "r1",
            workspaceContext: secondaryContext,
          };
        },
      },
    );

    expect(seen[0]?.[3]).toBe("r2");
    expect(JSON.parse(prepared.outLine).params).toMatchObject({
      cwd: "/secondary",
      projectId: "p1",
      rootId: "r2",
      workspaceContext: secondaryContext,
    });
    expect(prepared.tentative).toMatchObject({
      projectId: "p1",
      mainRootId: "r2",
      cwd: "/secondary",
    });

    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({
          method: "agent/run",
          params: { sessionId: "forged", projectId: "p1", rootId: "foreign-root" },
        }),
        { origin: "mobile", producer: "mobile-chat" },
        {
          ...baseDeps(),
          resolveProjectRun: () => {
            throw new Error("project root not found");
          },
        },
      ),
    ).toThrow(/project root not found/);
  });

  test("hostile renderer cannot choose any root for a new project Session", () => {
    const seenRootIds: Array<string | undefined> = [];
    const deps = {
      ...baseDeps(),
      resolveProjectRun: (
        _projectId: string,
        _sessionId: string,
        _session: unknown,
        rootId?: string,
      ) => {
        seenRootIds.push(rootId);
        if (rootId === "unknown-root" || rootId === "cross-project-root") {
          throw new Error("project root not found");
        }
        if (rootId === "r2") {
          return {
            ...baseDeps().resolveProjectRun(),
            cwd: "/secondary",
            trustCwd: "/secondary",
            mainRootId: "r2",
            workspaceContext: createWorkspaceContext({
              projectId: "p1",
              projectRevision: 3,
              sessionMainRootId: "r2",
              roots: [
                { id: "r1", path: "/primary", role: "secondary" },
                { id: "r2", path: "/secondary", role: "primary" },
              ],
            }),
          };
        }
        return baseDeps().resolveProjectRun();
      },
    };

    for (const rootId of ["r1", "r2", "unknown-root", "cross-project-root"]) {
      expect(() =>
        prepareAgentRunMetadata(
          JSON.stringify({
            method: "agent/run",
            params: { sessionId: `renderer-${rootId}`, projectId: "p1", rootId },
          }),
          meta,
          deps,
        ),
      ).toThrow(/renderer.*rootId|rootId.*renderer/i);
    }
    expect(seenRootIds).toEqual([]);

    const primary = prepareAgentRunMetadata(
      JSON.stringify({
        method: "agent/run",
        params: { sessionId: "renderer-primary", projectId: "p1", cwd: "/forged" },
      }),
      meta,
      deps,
    );
    expect(JSON.parse(primary.outLine).params).toMatchObject({
      cwd: "/primary",
      rootId: "r1",
      workspaceContext: projectContext,
    });

    for (const origin of ["mobile", "host"] as const) {
      const secondary = prepareAgentRunMetadata(
        JSON.stringify({
          method: "agent/run",
          params: { sessionId: `${origin}-verified-secondary`, projectId: "p1", rootId: "r2" },
        }),
        { origin, producer: `${origin}-verified-create` },
        deps,
      );
      expect(JSON.parse(secondary.outLine).params).toMatchObject({
        cwd: "/secondary",
        rootId: "r2",
      });
    }
  });

  test("renderer rootId on an existing Session is only a persisted-binding assertion", () => {
    const session = {
      sessionId: "bound",
      cwd: "/primary",
      projectId: "p1",
      mainRootId: "r1",
      status: "confirmed" as const,
    };
    const resolveProjectRun = (
      _projectId: string,
      _sessionId: string,
      _session: unknown,
      rootId?: string,
    ) => {
      if (rootId !== undefined && rootId !== session.mainRootId) {
        throw new Error("requested root does not match persisted Session authority");
      }
      return baseDeps().resolveProjectRun();
    };

    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({
          method: "agent/run",
          params: { sessionId: session.sessionId, projectId: "p1", rootId: "r2" },
        }),
        meta,
        { ...baseDeps(), lookupSession: () => session, resolveProjectRun },
      ),
    ).toThrow(/persisted Session authority/);

    const asserted = prepareAgentRunMetadata(
      JSON.stringify({
        method: "agent/run",
        params: { sessionId: session.sessionId, projectId: "p1", rootId: "r1" },
      }),
      meta,
      { ...baseDeps(), lookupSession: () => session, resolveProjectRun },
    );
    expect(JSON.parse(asserted.outLine).params.rootId).toBe("r1");
  });

  test("cold explicit-project runs resolve ordinary forks and externally created Sessions from one state read", () => {
    const cases = [
      {
        name: "ordinary fork",
        entry: {
          sessionId: "ordinary-fork",
          cwd: "/secondary",
          status: "confirmed" as const,
        },
        resolution: {
          cwd: "/secondary",
          trustCwd: "/secondary",
          projectId: "p1",
          mainRootId: "r2",
          projectPrimaryRootId: "r1",
          workspaceContext: createWorkspaceContext({
            projectId: "p1",
            projectRevision: 3,
            sessionMainRootId: "r2",
            roots: [
              { id: "r1", path: "/primary", role: "secondary" },
              { id: "r2", path: "/secondary", role: "primary" },
            ],
          }),
        },
      },
      {
        name: "externally created bound Session",
        entry: {
          sessionId: "external-session",
          cwd: "/primary",
          workspaceRoot: "/worktree",
          projectId: "p1",
          mainRootId: "r1",
          status: "confirmed" as const,
        },
        resolution: {
          cwd: "/worktree",
          trustCwd: "/primary",
          projectId: "p1",
          mainRootId: "r1",
          projectPrimaryRootId: "r1",
          workspaceContext: projectContext,
        },
      },
    ];

    for (const scenario of cases) {
      const lookups: boolean[] = [];
      let resolverEntry: unknown;
      const prepared = prepareAgentRunMetadata(
        JSON.stringify({
          method: "agent/run",
          params: { sessionId: scenario.entry.sessionId, projectId: "p1", cwd: "/forged" },
        }),
        meta,
        {
          ...baseDeps(),
          lookupSession: (_sessionId, refresh) => {
            lookups.push(refresh);
            return refresh ? scenario.entry : undefined;
          },
          resolveProjectRun: (...args: unknown[]) => {
            resolverEntry = args[2];
            if (resolverEntry !== scenario.entry) {
              throw new Error("explicit project resolver requires the confirmed Session entry");
            }
            return scenario.resolution;
          },
        },
      );

      expect(lookups, scenario.name).toEqual([false, true]);
      expect(resolverEntry, scenario.name).toBe(scenario.entry);
      expect(JSON.parse(prepared.outLine).params.cwd, scenario.name).toBe(scenario.resolution.cwd);
      expect(prepared.tentative, scenario.name).toBeUndefined();
    }
  });

  test("cold explicit-project runs reject persisted binding and legacy cwd mismatches", () => {
    const cases = [
      {
        name: "binding mismatch",
        entry: {
          sessionId: "bound-elsewhere",
          cwd: "/primary",
          projectId: "p2",
          mainRootId: "other-root",
          status: "confirmed" as const,
        },
        message: "session project binding does not match the requested project",
      },
      {
        name: "legacy cwd mismatch",
        entry: {
          sessionId: "legacy-elsewhere",
          cwd: "/unmounted",
          status: "confirmed" as const,
        },
        message: "session main root is not mounted in the project",
      },
    ];

    for (const scenario of cases) {
      let refreshes = 0;
      expect(
        () =>
          prepareAgentRunMetadata(
            JSON.stringify({
              method: "agent/run",
              params: { sessionId: scenario.entry.sessionId, projectId: "p1" },
            }),
            meta,
            {
              ...baseDeps(),
              lookupSession: (_sessionId, refresh) => {
                if (refresh) refreshes += 1;
                return refresh ? scenario.entry : undefined;
              },
              resolveProjectRun: (...args: unknown[]) => {
                const entry = args[2] as typeof scenario.entry | undefined;
                if (!entry) return baseDeps().resolveProjectRun();
                if (entry.projectId && entry.projectId !== "p1") {
                  throw new Error("session project binding does not match the requested project");
                }
                if (entry.cwd !== "/primary" && entry.cwd !== "/secondary") {
                  throw new Error("session main root is not mounted in the project");
                }
                return baseDeps().resolveProjectRun();
              },
            },
          ),
        scenario.name,
      ).toThrow(scenario.message);
      expect(refreshes, scenario.name).toBe(1);
    }
  });

  test("renderer existing-session mismatch refreshes once, then fails closed", () => {
    let refreshes = 0;
    const deps = {
      ...baseDeps(),
      lookupSession: (_sessionId: string, refresh: boolean) => {
        if (refresh) refreshes += 1;
        return {
          sessionId: "s1",
          cwd: "/primary",
          workspaceRoot: "/worktree",
          status: "confirmed" as const,
        };
      },
    };
    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({ method: "agent/run", params: { sessionId: "s1", cwd: "/forged" } }),
        meta,
        deps,
      ),
    ).toThrow(/does not match persisted Session/);
    expect(refreshes).toBe(1);

    const healed = prepareAgentRunMetadata(
      JSON.stringify({ method: "agent/run", params: { sessionId: "s1", cwd: "/worktree-new" } }),
      meta,
      {
        ...deps,
        lookupSession: (_sessionId, refresh) =>
          refresh
            ? {
                sessionId: "s1",
                cwd: "/primary",
                workspaceRoot: "/worktree-new",
                status: "confirmed",
              }
            : { sessionId: "s1", cwd: "/primary", workspaceRoot: "/old", status: "confirmed" },
      },
    );
    expect(JSON.parse(healed.outLine).params.cwd).toBe("/worktree-new");
  });

  test("host existing Session ignores a supplied cwd, while renderer cannot use a host reservation", () => {
    const lookupSession = () => ({
      sessionId: "s1",
      cwd: "/primary",
      workspaceRoot: "/worktree",
      status: "confirmed" as const,
    });
    const host = prepareAgentRunMetadata(
      JSON.stringify({ method: "agent/run", params: { sessionId: "s1", cwd: "/forged" } }),
      { origin: "host", producer: "pet" },
      { ...baseDeps(), lookupSession },
    );
    expect(JSON.parse(host.outLine).params.cwd).toBe("/worktree");

    const reserved = {
      ...baseDeps(),
      hostReservation: () => ({ cwd: "/reserved", producer: "pet", reservedAt: 1 }),
    };
    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({ method: "agent/run", params: { sessionId: "new", cwd: "/reserved" } }),
        meta,
        reserved,
      ),
    ).toThrow(/not authorized/);
    expect(
      JSON.parse(
        prepareAgentRunMetadata(
          JSON.stringify({ method: "agent/run", params: { sessionId: "new", cwd: "/reserved" } }),
          { origin: "host", producer: "pet" },
          reserved,
        ).outLine,
      ).params.cwd,
    ).toBe("/reserved");
  });

  test("renderer and mobile cannot bypass cwd matching through a persisted project binding", () => {
    const lookupSession = () => ({
      sessionId: "bound",
      cwd: "/primary",
      workspaceRoot: "/worktree",
      projectId: "p1",
      mainRootId: "r1",
      status: "confirmed" as const,
    });
    const line = JSON.stringify({
      method: "agent/run",
      params: { sessionId: "bound", cwd: "/forged" },
    });

    for (const origin of ["renderer", "mobile"] as const) {
      expect(() =>
        prepareAgentRunMetadata(
          line,
          { origin, producer: `${origin}-test` },
          {
            ...baseDeps(),
            lookupSession,
          },
        ),
      ).toThrow(/does not match persisted Session/);
    }
    const host = prepareAgentRunMetadata(
      line,
      { origin: "host", producer: "panel" },
      {
        ...baseDeps(),
        lookupSession,
      },
    );
    expect(JSON.parse(host.outLine).params).toMatchObject({
      cwd: "/primary",
      projectId: "p1",
      workspaceContext: projectContext,
    });
  });

  test("fails closed with -32602 for derived dir_missing and root_removed Sessions", () => {
    const lookupSession = () => ({
      sessionId: "missing-root-session",
      cwd: "/persisted-old-root",
      workspaceRoot: "/persisted-old-root",
      projectId: "p1",
      mainRootId: "r-old",
      status: "confirmed" as const,
    });
    for (const rootStatus of ["dir_missing", "root_removed"] as const) {
      let caught: unknown;
      try {
        prepareAgentRunMetadata(
          JSON.stringify({
            method: "agent/run",
            params: { sessionId: "missing-root-session" },
          }),
          meta,
          {
            ...baseDeps(),
            lookupSession,
            resolveProjectRun: () => {
              throw new Error(`Session root status ${rootStatus}: repair the Session before run`);
            },
          },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AgentRunMetadataError);
      expect((caught as AgentRunMetadataError).code).toBe(-32602);
      expect((caught as Error).message).toContain(rootStatus);
    }
  });

  test("rejects an unbound persisted Session when its registered root identity was replaced", () => {
    let validated: string | undefined;
    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({ method: "agent/run", params: { sessionId: "legacy-retarget" } }),
        meta,
        {
          ...baseDeps(),
          lookupSession: () => ({
            sessionId: "legacy-retarget",
            cwd: "/registered-root",
            status: "confirmed",
          }),
          validatePersistedRoot: (cwd) => {
            validated = cwd;
            throw new Error("project root status root_replaced: identity changed");
          },
        },
      ),
    ).toThrow(/root_replaced/);
    expect(validated).toBe("/registered-root");
  });

  test("new primary gets full context; secondary stays legacy; unknown cwd is rejected", () => {
    const primary = prepareAgentRunMetadata(
      JSON.stringify({ method: "agent/run", params: { sessionId: "p", cwd: "/primary" } }),
      meta,
      baseDeps(),
    );
    expect(JSON.parse(primary.outLine).params.workspaceContext).toEqual(projectContext);

    const secondary = prepareAgentRunMetadata(
      JSON.stringify({ method: "agent/run", params: { sessionId: "s", cwd: "/secondary" } }),
      meta,
      baseDeps(),
    );
    expect(JSON.parse(secondary.outLine).params.workspaceContext).toBeUndefined();
    expect(JSON.parse(secondary.outLine).params.projectId).toBeUndefined();
    expect(() =>
      prepareAgentRunMetadata(
        JSON.stringify({ method: "agent/run", params: { sessionId: "x", cwd: "/unknown" } }),
        meta,
        baseDeps(),
      ),
    ).toThrow(/not authorized/);
  });

  test("credential cwd resolution uses session or persisted cwd and otherwise fails closed", () => {
    expect(resolveCredentialSessionCwd("s1", new Map([["s1", "/repo"]]), () => "/wrong")).toBe(
      "/repo",
    );
    expect(
      resolveCredentialSessionCwd("s2", new Map(), (sid) => (sid === "s2" ? "/saved" : undefined)),
    ).toBe("/saved");
    expect(() => resolveCredentialSessionCwd("s3", new Map(), () => undefined)).toThrow(
      /no cwd registered/,
    );
  });
});

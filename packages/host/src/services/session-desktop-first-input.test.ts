import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { creationMount, outputCoverageIncarnation } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "./session-v2-directory.js";

for (const first of ["registration", "record"] as const)
  for (const projectId of ["project", unassignedSessionProject])
    test(`desktop draft in ${projectId}: ${first} wins the race, one registration survives restart`, () => {
      const cwd = mkdtempSync(join(tmpdir(), "desktop-first-"));
      const sessions = join(cwd, "sessions");
      const open = () => new SessionV2Directory(join(cwd, "directory"), sessions, cwd);
      let directory = open();
      try {
        const sessionId = "s-test-" + randomUUID();
        const rootId = projectId === unassignedSessionProject ? projectId : "root";
        const root = { rootId, cwd, identity: "mount" };
        const address = { hostId: directory.hostId, projectId, sessionId };
        const key = { ...address, operationId: "op", inputId: "first" };
        const prepare = (mount = root) => directory.prepareDesktopDraft(address, mount);
        const reserve = (draftId: string, input = key) =>
          directory.inputReservation(
            input,
            [rootId],
            "desktop",
            "digest",
            true,
            { ...root, draftId },
            [root],
          );
        const read = (input = key) =>
          directory.inputReservation(input, [rootId], "desktop", "digest", false, undefined, [
            root,
          ]);
        expect(reserve("invented")).toBeNull();
        expect(
          directory.prepareDesktopDraft({ ...address, sessionId: "qchat-test" }, root),
        ).toBeNull();
        const draftId = prepare();
        if (!draftId) throw Error("no draft");
        expect(prepare()).toBe(draftId);
        expect(prepare({ ...root, identity: "remounted" })).toBeNull();
        expect(
          directory.prepareDesktopDraft({ ...address, projectId: "another" }, root),
        ).toBeNull();
        expect(reserve("invented")).toBeNull();
        expect(
          directory.inputReservation(key, [rootId], "mobile:phone", "digest", true, root, [root]),
        ).toBeNull();
        expect(read()?.kind).toBe("missing");
        const rejected = reserve(draftId);
        if (rejected?.kind !== "reserved") throw Error("no reservation");
        const next = { ...key, inputId: "next", operationId: "op2" };
        expect(reserve(draftId, next)?.kind).toBe("conflict");
        directory.rejectInput(key, rejected.token, "invalid model");
        const pending = reserve(draftId, next);
        if (pending?.kind !== "reserved") throw Error("retry refused");
        const proofId = randomUUID();
        const settings = { permission: "acceptEdits", model: "chosen" };
        const source = { origin: "desktop", runtime: "native" } as const;
        const binding = { proofId, runtime: source.runtime, rootId, projectId, cwd };
        expect(directory.stageDraftSettings(sessionId, rejected.token, settings, binding)).toBe(
          false,
        );
        expect(
          directory.stageDraftSettings(sessionId, pending.token, settings, {
            ...binding,
            rootId: "other",
          }),
        ).toBe(false);
        expect(directory.stageDraftSettings(sessionId, pending.token, settings, binding)).toBe(
          true,
        );
        expect(
          directory.stageDraftSettings(sessionId, pending.token, settings, {
            ...binding,
            proofId: "new",
          }),
        ).toBe(false);
        const manager = new SessionManager(sessions);
        const { state } = manager.create(cwd, "fixture", "openai", sessionId);
        const createdAt = state.startedAt;
        const incarnation = outputCoverageIncarnation(sessions, sessionId, createdAt, null);
        const registration = {
          sessionId,
          projectId,
          proofId,
          rootId,
          cwd,
          source,
          createdAt,
          incarnation,
        };
        manager.saveStateOrUpdateFields(state, {
          ...(projectId !== unassignedSessionProject && {
            project: { projectId, mainRootId: rootId },
          }),
          sessionV2CreatedAt: createdAt,
          sessionV2Creation: {
            ...source,
            id: "unrelated",
            coverage: incarnation,
            mount: creationMount(cwd),
          },
        });
        expect(directory.commitCreation({ ...registration, proofId: "unrelated" })).toBe(
          "conflict",
        );
        expect(directory.rememberInput(next, pending.token, "turn")).toBeNull();
        manager.saveStateOrUpdateFields(state, {
          sessionV2Creation: {
            ...source,
            id: proofId,
            coverage: incarnation,
            mount: creationMount(cwd),
          },
        });
        directory.close();
        directory = open();
        if (first === "registration") {
          expect(directory.commitCreation(registration)).toBe("created");
          expect(read(next)).toMatchObject({ kind: "existing", turnId: null });
        }
        expect(directory.rememberInput(next, pending.token, "turn")).toBe("turn");
        expect(directory.commitCreation(registration)).toBe("duplicate");
        expect(prepare()).toBeNull();
        expect(reserve(draftId, { ...key, operationId: "late", inputId: "late" })).toBeNull();
        expect(read()).toMatchObject({ kind: "existing", rejection: "invalid model" });
        expect(reserve(draftId, next)).toMatchObject({ kind: "existing", turnId: "turn" });
        expect(directory.sessionRecord(address, [rootId])).toMatchObject({
          settings,
          source,
          directoryVersion: 1,
        });
      } finally {
        directory.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    });

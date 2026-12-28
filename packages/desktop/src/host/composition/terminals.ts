import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { hostRuntimePath } from "../runtime-path.js";
import { startPanelTerminal } from "./panel-terminal.js";
import type { ExternalProjectTrust } from "./external-project-trust.js";
import type { ListSessions } from "../../shared/disk-session-query.js";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import { HostRevokedError, type HostRequestContext } from "../../main/desktop-host/authority.js";
import { businessArguments, textArgument } from "../../main/desktop-host/business-read.js";
import {
  InvalidParams,
  type DesktopHostMethod,
  type DesktopHostServer,
} from "../../main/desktop-host/server.js";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
import { requireRendererProjectPath } from "../../main/renderer-project-path.js";
import { requireRendererOrSessionPath } from "../../main/renderer-session-path.js";
import { TerminalHistoryStore } from "../../main/terminal-history-store.js";
import {
  assertValidPtySessionId,
  configureTerminalHistory,
  onRemoteTerminalCatalogChanged,
  sharedTerminalsForDirectory,
  attachDesktopToRemote,
  detachDesktopFromRemote,
  ptyKill,
  ptyKillAll,
  ptyReapDestroyed,
  ptyResize,
  ptyStart,
  ptyWrite,
  type PtyOwner,
} from "../../main/pty-service.js";

function dimensions(input: unknown): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 1 || input > 65535)
    throw new InvalidParams("Invalid terminal dimensions");
  return input;
}

/** A PTY survives a document reload but its shell belongs to the workbench
 * that created it. Only the current bound port receives output and scrollback. */
export function hostedTerminals(
  host: () => DesktopHostServer,
  list: ListSessions,
  trust: ExternalProjectTrust,
  historyDir?: string,
) {
  if (historyDir) configureTerminalHistory(new TerminalHistoryStore(historyDir));
  const owners = new Map<number, PtyOwner>();
  function owner(ctx: HostRequestContext) {
    const id = ctx.identity.webContentsId;
    let current = owners.get(id);
    if (!current) {
      current = {
        id,
        isDestroyed: () => !owners.has(id),
        send(channel, value) {
          host().notifyWindow(
            id,
            {
              "pty:data": "pty/data",
              "pty:exit": "pty/exit",
              "pty:remoteViewers": "pty/remoteViewers",
            }[channel],
            value,
          );
        },
      };
      owners.set(id, current);
    }
    return current;
  }
  const stopCatalog = onRemoteTerminalCatalogChanged(() => {
    for (const id of owners.keys()) host().notifyWindow(id, "pty/remoteCatalogChanged", {});
  });
  async function sharedDirectory(ctx: HostRequestContext, raw: unknown): Promise<string> {
    await hostRuntimePath.ready;
    const noRepo = resolveNoRepoCwd();
    const directory = raw === undefined ? noRepo : textArgument(raw);
    const allowed = await requireRendererProjectPath(directory);
    // A phone with no selected project opens its terminal in the user's home.
    const scope = allowed === (await realpath(noRepo)) ? await realpath(homedir()) : allowed;
    ctx.assertCurrent();
    return scope;
  }
  const methods = new Map<string, DesktopHostMethod>([
    [
      "pty/remoteList",
      {
        async run(ctx, params) {
          const { cwd } = businessArguments(params, ["cwd"]);
          const scope = await sharedDirectory(ctx, cwd);
          owner(ctx);
          const entries = await sharedTerminalsForDirectory(scope);
          ctx.assertCurrent();
          return entries;
        },
      },
    ],
    [
      "pty/remoteAttach",
      {
        async run(ctx, params) {
          const { sessionId, remoteId, cwd, cols, rows } = businessArguments(params, [
            "sessionId",
            "remoteId",
            "cwd",
            "cols",
            "rows",
          ]);
          assertValidPtySessionId(sessionId);
          assertValidPtySessionId(remoteId);
          const scope = await sharedDirectory(ctx, cwd);
          return attachDesktopToRemote(owner(ctx), {
            sessionId,
            remoteId,
            cwd: scope,
            cols: dimensions(cols),
            rows: dimensions(rows),
          });
        },
      },
    ],
    [
      "pty/remoteDetach",
      {
        run(ctx, params) {
          const { sessionId } = businessArguments(params, ["sessionId"]);
          assertValidPtySessionId(sessionId);
          ctx.assertCurrent();
          detachDesktopFromRemote(owner(ctx), sessionId);
        },
      },
    ],
    [
      "pty/start",
      {
        async run(ctx, params) {
          await hostRuntimePath.ready;
          ctx.assertCurrent();
          const p = businessArguments(params, [
            "sessionId",
            "cols",
            "rows",
            "cwd",
            "engineSessionId",
            "historyKey",
            "panelConsole",
          ]);
          const id = p.sessionId;
          assertValidPtySessionId(id);
          const historyKey = p.historyKey;
          if (historyKey !== undefined) assertValidPtySessionId(historyKey);
          const path = p.cwd === undefined ? resolveNoRepoCwd() : textArgument(p.cwd);
          const cols = p.cols === undefined ? 80 : dimensions(p.cols);
          const rows = p.rows === undefined ? 24 : dimensions(p.rows);
          if (p.panelConsole !== undefined) {
            if (p.cwd === undefined || p.engineSessionId !== undefined || historyKey !== undefined)
              throw new InvalidParams(
                "A panel terminal requires a local project without saved output",
              );
            return startPanelTerminal(path, p.panelConsole, {
              trust,
              registered: requireRendererProjectPath,
              assertCurrent: () => ctx.assertCurrent(),
              start: (cwd, panelConsole) =>
                ptyStart(owner(ctx), { sessionId: id, cwd, cols, rows, panelConsole }),
            });
          }
          let cwd: string;
          let session: HostRequestContext | undefined;
          try {
            try {
              cwd = await requireRendererProjectPath(path);
            } catch (error) {
              if (!isDesktopSessionId(p.engineSessionId)) throw error;
              const sessionId = p.engineSessionId;
              session = host().captureOperation(ctx.identity, sessionId);
              if (
                session.historical &&
                !(await list({ sessionId, limit: 1 })).sessions.some((s) => s.id === sessionId)
              )
                throw new HostRevokedError();
              cwd = await requireRendererOrSessionPath(path, sessionId);
              if (
                session.historical &&
                !(await list({ sessionId, limit: 1 })).sessions.some((s) => s.id === sessionId)
              )
                throw new HostRevokedError();
              session.assertCurrent();
            }
            ctx.assertCurrent();
            return ptyStart(owner(ctx), {
              sessionId: id,
              cwd,
              cols,
              rows,
              ...(typeof historyKey === "string" ? { historyKey } : {}),
            });
          } finally {
            session?.release?.();
          }
        },
      },
    ],
    [
      "pty/write",
      {
        run(ctx, params) {
          const { sessionId, data, reply } = businessArguments(params, [
            "sessionId",
            "data",
            "reply",
          ]);
          if (reply !== undefined && typeof reply !== "boolean")
            throw new InvalidParams("Invalid terminal reply flag");
          assertValidPtySessionId(sessionId);
          if (typeof data !== "string" || data.length > 1024 * 1024)
            throw new InvalidParams("Invalid terminal input");
          ptyWrite(owner(ctx), sessionId, data, reply === true);
        },
      },
    ],
    [
      "pty/resize",
      {
        run(ctx, params) {
          const { sessionId, cols, rows } = businessArguments(params, [
            "sessionId",
            "cols",
            "rows",
          ]);
          assertValidPtySessionId(sessionId);
          ptyResize(owner(ctx), sessionId, dimensions(cols), dimensions(rows));
        },
      },
    ],
    [
      "pty/kill",
      {
        run(ctx, params) {
          const { sessionId, historyKey, probe } = businessArguments(params, [
            "sessionId",
            "historyKey",
            "probe",
          ]);
          assertValidPtySessionId(sessionId);
          if (historyKey !== undefined) assertValidPtySessionId(historyKey);
          if (probe !== undefined && typeof probe !== "boolean")
            throw new InvalidParams("Invalid terminal probe flag");
          return ptyKill(owner(ctx), sessionId, {
            ...(typeof historyKey === "string" ? { historyKey } : {}),
            ...(probe === true ? { probe: true } : {}),
          });
        },
      },
    ],
  ]);
  return {
    methods,
    closeWindow(id: number) {
      owners.delete(id);
      ptyReapDestroyed();
    },
    close() {
      stopCatalog();
      owners.clear();
      ptyReapDestroyed();
      ptyKillAll();
    },
  };
}

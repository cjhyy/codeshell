import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app } from "electron";
import { composeWorkerModuleEnv, readUserFeatureFlags } from "./capability-modules-env.js";
import { hostMcpServersEnv } from "./computer-use/service.js";
import { desktopManagedRuntimeRoot } from "./managed-runtime-service.js";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";

const require = createRequire(import.meta.url);
export const desktopWorkerEntry = require.resolve("@cjhyy/code-shell-core/bin/agent-server-stdio");
// Resolve host-owned AgentModules from the desktop package before spawning the
// worker. In a workspace install Node dereferences the coding/core symlinks, so
// a dynamic import performed from packages/core cannot see dependencies that
// are linked only under packages/desktop/node_modules (Pet is one of them).
// Passing absolute import URLs keeps development and packaged resolution
// identical; the worker's loader fails loud on a missing module.
const petCapabilityModule = import.meta.resolve("@cjhyy/code-shell-pet/capability");

/** Re-read workspace capabilities for each newly spawned worker. */
export function buildDesktopWorkerEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CODE_SHELL_REMOTE_LINK_CLIENT_SECRET: undefined,
    CODE_SHELL_DOCUMENT_RUNTIME_ROOT: desktopManagedRuntimeRoot({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    }),
    ELECTRON_RUN_AS_NODE: "1",
    CODESHELL_AGENT_STDIO: "1",
    CODE_SHELL_NOTIFY_SESSION_INDEX: "1",
    CODE_SHELL_CREDENTIAL_ACCESS: "host",
    CODE_SHELL_MODEL_REQUEST_SIGNING: "host",
    CODE_SHELL_OPERATION_BATCH_ACCESS: "host",
    // This bridge handles workspace switches and authoritative Session runs.
    CODE_SHELL_WORKSPACE_ACCESS: "host",
    CODE_SHELL_DESKTOP_ROOM_PROCESSES: join(app.getPath("userData"), "mobile-remote", "room-processes"),
    ...composeWorkerModuleEnv(
      {
        coding: pathToFileURL(join(app.getAppPath(), "out/main/coding-capability-module.mjs")).href,
        pet: petCapabilityModule,
        links: pathToFileURL(join(app.getAppPath(), "out/main/link-provider-module.mjs")).href,
      },
      readUserFeatureFlags(resolveNoRepoCwd()),
      () => import.meta.resolve("@cjhyy/code-shell-capability-optimization-lab/capability"),
    ),
    // Host-owned MCP servers (Computer Use spike). Always set, so an
    // inherited shell value is cleared when the spike is off.
    CODE_SHELL_HOST_MCP_SERVERS: hostMcpServersEnv(),
  };
}

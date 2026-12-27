import { ExternalRuntimeDirectory } from "../external-runtime-directory.js";
import { createRuntimeLaunchResolver } from "../external-runtime-launch.js";
import { ExternalRuntimeLifecycle } from "../external-runtime-lifecycle.js";
import type { ExternalRuntimeLifecycleDeps } from "../external-runtime-service-deps.js";
import { scriptedClis, type ScriptedCliKind } from "./scripted-clis.js";

/** One Session on a real Host lifecycle whose `codex` and `claude` are scripted. */
export function scriptedHost(
  kind: ScriptedCliKind,
  deps: Partial<ExternalRuntimeLifecycleDeps> = {},
) {
  const cli = scriptedClis();
  const sessionId = crypto.randomUUID();
  const create = () =>
    new ExternalRuntimeLifecycle(
      {
        ...cli.deps,
        prepareRuntimeLaunch: createRuntimeLaunchResolver({ env: cli.env }),
        runtimeDirectory: new ExternalRuntimeDirectory(cli.root, cli.env),
        ...deps,
      },
      { offer: () => undefined, presentCodex: () => undefined, presentClaude: () => undefined },
    );
  let service = create();
  return {
    cli,
    sessionId,
    request: cli.request(kind, sessionId),
    get service() {
      return service;
    },
    send: (text: string) => service.send(sessionId, { text, clientMessageId: text }),
    /** Everything held in memory is gone, as after quitting the app. */
    async restart() {
      await service.stopAll();
      service = create();
    },
    async dispose() {
      await service.stopAll();
      cli.dispose();
    },
  };
}

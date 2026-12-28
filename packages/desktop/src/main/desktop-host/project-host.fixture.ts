import { DesktopHostClient } from "../../preload/desktop-host-client.js";
import { installDesktopSessions } from "../../renderer/session-connection.js";
import { HostBusinessCalls } from "../../host/composition/business-calls.js";
import { ExternalProjectTrust } from "../../host/composition/external-project-trust.js";
import { projectRegistryOperations } from "../../host/composition/project-registry.js";
import { projectTrustOperations } from "../../host/composition/project-trust.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";
import type { LocalProject } from "../../preload/project-authority-types.js";
import { runtimeWorkspaceIdentity } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  SessionDirectoryService,
  type DirectoryAnswer,
  type DirectoryCommand,
  type SessionHistoryReadCommand,
} from "@cjhyy/code-shell-host/session-v2";
import { __setTrustFileForTest, getTrust, setTrust } from "@cjhyy/code-shell-host/project-trust";
import { HostRevokedError } from "./authority.js";
import { DesktopHostServer } from "./server.js";
import type { historyPorts } from "./session-history-ports.fixture.js";
import { sessionCommits } from "./session-index-changes.js";
import { sessionV2Methods, type SessionReadAuthority } from "./session-v2-methods.js";
import { sessionV2Projects } from "./session-v2-projects.js";
import { captureSessionWorkspace } from "./session-workspace-capture.js";

type Ports = ReturnType<typeof historyPorts>;
type Fixture = Awaited<ReturnType<Ports["fixture"]>>;
type Edits = ReturnType<typeof projectRegistryOperations> &
  ReturnType<typeof projectTrustOperations>;
type Hooks = {
  /** Runs after a directory command was answered, before the Host uses the answer. */
  directory?(command: DirectoryCommand): unknown;
  /** Runs once the Host admitted a history read, before the storage thread gets it. */
  history?(command: SessionHistoryReadCommand): unknown;
  /** Runs once the Host admitted an input, before the storage thread registers it. */
  input?(): unknown;
  /** Runs after the granted projects were read, before the Host uses them. */
  projects?(projectId?: string): unknown;
  /** What Main broadcasts to every window after a registry change. */
  registry?(projects: LocalProject[]): void;
};

/** Poll real asynchronous delivery. Fails the assertion that follows, not here. */
export async function until(done: () => boolean, ms = 20_000) {
  for (const end = performance.now() + ms; !done() && performance.now() < end; )
    await Bun.sleep(10);
}

/**
 * The project registry, trust and Session reads the utility process composes,
 * over the real storage thread. Unlike `endpoints`, nothing here is a fixed
 * grant: what a window or phone may read follows the registry and trust files.
 */
export function projectHost({ connect, storage, cleanup }: Ports) {
  let windows = 100;

  async function host(fixtures: Fixture[], hooks: Hooks = {}) {
    // One registry of trust for every project, shared with the storage thread.
    __setTrustFileForTest(null);
    for (const f of fixtures) await setTrust(f.main, "trusted");
    const [{ adapter, decisions }] = fixtures;
    const { db, index } = storage();
    const trust = new ExternalProjectTrust(getTrust);
    const projects = async (id?: string) => {
      const granted = await sessionV2Projects(id, (path) => trust.isChanging(path));
      await hooks.projects?.(id);
      return granted;
    };
    const service = new SessionDirectoryService({
      hostId: adapter.hostId,
      project: adapter.registeredProject,
      async request(command) {
        const answer = await db.request<DirectoryAnswer>("session-v2/directory", command);
        await hooks.directory?.(command);
        return answer;
      },
      repair: async (ids) => void (await index.projectDirectory?.(ids)),
    });
    const methods = sessionV2Methods(
      {
        ...adapter,
        async readHistory(command) {
          await hooks.history?.(command);
          return adapter.readHistory(command);
        },
        async inputReservation(...args) {
          await hooks.input?.();
          return db.request("session-v2/inputReservation", args);
        },
        inputEvidence: async () => null,
      },
      (_ctx, id) => projects(id),
      (_ctx, id) => server.allowsSessionV2Read(id),
      new OutputHistoryFence(),
      (): number => server.sessionV2VisibilityRevision(),
      (path) => {
        const watcher = trust.watch(path);
        const { signal } = watcher.capture();
        return {
          assertCurrent() {
            if (signal.aborted || trust.isChanging(path)) throw new HostRevokedError();
          },
          release: watcher.release,
        };
      },
      captureSessionWorkspace,
      async () => {
        throw Error("Nothing may run here");
      },
      {
        service,
        decisions,
        reserve: (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
        visibility: (): number => server.sessionV2VisibilityRevision(),
        live: (id) => decisions.counts(id),
        // As the runtime catalog does, which identifies the folder first.
        external: async (cwd) => (runtimeWorkspaceIdentity(cwd), []),
      },
    );
    const server = new DesktopHostServer(
      "fixture",
      new Map([["links/listLocalProviders", { run: () => [] }]]),
      undefined,
      methods,
    );
    const committed = Promise.resolve(db);
    const business = new HostBusinessCalls({
      ...projectRegistryOperations(
        committed,
        (_request, projects) => hooks.registry?.(projects),
        (id) => server.sessionV2WorkspaceChanged(id),
        (id) => void committedState(id),
      ),
      ...projectTrustOperations(committed, trust, (id) => server.sessionV2WorkspaceChanged(id)),
    });
    let calls = 0;
    /** A project or trust change exactly as Main asks the Host for it. */
    const change = <K extends keyof Edits & keyof ShellBusinessOperations>(
      method: K,
      input: ShellBusinessOperations[K]["input"],
    ) =>
      business.run(String(++calls), method, input) as Promise<ShellBusinessOperations[K]["result"]>;
    const committedStates = sessionCommits(methods.liveSource, index, service);
    /** state.json was committed: the notice Main sends the Host. */
    const committedState = (id: string) => committedStates([id]);
    const phone = (device = "a"): SessionReadAuthority => ({
      key: "mobile:" + device,
      principal: "mobile:" + device,
      version: 3,
      assertCurrent() {},
      projects,
      visible: (id) => server.allowsSessionV2Read(id),
      capture: (scope) => captureSessionWorkspace(scope),
    });

    /** A workbench window: the real port, preload client and shared Session client. */
    async function workbench() {
      const desktop = new DesktopHostClient();
      cleanup.push(() => desktop.disconnect("unavailable"));
      const owner = installDesktopSessions(
        desktop.sessionV3,
        Object.assign(new EventTarget(), { hidden: false }),
      );
      cleanup.push(owner.dispose);
      const id = ++windows;
      let port!: MessagePort;
      connect(server, id, [], (p) => (port = p));
      await desktop.attach(port, 1);
      await owner.ready();
      return { client: owner.client, desktop, id };
    }
    return { server, methods, service, change, committedState, phone, workbench };
  }
  return { host };
}

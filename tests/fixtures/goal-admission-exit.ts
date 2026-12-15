/** End a real local run without unwinding it, on either side of admission. */
import { installFixtureNetworkGuard } from "../helpers/network-fixture.js";

installFixtureNetworkGuard();
const [cwd, point, volume] = process.argv.slice(2);
if (!cwd || !process.env.CODE_SHELL_TEST_HOME || !["before", "after"].includes(point))
  throw Error("Guarded Goal fixture required");
// The parent may use a fixed DiskManagement fixture or a previously cached
// volume identity in a shared shard. Use exactly its volume for this test.
if (process.platform === "darwin") {
  const { spyOn } = await import("bun:test");
  const child = await import("node:child_process");
  const original = child.execFileSync;
  spyOn(child, "execFileSync").mockImplementation(((file: any, args: any, options: any) => {
    if (file !== "/usr/sbin/diskutil") return original(file, args, options);
    return `<plist><dict><key>VolumeUUID</key><string>${volume.split(":")[1]}</string><key>DeviceNode</key><string>${args[2]}</string><key>MountPoint</key><string>/private/tmp</string></dict></plist>`;
  }) as any);
}
const { Engine } = await import("../../packages/core/src/engine/engine.js");
const { registerProvider, PROVIDER_REGISTRY } =
  await import("../../packages/core/src/llm/client-factory.js");
const { LLMClientBase } = await import("../../packages/core/src/llm/client-base.js");
const provider = "admission-exit";
PROVIDER_REGISTRY.clear();
registerProvider(
  provider,
  class extends LLMClientBase {
    protected initClient() {}
    async createMessage(): Promise<never> {
      process.exit(72);
    }
  },
);
const engine = new Engine({
  cwd,
  sessionStorageDir: cwd + "/sessions",
  enabledBuiltinTools: [],
  maxTurns: 1,
  llm: { provider, model: "fixture", apiKey: "fixture", enableStreaming: false } as never,
  hooks: [
    {
      event: "on_agent_start",
      handler: async () => {
        if (point === "before") process.exit(71);
        return {};
      },
    },
  ],
});
await engine.run("admission-same-text", {
  sessionId: "admission",
  injected: true,
  clientMessageId: "exit-key",
});
throw Error("Expected process boundary");

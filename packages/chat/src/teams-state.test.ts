import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AsyncLocalStorage } from "node:async_hooks";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IMessageActivity } from "@microsoft/teams.api";
import type { App } from "@microsoft/teams.apps";
import type { ChannelMessageHandler } from "./channel.js";
import { TeamsAdapter } from "./teams.js";

const roots: string[] = [];
let errors: ReturnType<typeof spyOn<Console, "error">>;

beforeEach(() => {
  errors = spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  errors.mockRestore();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "codeshell-teams-state-"));
  roots.push(value);
  return value;
}

function reference(target: string, serviceUrl = "https://smba.trafficmanager.net/amer/") {
  return {
    channelId: "msteams",
    serviceUrl,
    conversation: { id: target },
    bot: { id: "bot" },
    user: { id: "owner" },
  };
}

function references(adapter: TeamsAdapter): Map<string, unknown> {
  return (adapter as unknown as { references: Map<string, unknown> }).references;
}

/** An ordinary message, as the SDK hands it over once the sender is verified. */
async function receive(adapter: TeamsAdapter, target: string): Promise<string[]> {
  const { app, turn } = adapter as unknown as {
    app: App;
    turn: AsyncLocalStorage<{ handler: ChannelMessageHandler }>;
  };
  const received: string[] = [];
  const { conversation, bot, user, ...address } = reference(target);
  const body = {
    ...address,
    type: "message",
    id: "activity",
    text: "hi",
    conversation,
    recipient: bot,
    from: user,
  } as unknown as IMessageActivity;
  const handler = async (message: { target: string }) => void received.push(message.target);
  await turn.run({ handler }, () => app.server.onRequest!({ body, token: undefined as never }));
  return received;
}

describe("Teams conversation state", () => {
  test("a message is handled, and no saved conversation lost, while the list cannot be read", async () => {
    const statePath = join(root(), "teams.json");
    const saved = JSON.stringify({ old: reference("old"), room: reference("room") });
    // Past the size limit it is refused before it is read, whoever runs this.
    const refused = saved.padEnd(4 * 1024 * 1024 + 1);
    writeFileSync(statePath, refused);
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    expect(await receive(adapter, "first")).toEqual(["first"]);
    expect(readFileSync(statePath, "utf8") === refused).toBe(true);
    expect(errors.mock.calls.flat().join("\n")).toContain("teams.json");
    await expect(adapter.send("old", { text: "hi" })).rejects.toThrow("teams.json");

    writeFileSync(statePath, saved);
    const { app } = adapter as unknown as { app: App };
    const posted: string[] = [];
    app.api.http.post = (async (url: string) => void posted.push(url)) as never;
    await adapter.send("old", { text: "hi" });
    expect(posted).toEqual([expect.stringContaining("/conversations/old/activities")]);
    expect(await receive(adapter, "room")).toEqual(["room"]);
    expect([...references(adapter).keys()].sort()).toEqual(["first", "old", "room"]);
    expect(Object.keys(JSON.parse(readFileSync(statePath, "utf8"))).sort()).toEqual([
      "first",
      "old",
      "room",
    ]);
  });

  test("a damaged list is replaced only once a copy of it is kept", async () => {
    const dir = root();
    const statePath = join(dir, "teams.json");
    const damaged = JSON.stringify({ old: reference("old") }).slice(0, -5);
    writeFileSync(statePath, damaged);
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    expect(errors.mock.calls.flat().join("\n")).toContain("teams.json");
    expect(readFileSync(statePath, "utf8")).toBe(damaged);

    await receive(adapter, "room");
    await receive(adapter, "next");
    expect(Object.keys(JSON.parse(readFileSync(statePath, "utf8")))).toEqual(["room", "next"]);
    const copies = readdirSync(dir).filter((name) => name.startsWith("teams.json.corrupt-"));
    expect(copies.map((name) => readFileSync(join(dir, name), "utf8"))).toEqual([damaged]);
  });

  test("a saved conversation this version cannot use stays in the list", async () => {
    const statePath = join(root(), "teams.json");
    const later = { ...reference("later"), channelId: "added-later" };
    writeFileSync(statePath, JSON.stringify({ later, old: reference("old") }));
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    await receive(adapter, "room");
    expect([...references(adapter).keys()]).toEqual(["old", "room"]);
    const { room, ...untouched } = JSON.parse(readFileSync(statePath, "utf8"));
    expect(room).toMatchObject(reference("room"));
    expect(untouched).toEqual({ later, old: reference("old") });
  });

  test("loads a bounded valid conversation reference", () => {
    const dir = root();
    const statePath = join(dir, "teams.json");
    writeFileSync(statePath, JSON.stringify({ room: reference("room") }));
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    expect(references(adapter).has("room")).toBe(true);
  });

  test("ignores references that can redirect proactive delivery to local services", () => {
    const dir = root();
    const statePath = join(dir, "teams.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        loopback: reference("loopback", "https://127.0.0.1:9443/"),
        plaintext: reference("plaintext", "http://example.com/"),
        mismatch: reference("another-room"),
      }),
    );
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    expect([...references(adapter).keys()]).toEqual([]);
  });

  test("ignores linked state and refuses to replace it on save", () => {
    const dir = root();
    const outside = join(dir, "outside.json");
    const statePath = join(dir, "teams.json");
    writeFileSync(outside, JSON.stringify({ room: reference("room") }));
    symlinkSync(outside, statePath);
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    expect(references(adapter).size).toBe(0);
    references(adapter).set("room", reference("room"));
    expect(() =>
      (adapter as unknown as { saveReferences(): void }).saveReferences(),
    ).toThrow(/regular file/);
    expect(JSON.parse(readFileSync(outside, "utf8"))).toEqual({ room: reference("room") });
  });

  test("ignores oversized state", () => {
    const dir = root();
    const statePath = join(dir, "teams.json");
    writeFileSync(statePath, "x".repeat(4 * 1024 * 1024 + 1));
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret", statePath });
    expect(references(adapter).size).toBe(0);
  });
});

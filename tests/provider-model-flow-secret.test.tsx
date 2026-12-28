import { expect, test, spyOn } from "bun:test";
import React, { act } from "react";
import {
  ProviderModelFlow,
  type FlowResult,
} from "../packages/tui/src/ui/components/ProviderModelFlow.js";
import { flush, mount, plainText } from "./render-fixtures";

function settleInput(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 75));
}

test("ProviderModelFlow masks API key input while typing", async () => {
  const secret = "sk-live-secret-123456";

  const harness = mount(
    <ProviderModelFlow
      existingProviders={[]}
      existingModelKeys={[]}
      switchToNewModelOnFinish={false}
      onFinish={() => {}}
      onCancel={() => {}}
    />,
    { columns: 100 },
  );
  try {
    await flush();
    harness.stdin.write("\r");
    await settleInput();
    await flush();

    harness.stdin.write(secret);
    await settleInput();
    await flush();

    const output = plainText(harness);
    expect(output).toContain("API Key:");
    expect(output).not.toContain(secret);
  } finally {
    harness.unmount();
  }
});

const down = "\x1b[B";
const up = "\x1b[A";
const esc = "\x1b[27u";
const enter = "\r";

async function wizard(
  fetcher: (auth: string) => Promise<Response>,
  run: (press: (...keys: string[]) => Promise<void>, results: FlowResult[]) => Promise<void>,
) {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
    fetcher(new Headers(init?.headers).get("authorization") ?? ""),
  );
  const results: FlowResult[] = [];
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  let h: ReturnType<typeof mount> | undefined;
  try {
    await act(async () => {
      h = mount(
        <ProviderModelFlow
          existingProviders={[]}
          existingModelKeys={[]}
          switchToNewModelOnFinish={false}
          onFinish={(result) => {
            results.push(result);
          }}
          onCancel={() => {}}
        />,
      );
      await flush();
    });
    await run(async (...keys) => {
      for (const key of keys)
        await act(async () => {
          h!.stdin.write(key);
          await flush();
          await flush();
        });
    }, results);
  } finally {
    fetchSpy.mockRestore();
    await act(async () => h?.unmount());
    if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
    else env.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

const response = (id: string) => Response.json({ data: [{ id }] });

test("back to provider selection discards credentials, model picks and aliases", async () => {
  const seen: string[] = [];
  await wizard(
    async (auth) => {
      seen.push(auth);
      return response(seen.length === 1 ? "deepseek-v4-pro" : "gpt-4o");
    },
    async (press, results) => {
      await press(down, down, down, enter, "fixture-first", enter, " ", enter);
      await press(esc, esc, esc, up, enter, "fixture-second", enter, " ", enter, enter);
      expect(seen).toEqual(["Bearer fixture-first", "Bearer fixture-second"]);
      expect(results).toHaveLength(1);
      expect(results[0]!.addedProvider).toMatchObject({ kind: "openai", apiKey: "fixture-second" });
      expect(results[0]!.addedModels).toHaveLength(1);
      expect(results[0]!.addedModels[0]).toMatchObject({
        model: "gpt-4o",
        apiKey: "fixture-second",
      });
    },
  );
});

test("the latest key wins even if the previous lookup finishes last", async () => {
  let resolve!: (result: Response) => void;
  const first = new Promise<Response>((done) => {
    resolve = done;
  });
  const seen: string[] = [];
  await wizard(
    async (auth) => {
      seen.push(auth);
      return seen.length === 1 ? first : response("gpt-4o");
    },
    async (press, results) => {
      await press(down, down, enter, "fixture-old", enter, esc, enter, "fixture-new", enter);
      await act(async () => {
        resolve(response("gpt-4.1"));
        await flush();
      });
      await press(" ", enter, enter);
      expect(seen).toEqual(["Bearer fixture-old", "Bearer fixture-new"]);
      expect(results[0]!.addedModels[0]).toMatchObject({ model: "gpt-4o", apiKey: "fixture-new" });
    },
  );
});

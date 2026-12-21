// The top-bar request selects only the turns visible in the shared-client feed.
import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { delta, done, fixture, user } from "../../../../../scripts/session-items-fixture";
import { ensureMiniDom, flushMicrotasks } from "../../../test-utils/renderHook";
import { ToastProvider } from "../../../ui/ToastProvider";
import { SessionMessages } from "../SessionMessages";
import { all, cleanup, content, props, turnOf } from "../../../test-utils/v3Host.fixture";

// Keep the real ChatView even when another file installs a module mock.
// @ts-expect-error Bun supports query-suffixed TypeScript module imports.
const { ChatView } = await import("../../../ChatView.tsx?context-tail-selection-items");

const history = [
  ...turnOf(
    [user("OLD unrelated owned task", "old"), delta("Old owned answer"), done("Old owned answer")],
    "old",
  ),
  ...turnOf(
    [
      user("RECENT visible owned task", "recent"),
      delta("Recent owned answer"),
      done("Recent owned answer"),
    ],
    "recent",
  ),
];

test("the v3 chat offers only visible turns and sends their ids without a second history read", async () => {
  ensureMiniDom();
  const f = await fixture(history);
  const bridgeCalls: string[] = [];
  const forks: unknown[] = [];
  const previous = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: new Proxy(
      {},
      {
        get: (_target, name) =>
          name === "then"
            ? undefined
            : (..._args: unknown[]) => {
                bridgeCalls.push(String(name));
                if (name === "forkSession") {
                  forks.push(_args[0]);
                  return Promise.resolve({ mode: "selection", sessionId: "target" });
                }
                return Promise.resolve(undefined);
              },
      },
    ),
  });
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
    el.parentNode?.removeChild(el);
    if (previous) Object.defineProperty(window, "codeshell", previous);
    else Reflect.deleteProperty(window, "codeshell");
  });
  const none = () => undefined;
  const render = (request: number) =>
    act(async () => {
      root.render(
        <ToastProvider>
          <ChatView
            sessionFeed={(_send, _trail, actions) => (
              <SessionMessages client={f.client} actions={actions} />
            )}
            messages={[]}
            sendBucket="p::s"
            engineSessionId="s"
            onSend={none}
            onStop={none}
            busy={false}
            activeProjectId="p"
            permissionMode="plan"
            onPermissionChange={none}
            goalEnabled={false}
            onGoalToggle={none}
            modelOptions={[]}
            activeModelKey={null}
            onModelChange={none}
            contextTokens={0}
            projects={[]}
            onSelectProject={none}
            onAddProject={none}
            configurationTarget={{ sessionId: "s" }}
            configurationAvailable={false}
            conversationRoot={null}
            conversationRootId={null}
            draft=""
            onDraftChange={none}
            attachments={[]}
            onAttachmentsChange={none}
            onContextPackageCreated={none}
            contextSelectionRequest={request}
          />
        </ToastProvider>,
      );
      if (!request) await f.client.open("s");
      await flushMicrotasks();
    });
  await render(0);
  await render(1);
  // The Host history is shown by the shared-client feed…
  expect(content(el)).toContain("RECENT visible owned task");
  expect(content(el)).toContain("OLD unrelated owned task");
  const turns = all(el)
    .map(props)
    .filter((p) => p["data-context-turn-index"] !== undefined);
  expect(turns).toHaveLength(2);
  act(() => {
    turns[1].onClick();
  });
  await act(async () => {
    all(el)
      .map(props)
      .find((p) => p["data-context-action"] === "merge")
      .onClick();
    await flushMicrotasks();
  });
  expect(forks).toEqual([
    {
      sourceSessionId: "s",
      mode: "selection",
      incarnation: "stream",
      watermark: 6,
      turnIds: ["recent"],
      includeToolHistory: false,
    },
  ]);
  expect(bridgeCalls).not.toContain("getSessionRawEvents");
  expect(f.calls.filter((call) => call.method === "session-v2/sessions/open")).toHaveLength(1);
});

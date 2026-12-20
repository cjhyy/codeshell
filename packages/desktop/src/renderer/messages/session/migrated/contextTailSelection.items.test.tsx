// The eight scenarios of the old MessageStream.context-tail-selection test
// (select turns of a persisted history window and create a context package
// from their raw event range) checked against the v3 main chat, where ChatView
// renders the shared-client feed instead of MessageStream. Mapping:
// docs/todo/session-v2-step6-test-migration/MessageStream.context-tail-selection.test.md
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

test("DIFFERS: the v3 main chat offers no turn selection; a selection request reads nothing", async () => {
  ensureMiniDom();
  const f = await fixture(history);
  const bridgeCalls: string[] = [];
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
            sessionFeed={() => <SessionMessages client={f.client} />}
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
      await f.client.open("s");
      await flushMicrotasks();
    });
  await render(0);
  await render(1);
  // The Host history is shown by the shared-client feed…
  expect(content(el)).toContain("RECENT visible owned task");
  expect(content(el)).toContain("OLD unrelated owned task");
  // …but the request from the top bar opens nothing: no selectable turns, no merge
  // action, no raw-event read and no fork. Old: MessageStream read the raw events,
  // offered one button per turn (or an alignment notice) and forked the chosen range.
  const nodes = all(el);
  expect(nodes.filter((n) => props(n)["data-context-turn-index"] !== undefined)).toHaveLength(0);
  expect(nodes.filter((n) => props(n)["data-context-action"] !== undefined)).toHaveLength(0);
  expect(
    bridgeCalls.filter((name) => name === "getSessionRawEvents" || name === "forkSession"),
  ).toEqual([]);
});

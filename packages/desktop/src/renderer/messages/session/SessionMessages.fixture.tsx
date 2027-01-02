import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import { fixture, type Frame } from "../../../../scripts/session-items-fixture";
import { TeamChatContext, type TeamChat } from "../../digital-humans/teamChat";
import { SessionMessages, type SessionMessageActions } from "./SessionMessages";

const cleanup: (() => void)[] = [];
function unmountAll() {
  for (const stop of cleanup.splice(0)) stop();
}
function props(el: any) {
  return el[Object.keys(el).find((i) => i.startsWith("__reactProps$"))!] ?? {};
}
function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}
async function mount(
  frames: Frame[],
  options: Parameters<typeof fixture>[1] = {},
  actions?: SessionMessageActions,
  target?: { sessionId: string; projectId: string },
  mode: "selected" | "watch" = "selected",
  chat?: TeamChat,
) {
  ensureMiniDom();
  const f = await fixture(frames, options);
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  let inspection: Awaited<ReturnType<typeof f.client.watch>> | undefined;
  const draw = (group = chat) =>
    root.render(
      <TeamChatContext.Provider value={group ?? null}>
        <SessionMessages
          client={f.client}
          inspection={inspection}
          actions={actions}
          target={target}
        />
      </TeamChatContext.Provider>,
    );
  await act(async () => {
    inspection = mode === "watch" ? await f.client.watch("s") : undefined;
    draw();
    if (!inspection) await f.client.open("s");
  });
  const find = (key: string, value?: string) =>
    all(el).filter((x) =>
      value === undefined ? props(x)[key] !== undefined : props(x)[key] === value,
    );
  const click = async (key: string, value?: string, index = 0) => {
    const node = find(key, value)[index];
    if (!node) throw Error("No " + key + " " + value + " in " + content(el));
    await act(async () => {
      props(node).onClick({ currentTarget: node, stopPropagation() {} });
    });
  };
  /** Opens every group of steps that is folded. */
  const steps = async () => {
    for (const node of find("data-process"))
      if (!props(node)["aria-expanded"])
        await act(async () => props(node).onClick({ currentTarget: node }));
  };
  return {
    ...f,
    steps,
    /** The conversation around the transcript changed what it knows of the team. */
    regroup: (next: TeamChat) => act(async () => draw(next)),
    detach: () => act(() => root.render(null)),
    el,
    text: () => content(el),
    find,
    click,
  };
}

export { mount, all, props, content, unmountAll };

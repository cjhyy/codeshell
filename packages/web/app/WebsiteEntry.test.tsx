import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks, waitForRender } from "../src/test-utils/renderHook.js";
import { WebsiteEntry } from "./WebsiteShell.js";
import { loadPage } from "./deferred-page.js";

const originalFetch = globalThis.fetch;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  globalThis.fetch = originalFetch;
});
function text(node: any): string {
  return `${node.nodeValue ?? node.textContent ?? ""}${Array.from(node.childNodes ?? [])
    .map(text)
    .join("")}`;
}
function all(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(all)];
}
function props(node: any) {
  return node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
}
const chatParams = {
  streaming: true,
  stop: true,
  attachments: {
    maxFiles: 4,
    maxBytes: 512 * 1024,
    maxTextBytes: 48 * 1024,
    textTypes: ["text/plain", "text/markdown"],
    imageTypes: ["image/png", "image/jpeg"],
    imageProviders: ["openai", "openrouter"],
  },
};
async function mount(
  address: string,
  mode: "passcode" | "cloud" | "offline",
  options: {
    role?: "admin" | "member";
    cloudOffline?: boolean;
    cloudSessionMs?: number;
    /** false: the deployment does not offer `cloud.chat`. A function answers account chat routes. */
    chat?: false | ((path: string, init?: RequestInit) => Response | Promise<Response> | undefined);
  } = {},
) {
  ensureMiniDom();
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  cleanup.push(() => {
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else Reflect.deleteProperty(window, "matchMedia");
  });
  const redirects: string[] = [];
  const location = Object.assign(new URL(address), {
    replace: (destination: string) => redirects.push(destination),
  });
  const origin = location.origin;
  const previousHistory = Object.getOwnPropertyDescriptor(window, "history");
  Object.defineProperty(window, "history", {
    configurable: true,
    value: {
      state: null as unknown,
      replaceState(data: unknown, _title: string, value?: string) {
        this.state = data;
        if (value !== undefined) location.href = new URL(value, location).href;
      },
      pushState(data: unknown, _title: string, value?: string) {
        this.state = data;
        if (value !== undefined) location.href = new URL(value, location).href;
      },
    },
  });
  cleanup.push(() => {
    if (previousHistory) Object.defineProperty(window, "history", previousHistory);
    else Reflect.deleteProperty(window, "history");
  });

  const descriptor = Object.getOwnPropertyDescriptor(window, "location");
  Object.defineProperty(window, "location", { configurable: true, value: location });
  cleanup.push(() =>
    descriptor
      ? Object.defineProperty(window, "location", descriptor)
      : delete (window as any).location,
  );
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: (_name: string, _options: unknown, operation: () => Promise<unknown>) =>
          operation(),
      },
    },
  });
  cleanup.push(() =>
    navigatorDescriptor
      ? Object.defineProperty(globalThis, "navigator", navigatorDescriptor)
      : delete (globalThis as any).navigator,
  );
  const calls: string[] = [];
  const pending = { cloudSession: undefined as Promise<void> | undefined };
  const features = {
    "cloud.projects": { version: 1, enabled: true, params: { cloudOrigin: origin } },
    ...(options.chat === false
      ? {}
      : { "cloud.chat": { version: 1, enabled: true, params: chatParams } }),
  };
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const account = { id, username: "fixture-user", displayName: "测试管理员", role: options.role };
  const overview = {
    account,
    security: { hasPassword: true, githubLinked: false },
    capabilities: {
      sessions: true,
      passwordChange: true,
      admin: options.role === "admin",
      links: false,
    },
    stats: { activeSessions: 1, loginMethods: 1 },
    features,
  };
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    calls.push(path);
    if (typeof options.chat === "function") {
      const reply = await options.chat(path, init);
      if (reply) return reply;
    }
    if (mode === "offline") return Response.json({ error: "owned offline" }, { status: 503 });
    if (options.cloudOffline && path.startsWith("/api/v1/cloud-browser/"))
      return Response.json({ error: "owned cloud offline" }, { status: 503 });
    if (path === "/api/v1/cloud-browser/capabilities")
      return mode === "passcode"
        ? Response.json({}, { status: 404 })
        : Response.json({
            version: 1,
            mode: "cloud-browser",
            cloudOrigin: origin,
            accountOrigin: origin,
            installationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          });
    if (path === "/api/v1/auth/status")
      return Response.json({ initialized: true, authenticated: false, host: "hub" });
    if (path === "/api/v1/environment") return Response.json({}, { status: 404 });
    if (path === "/api/v1/account/status")
      return Response.json({ registrationAllowed: true, githubEnabled: false, features });
    if (path === "/api/v1/account/web/session")
      return Response.json(
        options.role
          ? {
              authenticated: true,
              csrfToken: "C".repeat(43),
              account,
              overview,
              session: { id, expiresAt: Date.now() + 600000 },
              cloudTarget: {
                enabled: true,
                cloudOrigin: origin,
                accountOrigin: origin,
                installationId: id,
              },
            }
          : {
              authenticated: false,
              refreshRequired: false,
              cloudTarget: { enabled: false },
            },
      );
    if (path === "/api/v1/account/web/cloud-tickets")
      return Response.json({
        ticket: "T".repeat(43),
        expiresAt: Date.now() + 60000,
        cloudOrigin: origin,
        accountOrigin: origin,
        installationId: id,
      });
    if (path === "/api/v1/cloud-browser/session") {
      await pending.cloudSession;
      return Response.json({
        authenticated: true,
        mode: "cloud-account",
        session: {
          id,
          kind: "cloud-management",
          audience: origin,
          installationId: id,
          accountOrigin: origin,
          accountId: id,
          managementEpoch: id,
          expiresAt: Date.now() + (options.cloudSessionMs ?? 600000),
        },
      });
    }
    if (path === "/api/v1/cloud-browser/logout") return Response.json({ ok: true });
    if (path === "/api/v1/account/web/chat")
      return Response.json({ dialogs: [], model: null, provider: null });
    if (path === "/api/v1/projects")
      return Response.json({ runtime: "docker", available: true, projects: [] });
    if (path === "/api/v1/cloud-browser/environment") return Response.json({}, { status: 404 });
    if (path === "/api/v1/account/web/overview") return Response.json(overview);
    if (path === "/api/v1/account/web/admin/summary")
      return Response.json({
        users: { total: 2, active: 2, disabled: 0, administrators: 1 },
        sessions: { active: 2 },
        auditEvents: 0,
      });
    if (path.startsWith("/api/v1/account/web/admin/audit?"))
      return Response.json({ events: [], nextCursor: null });
    if (path.startsWith("/api/v1/account/web/admin/users?"))
      return Response.json({ users: [], nextCursor: null });
    throw new Error(`Unexpected owned request ${path}`);
  }) as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  cleanup.push(async () => {
    await act(async () => root.unmount());
  });
  await act(async () => {
    root.render(<WebsiteEntry setupToken="" />);
    await flushMicrotasks();
  });
  for (let i = 0; i < 30 && !/登录|使用邀请码注册/.test(text(container)); i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  if (options.role)
    for (let i = 0; i < 5; i++)
      await act(async () => {
        await flushMicrotasks();
      });
  return { container, calls, redirects, pending };
}

test("a local Host root still discovers and renders its passcode gate", async () => {
  const view = await mount("http://localhost", "passcode");
  expect(view.calls).toContain("/api/v1/auth/status");
  expect(text(view.container)).toContain("登录");
  expect(text(view.container)).not.toContain("使用邀请码注册");
  expect(view.calls.some((path) => path.startsWith("/api/v1/account/"))).toBe(false);
});

test("a private multi-account Cloud root keeps its inline account login", async () => {
  const view = await mount("https://private-cloud.fixture.invalid", "cloud");
  expect(text(view.container)).toContain("继续你的工作");
  expect(text(view.container)).toContain("没有账号？创建账号");
  expect(view.calls).toContain("/api/v1/account/web/session");
  expect(window.location.pathname).toBe("/");
});

test("the official homepage renders independently of unavailable Account and Cloud services", async () => {
  const view = await mount("https://codeshell.site", "offline");
  expect(text(view.container)).toContain("使用邀请码注册");
  const links = all(view.container).filter((node) => node.tagName === "A");
  const icp = links.find((node) => props(node).href === "https://beian.miit.gov.cn/");
  const police = links.find(
    (node) => props(node).href === "https://beian.mps.gov.cn/#/query/webSearch?code=31011502408442",
  );
  expect(text(icp)).toContain("沪ICP备2026060456号-1");
  expect(text(police)).toContain("沪公网安备31011502408442号");
  expect(text(view.container)).not.toContain("正在连接工作台");
  expect(view.calls).toEqual(["/api/v1/account/web/session"]);
});

test("the signed-in public workbench opens ordinary chat without a project runtime", async () => {
  const view = await mount("https://codeshell.site/app", "cloud", { role: "member" });
  await waitForRender("account chat", () => view.calls.includes("/api/v1/account/web/chat"));
  expect(view.calls).toContain("/api/v1/account/web/chat");
  expect(view.calls).not.toContain("/api/v1/account/web/cloud-tickets");
  expect(view.calls).not.toContain("/api/v1/projects");
  expect(view.calls.some((path) => path.includes("/remote-hosts"))).toBe(false);
});

test("public login remains reachable when Cloud is unavailable", async () => {
  const view = await mount("https://codeshell.site/app", "cloud", { cloudOffline: true });
  expect(view.redirects).toContain("/login");
  expect(view.calls.some((path) => path.startsWith("/api/v1/cloud-browser/"))).toBe(false);
});

test("the official administrator landing page works with Cloud unavailable and never requests Cloud authority", async () => {
  const view = await mount("https://codeshell.site/admin", "cloud", {
    role: "admin",
    cloudOffline: true,
  });
  // The admin route requests its summary only after its module loads.
  const deadline = Date.now() + 3000;
  while (!view.calls.includes("/api/v1/account/web/admin/summary") && Date.now() < deadline)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  expect(text(view.container)).toContain("管理后台");
  expect(text(view.container)).toContain("账号管理");
  expect(view.calls).toContain("/api/v1/account/web/admin/summary");
  expect(view.calls.some((path) => path.startsWith("/api/v1/cloud-browser/"))).toBe(false);
  expect(view.calls).not.toContain("/api/v1/account/web/cloud-tickets");
});

test("account settings remain available without creating a Cloud session", async () => {
  const view = await mount("https://codeshell.site/settings/account/profile", "cloud", {
    role: "member",
    cloudOffline: true,
  });
  await waitForRender("account overview", () =>
    view.calls.includes("/api/v1/account/web/overview"),
  );
  expect(text(view.container)).toContain("账号资料");
  expect(view.calls).toContain("/api/v1/account/web/overview");
  expect(view.calls.some((path) => path.startsWith("/api/v1/cloud-browser/"))).toBe(false);
  expect(view.calls).not.toContain("/api/v1/account/web/cloud-tickets");
});

test("a member opening the admin URL cannot read administrator data", async () => {
  const view = await mount("https://codeshell.site/admin/users", "cloud", { role: "member" });
  expect(text(view.container)).toContain("没有管理员权限");
  expect(view.calls.some((path) => path.startsWith("/api/v1/account/web/admin/"))).toBe(false);
  expect(view.calls).not.toContain("/api/v1/account/web/cloud-tickets");
});

test("anonymous administrator visits preserve the safe login destination", async () => {
  const view = await mount("https://codeshell.site/admin/?token=secret", "cloud");
  expect(view.redirects).toContain("/login?returnTo=%2Fadmin%2Fsummary");
  expect(view.calls.some((path) => path.startsWith("/api/v1/cloud-browser/"))).toBe(false);
  expect(view.calls.some((path) => path.startsWith("/api/v1/account/web/admin/"))).toBe(false);
});

test("a mounted workspace continues renewing while admin and account pages retain its draft", async () => {
  const view = await mount("https://codeshell.site/app?target=projects", "cloud", {
    role: "admin",
    cloudSessionMs: 31000,
  });
  const projectInput = () =>
    all(view.container).find(
      (node) => node.tagName === "INPUT" && props(node)?.["aria-label"] === "项目名称",
    );
  await waitForRender("project name field", () => !!projectInput());
  const input = projectInput();
  await act(async () => {
    props(input).onChange({ target: { value: "保留的工作区草稿" } });
    await flushMicrotasks();
  });
  for (const pathname of ["/admin", "/settings/account/profile"]) {
    await act(async () => {
      window.location.href = `https://codeshell.site${pathname}`;
      window.dispatchEvent({ type: "popstate" } as Event);
      await flushMicrotasks();
    });
    for (let i = 0; i < 5; i++)
      await act(async () => {
        await flushMicrotasks();
      });
    const admissionCount = view.calls.filter(
      (path) => path === "/api/v1/cloud-browser/session",
    ).length;
    expect(projectInput()).toBe(input);
    expect(props(input).value).toBe("保留的工作区草稿");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await flushMicrotasks();
    });
    expect(
      view.calls.filter((path) => path === "/api/v1/cloud-browser/session").length,
    ).toBeGreaterThan(admissionCount);
    expect(projectInput()).toBe(input);
    expect(props(input).value).toBe("保留的工作区草稿");
  }
});

test("navigation during a delayed Cloud renewal does not revoke the mounted workspace", async () => {
  const view = await mount("https://codeshell.site/app?target=projects", "cloud", {
    role: "admin",
    cloudSessionMs: 31000,
  });
  const projectInput = () =>
    all(view.container).find(
      (node) => node.tagName === "INPUT" && props(node)?.["aria-label"] === "项目名称",
    );
  await waitForRender("project name field", () => !!projectInput());
  const input = projectInput();
  await act(async () => {
    props(input).onChange({ target: { value: "续期中保留的草稿" } });
    await flushMicrotasks();
  });
  let release!: () => void;
  view.pending.cloudSession = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    const sessionRequests = () =>
      view.calls.filter((path) => path === "/api/v1/cloud-browser/session").length;
    expect(sessionRequests()).toBe(2);
    for (const pathname of ["/admin", "/settings/account/profile"]) {
      await act(async () => {
        window.location.href = `https://codeshell.site${pathname}`;
        window.dispatchEvent({ type: "popstate" } as Event);
        await flushMicrotasks();
      });
      expect(projectInput()).toBe(input);
    }
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    for (let i = 0; i < 5; i++)
      await act(async () => {
        await flushMicrotasks();
      });
    expect(view.calls).not.toContain("/api/v1/cloud-browser/logout");
    expect(sessionRequests()).toBe(2);
    expect(projectInput()).toBe(input);
    expect(props(input).value).toBe("续期中保留的草稿");
  } finally {
    release();
  }
});

test("choosing another destination retires the Cloud workspace before account navigation", async () => {
  const view = await mount("https://codeshell.site/app?target=projects", "cloud", {
    role: "admin",
    cloudSessionMs: 31000,
  });
  const projectInput = () =>
    all(view.container).find(
      (node) => node.tagName === "INPUT" && props(node)?.["aria-label"] === "项目名称",
    );
  await waitForRender("project name field", () => !!projectInput());
  expect(projectInput()).toBeDefined();
  const admissionCount = view.calls.filter(
    (path) => path === "/api/v1/cloud-browser/session",
  ).length;
  for (const pathname of ["/app?target=choose", "/admin"]) {
    await act(async () => {
      window.location.href = `https://codeshell.site${pathname}`;
      window.dispatchEvent({ type: "popstate" } as Event);
      await flushMicrotasks();
    });
    expect(projectInput()).toBeUndefined();
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await flushMicrotasks();
  });
  expect(view.calls.filter((path) => path === "/api/v1/cloud-browser/session").length).toBe(
    admissionCount,
  );
});

test("anonymous selected-computer visits retain only that public target through login", async () => {
  const computer = "11111111-1111-4111-8111-111111111111";
  const view = await mount(
    `https://codeshell.site/app?target=choose&computer=${computer}&token=private`,
    "cloud",
  );
  expect(view.redirects).toContain(
    `/login?returnTo=${encodeURIComponent(`/app?target=choose&computer=${computer}`)}`,
  );
  expect(view.calls.some((path) => path === "/api/v1/account/web/cloud-tickets")).toBe(false);
  expect(view.calls.some((path) => path.includes("/remote-hosts"))).toBe(false);
});

test("a page chunk that failed once loads again on retry and on the next visit", async () => {
  ensureMiniDom();
  let attempts = 0;
  const Page = loadPage<{ label: string }>(async () => {
    attempts++;
    if (attempts === 1) throw new Error("network blip");
    return ({ label }) => <p>{label}</p>;
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  cleanup.push(() => act(() => root.unmount()));
  const render = (visible: boolean) =>
    act(async () => {
      root.render(visible ? <Page label="loaded page" /> : null);
      await flushMicrotasks();
    });
  await render(true);
  await waitForRender("load failure", () => text(container).includes("页面暂时无法载入"));
  const retry = all(container).find((node) => node.tagName === "BUTTON" && text(node) === "重试");
  await act(async () => {
    props(retry).onClick();
    await flushMicrotasks();
  });
  await waitForRender("retried page", () => text(container).includes("loaded page"));
  expect(attempts).toBe(2);

  attempts = 0;
  const Next = loadPage<{ label: string }>(async () => {
    attempts++;
    if (attempts === 1) throw new Error("network blip");
    return ({ label }) => <p>{label}</p>;
  });
  await act(async () => {
    root.render(<Next label="next visit" />);
    await flushMicrotasks();
  });
  await waitForRender("second failure", () => text(container).includes("页面暂时无法载入"));
  await render(false);
  await act(async () => {
    root.render(<Next label="next visit" />);
    await flushMicrotasks();
  });
  await waitForRender("next visit", () => text(container).includes("next visit"));
  expect(attempts).toBe(2);
});

test("without the cloud.chat capability the signed-in public workbench never opens a chat that can only fail", async () => {
  const view = await mount("https://codeshell.site/app", "cloud", { role: "member", chat: false });
  await waitForRender("destinations", () =>
    /我的电脑|连接你的工作空间|云端/.test(text(view.container)),
  );
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await flushMicrotasks();
    });
  expect(view.calls).not.toContain("/api/v1/account/web/chat");
  expect(text(view.container)).not.toContain("云端聊天暂时无法连接");
  expect(all(view.container).some((node) => node.tagName === "TEXTAREA")).toBe(false);
});

test("without the cloud.chat capability an opened computer picker is the only one on the page", async () => {
  const computer = "11111111-1111-4111-8111-111111111111";
  const view = await mount(
    `https://codeshell.site/app?target=choose&computer=${computer}`,
    "cloud",
    {
      role: "member",
      chat: false,
    },
  );
  const pickers = () =>
    all(view.container).filter((node) => props(node)?.className === "website-destinations");
  await waitForRender("computer dialog", () =>
    all(view.container).some((node) => node.tagName === "DIALOG" && pickers().length > 0),
  );
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await flushMicrotasks();
    });
  // The modal already offers the computer; a second copy behind it would repeat every control,
  // alert and directory request for the same account.
  expect(pickers()).toHaveLength(1);
  const dialog = all(view.container).find((node) => node.tagName === "DIALOG");
  expect(all(dialog)).toContain(pickers()[0]);
  expect(view.calls).not.toContain("/api/v1/account/web/chat");
});

test("account chat streams the reply, stops the exact turn, and sends a text attachment with the retained draft", async () => {
  const dialog = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const posts: Array<{ path: string; body: any; accept: string | null }> = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamSignal: AbortSignal | undefined;
  const encode = (value: string) => new TextEncoder().encode(value);
  const view = await mount(`https://codeshell.site/app?chat=${dialog}`, "cloud", {
    role: "member",
    chat: (path, init) => {
      if (path === "/api/v1/account/web/chat")
        return Response.json({ dialogs: [], model: "fixture-model", provider: "openai" });
      if (
        path === `/api/v1/account/web/chat/dialogs/${dialog}` &&
        (init?.method ?? "GET") === "GET"
      )
        return Response.json({ turns: [] });
      if (!path.startsWith(`/api/v1/account/web/chat/dialogs/${dialog}`)) return;
      const body = JSON.parse(String(init?.body));
      posts.push({ path, body, accept: new Headers(init?.headers).get("Accept") });
      if (path.endsWith("/stop")) {
        // The account server aborts the matching turn, which ends its stream with chat_cancelled.
        queueMicrotask(() => {
          try {
            stream?.enqueue(
              encode('event: error\ndata: {"error":"chat_cancelled","status":409}\n\n'),
            );
          } catch {
            /* already closed */
          }
        });
        return Response.json({ stopped: true });
      }
      streamSignal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            streamSignal?.addEventListener("abort", () => controller.error(streamSignal!.reason));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const textarea = () => all(view.container).find((node) => node.tagName === "TEXTAREA");
  const button = (label: string) =>
    all(view.container).find(
      (node) => node.tagName === "BUTTON" && props(node)?.["aria-label"] === label,
    );
  await waitForRender(
    "composer",
    () => textarea() !== undefined && button("添加附件") !== undefined,
  );
  await waitForRender("model", () => text(view.container).includes("fixture-model"));
  const fileInput = all(view.container).find(
    (node) => node.tagName === "INPUT" && props(node)?.type === "file",
  );
  expect(props(fileInput).accept).toContain("text/markdown");
  const notes = new File(["# 笔记\n内容"], "notes.md", { type: "" });
  await act(async () => {
    await props(fileInput).onChange({ currentTarget: { files: [notes], value: "" } });
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await waitForRender("attachment chip", () => text(view.container).includes("notes.md"));
  await act(async () => {
    const input = { value: "总结附件", selectionStart: 4, selectionEnd: 4 };
    props(textarea()).onChange({ target: input, currentTarget: input });
    await flushMicrotasks();
  });
  await act(async () => {
    props(button("发送")).onClick();
    await flushMicrotasks();
  });
  await waitForRender("stream opened", () => stream !== undefined);
  const first = posts[0]!;
  expect(first.accept).toBe("text/event-stream");
  expect(first.body).toMatchObject({ after: 0, text: "总结附件" });
  expect(first.body.attachments).toEqual([
    { name: "notes.md", mime: "text/markdown", content: "# 笔记\n内容" },
  ]);
  await act(async () => {
    stream!.enqueue(encode('event: delta\ndata: {"text":"正在流式"}\n\n'));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await waitForRender("streamed delta", () => text(view.container).includes("正在流式"));
  await act(async () => {
    props(button("停止")).onClick();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await waitForRender("stopped", () => button("发送") !== undefined);
  const stop = posts.find((post) => post.path.endsWith("/stop"))!;
  expect(stop.body).toEqual({ turnId: first.body.turnId });
  // The server's chat_cancelled event ended the turn; the page did not cut it first.
  expect(streamSignal?.aborted).toBe(false);
  expect(text(view.container)).not.toContain("正在流式");
  expect(props(textarea()).value).toBe("总结附件");
  expect(text(view.container)).toContain("notes.md");

  // The same draft and files retry the same turn; completion records it and clears the composer.
  stream = undefined;
  await act(async () => {
    props(button("发送")).onClick();
    await flushMicrotasks();
  });
  await waitForRender("second stream", () => stream !== undefined);
  const retry = posts.filter((post) => !post.path.endsWith("/stop"))[1]!;
  expect(retry.body.turnId).toBe(first.body.turnId);
  const turn = {
    id: first.body.turnId,
    seq: 1,
    prompt: "总结附件",
    reply: "完整回复",
    attachments: [{ name: "notes.md", mime: "text/markdown", size: 15 }],
  };
  await act(async () => {
    stream!.enqueue(encode('event: delta\ndata: {"text":"完整"}\n\n'));
    stream!.enqueue(encode(`event: complete\ndata: ${JSON.stringify({ turn })}\n\n`));
    stream!.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await waitForRender("completed turn", () => text(view.container).includes("完整回复"));
  expect(props(textarea()).value).toBe("");
  expect(
    all(view.container).some(
      (node) => node.tagName === "BUTTON" && props(node)?.["aria-label"] === "移除 notes.md",
    ),
  ).toBe(false);
});

/** An account chat with a controllable SSE turn, stop reply and synthetic files. */
async function chatFixture(
  stopReply: (turnId: string) => Promise<Response> | Response = () =>
    Response.json({ stopped: true }),
) {
  const dialog = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const posts: Array<{ path: string; body: any }> = [];
  const streams: Array<{
    controller: ReadableStreamDefaultController<Uint8Array>;
    signal?: AbortSignal;
  }> = [];
  const view = await mount(`https://codeshell.site/app?chat=${dialog}`, "cloud", {
    role: "member",
    chat: async (path, init) => {
      if (path === "/api/v1/account/web/chat")
        return Response.json({ dialogs: [], model: "fixture-model", provider: "openai" });
      if (
        path === `/api/v1/account/web/chat/dialogs/${dialog}` &&
        (init?.method ?? "GET") === "GET"
      )
        return Response.json({ turns: [] });
      if (!path.startsWith(`/api/v1/account/web/chat/dialogs/${dialog}`)) return;
      const body = JSON.parse(String(init?.body));
      posts.push({ path, body });
      if (path.endsWith("/stop")) return stopReply(body.turnId);
      const signal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.push({ controller, signal });
            signal?.addEventListener("abort", () => controller.error(signal.reason));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const nodes = () => all(view.container);
  const textarea = () => nodes().find((node) => node.tagName === "TEXTAREA");
  const button = (label: string) =>
    nodes().find((node) => node.tagName === "BUTTON" && props(node)?.["aria-label"] === label);
  await waitForRender(
    "composer",
    () => textarea() !== undefined && button("添加附件") !== undefined,
  );
  await waitForRender("model", () => text(view.container).includes("fixture-model"));
  const settle = async (ms = 5) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  const emit = async (index: number, event: string, data: unknown) => {
    await act(async () => {
      streams[index]!.controller.enqueue(
        new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  };
  return {
    view,
    posts,
    streams,
    textarea,
    button,
    settle,
    emit,
    turns: () => posts.filter((post) => !post.path.endsWith("/stop")),
    stops: () => posts.filter((post) => post.path.endsWith("/stop")),
    text: () => text(view.container),
    async type(value: string) {
      await act(async () => {
        const input = { value, selectionStart: value.length, selectionEnd: value.length };
        props(textarea()).onChange({ target: input, currentTarget: input });
        await flushMicrotasks();
      });
    },
    /** Picks files and waits, inside act, until every read has settled. */
    async addFiles(files: unknown[]) {
      await (await this.startFiles(files)).finish();
    },
    /** Picks files whose reads a test may hold; `finish` releases them and awaits the result. */
    async startFiles(files: unknown[]) {
      const input = nodes().find(
        (node) => node.tagName === "INPUT" && props(node)?.type === "file",
      );
      let done!: Promise<unknown>;
      await act(async () => {
        done = Promise.resolve(props(input).onChange({ currentTarget: { files, value: "" } }));
        await flushMicrotasks();
      });
      return {
        async finish(release?: () => void) {
          let result: unknown;
          await act(async () => {
            release?.();
            result = await done;
            await flushMicrotasks();
          });
          return result;
        },
      };
    },
    async click(label: string) {
      await act(async () => {
        props(button(label)).onClick();
        await flushMicrotasks();
      });
    },
  };
}

test("a stop the server confirms waits for its terminal event and keeps draft, files and turn identity", async () => {
  const chat = await chatFixture();
  await chat.type("请停下");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  await chat.emit(0, "delta", { text: "部分回复" });
  await chat.click("停止");
  await chat.click("停止");
  await chat.settle();
  // One request, and the local stream is not cut before the server reports its outcome.
  expect(chat.stops()).toHaveLength(1);
  expect(chat.stops()[0]!.body).toEqual({ turnId: chat.turns()[0]!.body.turnId });
  expect(chat.streams[0]!.signal?.aborted).toBe(false);
  expect(chat.text()).toContain("部分回复");
  await chat.emit(0, "error", { error: "chat_cancelled", status: 409 });
  await waitForRender("stopped", () => chat.button("发送") !== undefined);
  expect(chat.text()).not.toContain("部分回复");
  expect(chat.text()).not.toContain("消息暂未发送完成");
  expect(props(chat.textarea()).value).toBe("请停下");
  await chat.click("发送");
  await waitForRender("retry", () => chat.streams.length === 2);
  expect(chat.turns()[1]!.body.turnId).toBe(chat.turns()[0]!.body.turnId);
});

test("a stop the server rejects as already finished keeps the stream and accepts its normal completion", async () => {
  const chat = await chatFixture(() => Response.json({ stopped: false }));
  await chat.type("快完成了");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  await chat.emit(0, "delta", { text: "最后一段" });
  await chat.click("停止");
  await chat.settle();
  expect(chat.streams[0]!.signal?.aborted).toBe(false);
  expect(chat.text()).toContain("未能停止");
  const turnId = chat.turns()[0]!.body.turnId;
  await chat.emit(0, "complete", {
    turn: { id: turnId, seq: 1, prompt: "快完成了", reply: "最后一段完成" },
  });
  await waitForRender("completed", () => chat.text().includes("最后一段完成"));
  expect(props(chat.textarea()).value).toBe("");
  expect(chat.stops()).toHaveLength(1);
});

test("a stop that cannot reach the server says so, keeps the stream and may be retried once per click", async () => {
  let attempts = 0;
  const chat = await chatFixture(() =>
    ++attempts === 1
      ? Response.json({ error: "account_service_unavailable" }, { status: 503 })
      : Response.json({ stopped: true }),
  );
  await chat.type("继续");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  await chat.click("停止");
  await chat.settle();
  expect(chat.streams[0]!.signal?.aborted).toBe(false);
  expect(chat.text()).toContain("停止请求未送达");
  expect(chat.button("停止")).toBeDefined();
  await chat.click("停止");
  await chat.settle();
  expect(chat.stops()).toHaveLength(2);
  await chat.emit(0, "error", { error: "chat_cancelled", status: 409 });
  await waitForRender("stopped", () => chat.button("发送") !== undefined);
  expect(props(chat.textarea()).value).toBe("继续");
});

test("a late stop reply cannot cut or annotate the next turn", async () => {
  let release!: (value: Response) => void;
  const chat = await chatFixture(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
  );
  await chat.type("第一条");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  await chat.click("停止");
  const first = chat.turns()[0]!.body.turnId;
  // The turn finishes before the stop reply arrives.
  await chat.emit(0, "complete", { turn: { id: first, seq: 1, prompt: "第一条", reply: "答一" } });
  await waitForRender("first done", () => chat.text().includes("答一"));
  await chat.type("第二条");
  await chat.click("发送");
  await waitForRender("second stream", () => chat.streams.length === 2);
  await act(async () => {
    release(Response.json({ stopped: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  expect(chat.streams[1]!.signal?.aborted).toBe(false);
  expect(chat.text()).not.toContain("未能停止");
  expect(chat.button("停止")).toBeDefined();
  await chat.emit(1, "complete", {
    turn: { id: chat.turns()[1]!.body.turnId, seq: 2, prompt: "第二条", reply: "答二" },
  });
  await waitForRender("second done", () => chat.text().includes("答二"));
});

test("a confirmed stop whose stream never ends is released locally after a bound", async () => {
  const chat = await chatFixture();
  await chat.type("挂起");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  await chat.click("停止");
  await chat.settle(50);
  expect(chat.streams[0]!.signal?.aborted).toBe(false);
  await waitForRender("released", () => chat.button("发送") !== undefined);
  expect(chat.streams[0]!.signal?.aborted).toBe(true);
  expect(props(chat.textarea()).value).toBe("挂起");
});

function heldFile(name: string, type: string, content: string) {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return {
    file: {
      name,
      type,
      size: new TextEncoder().encode(content).length,
      text: () => ready.then(() => content),
      arrayBuffer: () => ready.then(() => new TextEncoder().encode(content).buffer),
    },
    release,
    fail,
  };
}

test("reading attachments blocks sending, merges into the current list and never revives removed files", async () => {
  const chat = await chatFixture();
  await chat.addFiles([new File(["keep"], "keep.txt", { type: "text/plain" })]);
  await chat.addFiles([new File(["gone"], "gone.txt", { type: "text/plain" })]);
  await waitForRender("two files", () => chat.button("移除 gone.txt") !== undefined);
  expect(chat.button("移除 keep.txt")).toBeDefined();
  const slow = heldFile("slow.md", "text/markdown", "# 慢");
  const reading = await chat.startFiles([slow.file]);
  await chat.type("带附件");
  await chat.click("发送");
  await chat.settle();
  expect(chat.turns()).toHaveLength(0);
  expect(props(chat.button("发送")).disabled).toBe(true);
  await chat.click("移除 gone.txt");
  await reading.finish(slow.release);
  await waitForRender("slow file", () => chat.button("移除 slow.md") !== undefined);
  expect(chat.text()).not.toContain("gone.txt");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  expect(chat.turns()[0]!.body.attachments.map((file: any) => file.name)).toEqual([
    "keep.txt",
    "slow.md",
  ]);
});

test("a failed attachment read reports the file and leaves the composer usable", async () => {
  const chat = await chatFixture();
  const broken = heldFile("broken.txt", "text/plain", "x");
  const reading = await chat.startFiles([broken.file]);
  // The read fails; the picker's promise still settles without an unhandled rejection.
  expect(await reading.finish(() => broken.fail(new Error("NotReadableError")))).toBeUndefined();
  await waitForRender("error", () => chat.text().includes("无法读取「broken.txt」"));
  await chat.type("仍可发送");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  expect(chat.turns()[0]!.body.attachments).toBeUndefined();
});

test("attachment limits use the decoded UTF-8 size, and image bytes are sent as standard base64", async () => {
  const chat = await chatFixture();
  const png = new Uint8Array(480 * 1024);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await chat.addFiles([new File([png], "shot.png", { type: "image/png" })]);
  await waitForRender("image", () => chat.button("移除 shot.png") !== undefined);
  // Declared as one byte; its decoded text is 40,000 UTF-8 bytes and crosses the turn total.
  const wide = "中".repeat(40_000 / 3);
  await chat.addFiles([
    {
      name: "wide.txt",
      type: "text/plain",
      size: 1,
      text: async () => wide,
      arrayBuffer: async () => new ArrayBuffer(1),
    },
  ]);
  await waitForRender("limit", () => chat.text().includes("「wide.txt」超出附件大小限制"));
  expect(chat.button("移除 wide.txt")).toBeUndefined();
  await chat.type("看图");
  await chat.click("发送");
  await waitForRender("stream", () => chat.streams.length === 1);
  const [image, ...rest] = chat.turns()[0]!.body.attachments;
  expect(rest).toEqual([]);
  expect(image.name).toBe("shot.png");
  expect(image.mime).toBe("image/png");
  expect(image.content).toBe(Buffer.from(png).toString("base64"));
});

test("browser history restores separate chat and task drafts and pending files", async () => {
  const url = "https://codeshell.site/app";
  const view = await mount(url, "cloud", {
    role: "member",
    chat: (path) => {
      if (["/api/v1/account/web/chat", "/api/v1/account/web/chat/tasks"].includes(path))
        return Response.json({
          tasksAvailable: true,
          dialogs: [],
          model: "fixture-model",
          provider: "openai",
        });
    },
  });
  const textarea = () => all(view.container).find((node) => node.tagName === "TEXTAREA");
  const type = async (value: string) =>
    act(async () => {
      const input = { value, selectionStart: value.length, selectionEnd: value.length };
      props(textarea()).onChange({ target: input, currentTarget: input });
      await flushMicrotasks();
    });
  const pop = async (suffix: string) => {
    await act(async () => {
      window.location.href = url + suffix;
      window.dispatchEvent({ type: "popstate" } as Event);
      await flushMicrotasks();
    });
    await waitForRender("composer", () => !!textarea());
  };
  await waitForRender("chat ready", () => text(view.container).includes("fixture-model"));
  await type("chat draft");
  const files = [new File(["notes"], "draft.md", { type: "text/markdown" })];
  const fileInput = all(view.container).find(
    (node) => node.tagName === "INPUT" && props(node)?.type === "file",
  );
  await act(async () => {
    await props(fileInput).onChange({ currentTarget: { files, value: "" } });
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await waitForRender("attachment", () => text(view.container).includes("draft.md"));
  await pop("?target=tasks");
  await waitForRender("tasks", () => view.calls.includes("/api/v1/account/web/chat/tasks"));
  expect(props(textarea()).value).toBe("");
  await type("task draft");
  await pop("");
  expect(props(textarea()).value).toBe("chat draft");
  expect(text(view.container)).toContain("draft.md");
  await pop("?target=tasks");
  expect(props(textarea()).value).toBe("task draft");
});

test.each(["history", "draft", "deleted"])(
  "a pending cloud turn is reconciled before retry (%s)",
  async (source) => {
    const base = "https://codeshell.site/app";
    const direct = base + "?chat=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const saved = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const savedTurn = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      seq: 1,
      prompt: "existing chat",
      reply: "previous answer",
    };
    let first: string | undefined;
    let reads = 0;
    const posts: { turnId: string; text: string; calculation?: boolean }[] = [];
    const view = await mount(source === "deleted" ? direct : base, "cloud", {
      role: "member",
      chat: (path, init) => {
        if (path === "/api/v1/account/web/chat")
          return Response.json({
            dialogs: [{ id: saved, title: savedTurn.prompt, created: 1, updated: 1, turnCount: 1 }],
            inlineCalculation: true,
            model: "fixture-model",
            provider: "openai",
          });
        if (!path.includes("/chat/dialogs/")) return;
        if (path.endsWith(saved)) return Response.json({ turns: [savedTurn] });
        // A direct link can open a stored chat outside the recent list.
        if (source === "deleted" && !posts.length && init?.method !== "POST")
          return Response.json({
            turns: [{ ...savedTurn, prompt: "old", reply: "existing answer" }],
          });
        if (init?.method === "POST") {
          first ??= path;
          posts.push(JSON.parse(String(init.body)));
          if (posts.length === 1) throw new TypeError("connection lost");
        }
        if (path !== first) return;
        if (init?.method !== "POST") reads++;
        if (source !== "draft" && posts.length === 1)
          return Response.json({ error: "chat_not_found" }, { status: 404 });
        const last = posts.at(-1)!;
        return Response.json({
          turns: [{ id: last.turnId, seq: 1, prompt: last.text, reply: "calculation confirmed" }],
        });
      },
    });
    const nodes = () => all(view.container);
    const button = (label: string) =>
      nodes().find(
        (n) =>
          n.tagName === "BUTTON" && (props(n)?.["aria-label"] === label || text(n).includes(label)),
      );
    const input = () => nodes().find((n) => n.tagName === "TEXTAREA");
    const click = async (label: string) =>
      act(async () => {
        props(button(label)).onClick({ preventDefault() {} });
        await flushMicrotasks();
      });
    const type = async (value: string) =>
      act(async () => {
        const el = { value, selectionStart: value.length, selectionEnd: value.length };
        props(input()).onChange({ target: el, currentTarget: el });
        await flushMicrotasks();
      });
    const pop = async (address: string, state: unknown) =>
      act(async () => {
        window.history.replaceState(state, "", address);
        window.dispatchEvent({ type: "popstate" } as Event);
        await flushMicrotasks();
      });
    await waitForRender("ready", () => !!button("沙箱计算"));
    if (source === "deleted")
      await waitForRender("stored chat", () => text(view.container).includes("existing answer"));
    await type("pending one");
    await click("沙箱计算");
    const original = window.history.state;
    if (source !== "deleted") expect(original?.websiteDraft).toBeTruthy();
    await click("发送");
    await waitForRender("first reply lost", () => posts.length === 1 && !!button("发送"));
    expect(posts[0]?.calculation).toBe(true);
    await click("existing chat");
    await waitForRender("existing chat", () => text(view.container).includes(savedTurn.reply));
    const address = window.location.href,
      entry = window.history.state;
    if (source === "history") {
      await click("新对话");
      await type("newer draft");
      expect(window.history.state?.websiteDraft).not.toBe(original.websiteDraft);
      await pop(address, entry);
      await waitForRender("existing chat again", () =>
        text(view.container).includes(savedTurn.reply),
      );
      await pop(base, original);
    } else await click("pending one");
    await waitForRender(
      "pending detail",
      () => !!button("沙箱计算") && !props(button("沙箱计算")).disabled,
    );
    expect(reads).toBe(1);
    if (source === "deleted") {
      expect(text(view.container)).toContain("这段对话已删除或不存在");
      await click("发送");
      expect(posts).toHaveLength(1);
      return;
    }
    if (source === "history") {
      expect(props(input()).value).toBe("pending one");
      await click("发送");
      expect(posts).toHaveLength(2);
      expect(posts[1]).toEqual(posts[0]);
    } else expect(posts).toHaveLength(1);
    await waitForRender("confirmed", () => text(view.container).includes("calculation confirmed"));
    expect(props(input()).value).toBe("");
    expect(new URL(window.location.href).searchParams.get("chat")).toBe(first?.split("/").at(-1));
    if (source === "history") {
      await click("newer draft");
      expect(props(input()).value).toBe("newer draft");
    }
  },
);

test.each([
  [true, true, false],
  [true, false, false],
  [false, true, false],
  [false, false, false],
  [true, false, true],
  [false, false, true],
])(
  "cloud task history reconciles the same pending turn on return (delivered=%s, first=%s, lostReply=%s)",
  async (delivered, first, lostReply) => {
    const url = "https://codeshell.site/app";
    let id = first ? "" : "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const route = "?target=tasks" + (id ? "&task=" + id : "");
    const posts: { turnId: string; text: string }[] = [];
    let detailReads = 0;
    let signal: AbortSignal | undefined;
    let turns: { id: string; prompt: string; reply: string; seq: number }[] = [];
    const view = await mount(url + route, "cloud", {
      role: "member",
      chat: (path, init) => {
        if (["/api/v1/account/web/chat", "/api/v1/account/web/chat/tasks"].includes(path))
          return Response.json({
            tasksAvailable: true,
            dialogs:
              path.endsWith("/tasks") && (!first || turns.length)
                ? [{ id, title: "t", updatedAt: 1 }]
                : [],
            model: "fixture-model",
            provider: "openai",
          });
        if (path.endsWith("dddddddddddd")) return Response.json({ turns: [] });
        if (!id && init?.method === "POST" && path.includes("/tasks/"))
          id = path.split("/").at(-1)!;
        if (id && path.endsWith("/tasks/" + id)) {
          if (init?.method === "POST") {
            const b = JSON.parse(String(init.body));
            posts.push(b);
            signal = init.signal ?? undefined;
            if (delivered) turns = [{ id: b.turnId, prompt: b.text, reply: "done", seq: 1 }];
            if (lostReply) throw new TypeError("connection lost");
            return new Promise<Response>(() => {});
          }
          detailReads++;
          if (first && !turns.length) return Response.json({}, { status: 404 });
          return Response.json({ turns });
        }
      },
    });
    const textarea = () => all(view.container).find((n) => n.tagName === "TEXTAREA");
    // A live request only ends on opening another task. A lost response also
    // needs reconciliation on return from chat, with the same task still mounted.
    const elsewhere = lostReply ? "" : "?target=tasks&task=dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const pop = async (suffix: string, state: unknown = null) => {
      await act(async () => {
        window.history.replaceState(state, "", url + suffix);
        window.dispatchEvent({ type: "popstate" } as Event);
        await flushMicrotasks();
      });
      await waitForRender("composer", () => !!textarea());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
    };
    await waitForRender("ready", () => text(view.container).includes("fixture-model"));
    const input = { value: "run once", selectionStart: 8, selectionEnd: 8 };
    await act(async () => {
      props(textarea()).onChange({ target: input, currentTarget: input });
      await flushMicrotasks();
    });
    const send = async () => {
      await act(async () => {
        props(
          all(view.container).find(
            (n) => n.tagName === "BUTTON" && props(n)?.["aria-label"] === "发送",
          ),
        ).onClick({ preventDefault() {} });
        await flushMicrotasks();
      });
    };
    await send();
    expect(posts).toHaveLength(1);
    const entry = window.history.state;
    const priorReads = detailReads;
    if (!lostReply) {
      await pop("");
      await pop(route, entry);
      expect(signal?.aborted).toBe(false);
      expect(detailReads).toBe(priorReads);
    }
    await pop(elsewhere);
    await pop(route, entry);
    expect(detailReads).toBe(priorReads + 1);
    expect(props(textarea()).value).toBe(delivered ? "" : input.value);
    if (delivered) {
      expect(text(view.container)).toContain("done");
      // A first POST can finish while the task has no id in browser history.
      // Back and forward again must reopen that task with its next draft.
      const next = { value: "follow up", selectionStart: 9, selectionEnd: 9 };
      await act(async () => {
        props(textarea()).onChange({ target: next, currentTarget: next });
        await flushMicrotasks();
      });
      const saved = new URL(window.location.href);
      await pop(elsewhere);
      await pop(saved.search);
      expect(props(textarea()).value).toBe(next.value);
      expect(saved.searchParams.get("task")).toBe(id);
      expect(posts).toHaveLength(1);
    } else {
      await send();
      expect(posts).toHaveLength(2);
      expect(posts[1]).toEqual(posts[0]);
    }
  },
);

test("a turn refused because the dialog changed elsewhere is sent afresh after reopening", () =>
  retryChangedTask("?target=tasks&task=dddddddd-dddd-4ddd-8ddd-dddddddddddd"));

test("a refused task reads the new history when returning from the resident chat", () =>
  retryChangedTask(""));

async function retryChangedTask(elsewhere: string) {
  const url = "https://codeshell.site/app";
  const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const route = "?target=tasks&task=" + id;
  const posts: { turnId: string; after: number; text: string }[] = [];
  let turns: { id: string; prompt: string; reply: string; seq: number }[] = [];
  const view = await mount(url + route, "cloud", {
    role: "member",
    chat: (path, init) => {
      if (["/api/v1/account/web/chat", "/api/v1/account/web/chat/tasks"].includes(path))
        return Response.json({
          tasksAvailable: true,
          dialogs: path.endsWith("/tasks") ? [{ id, title: "t", updatedAt: 1 }] : [],
          model: "fixture-model",
          provider: "openai",
        });
      if (path.endsWith("dddddddddddd")) return Response.json({ turns: [] });
      if (!path.endsWith("/tasks/" + id)) return;
      if (init?.method !== "POST") return Response.json({ turns });
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (body.after !== turns.length)
        return Response.json({ error: "chat_changed" }, { status: 409 });
      turns = [
        ...turns,
        { id: body.turnId, prompt: body.text, reply: "done", seq: turns.length + 1 },
      ];
      return Response.json({ turns });
    },
  });
  const textarea = () => all(view.container).find((n) => n.tagName === "TEXTAREA");
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  const pop = async (suffix: string) => {
    await act(async () => {
      window.location.href = url + suffix;
      window.dispatchEvent({ type: "popstate" } as Event);
      await flushMicrotasks();
    });
    await waitForRender("composer", () => !!textarea());
    await settle();
  };
  const send = async () => {
    await act(async () => {
      props(
        all(view.container).find(
          (n) => n.tagName === "BUTTON" && props(n)?.["aria-label"] === "发送",
        ),
      ).onClick({ preventDefault() {} });
      await flushMicrotasks();
    });
    await settle();
  };
  await waitForRender("ready", () => text(view.container).includes("fixture-model"));
  const input = { value: "run once", selectionStart: 8, selectionEnd: 8 };
  await act(async () => {
    props(textarea()).onChange({ target: input, currentTarget: input });
    await flushMicrotasks();
  });
  // Another tab got there first.
  turns = [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", prompt: "other", reply: "ok", seq: 1 }];
  await send();
  expect(posts).toHaveLength(1);
  await pop(elsewhere);
  await pop(route);
  expect(props(textarea()).value).toBe("run once");
  await send();
  expect(posts.map((post) => post.after)).toEqual([0, 1]);
  expect(posts[1]!.turnId).not.toBe(posts[0]!.turnId);
  expect(turns.filter((turn) => turn.prompt === "run once")).toHaveLength(1);
  expect(props(textarea()).value).toBe("");
}

test("an unconfirmed calculation is retried as the same calculation after reopening", async () => {
  const url = "https://codeshell.site/app";
  const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const posts: { turnId: string; calculation?: boolean }[] = [];
  const view = await mount(url + "?target=chat&chat=" + id, "cloud", {
    role: "member",
    chat: (path, init) => {
      if (path === "/api/v1/account/web/chat")
        return Response.json({
          inlineCalculation: true,
          dialogs: [{ id, title: "t", updatedAt: 1 }],
          model: "fixture-model",
          provider: "openai",
        });
      if (!path.includes("/chat/dialogs/")) return;
      if (init?.method !== "POST") return Response.json({ turns: [] });
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ error: "unavailable" }, { status: 503 });
    },
  });
  const textarea = () => all(view.container).find((n) => n.tagName === "TEXTAREA");
  const button = (label: string) =>
    all(view.container).find((n) => n.tagName === "BUTTON" && props(n)?.["aria-label"] === label);
  const calculate = () =>
    all(view.container).find((n) => props(n)?.className === "cloud-calculate");
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  const send = async () => {
    await act(async () => {
      props(button("发送")).onClick({ preventDefault() {} });
      await flushMicrotasks();
    });
    await settle();
  };
  const pop = async (dialog: string) => {
    await act(async () => {
      window.location.href = url + "?target=chat&chat=" + dialog;
      window.dispatchEvent({ type: "popstate" } as Event);
      await flushMicrotasks();
    });
    await settle();
  };
  await waitForRender("calculate", () => !!calculate());
  await settle();
  const input = { value: "run once", selectionStart: 8, selectionEnd: 8 };
  await act(async () => {
    props(calculate()).onClick();
    props(textarea()).onChange({ target: input, currentTarget: input });
    await flushMicrotasks();
  });
  await send();
  await pop("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  expect(props(calculate())["aria-pressed"]).toBe(false);
  await pop(id);
  expect(props(calculate())["aria-pressed"]).toBe(true);
  await send();
  expect(posts.map((post) => post.calculation)).toEqual([true, true]);
  expect(posts[1]!.turnId).toBe(posts[0]!.turnId);
});

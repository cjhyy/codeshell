import { performance } from "node:perf_hooks";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

/** Check the installed browser's own accessibility path against a signed-in loopback fixture. */
export async function verifyRealBrowserFixtures({
  home,
  invoke,
  run,
  pids,
  waitFor,
  assert,
  evidence,
}) {
  const account = randomUUID();
  const title = "CodeShell " + account;
  const value = "fixture draft " + account;
  let submitted;
  let servedForm = 0;
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/" + account) {
      res.writeHead(302, {
        location: "/form",
        "Set-Cookie": "trial=" + account + "; Path=/; HttpOnly; SameSite=Strict",
      });
      return res.end();
    }
    if (req.headers.cookie !== "trial=" + account) {
      res.writeHead(403);
      return res.end();
    }
    if (req.method === "POST" && req.url === "/save") {
      let data = "";
      req.on("data", (chunk) => {
        if (data.length < 1000) data += chunk;
      });
      req.on("end", () => {
        submitted = new URLSearchParams(data).get("draft");
        res.end("Saved");
      });
      return;
    }
    if (req.url === "/form") servedForm++;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      "<title>" +
        title +
        '</title><h1>Test account</h1><form method="post" action="/save"><label>Fixture draft<input name="draft" aria-label="Fixture draft"></label><button>Save fixture</button></form>',
    );
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = "http://127.0.0.1:" + server.address().port + "/" + account;
  try {
    for (const [name, path] of [
      ["Google Chrome", "/Applications/Google Chrome.app"],
      ["Safari", "/Applications/Safari.app"],
    ]) {
      const before = await pids("-x", name);
      if (name === "Safari" && before.length)
        throw new Error(
          "Safari is in use. A fresh Safari fixture window is required for this run.",
        );
      const profile = join(home, "fixture-chromium-" + randomUUID());
      const flags =
        name === "Safari"
          ? [url]
          : [
              "--args",
              "--user-data-dir=" + profile,
              "--no-first-run",
              "--no-default-browser-check",
              "--disable-sync",
              url,
            ];
      const previousForms = servedForm;
      await run("/usr/bin/open", ["-g", "-n", "-a", path, ...flags]);
      let pid;
      try {
        pid = await waitFor(
          async () => {
            for (const id of await pids("-x", name)) {
              if (before.includes(id)) continue;
              const cmd = await run("/bin/ps", ["-p", String(id), "-o", "command="]);
              if (name === "Safari" || cmd.includes("--user-data-dir=" + profile)) return id;
            }
          },
          "the owned " + name + " fixture instance",
        );
        submitted = undefined;
        await waitFor(() => servedForm > previousForms, name + " to load the signed-in fixture");
        const list = await invoke(
          [{ name: "list_windows", arguments: { pid } }],
          name + " windows",
        );
        const windows = (list[0]?.result?.structuredContent?.windows ?? []).filter(
          (w) => w.pid === pid && w.layer === 0,
        );
        // Without Screen Recording macOS can omit window titles. Use only the
        // sole window of our newly launched PID, then identify the form by AX.
        const target =
          windows.find((w) => w.title?.includes(title)) ??
          (windows.length === 1 ? windows[0] : undefined);
        assert(
          target,
          "Could not uniquely locate the owned " +
            name +
            " window (" +
            windows.length +
            " candidates)",
        );
        const read = {
          name: "get_window_state",
          arguments: {
            pid,
            window_id: target.window_id,
            include_screenshot: false,
            tree_format: "elements",
          },
        };
        const start = performance.now();
        const result = await invoke(
          [
            read,
            {
              name: "set_value",
              arguments: { pid, window_id: target.window_id, value },
              tokenFrom: { call: 0, role: "AXTextField", label: "Fixture draft" },
            },
            read,
            {
              name: "click",
              arguments: { pid, window_id: target.window_id },
              tokenFrom: { call: 2, role: "AXButton", label: "Save fixture" },
            },
          ],
          name + " form",
        );
        // Only this test's submitted body can confirm the actual field, click and account.
        await evidence("own-browser-" + name.split(" ")[0] + ".json", {
          app: name,
          window: target.window_id,
          tools: result.map((c) => ({
            name: c.name,
            failed: c.result?.isError ?? false,
            unresolved: c.unresolved,
          })),
          landed: submitted === value,
          elapsedMs: Math.round(performance.now() - start),
        });
        assert(
          result.every((c) => c.result && !c.result.isError) && submitted === value,
          name + " did not submit the fixture through background accessibility input",
        );
        console.log("acceptance: " + name + " submitted its signed-in fixture via its own window");
      } finally {
        if (pid && !before.includes(pid)) {
          const cmd = await run("/bin/ps", ["-p", String(pid), "-o", "command="]).catch(() => "");
          if (
            name === "Safari"
              ? cmd.trim().endsWith("/Safari")
              : cmd.includes("--user-data-dir=" + profile)
          )
            process.kill(pid, "SIGTERM");
        }
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

import { performance } from "node:perf_hooks";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Check the installed browser's own accessibility path against a signed-in loopback fixture. */
export async function verifyRealBrowserFixtures({
  home,
  invoke,
  saveInBuiltIn,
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
  let servedSecond = false;
  let receivedUpload = false;
  let uploadFailure;
  const downloadName = "receipt-" + account + ".txt";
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
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<title>Saved ${title}</title><a href="/second" target="_blank">View second fixture</a> <a href="/download" download>Download fixture receipt</a>
            <button onclick="document.querySelector('input[type=file]').click()">Attach fixture</button>
            <input type="file" hidden onchange="const file=this.files[0]; if(file?.name==='${downloadName}') fetch('/upload',{method:'POST',body:file})">`,
        );
      });
      return;
    }
    if (req.method === "POST" && req.url === "/upload") {
      let content = "";
      req.on("data", (chunk) => {
        if (content.length < 1000) content += chunk;
      });
      req.on("end", () => {
        receivedUpload = content === value;
        res.writeHead(receivedUpload ? 204 : 400);
        res.end();
      });
      return;
    }
    if (req.url === "/download") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Disposition": `attachment; filename="${downloadName}"`,
      });
      return res.end(value);
    }
    if (req.url === "/second") {
      servedSecond = true;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(`<title>Second ${title}</title><h1>Second fixture record</h1>`);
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
      const downloads = join(profile, "fixture-downloads");
      if (name === "Google Chrome") {
        await mkdir(downloads, { recursive: true });
        await mkdir(join(profile, "Default"));
        await writeFile(
          join(profile, "Default", "Preferences"),
          JSON.stringify({
            download: { default_directory: downloads, prompt_for_download: false },
            selectfile: { last_directory: downloads },
          }),
        );
      }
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
        if (name === "Google Chrome") {
          const click = (label) => ({
            name: "click",
            arguments: { pid, window_id: target.window_id },
            tokenFrom: { call: 0, role: "AXLink", label },
          });
          const downloaded = await invoke(
            [read, click("Download fixture receipt")],
            "download the owned receipt",
          );
          assert(
            downloaded[1]?.result && !downloaded[1].result.isError,
            "The owned download link was not activated",
          );
          const destination = join(downloads, downloadName);
          await waitFor(
            async () => (await readFile(destination, "utf8").catch(() => "")) === value,
            "the completed file at the Chrome profile's download location",
          );
          const opened = await invoke(
            [read, click("View second fixture")],
            "open the second owned tab",
          );
          assert(
            opened[1]?.result && !opened[1].result.isError,
            "The second owned tab was not opened",
          );
          await waitFor(() => servedSecond, "the second tab to load the signed-in page");
          const state = (await invoke([read], "inspect the two fixture tabs"))[0]?.result
            ?.structuredContent;
          const tabs = (state?.elements ?? []).filter(
            (e) => typeof e.label === "string" && e.label.includes(title),
          );
          const original = tabs.find(
            (e) =>
              e.label.includes("Saved ") &&
              e.element_token &&
              ["AXRadioButton", "AXTab", "AXButton"].includes(e.role),
          );
          assert(
            original,
            "Could not identify the first fixture tab by title: " +
              JSON.stringify(tabs.map((e) => [e.role, e.label])),
          );
          const restored = await invoke(
            [
              {
                name: "click",
                arguments: {
                  pid,
                  window_id: target.window_id,
                  element_token: original.element_token,
                },
              },
              read,
            ],
            "return to the original fixture tab",
          );
          assert(
            restored[1]?.result?.structuredContent?.elements?.some(
              (e) => e.role === "AXLink" && e.label === "Download fixture receipt",
            ),
            "Original tab content did not return",
          );
          await evidence("own-browser-download-and-tabs.json", {
            name,
            file: downloadName,
            contentsVerified: true,
            secondRequested: servedSecond,
            originalRestored: true,
          });
          try {
            const listChrome = { name: "list_windows", arguments: { pid } };
            const beforeChooser = (
              await invoke([listChrome], "identify the browser window before upload")
            )[0]?.result?.structuredContent?.windows;
            assert(
              Array.isArray(beforeChooser),
              "No Chrome window inventory before the chooser opened",
            );
            const choose = await invoke(
              [
                read,
                {
                  name: "click",
                  arguments: { pid, window_id: target.window_id },
                  tokenFrom: { call: 0, role: "AXButton", label: "Attach fixture" },
                },
              ],
              "open the signed-in fixture's file chooser",
            );
            assert(
              choose[1]?.result && !choose[1].result.isError,
              "The file chooser action failed: " +
                JSON.stringify({
                  unresolved: choose[1]?.unresolved,
                  error: choose[1]?.result?.content?.[0]?.text?.slice(0, 300),
                }),
            );
            const pickerList = await invoke(
              [{ name: "list_windows", arguments: { pid } }],
              "identify the owned Chrome chooser window",
            );
            const pickerWindows = (pickerList[0]?.result?.structuredContent?.windows ?? []).filter(
              (w) => w.pid === pid && w.layer === 0,
            );
            const newWindows = pickerWindows.filter(
              (w) => !beforeChooser.some((before) => before.window_id === w.window_id),
            );
            const candidates = [];
            const observations = [];
            for (const item of newWindows) {
              const id = item.window_id;
              const probe = { ...read, arguments: { ...read.arguments, window_id: id } };
              const state = (await invoke([probe], "identify a newly opened Chrome window"))[0]
                ?.result?.structuredContent;
              const elements = state?.elements ?? [];
              const hasName = elements.some(
                (e) => e.label === downloadName || e.value === downloadName,
              );
              const hasOpen = elements.some(
                (e) => e.role === "AXButton" && /^(Open|打开|開啟)$/.test(e.label),
              );
              observations.push({
                id,
                bounds: item.bounds,
                readWindow: state?.window_id,
                rootRole: elements[0]?.role,
                rootSubrole: elements[0]?.subrole,
                hasName,
                hasOpen,
              });
              if (
                state?.window_id === id &&
                ["AXSheet", "AXWindow"].includes(elements[0]?.role) &&
                hasName &&
                hasOpen
              )
                candidates.push({ id, probe });
            }
            await evidence("own-browser-picker-windows.json", {
              original: target.window_id,
              observations,
            });
            assert(
              candidates.length === 1,
              "Could not identify one newly opened Chrome window containing both the fixture file and Open",
            );
            const [{ id: pickerId, probe: readPicker }] = candidates;
            // macOS column view exposes the filename as editable text. List
            // view exposes the containing row as a selectable accessibility item.
            const listed = await invoke(
              [
                readPicker,
                {
                  name: "press_key",
                  arguments: {
                    pid,
                    window_id: pickerId,
                    key: "2",
                    modifiers: ["cmd"],
                    delivery_mode: "foreground",
                  },
                },
                readPicker,
              ],
              "show the native chooser in list view",
            );
            const nodes = listed[2]?.result?.structuredContent?.elements ?? [];
            const index = nodes.findIndex(
              (e) => e.label === downloadName || e.value === downloadName,
            );
            const named = nodes[index];
            let row = named?.role === "AXRow" ? named : undefined;
            let depth = named?.depth;
            for (let i = index - 1; i >= 0 && !row; i--) {
              if (nodes[i].depth >= depth) continue;
              depth = nodes[i].depth;
              if (nodes[i].role === "AXRow") row = nodes[i];
            }
            await evidence("own-browser-picker-list.json", {
              root: nodes[0]?.role,
              filenameRole: named?.role,
              rowRole: row?.role,
              roles: [...new Set(nodes.map((e) => e.role))],
              key: listed[1]?.result?.content?.[0]?.text?.slice(0, 260),
            });
            assert(
              row?.element_token,
              "The native chooser has no selectable file row in list view",
            );
            const selection = await invoke(
              [
                {
                  name: "click",
                  arguments: { pid, window_id: pickerId, element_token: row.element_token },
                },
                readPicker,
              ],
              "select the unique fixture row",
            );
            assert(
              selection[0]?.result && !selection[0].result.isError,
              "Could not select the native fixture row: " +
                selection[0]?.result?.content?.[0]?.text?.slice(0, 300),
            );
            const open = selection[1]?.result?.structuredContent?.elements?.find(
              (e) => e.role === "AXButton" && /^(Open|打开|開啟)$/.test(e.label),
            );
            assert(
              open?.enabled !== false && open?.element_token,
              "Open was not enabled after selecting the file row",
            );
            const confirmed = await invoke(
              [
                readPicker,
                {
                  name: "click",
                  arguments: { pid, window_id: pickerId },
                  tokenFrom: { call: 0, role: "AXButton", label: open.label },
                },
              ],
              "attach the verified file",
            );
            assert(
              confirmed[1]?.result && !confirmed[1].result.isError,
              "The chooser did not accept the selected fixture",
            );
            await waitFor(() => receivedUpload, "the signed-in page to receive the verified file");
            await evidence("own-browser-upload.json", {
              name,
              file: downloadName,
              receivedUpload,
              selectedBy: "driver",
            });
          } catch (error) {
            uploadFailure = error;
            await evidence("own-browser-upload.json", {
              name,
              receivedUpload,
              error: error.message,
            });
          }
        }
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
    submitted = undefined;
    const benchmark = await saveInBuiltIn(url, value);
    await waitFor(
      () => submitted === value,
      "the built-in browser to submit the same fixture value",
    );
    await evidence("built-in-browser-form.json", { ...benchmark, landed: true });
    if (uploadFailure) throw uploadFailure;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

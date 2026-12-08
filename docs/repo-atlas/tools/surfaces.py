"""Join the Desktop registries, renderer branches and exact module imports."""

import gzip
import json
import re
from pathlib import PurePosixPath

BASE = "packages/desktop/src/renderer/"
LEGACY = {
    "chat": "ChatView",
    "pet": "PetPage",
    "pet_settings": "PetSettingsPage",
    "pet_memory": "PetMemoryCenterPage",
    "settings_page": "SettingsPage",
    "project_config": "SettingsPage",
    "approvals": "ApprovalsView",
    "automation": "AutomationView",
    "digital_humans": "DigitalHumansView",
    "credentials": "CredentialsPage",
}


def desktop_surfaces(root, ids, index):
    text_cache = {}
    modules = {}

    def lines(file):
        if file not in text_cache:
            text_cache[file] = (root / (BASE + file)).read_text().splitlines()
        return text_cache[file]

    def anchor(file, ln):
        return [ids[BASE + file], ln]

    def entries(file):
        src = lines(file)
        start = next(
            i
            for i, line_text in enumerate(src)
            if line_text.startswith("const BUILTIN_") and "ENTRIES:" in line_text
        )
        stop = next(i for i in range(start + 1, len(src)) if src[i] == "];")
        keys = [
            (i, m[1]) for i in range(start, stop) if (m := re.match(r'^\s*key: "([^"]+)",', src[i]))
        ]
        for j, (line, key) in enumerate(keys):
            end = keys[j + 1][0] if j + 1 < len(keys) else stop
            yield key, line + 1, src[line:end]

    def component(file, name):
        if file not in modules:
            i = ids[BASE + file]
            d = json.loads(gzip.decompress((index / f"{i}.gz").read_bytes()))
            modules[file] = [m for m in d["modules"] if m[3] >= 0]
        for ln, kind, s, target in modules[file]:
            if PurePosixPath(s).stem != name:
                continue
            if kind == "import type":
                continue
            return (
                anchor(file, ln),
                target,
                "按需 import()"
                if re.search(r"\bimport\s*\(", lines(file)[ln - 1])
                else "静态 import",
            )
        raise ValueError("Missing component loader: " + file + " " + name)

    routes = {}
    app = "App.tsx"
    page = "pages/PageRegistry.ts"
    panels = "panels/PanelRegistry.ts"
    modes = "view.ts"
    start = next(
        i
        for i, line_text in enumerate(lines(modes))
        if line_text.startswith("export const BUILTIN_VIEW_MODES")
    )
    stop = next(
        i for i in range(start, len(lines(modes))) if lines(modes)[i].startswith("] as const")
    )
    for ln in range(start + 1, stop):
        m = re.match(r'\s*"([^"]+)"', lines(modes)[ln])
        if m:
            routes[m[1]] = dict(key=m[1], kind="全屏页面", mode=anchor(modes, ln + 1))
    for key, ln, block in entries(page):
        item = routes.setdefault(key, dict(key=key, kind="全屏页面"))
        item["register"] = anchor(page, ln)
        item["nav"] = any(line_text.strip().startswith("nav:") for line_text in block)
        for j, row in enumerate(block):
            m = re.search(r"createElement\((\w+)", row)
            if m:
                name = m[1]
                item["render"] = anchor(page, ln + j)
                imp, target, style = component(page, name)
                item.update(component=name, load=imp, target=target, style=style)
                break
    for key, item in routes.items():
        if "target" in item:
            continue
        name = LEGACY[key]
        matches = [
            j
            for j, line_text in enumerate(lines(app), 1)
            if re.search(r"<" + name + r"(?:\s|>|$)", line_text)
        ]
        render = matches[-1] if key == "project_config" else matches[0]
        imp, target, style = component(app, name)
        item.update(
            render=anchor(app, render), component=name, load=imp, target=target, style=style
        )
    result = list(routes.values())
    for key, ln, block in entries(panels):
        found = []
        for j, row in enumerate(block):
            found.extend(
                (m[1], ln + j)
                for m in re.finditer(r"createElement\((\w+)", row)
                if m[1] != "Suspense"
            )
        if not found:
            raise ValueError("Missing panel renderer: " + key)
        name, render = found[0]
        imp, target, style = component(panels, name)
        enabled = next(
            line_text.strip()[len("enabled: ") :].rstrip(",")
            for line_text in block
            if line_text.strip().startswith("enabled: ")
        )
        result.append(
            dict(
                key=key,
                kind="内置侧栏面板",
                register=anchor(panels, ln),
                render=anchor(panels, render),
                component=name,
                load=imp,
                target=target,
                style=style,
                enabled=enabled,
                internal=any("internalOnly: true" in line_text for line_text in block),
            )
        )

    def items_for_settings(file, keys_file, kind, pattern):
        src = lines(file)
        record = json.loads(gzip.decompress((index / f"{ids[BASE + file]}.gz").read_bytes()))
        branches = [
            (i, m[1]) for i, line_text in enumerate(src, 1) if (m := re.search(pattern, line_text))
        ]
        for j, (ln, key) in enumerate(branches):
            end = (
                branches[j + 1][0]
                if j + 1 < len(branches)
                else next((k for k in range(ln, len(src)) if "</main>" in src[k]), len(src)) + 1
            )
            components = []
            seen = set()
            for n, col, ref, name, dest, dl, dc in record["refs"]:
                symbol = record["names"][name]
                if (
                    ref == "组件"
                    and ln <= n < end
                    and symbol[:1].isupper()
                    and dest >= 0
                    and symbol not in seen
                ):
                    seen.add(symbol)
                    components.append([symbol, anchor(file, n), dest, dl])
            if not components:
                raise ValueError("No component for " + kind + key)
            decl_line = next(
                (
                    n
                    for n, t in enumerate(lines(keys_file), 1)
                    if re.search(r'(?:id: |^\s*)"' + re.escape(key) + r'"', t)
                ),
                None,
            )
            component_name, render, target, dl = components[0]
            item = dict(
                key=key,
                kind=kind,
                component=component_name,
                render=anchor(file, ln),
                load=render,
                target=target,
                style="随父页面装配",
                components=components,
            )
            if decl_line:
                item["register"] = anchor(keys_file, decl_line)
            result.append(item)

    items_for_settings(
        "settings/SettingsPage.tsx",
        "settings/SettingsPage.tsx",
        "工作台设置",
        r'\{active === "([^"]+)" &&',
    )
    items_for_settings(
        "pet/PetSettingsPage.tsx",
        "pet/settings/mimiSettingsSections.ts",
        "Mimi 设置",
        r'\{section === "([^"]+)" &&',
    )
    return result

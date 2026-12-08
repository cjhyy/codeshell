"""Create a vector sheet with a labelled node for every tracked file."""

import argparse
import gzip
import json
import math
import unicodedata
from collections import defaultdict
from html import escape
from pathlib import Path
from urllib.parse import quote

from prepare import PINS

LANE_W = 440
LINE = 19
PALETTE = ["#216259", "#295978", "#6b4e81", "#755227", "#366449", "#81513f"]


def wrap(text, limit):
    parts = []
    line = ""
    used = 0
    for char in text:
        w = 2 if unicodedata.east_asian_width(char) in {"F", "W"} else 1
        if used + w > limit:
            parts.append(line)
            line = ""
            used = 0
        line += char
        used += w
    return parts + [line]


def group(r, p):
    bits = p.split("/")
    if r:
        return "独立服务 · " + (bits[1] if p.startswith("apps/") else "工程、部署与验证")
    if p.startswith("packages/desktop/"):
        if p.startswith("packages/desktop/src/"):
            return "Desktop · " + bits[3]
        return "Desktop · 构建与资源"
    if p.startswith("packages/"):
        return "Package · " + bits[1]
    if p.startswith("apps/"):
        return "App · " + bits[1]
    if p.startswith("docs/"):
        return "仓库文档与历史记录"
    if p.startswith("tests/"):
        return "仓库集成测试"
    return "工程、部署、示例与评测"


def tag(x, y, s, style="label"):
    return f'<text x="{x}" y="{y}" class="{style}">{escape(s)}</text>'


def generate(work, out):
    areas = {}
    for r, repo in enumerate(PINS):
        inv = json.loads(gzip.decompress((work / repo / "index/inventory.gz").read_bytes()))
        for i, (p, size, lines, kind) in enumerate(inv):
            area = areas.setdefault(group(r, p), defaultdict(list))
            parent, sep, name = p.rpartition("/")
            area[(repo, parent or ".")].append((r, i, name, p, lines, kind))
    seq = list(areas)
    priority = {
        "Desktop · main": 0,
        "Desktop · renderer": 1,
        "Desktop · host": 2,
        "Package · pet": 3,
        "Package · core": 4,
        "Package · server": 5,
    }
    seq.sort(
        key=lambda k: (
            priority.get(
                k,
                6
                if k.startswith("独立服务")
                else 7
                if k.startswith(("Package", "App", "Desktop"))
                else 8,
            ),
            k,
        )
    )
    sheets = []
    x = 24
    max_y = 0
    total = 0
    for order, key in enumerate(seq):
        dirs = areas[key]
        count = sum(map(len, dirs.values()))
        total += count
        lanes = max(1, math.ceil(count / 540))
        heights = [195] * lanes
        parts = []
        color = PALETTE[order % len(PALETTE)]
        for (repo, folder), files in sorted(dirs.items()):
            for offset in range(0, len(files), 38):
                subset = files[offset : offset + 38]
                col = min(range(lanes), key=lambda c: heights[c])
                left = x + col * LANE_W
                y = heights[col]
                card_start = y
                heading = wrap(folder, 46)
                if len(files) > 38:
                    heading += [f"{offset + 1}–{offset + len(subset)} / {len(files)}"]
                inner = []
                inner.append(tag(left + 10, y + 19, repo, "repo"))
                y += 22
                for phrase in heading:
                    inner.append(tag(left + 10, y + 15, phrase, "folder"))
                    y += 18
                y += 6
                for r, i, name, p, lines, kind in subset:
                    labels = wrap(name, 43)
                    h = LINE * len(labels) + 5
                    dest = f"index.html#file?r={r}&amp;i={i}&amp;t=graph"
                    web = (
                        "https://github.com/cjhyy/"
                        + repo
                        + "/blob/"
                        + PINS[repo]
                        + "/"
                        + quote(p, safe="/")
                        + ("#L1" if lines else "")
                    )
                    inner.append(
                        f'<g data-file="{r}-{i}"><title>{escape(p)}</title><a href="{dest}"><rect class="hit" x="{left + 3}" y="{y}" width="{LANE_W - 58}" height="{h}"/>'
                    )
                    inner.append(f'<circle cx="{left + 12}" cy="{y + 9}" r="2.5" fill="{color}"/>')
                    for j, phrase in enumerate(labels):
                        inner.append(tag(left + 21, y + 14 + j * LINE, phrase))
                    inner.append(
                        '</a><a href="'
                        + escape(web, quote=True)
                        + '" target="_blank">'
                        + tag(left + LANE_W - 63, y + 14, "源码", "source")
                        + "</a></g>"
                    )
                    y += h
                bg = f'<rect x="{left}" y="{card_start}" width="{LANE_W - 12}" height="{y - card_start + 8}" rx="6" fill="#fff" stroke="#bdccc3"/>'
                parts.append(bg + "".join(inner))
                heights[col] = y + 24
        title = f'<g aria-label="{escape(key, quote=True)}"><rect x="{x}" y="112" width="{LANE_W * lanes - 12}" height="62" rx="7" fill="{color}"/>'
        title += tag(x + 15, 140, key, "area") + tag(
            x + 15, 162, f"{count:,} 个文件 · {len(dirs):,} 个直接父目录", "areasub"
        )
        sheets.append(title + "".join(parts) + "</g>")
        x += lanes * LANE_W + 16
        max_y = max(max_y, max(heights))
    width, height = x + 10, max_y + 12
    head = f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="img" aria-labelledby="title desc">'
    head += '<title id="title">CodeShell 全仓文件架构总图</title><desc id="desc">每个文件都是可点击的节点，按应用、包和源码目录排列。</desc>'
    head += "<style>text{font-family:ui-monospace,Menlo,monospace;fill:#173c35}.head{font:700 32px system-ui,sans-serif}.legend{font:16px system-ui,sans-serif}.area{font:bold 19px system-ui,sans-serif;fill:white}.areasub{font:13px system-ui,sans-serif;fill:#eef5ef}.repo{font:11px ui-monospace,monospace;fill:#537169}.folder{font-weight:700;font-size:13px}.label{font-size:13px}.source{font-size:11px;fill:#256884}.hit{fill:transparent}a:hover .hit{fill:#e2f0e7}a:hover text{text-decoration:underline}</style>"
    head += f'<rect width="{width}" height="{height}" fill="#eff3ef"/>'
    head += tag(26, 47, "CodeShell 全仓文件架构总图", "head") + tag(
        26,
        79,
        f"{total:,} 个文件节点 · 放大阅读。点击文件名进入引用图，点击「源码」打开固定提交。",
        "legend",
    )
    (out / "repo-map.svg").write_text(head + "".join(sheets) + "</svg>\n")
    print("SVG", width, height, total)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("work", type=Path)
    ap.add_argument("out", type=Path)
    opts = ap.parse_args()
    generate(opts.work, opts.out)

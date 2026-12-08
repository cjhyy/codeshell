"""Attach this edition to a previously generated repo atlas, preserving its original graph."""
from base64 import b64encode
from pathlib import Path
from tempfile import NamedTemporaryFile
import argparse
import os
import re

parser = argparse.ArgumentParser()
parser.add_argument("atlas", type=Path, help="Directory containing flow.html and CodeShell-Flow.html")
directory = parser.parse_args().atlas
detail = Path(__file__).with_name("desktop-chat.html").read_bytes()
anchor = b'<button id="mimi">Mimi '
start = b"<!--desktop-chat-edition:start-->"
end = b"<!--desktop-chat-edition:end-->"
pattern = re.compile(re.escape(start) + b".*?" + re.escape(end), re.DOTALL)

def replace_atomic(path, content):
    if path.exists() and path.read_bytes() == content:
        return
    with NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        temporary.write(content)
        temp = Path(temporary.name)
    try:
        temp.chmod(path.stat().st_mode if path.exists() else 0o644)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)

pages = [directory / name for name in ("flow.html", "CodeShell-Flow.html")]
for page in pages:
    if anchor not in pattern.sub(b"", page.read_bytes(), count=1):
        raise ValueError(f"Expected atlas navigation missing in {page.name}")

replace_atomic(directory / "desktop-chat.html", detail)
for page in pages:
    html = pattern.sub(b"", page.read_bytes(), count=1)
    addition = '<a id="desktop-chat-edition" href="desktop-chat.html" target="_blank" rel="noopener" title="桌面 Chat · 源码 47f32ceca">桌面 Chat 详图</a>'.encode()
    if page.name == "CodeShell-Flow.html":
        # Synchronous Blob creation keeps ordinary click, keyboard and new-tab navigation portable.
        addition += (b'<script type="text/plain" id="desktop-chat-inline">' + b64encode(detail) +
          b'</script><script>(()=>{const a=document.getElementById("desktop-chat-edition");'
          b'function bind(){if(a.href.startsWith("blob:"))return;const raw=atob(document.getElementById("desktop-chat-inline").textContent);'
          b'const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));a.href=URL.createObjectURL(new Blob([bytes],{type:"text/html;charset=utf-8"}));}'
          b'for(const e of ["pointerenter","focus","pointerdown","contextmenu","click"])a.addEventListener(e,bind);})();</script>')
    replace_atomic(page, html.replace(anchor, start + addition + end + anchor, 1))
    print(page)

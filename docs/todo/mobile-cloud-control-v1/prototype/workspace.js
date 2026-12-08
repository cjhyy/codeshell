"use strict";

const app = document.querySelector("#app");
const sheet = document.querySelector("#sheet");
const roleSelect = document.querySelector("#role");
const frame = document.querySelector("#frame");
const esc = (v) =>
  String(v).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const art = {
  terminal:'<path d="m5.5 7 5 5-5 5m7 0h5"/>',
  panel:'<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
  edit:'<path d="M13.5 5H7a3 3 0 0 0-3 3v9a3 3 0 0 0 3 3h9a3 3 0 0 0 3-3v-6M10 14l1-4 7-7 3 3-7 7-4 1Z"/>',
  search:'<circle cx="10" cy="10" r="6.4"/><path d="m15 15 5 5"/>',
  down:'<path d="m8 10 4 4 4-4"/>',
  send:'<path d="M12 19V5m-6 6 6-6 6 6"/>',
  stop:'<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>',
  list:'<path d="m3 7 2 2 3-4m3 2h9M3 16l2 2 3-4m3 2h9"/>',
  chevron:'<path d="m9 6 6 6-6 6"/>',
  
  cloud: '<path d="M7 18a5 5 0 0 1-.5-10 7 7 0 0 1 13 2.1A4.2 4.2 0 0 1 18 18Z"/>',
  pc: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  chat: '<path d="M4 4h16v12H9l-5 4Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  admin:
    '<path d="m12 2 8 3v6c0 4.5-3.7 8-8 11-4.3-3-8-6.5-8-11V5Z"/><path d="m8.5 11.5 2.5 2.5 4.5-5"/>',
  switch: '<path d="M3 8h16l-3-3M21 16H5l3 3"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  history: '<path d="M3.5 11a8.5 8.5 0 1 1 2 6M3 5v6h6m3-3v5l3 2"/>',
  key: '<circle cx="8" cy="9" r="4"/><path d="m11 12 8 8 2-2-2-2 1-1"/>',
  home: '<path d="m3 11 9-8 9 8M5 10v11h14V10"/>',
  users:
    '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m0-15a3 3 0 0 1 0 6m3 3a5 5 0 0 1 3 5"/>',
  gear: '<path d="M3 6h18M3 12h18M3 18h18"/><path d="M7 3v6m10 0v6m-7 0v6" stroke-width="3"/>',
  file: '<path d="M6 2h8l4 4v16H6Zm7 1v5h5M9 12h6m-6 4h6"/>',
};
const icon = (name) => '<svg aria-hidden="true" viewBox="0 0 24 24">' + art[name] + "</svg>";
const mark = '<span class="logomark" aria-hidden="true">'+icon("terminal")+'</span>';
const logo = '<div class="brand">'+mark+'<span>CodeShell</span></div>';
const targets = {
  cloud: { name: "云端工作区", short: "云端", icon: "cloud" },
  pc: { name: "我的 MacBook", short: "MacBook", icon: "pc" },
};
const rooms = {
  cloud: [
    {
      title: "整理本周发布清单",
      time: "今天 09:42",
      question: "帮我整理本周发布前要确认的事项。",
      answer: "发布前还有两项需要确认，已整理到清单。",
      items: ["核对手机端登录与返回流程", "确认管理员后台的访问权限"],
    },
    {
      title: "梳理产品反馈",
      time: "昨天 16:08",
      question: "把反馈按影响范围归类。",
      answer: "反馈主要集中在手机导航、电脑连接和账号权限。",
    },
  ],
  pc: [
    {
      title: "检查本地构建",
      time: "今天 10:16",
      question: "帮我看一下本地项目的构建状态。",
      answer: "需要读取项目的构建日志才能继续。",
      approval: "pending",
    },
    {
      title: "整理项目目录",
      time: "昨天 14:30",
      question: "帮我整理本机项目的目录结构。",
      answer: "已经整理好目录说明，现有文件均保留在这台电脑。",
    },
  ],
};
const sections = [
  { path: "/admin/", name: "系统概览", icon: "home" },
  { path: "/admin/users", name: "账号管理", icon: "users" },
  { path: "/admin/invitations", name: "邀请码", icon: "key" },
  { path: "/admin/settings", name: "服务配置", icon: "gear" },
  { path: "/admin/audit", name: "操作记录", icon: "history" },
];
const demoUsers = [
  ["林舟", "workspace.admin", "管理员"],
  ["陈予", "chen.yu", "成员"],
  ["许安", "an.xu", "成员"],
];
// Untitled drafts are omitted from history until they contain a message.
rooms.cloud.push({title:"新会话",time:"刚刚"});
const selected = { cloud: rooms.cloud.length-1, pc: 0 };
let compactSidebar = false;
let target = "cloud",
  connected = false,
  role = "admin",
  policy = "仅邀请注册",
  draftPolicy = policy;
let audit = [],
  invites = [],
  search = "",
  phone = false,
  toastTimer;
try {
  role = sessionStorage.getItem("cs-review-role") === "member" ? "member" : "admin";
  phone = sessionStorage.getItem("cs-review-phone") === "yes";
  const saved = JSON.parse(sessionStorage.getItem("cs-review-settings") || "null");
  if (
    saved &&
    ["仅邀请注册", "暂停注册"].includes(saved.policy) &&
    Array.isArray(saved.audit) &&
    Array.isArray(saved.invites)
  ) {
    policy = saved.policy;
    draftPolicy = policy;
    audit = saved.audit;
    invites = saved.invites;
  }
} catch {}
function saveReviewSettings() {
  try {
    sessionStorage.setItem("cs-review-settings", JSON.stringify({ policy, audit, invites }));
  } catch {}
}
function setPreviewWidth() {
  frame.classList.toggle("phone", phone);
  const button = document.querySelector("#size-toggle");
  button.setAttribute("aria-pressed", String(phone));
  button.textContent = phone ? "桌面预览" : "手机预览";
}
roleSelect.value = role;
setPreviewWidth();
const localFile = location.protocol === "file:";
const href = (path) => (localFile ? "#" + path : path);
const link = (path, label, attrs = "") =>
  '<a href="' + href(path) + '" data-route="' + path + '" ' + attrs + ">" + label + "</a>";
function pathname() {
  let path = localFile ? location.hash.slice(1) : location.pathname;
  if (!path || path === "/index.html") return "/";
  if (path === "/admin" || path === "/admin/summary") return "/admin/";
  return path;
}
function route(path) {
  if (sheet.open) sheet.close();
  if (localFile) {
    if (location.hash.slice(1) !== path) location.hash = path;
    else render();
  } else {
    history.pushState(null, "", path);
    render();
  }
}
function notify(message) {
  const box = document.querySelector("#announcement");
  clearTimeout(toastTimer);
  box.textContent = message;
  toastTimer = setTimeout(() => {
    box.textContent = "";
  }, 1900);
}
function showSheet(title, body, kind="dialog") {
  sheet.dataset.kind=kind;
  document.querySelector(".review").open=false;
  sheet.innerHTML =
    '<div class="sheet-head"><h2 id="sheet-title">' +
    title +
    '</h2><button class="iconbtn" data-action="close" aria-label="关闭">' +
    icon("close") +
    "</button></div>" +
    body;
  if (!sheet.open) sheet.showModal();
}
function choice(action, ico, title, detail, id = "") {
  return (
    '<button class="choice" data-action="' +
    action +
    '" data-id="' +
    id +
    '">' +
    icon(ico) +
    "<span><strong>" +
    title +
    "</strong><small>" +
    detail +
    "</small></span></button>"
  );
}
function showTargets() {
  showSheet(
    "运行位置",
    choice(
      "target",
      "cloud",
      "云端工作区",
      target === "cloud" ? "当前运行位置" : "运行在云端",
      "cloud",
    ) +
      choice(
        "target",
        "pc",
        "我的 MacBook",
        connected ? "已验证 · 可继续会话" : "在线 · 连接时验证",
        "pc",
      ) +
      choice("offline", "pc", "工作室 Mac mini", "离线 · 查看连接说明"),
  );
}
function showVerify() {
  showSheet(
    "连接我的 MacBook",
    '<p>通过系统弹窗使用面容、指纹或设备 PIN 验证。演示只模拟验证结果。</p><div class="actions"><button class="solid" data-action="verified">' +
      icon("key") +
      '模拟验证通过</button><button class="soft" data-action="no-key">没有通行密钥</button><button class="soft" data-action="close">取消</button></div>',
  );
}
function chooseTarget(key) {
  target = key;
  sheet.close();
  render();
}
function hasMessages(room) { return Boolean(room.question || room.messages?.length); }

function actionButton(action, name, glyph, classes="", extra="") {
  return `<button type="button" data-action="${action}" class="${classes}" aria-label="${name}" title="${name}" ${extra}>${icon(glyph)}</button>`;
}

function roomButtons(query="") {
  const rows = rooms[target].map((room, index) => ({ room, index })).filter(({room}) =>
    hasMessages(room) && room.title.toLowerCase().includes(query.trim().toLowerCase()));
  rows.sort((a,b)=>(b.room.touched||0)-(a.room.touched||0));
  return rows.map(({room,index}) => `<button class="navitem history-item" data-action="room" data-id="${index}" ${selected[target]===index?'aria-current="page"':""}><span>${esc(room.title)}</span></button>`).join("") || '<p class="rail-empty">没有匹配的对话</p>';
}

function adminEntry() {
  return role==="admin" ? link("/admin/",icon("admin")+"<span>进入管理后台</span>",'class="navitem" title="进入管理后台"') : "";
}

function railBody(drawer=false) {
  const toggle=drawer ? actionButton("close","关闭侧栏","panel","iconbtn") : actionButton("sidebar",compactSidebar?"展开侧栏":"收起侧栏","panel","iconbtn");
  return `<div class="rail-header">${logo}${toggle}</div>
    <nav class="primary-nav" aria-label="对话导航"><button class="navitem" data-action="new" aria-label="新建会话" title="新对话">${icon("edit")}<span>新对话</span></button>
    <button class="navitem" data-action="search-chat" title="搜索对话" aria-label="搜索对话">${icon("search")}<span>搜索对话</span></button></nav>
    <div class="sessions"><p class="rail-label">最近对话</p>${roomButtons()}</div>
    <div class="rail-foot">${adminEntry()}<div class="profile"><span class="avatar">林</span><span>林舟<small>${role==="admin"?"管理员":"成员"}</small></span></div></div>`;
}

function rail() { return `<aside class="rail ${compactSidebar?"compact":""}">${railBody()}</aside>`; }

function historySheet() { showSheet("会话与导航",railBody(true),"drawer"); }

function searchSheet() {
  showSheet("搜索对话",`<label class="search-field">${icon("search")}<input id="chat-search" aria-label="搜索当前运行位置的对话" placeholder="搜索${targets[target].short}的对话" autocomplete="off"></label><div id="search-results">${roomButtons()}</div>`);
  document.getElementById("chat-search").focus();
}

function thread(room) {
  function reply(text,extra="") {
    return `<article class="reply" aria-label="CodeShell 回复"><div class="reply-body">${esc(text)}</div>${extra}</article>`;
  }
  let html=room.question?`<div class="bubble-user">${esc(room.question)}</div>`:"";
  let extra="";
  if(room.items) extra=`<ul class="result">${room.items.map(item=>`<li>${esc(item)}</li>`).join("")}</ul>`;
  if(room.approval) {
    const label={pending:"需要你的批准",allow:"已允许本次读取",deny:"已拒绝本次读取"}[room.approval];
    const actions=room.approval==="pending"?'<div class="actions"><button class="solid" data-action="allow">允许一次</button><button class="soft" data-action="deny">拒绝</button></div>':"";
    extra=`<section class="approval"><strong>${icon("admin")}${label}</strong><p>我的 MacBook · 读取 <code>build.log</code></p>${actions}</section>`;
  }
  if(room.answer) html+=reply(room.answer,extra);
  for(const msg of room.messages||[]) html+=msg.from==="you"?`<div class="bubble-user">${esc(msg.text)}</div>`:reply(msg.text);
  if(room.running)html+='<div class="typing" role="status">正在回复…</div>';
  return html;
}

function composer(room) {
  const dest=targets[target];
  const control=room.running ? actionButton("stop","停止","stop","send-btn") :
    `<button type="submit" class="send-btn" aria-label="发送" title="发送" ${room.draft?.trim()?"":"disabled"}>${icon("send")}</button>`;
  return `<form class="compose" id="composer"><div class="compose-box">
    <textarea id="draft" rows="1" aria-label="消息" placeholder="给 CodeShell 发消息…">${esc(room.draft||"")}</textarea>
    <div class="compose-tools"><button type="button" class="target-switch" data-action="targets" aria-label="切换位置" title="切换运行位置">${icon(dest.icon)}<span>${dest.name}</span>${icon("down")}</button>${control}</div>
    </div></form>`;
}

function suggestions() {
  return `<div class="suggestions">${target==="cloud"?`<button data-action="seed" data-id="0">${icon("list")}整理发布清单</button><button data-action="seed" data-id="1">${icon("chat")}梳理产品反馈</button><button data-action="computer">${icon("pc")}连接电脑</button>`:`<button data-action="seed" data-id="0">${icon("terminal")}检查本地构建</button><button data-action="seed" data-id="1">${icon("file")}整理项目目录</button>`}</div>`;
}

function workspace() {
  const room=rooms[target][selected[target]];
  const isNew=!hasMessages(room);
  const header=`<header class="bar">
    <div class="bar-left">${actionButton("history","会话与导航","menu","iconbtn mobile-only")}
      <span class="workspace-name">CodeShell</span>${isNew?"":`<span class="header-divider"></span><h1 class="room-title">${esc(room.title)}</h1>`}
    </div>${actionButton("new","新建会话","edit","iconbtn mobile-only mobile-new")}</header>`;
  const home=`<section class="welcome"><div class="welcome-inner"><h1>今天想做什么？</h1>${composer(room)}${suggestions()}</div></section>`;
  const conversation=isNew?"":`<div class="scroll"><div class="transcript"><div class="thread">${thread(room)}</div></div></div><footer class="chat-bottom">${composer(room)}</footer>`;
  return `${rail()}<main class="main">${header}${isNew?home:conversation}</main>`;
}
function nav(path, mobile = false) {
  return sections
    .map((s) =>
      link(
        s.path,
        (mobile ? "" : icon(s.icon)) + "<span>" + s.name + "</span>",
        'class="navitem" ' + (s.path === path ? 'aria-current="page"' : ""),
      ),
    )
    .join("");
}
function auditRow(entry) {
  return (
    '<div class="entry"><div><strong>' +
    esc(entry) +
    "</strong><small>林舟 · 本次评审</small></div></div>"
  );
}
function userRows() {
  const filtered = demoUsers.filter((u) =>
    u.join(" ").toLowerCase().includes(search.toLowerCase()),
  );
  return (
    filtered
      .map(
        ([name, handle, type]) =>
          '<div class="user-row"><div class="row"><span class="avatar">' +
          name[0] +
          "</span><div><strong>" +
          name +
          "</strong><small>" +
          handle +
          '</small></div></div><span class="tag">' +
          type +
          "</span></div>",
      )
      .join("") || '<p class="empty">没有匹配的账号。</p>'
  );
}
function adminBody(path) {
  if (path === "/admin/")
    return (
      '<div class="metrics">' +
      [
        ["账号总数", "3"],
        ["管理员", "1"],
        ["有效邀请码", String(invites.length)],
      ]
        .map(
          ([label, value]) =>
            '<article class="metric"><small>' +
            label +
            "</small><strong>" +
            value +
            "</strong></article>",
        )
        .join("") +
      '</div><section class="panel"><h2>管理入口</h2>' +
      sections
        .slice(1)
        .map((s, i) =>
          link(
            s.path,
            '<div class="row">' +
              icon(s.icon) +
              "<div><strong>" +
              s.name +
              "</strong><small>" +
              [
                "查找成员与管理员",
                "查看本次评审的邀请码",
                "查看或编辑注册策略",
                "查看本次评审的配置变更",
              ][i] +
              "</small></div></div><span>打开</span>",
            'class="entry"',
          ),
        )
        .join("") +
      "</section>"
    );
  if (path === "/admin/users")
    return (
      '<section class="panel"><label class="form-label" for="search">搜索账号</label><input class="field" id="search" placeholder="姓名或用户名" value="' +
      esc(search) +
      '"><div id="user-rows">' +
      userRows() +
      "</div></section>"
    );
  if (path === "/admin/invitations")
    return (
      '<section class="panel"><h2>评审邀请码</h2><p>示例码仅在当前原型中有效。</p><div class="actions"><button class="solid" data-action="invite">生成示例邀请码</button></div>' +
      invites
        .map(
          (x) => '<div class="kv"><code>' + esc(x) + '</code><span class="tag">可使用</span></div>',
        )
        .join("") +
      "</section>"
    );
  if (path === "/admin/settings")
    return (
      '<section class="panel"><h2>注册策略</h2><p>拟新增的后台配置。保存仅影响本次演示。</p><label for="policy" class="form-label">新账号注册</label><select id="policy" class="field">' +
      ["仅邀请注册", "暂停注册"]
        .map((v) => "<option " + (v === draftPolicy ? "selected" : "") + ">" + v + "</option>")
        .join("") +
      '</select><button class="solid" data-action="save-policy" ' +
      (policy === draftPolicy ? "disabled" : "") +
      '>保存配置</button></section><section class="panel"><h2>认证与权限</h2><div class="kv"><span>电脑远程授权</span><strong>通行密钥</strong></div><div class="kv"><span>管理员名单</span><strong>由服务器配置</strong></div></section>'
    );
  return (
    '<section class="panel"><h2>最近操作</h2>' +
    (audit.length ? audit.map(auditRow).join("") : '<p class="empty">本次评审暂无操作记录。</p>') +
    "</section>"
  );
}
function admin(path) {
  if (role !== "admin")
    return (
      '<main class="denied">' +
      icon("admin") +
      "<h1>需要管理员权限</h1><p>当前账号无权访问管理后台。</p>" +
      link("/", "返回工作台", 'class="solid"') +
      "</main>"
    );
  const section = sections.find((s) => s.path === path);
  if (!section)
    return '<main class="denied"><h1>页面不存在</h1>' + link("/admin/", "返回管理后台") + "</main>";
  return (
    '<aside class="rail">' +
    logo +
    '<div class="sessions"><p class="rail-label">管理后台</p>' +
    nav(path) +
    '</div><div class="rail-foot">' +
    link("/", icon("home") + "返回工作台", 'class="navitem"') +
    '</div></aside><main class="main"><header class="bar"><b class="inline">' +
    icon("admin") +
    "管理后台</b>" +
    link("/", "返回工作台", 'class="soft mobile-only"') +
    '<span class="pill label-desktop">管理员</span></header><nav class="page-nav" aria-label="后台导航">' +
    nav(path, true) +
    '</nav><div class="scroll"><div class="inner"><div class="admin-title"><h1>' +
    section.name +
    "</h1></div>" +
    adminBody(path) +
    "</div></div></main>"
  );
}
function render({ bottom = false } = {}) {
  const path = pathname();
  app.className = path.startsWith("/admin") ? "adminpage" : "workpage";
  app.innerHTML = app.className === "adminpage" ? admin(path) : workspace();
  document.title = (app.querySelector("h1")?.textContent || "工作台") + " · CodeShell 原型";
  if (bottom) {
    const scroller = app.querySelector(".scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }
}
function send() {
  const room = rooms[target][selected[target]],
    value = (room.draft || "").trim();
  if (!value || room.running) return;
  room.messages ??= [];
  room.messages.push({ from: "you", text: value });
  room.draft = "";
  room.running = true;
  if (room.title === "新会话") room.title = value.slice(0, 18);
  render({ bottom: true });
  room.timer = setTimeout(() => {
    room.running = false;
    room.messages.push({ from: "agent", text: "已收到这条示例消息。" });
    if (pathname() === "/" && rooms[target][selected[target]] === room) render({ bottom: true });
  }, 1600);
}
document.addEventListener("click", (event) => {
  const a = event.target.closest("[data-route]");
  if (a) {
    if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
      event.preventDefault();
      route(a.dataset.route);
    }
    return;
  }
  const b = event.target.closest("[data-action]");
  if (!b) return;
  const room = rooms[target][selected[target]];
  switch (b.dataset.action) {
    case "close":
      sheet.close();
      break;
    case "history":
      historySheet();
      break;
    case "targets":
      showTargets();
      break;
    case "offline":
      showSheet(
        "工作室 Mac mini 已离线",
        '<p>请在电脑上打开 CodeShell，确认网络和远程访问已开启。</p><div class="actions"><button class="soft" data-action="targets">返回运行位置</button></div>',
      );
      break;
    case "target":
      if (b.dataset.id === "pc" && !connected) showVerify();
      else chooseTarget(b.dataset.id);
      break;
    case "no-key":
      showSheet(
        "还没有通行密钥",
        '<p>首次连接这台电脑前，请在账号安全设置中通过现有身份验证并添加通行密钥。同一 Wi-Fi 下也可以用手机 App 扫描电脑显示的配对码。</p><div class="actions"><button class="soft" data-action="targets">返回运行位置</button></div>',
      );
      break;
    case "verified":
      connected = true;
      chooseTarget("pc");
      break;
    case "room":
      selected[target] = Number(b.dataset.id);
      if (sheet.open) sheet.close();
      render();
      break;
    case "new":
      rooms[target].push({ title: "新会话", time: "刚刚" });
      selected[target] = rooms[target].length - 1;
      if (sheet.open) sheet.close();
      render();
      document.querySelector("#draft").focus();
      break;
    case "allow":
    case "deny":
      if (room.approval === "pending") {
        room.approval = b.dataset.action;
        render({ bottom: true });
      }
      break;
    case "stop":
      clearTimeout(room.timer);
      room.running = false;
      room.messages.push({ from: "agent", text: "本次示例回复已停止。" });
      render({ bottom: true });
      break;
    case "save-policy":
      if (role === "admin" && policy !== draftPolicy) {
        audit.unshift("注册策略由「" + policy + "」改为「" + draftPolicy + "」");
        policy = draftPolicy;
        saveReviewSettings();
        render();
        notify("已保存演示配置");
      }
      break;
    case "invite":
      if (role === "admin") {
        invites.unshift("DEMO-" + String(invites.length + 1).padStart(4, "0"));
        audit.unshift("生成示例邀请码");
        saveReviewSettings();
        render();
      }
      break;
  }
});
document.addEventListener("input", (event) => {
  if (event.target.id === "draft") {
    rooms[target][selected[target]].draft = event.target.value;
    const submit = app.querySelector('button[type="submit"]');
    if (submit) submit.disabled = !event.target.value.trim();
  }
  if (event.target.id === "search") {
    search = event.target.value;
    document.querySelector("#user-rows").innerHTML = userRows();
  }
});
document.addEventListener("change", (event) => {
  if (event.target.id === "policy") {
    draftPolicy = event.target.value;
    app.querySelector('[data-action="save-policy"]').disabled = draftPolicy === policy;
  }
});
roleSelect.addEventListener("change", () => {
  role = roleSelect.value;
  try {
    sessionStorage.setItem("cs-review-role", role);
  } catch {}
  if (sheet.open) sheet.close();
  render();
});
document.addEventListener("submit", (event) => {
  if (event.target.id === "composer") {
    event.preventDefault();
    send();
  }
});
document.querySelector("#size-toggle").addEventListener("click", () => {
  phone = !phone;
  setPreviewWidth();
  try {
    sessionStorage.setItem("cs-review-phone", phone ? "yes" : "no");
  } catch {}
});
window.addEventListener("popstate", () => {
  if (sheet.open) sheet.close();
  render();
});
window.addEventListener("hashchange", () => {
  if (sheet.open) sheet.close();
  render();
});
render();

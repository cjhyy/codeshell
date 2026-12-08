// Keep the same message identities in the overview, the reading routes and the full graph.
const overviewNodes = [
  ["ipc", "ipc", "桌面消息进入宿主", 1, 0],
  ["manager", "manager", "用哪种模型？", 1, 1],
  ["native", "native", "进入原生 worker", 0, 2],
  ["external", "extreplay", "进入外部运行时", 2, 2],
  ["result", "viewresult", "本轮需要派活吗？", 1, 3],
  ["reply", "dispatchreturn", "直接返回聊天结果", 0, 4],
  ["prepare", "preparelaunch", "准备 Work 委派", 2, 4],
  ["launch", "launch", "Work 接受启动吗？", 2, 5],
  ["started", "started", "记录任务已启动", 0, 6],
  ["failed", "failedlaunch", "记录启动失败", 2, 6],
  ["observe", "observe", "跟踪 Work 执行", 0, 7],
  ["receipt", "dispatchreturn", "返回委派回执", 2, 7],
  ["report", "report", "Mimi 汇报工作结果", 0, 8],
];
const overviewPaths = [
  ["ipc", "manager", "新消息接纳后", "admit route command gather readtasks taskcontext split"],
  ["manager", "native", "原生模型"],
  ["manager", "external", "Codex / Claude Code"],
  ["native", "result", "管理轮返回", "serverrun fifo identity sections sectionshape chain snap appendledger assemble model finalize"],
  ["external", "result", "外部管理轮成功返回", "hand ensure extinput provider externalreceipt"],
  ["result", "reply", "直接回复或终止"],
  ["result", "prepare", "有有效委派"],
  ["prepare", "launch", "新委派已写入台账", "dedupetask createtask"],
  ["launch", "started", "启动获接纳"],
  ["launch", "failed", "启动被拒"],
  ["started", "observe", "Work 继续运行"],
  ["started", "receipt", "返回启动回执"],
  ["failed", "receipt", "返回失败"],
  ["observe", "report", "任务达到终态", "progress verdict closecheck"],
];

function overviewLayout(nodes, compact) {
  const width = compact ? 360 : 780, cardWidth = compact ? 148 : 204;
  const heightStep = compact ? 108 : 122, margin = compact ? 9 : 26;
  const xs = [margin + cardWidth / 2, width / 2, width - margin - cardWidth / 2];
  const positions = new Map(overviewNodes.map(([key, id, title, col, row]) =>
    [key, { id, title, x: xs[col], y: 48 + row * heightStep }]));
  const decisionKeys = ["manager", "result", "launch"];
  const nodeHeight = k => decisionKeys.includes(k) ? 76 : 64;
  const edges = overviewPaths.map(([from, to, label, via = ""]) => {
    const a = positions.get(from), b = positions.get(to);
    const path = [a.id, ...via.split(" ").filter(Boolean), b.id];
    path.slice(1).forEach((id, i) => {
      if (!nodes[path[i]].next.some(([dest]) => dest === id)) throw Error("Invalid overview path: " + path.join(" -> "));
    });
    const top = a.y + nodeHeight(from) / 2, bottom = b.y - nodeHeight(to) / 2;
    const mid = (top + bottom) / 2;
    const pts = a.x === b.x ? [[a.x, top], [b.x, bottom]] :
      [[a.x, top], [a.x, mid], [b.x, mid], [b.x, bottom]];
    const lx = a.x === b.x ? a.x + (compact ? 4 : 9) : (a.x + b.x) / 2;
    // At the same-column branch use the outside of the junction for its label.
    const side = from === "failed" || from === "launch" || from === "prepare" ? "end" : "start";
    return [from, to, label, pts, a.x === b.x && side === "end" ? a.x-5 : lx, mid-4,
      {anchor:a.x===b.x?side:"middle", via:path}];
  });
  return {width, height: 48 + heightStep * 8 + 50, cardWidth,
    nodes: [...positions].map(([k, p])=>[k,p.id,p.x,p.y,{title:p.title,decision:decisionKeys.includes(k)}]), edges};
}

function routeLayout(route, nodes, compact) {
  const cardWidth = compact ? 148 : 204, margin = compact ? 9 : 30;
  const x = margin + cardWidth / 2, side = x + cardWidth + (compact ? 42 : 164);
  const width = side + cardWidth / 2 + margin;
  const points = [], edges = [];
  let y = 50;
  for (const [i, id] of route.ids.entries()) {
    const nextId = route.ids[i+1];
    const key = String(i);
    const nextEdges = nodes[id].next;
    points.push([key,id,x,y]);
    const forks = nextEdges.filter(([dest]) => dest !== nextId);
    const nextY = y + Math.max(1, forks.length) * 96 + 42;
    if (nextId) {
      const step = nextEdges.find(([to])=>to===nextId);
      if(!step) throw Error("Missing route step " + id + " -> " + nextId);
      edges.push([key,String(i+1),step[1],[[x,y+32],[x,nextY-32]],
        x+5,nextY-50,{anchor:"start",main:true}]);
    }
    for(const [j,[to,condition]] of forks.entries()){
      const sy=y+55+j*96, childKey=key+"~"+to, joint=(x+side)/2;
      points.push([childKey,to,side,sy,{condition,origin:key}]);
      edges.push([key,childKey,condition,[[x+cardWidth/2,y],[joint,y],[joint,sy],[side-cardWidth/2,sy]],
        side,sy-42,{alternate:true}]);
    }
    y=nextY;
  }
  return {width,height:y,cardWidth,nodes:points,edges};
}
module.exports={overviewLayout, routeLayout};

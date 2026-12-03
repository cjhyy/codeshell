// Rebuild from the pinned source tree using the compiler and layout of the previous atlas.
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const here = __dirname;
const root = path.resolve(here, "../../..");
const atlas = process.env.ATLAS_FLOW_TOOLS || path.join(root, "docs/repo-atlas/flow");
const compile = require(path.join(atlas, "control.cjs"));
const dagre = require(path.join(atlas, "vendor/dagre-1.1.5.min.cjs"));
const source = new Map(), cfg = {}, groups = {}, nodes = {}, aliases = {};
const spec = fs.readFileSync(path.join(here,"flows.txt"),"utf8");
const sha = spec.match(/^# 固定源码 ([0-9a-f]{40})/)[1];
let group;
for (const line of spec.split("\n").map(s=>s.trim()).filter(Boolean)) {
  if (line.startsWith("#")) continue;
  if (line.startsWith("@")) {const [name,file] = line.slice(1).split(" ");aliases[name]=file;continue;}
  if (line.startsWith("[")) {
    const [,id,title,note] = line.match(/^\[(\w+)\] (.+?) \| (.+)$/);
    groups[id]={title,note};group=id;continue;
  }
  const fields=line.split("|").map(x=>x.trim());
  if(fields.length!==5) throw Error(line);
  const [id,title,note,cites,connections] = fields;
  if(nodes[id]) throw Error("Duplicate node "+id);
  const refs=cites.split(",").map(value=>{
    const [,key,a,b]=value.trim().match(/^(\w+) (\d+)-(\d+)$/);
    if(!aliases[key]) throw Error("Unknown source "+key);
    return [key,Number(a),Number(b)];
  });
  const next=connections ? connections.split(",").map(s=>s.split("=")) : [];
  nodes[id]={id,group,title,note,refs,next};
}
for(const n of Object.values(nodes)) for(const [dest,label] of n.next)
  if(!nodes[dest] || !label) throw Error("Broken edge "+n.id+" to "+dest);
for(const [key,file] of Object.entries(aliases)){
  const text=execFileSync("git",["show",sha+":"+file],{cwd:root,encoding:"utf8",maxBuffer:16e6});
  const starts=[0];
  for(let j=0;j<text.length;j++) if(text[j]==="\n") starts.push(j+1);
  const graphs=compile(file,text,{modules:[],refs:[],calls:[]});
  source.set(key,{file,text,starts});
  for(const n of Object.values(nodes)) for(const ref of n.refs.filter(r=>r[0]===key)){
    const [,a,b]=ref;
    if(a<1 || b<a || b>starts.length || !text.slice(starts[a-1],starts[b]).trim()) throw Error(n.id+" invalid lines "+ref+" length "+starts.length);
    const pos=starts[a-1]+(text.slice(starts[a-1],starts[a]).match(/^\s*/)?.[0].length||0);
    const matches=graphs.map(([info],i)=>({i,lo:info[1],hi:info[2]})).filter(s=>s.lo<=pos&&s.hi>=pos).sort((m,n)=>(m.hi-m.lo)-(n.hi-n.lo));
    const index=matches[0]?.i??0;
    const [info,ops,edges]=graphs[index], gid=key+"."+index;
    if(!cfg[gid]) cfg[gid]={label:info[0],ops:ops.map(op=>op.slice(0,4)),edges};
    const nearest=ops.map(([kind,start,end],i)=>({i,kind,start,end})).filter(o=>!["entry","end","error"].includes(o.kind)&&o.start>=starts[a-1]&&o.start<(starts[b]??text.length)).sort((m,n)=>m.start-n.start||(m.end-m.start)-(n.end-n.start))[0];
    ref.push(gid,nearest?.i??ops.findIndex(o=>o[0]==="entry"));
  }
}
const routes={
  journey:{title:"Mimi 派给 Work",ids:"mimi submit ipc admit route command gather readtasks taskcontext split manager native serverrun fifo identity sections sectionshape chain snap appendledger assemble model intent edits publishintent finalize viewresult preparelaunch dedupetask createtask launch started observe progress verdict closecheck report memory storewrite inboxrefresh readtasks".split(" ")},
  book:{title:"Work 账本怎么写",ids:"dedupetask createtask storewrite inboxrefresh readtasks taskcontext split manager native serverrun fifo identity sections sectionshape chain diff appendledger assemble model".split(" ")},
  direct:{title:"普通 Work 聊天",ids:"windows compose pack bucket optimistic executor native serverrun fifo identity assemble model toolstep model finalize finishui restore".split(" ")},
  retrying:{title:"失败后怎样重发",ids:"mimi submit unknown retry submit ipc admit route command gather readtasks taskcontext split manager extreplay dispatchreturn classify newinput mimi".split(" ")}
};
const layouts={};
function layout(name,ids,rawEdges,rankdir){
  const graph=new dagre.graphlib.Graph({multigraph:true}).setGraph({rankdir,ranksep:54,nodesep:33,marginx:36,marginy:36,ranker:"network-simplex"}).setDefaultEdgeLabel(()=>({}));
  for(const [key,id] of ids)graph.setNode(key,{width:204,height:64});
  rawEdges.forEach(([a,b,label],i)=>graph.setEdge(a,b,{width:Math.min(165,Math.max(35,label.length*12)),height:16,labelpos:"c"},"e"+i));
  dagre.layout(graph);
  const points=p=>p.map(v=>[Math.round(v.x),Math.round(v.y)]);
  const g=graph.graph();
  layouts[name]={width:Math.ceil(g.width),height:Math.ceil(g.height),nodes:ids.map(([key,id])=>[key,id,...points([graph.node(key)])[0]]),edges:rawEdges.map(([a,b,label],i)=>{const e=graph.edge(a,b,"e"+i);return [a,b,label,points(e.points),Math.round(e.x),Math.round(e.y)];})};
}
for(const id of ["all",...Object.keys(groups)]){
  const ns=Object.values(nodes).filter(n=>id==="all"||n.group===id);
  const destinations=new Set(ns.map(n=>n.id));
  const edges=ns.flatMap(n=>n.next.map(([to,label])=>{
    destinations.add(to);
    return [n.id,to,label];
  }));
  layout(id,[...destinations].map(key=>[key,key]),edges,"TB");
}
const {overviewLayout,routeLayout} = require("./branch-layout.cjs");
const compactLayouts = {branches:overviewLayout(nodes,true)};
layouts.branches = overviewLayout(nodes,false);
for (const [id, route] of Object.entries(routes)) {
  layouts[id]=routeLayout(route,nodes,false);
  compactLayouts[id]=routeLayout(route,nodes,true);
}
const data={sha,groups,nodes,routes,layouts,compactLayouts,cfg,source:Object.fromEntries(source)};
const html=fs.readFileSync(path.join(here,"reader.html"),"utf8")
  .replace("<!--DATA-->",()=>'<script id="data" type="application/json">'+JSON.stringify(data).replace(/</g,"\\u003c")+"</script>")
  .replace("<!--OVERVIEW-->",()=>'<script type="text/plain" id="overview-data">'+Buffer.from(fs.readFileSync(path.join(here,"overview.html"),"utf8").replace(/<link\b[^>]*https:\/\/fonts\.(?:gstatic|googleapis)\.com[^>]*>/gi,"")).toString("base64")+"</script>");
fs.writeFileSync(path.join(here,"desktop-chat.html"),html);
console.log({steps:Object.keys(nodes).length,edges:Object.values(nodes).reduce((n,x)=>n+x.next.length,0),refs:Object.values(nodes).reduce((n,x)=>n+x.refs.length,0),files:source.size,functions:Object.keys(cfg).length,cfgSteps:Object.values(cfg).reduce((n,x)=>n+x.ops.length,0)});

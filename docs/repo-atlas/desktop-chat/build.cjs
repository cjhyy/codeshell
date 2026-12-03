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
  const included=new Set(ns.map(n=>n.id));
  layout(id,ns.map(n=>[n.id,n.id]),ns.flatMap(n=>n.next.filter(([to])=>included.has(to)).map(([to,label])=>[n.id,to,label])),"TB");
}
// A folded reading route keeps the execution order visible without shrinking text.
for(const [key,route] of Object.entries(routes)){
  const ids=route.ids, points=[],edges=[], cols=3;
  for(let i=0;i<ids.length;i++){
    const row=Math.floor(i/cols),col=row%2===0?i%cols:cols-1-i%cols;
    const x=125+col*275,y=61+row*128; points.push([String(i),ids[i],x,y]);
    if(!i)continue;
    const [,prev,px,py]=points[i-1], label=nodes[prev].next.find(e=>e[0]===ids[i])?.[1];
    if(!label)throw Error("Missing route edge "+prev+" -> "+ids[i]);
    const dx=Math.sign(x-px),dy=Math.sign(y-py);
    edges.push([String(i-1),String(i),label,[[px+dx*102,py+dy*32],[x-dx*102,y-dy*32]],(x+px)/2,dy?(y+py)/2:py-14]);
  }
  layouts[key]={width:800,height:points.at(-1)[3]+66,nodes:points,edges};
}
const data={sha,groups,nodes,routes,layouts,cfg,source:Object.fromEntries(source)};
const html=fs.readFileSync(path.join(here,"reader.html"),"utf8")
  .replace("<!--DATA-->",()=>'<script id="data" type="application/json">'+JSON.stringify(data).replace(/</g,"\\u003c")+"</script>")
  .replace("<!--OVERVIEW-->",()=>'<script type="text/plain" id="overview-data">'+Buffer.from(fs.readFileSync(path.join(here,"overview.html"),"utf8").replace(/<link\b[^>]*https:\/\/fonts\.(?:gstatic|googleapis)\.com[^>]*>/gi,"")).toString("base64")+"</script>");
fs.writeFileSync(path.join(here,"desktop-chat.html"),html);
console.log({steps:Object.keys(nodes).length,edges:Object.values(nodes).reduce((n,x)=>n+x.next.length,0),refs:Object.values(nodes).reduce((n,x)=>n+x.refs.length,0),files:source.size,functions:Object.keys(cfg).length,cfgSteps:Object.values(cfg).reduce((n,x)=>n+x.ops.length,0)});

import test from 'node:test';
import assert from 'node:assert/strict';
import {graphifySearch,graphifyPath,GraphifySnapshotError,type GraphDocument} from '../src/graphify-snapshot.js';
import {mcp} from '../src/mcp.js';
const graph:GraphDocument={nodes:[
 {id:'a',label:'Gateway',source_file:'src/worker.ts',source_location:'L10',community:0},
 {id:'b',label:'Router',source_file:'src/mcp.ts',source_location:'L15',community:0},
 {id:'c',label:'Store',source_file:'src/service.ts',source_location:'L5',community:1},
 {id:'d',label:'Router',source_file:'src/sub/mcp.ts',community:2},
],links:[
 {source:'a',target:'b',relation:'calls',confidence:'EXTRACTED'},
 {source:'b',target:'c',relation:'imports',confidence:'INFERRED'},
]};
test('Graphify search ranks name and matches source path with bounded output',()=>{
 const a=graphifySearch(graph,'Gate',10);
 assert.equal(a.nodes[0].id,'a');
 const b=graphifySearch(graph,'service.ts',10);
 assert.equal(b.nodes[0].id,'c');
 assert.throws(()=>graphifySearch(graph,'a',10),GraphifySnapshotError);
 assert.throws(()=>graphifySearch(graph,'x',21),GraphifySnapshotError);
});
test('Graphify shortest path follows labelled edges; ambiguous labels are refused',()=>{
 const path=graphifyPath(graph,'Gateway','Store',6);
 assert.equal(path.found,true);
 if(path.found){assert.equal(path.hops,2);assert.deepEqual(path.nodes.map(x=>x.id),['a','b','c']);assert.equal(path.edges[0].confidence,'EXTRACTED');}
 assert.throws(()=>graphifyPath(graph,'Router','Store',6),/ambiguous/);
 assert.equal(graphifyPath(graph,'c','d',1).found,false);
 assert.throws(()=>graphifyPath(graph,'a','c',9),GraphifySnapshotError);
});
test('Graphify owner MCP tools are feature gated; schemas remain connector compatible',async()=>{
 const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
 const names=async(flag?:string)=>{
  const req=new Request('https://example.com/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:7,method:'tools/list'})});
  const resp=await mcp(req,{OWNER_ID:'1',GRAPHIFY_SNAPSHOT_ENABLED:flag} as any,'1');
  assert.equal(resp.status,200);
  return ((await resp.json()) as any).result.tools.map((x:any)=>x.name) as string[];
 };
 const hidden=await names();
 for(const n of ['graphify_snapshot_status','graphify_find_nodes','graphify_shortest_path'])assert.ok(!hidden.includes(n));
 const shown=await names('true');
 for(const n of ['graphify_snapshot_status','graphify_find_nodes','graphify_shortest_path'])assert.equal(shown.filter(x=>x===n).length,1);
});

test('Graphify snapshot uses the authenticated contents API when GitHub credentials exist, raw URL otherwise',async()=>{
 const {fetchVerifiedGraph,resetGraphifySnapshotCache}=await import('../src/graphify-snapshot.js');
 const {createHash}=await import('node:crypto');
 const graphText=JSON.stringify(graph);
 const manifest={source_sha:'c'.repeat(40),graph_sha256:createHash('sha256').update(graphText).digest('hex'),nodes:graph.nodes.length,edges:graph.links!.length,graphify_version:'1',code_only:true,backend:'none'};
 const calls:{url:string;auth:string|null;accept:string|null}[]=[];
 const fetcher=async(url:string,init?:RequestInit)=>{const h=new Headers(init?.headers);calls.push({url,auth:h.get('authorization'),accept:h.get('accept')});
  return new Response(url.includes('manifest.json')?JSON.stringify(manifest):graphText);};
 resetGraphifySnapshotCache();
 const authed=await fetchVerifiedGraph(fetcher,{GITHUB_TOKEN:'tkn'});
 assert.equal(authed.manifest.source_sha,manifest.source_sha);
 assert.deepEqual(calls.map(c=>c.url).sort(),[
  'https://api.github.com/repos/khs0927/jev-browser-control-plane/contents/graphify-out/graph.json?ref=graphify-snapshots',
  'https://api.github.com/repos/khs0927/jev-browser-control-plane/contents/graphify-out/manifest.json?ref=graphify-snapshots']);
 assert.ok(calls.every(c=>c.auth==='Bearer tkn'&&c.accept==='application/vnd.github.raw'));
 calls.length=0;resetGraphifySnapshotCache();
 await fetchVerifiedGraph(fetcher);
 assert.ok(calls.length===2&&calls.every(c=>c.url.startsWith('https://raw.githubusercontent.com/khs0927/jev-browser-control-plane/graphify-snapshots/graphify-out/')&&c.auth===null));
 resetGraphifySnapshotCache();
 await assert.rejects(()=>fetchVerifiedGraph(async()=>new Response('no',{status:404}),{GITHUB_TOKEN:'tkn'}),/graphify_snapshot_unavailable/);
 resetGraphifySnapshotCache();
});

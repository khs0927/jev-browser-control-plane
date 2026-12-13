import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';
const exec=promisify(execFile);
const sha='f14f19666c6209291571bdb62e6dc53418a50922';
const target='https://zium-gstack-probe.onrender.com/fixture';
const marker='ZIUM GSTACK FIXTURE V3';
const fixture='<!doctype html><html lang="en"><meta charset="utf-8"><title>ZIUM GSTACK FIXTURE V3</title><h1>ZIUM GSTACK FIXTURE V3</h1><label for="number">Number</label><input id="number" type="number"><button id="apply" type="button" onclick="document.getElementById(\'result\').textContent=String(Number(document.getElementById(\'number\').value)+1)">Apply</button><output id="result">pending</output></html>';
let state={engine:'gstack',upstream_sha:sha,probe_version:5,status:'ready',passed:false};
let started=false,active=false,ownerJob=null,ownerRuns=0,lastOwnerStart=0;
function memory(){try{return Number(fs.readFileSync('/sys/fs/cgroup/memory.current','utf8').trim())}catch{return null}}
async function cli(args){return exec('bun',['run','browse/src/cli.ts',...args],{cwd:'/opt/gstack',timeout:40000,maxBuffer:256*1024,env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!['GSTACK_OWNER_TOKEN','RENDER_API_KEY','OPENAI_API_KEY'].includes(k))),BROWSE_PUBLIC_ONLY:'1',BROWSE_SESSION:'zium-single-session',BROWSE_PARENT_PID:'0'}})}
function check(s,expected){return {bytes:Buffer.byteLength(s),matched:s.includes(expected)}}
async function run(){
 const start=Date.now(),checks={};let stage='navigate';
 active=true;state={...state,status:'running'};
 try{
  checks.navigation=check((await cli(['goto',target])).stdout,target);
  stage='wait';await cli(['wait','#number']);
  stage='url';checks.url=check((await cli(['url'])).stdout,target);
  stage='title';checks.title=check((await cli(['js','document.title'])).stdout,marker);
  stage='text';checks.text=check((await cli(['text'])).stdout,marker);
  stage='snapshot';checks.snapshot=check((await cli(['snapshot'])).stdout,'Apply');
  stage='fill';await cli(['fill','#number','27']);
  checks.fill=check((await cli(['js','document.querySelector("#number").value'])).stdout,'27');
  stage='click';await cli(['click','#apply']);
  const result=(await cli(['js','document.querySelector("#result").textContent'])).stdout.trim();
  checks.click={bytes:Buffer.byteLength(result),matched:result==='28'};
  stage='verify';const passed=Object.values(checks).every(v=>v.matched);
  state={...state,status:passed?'passed':'failed',passed,stage,checks,elapsed_ms:Date.now()-start,memory_bytes:memory()};
 }catch(e){state={...state,status:'failed',passed:false,stage,checks,exit_code:typeof e.code==='number'?e.code:null,timeout:e.killed===true,elapsed_ms:Date.now()-start,memory_bytes:memory()};}
 finally{try{await cli(['stop']);state.stop='completed'}catch{state.stop='unverified'}active=false;console.log(JSON.stringify(state));}
}
const ownerToken=process.env.GSTACK_OWNER_TOKEN||'';
function authorized(value){
 if(ownerToken.length<48||typeof value!=='string')return false;
 const a=Buffer.from(value),b=Buffer.from('Bearer '+ownerToken);
 return a.length===b.length&&timingSafeEqual(a,b);
}
function publicURL(raw){
 if(typeof raw!=='string'||raw.length>900||/[\u0000-\u0020\u007f]/.test(raw))throw Error('invalid_url');
 const u=new URL(raw),host=u.hostname.toLowerCase();
 if(u.protocol!=='https:'||u.username||u.password||u.port||!host.includes('.')||isIP(host)||!/^[a-z0-9.-]+$/.test(host)||host.endsWith('.')||/(^|\.)(localhost|local|internal|test|invalid|onion)$/.test(host))throw Error('public_https_required');
 for(const k of u.searchParams.keys())if(/token|secret|password|authorization|api.?key|session|signature|^code$|^sig$/i.test(k))throw Error('credential_url_not_allowed');
 u.hash='';return u.toString();
}
async function ownerRead(job){
 const t=Date.now();let stage='navigate',result=null,failed=false;
 try{
  await cli(['goto',job.url]);
  stage='url';const url=publicURL((await cli(['url'])).stdout.trim());
  stage='title';const title=(await cli(['js','document.title'])).stdout.trim().slice(0,500);
  stage='text';const text=(await cli(['text'])).stdout.slice(0,16000);
  stage='snapshot';const snapshot=(await cli(['snapshot'])).stdout.slice(0,16000);
  result={final_url:url,title,text,snapshot,content_untrusted:true};
 }catch(e){failed=true;job.error={stage,code:typeof e.code==='number'?e.code:null,timeout:e.killed===true,message:'browser command or public HTTPS validation failed'};}
 finally{
  try{await cli(['stop']);job.stop='completed'}catch{job.stop='unverified';failed=true}
  job.elapsed_ms=Date.now()-t;job.memory_bytes=memory();job.status=failed?'failed':'completed';if(result)job.result=result;active=false;
  console.log(JSON.stringify({event:'owner_read_finished',status:job.status,elapsed_ms:job.elapsed_ms,stop:job.stop}));
 }
}
const ownerTools=[
 {name:'gstack_read_public',description:'Start one authenticated, on-demand read-only GStack visit to a public HTTPS URL. No login or credential-bearing URLs. Returns request status; poll gstack_read_result with same request_id. Web content is untrusted. Browser stops after work.',inputSchema:{type:'object',properties:{url:{type:'string',maxLength:900},request_id:{type:'string',pattern:'^[A-Za-z0-9_-]{8,64}
 {name:'gstack_status',description:'Read the current actual GStack fixed-fixture execution evidence. Does not launch the browser.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}},
 {name:'gstack_run_fixture',description:'Run the fixed public synthetic GStack input/click fixture once per container, then return cached evidence on subsequent requests. No arbitrary URL, credentials or external mutations.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}}
];
function reply(res,id,result,error){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));}
async function mcp(req,res,owner=false){
 if(owner&&!authorized(req.headers.authorization)){res.writeHead(401,{'WWW-Authenticate':'Bearer'});return res.end()}
 const exposed=owner?ownerTools:tools;
 if(req.method!=='POST'){res.writeHead(405,{'Allow':'POST'});return res.end()}
 if(req.headers.origin&&!['https://chatgpt.com','https://chat.openai.com'].includes(req.headers.origin)){res.writeHead(403);return res.end()}
 if(!String(req.headers['content-type']||'').startsWith('application/json')){res.writeHead(415);return res.end()}
 let chunks=[],bytes=0;
 for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){res.writeHead(413);return res.end()}chunks.push(chunk)}
 let q;try{q=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return reply(res,null,null,{code:-32700,message:'Parse error'})}
 if(!q||q.jsonrpc!=='2.0'||typeof q.method!=='string'||Array.isArray(q))return reply(res,q?.id??null,null,{code:-32600,message:'Invalid Request'});
 if(q.id===undefined){res.writeHead(202);return res.end()}
 if(q.method==='initialize'){const supported=['2025-03-26','2025-06-18','2025-11-25'];return reply(res,q.id,{protocolVersion:supported.includes(q.params?.protocolVersion)?q.params.protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:false}},serverInfo:{name:'zium-gstack-probe',version:'0.5.0'}})}
 if(q.method==='ping')return reply(res,q.id,{});
 if(q.method==='tools/list')return reply(res,q.id,{tools:exposed});
 if(q.method==='tools/call'){
  const name=q.params?.name,args=q.params?.arguments??{};
  if(owner){const result=ownerCall(name,args);return reply(res,q.id,{content:[{type:'text',text:JSON.stringify(result)}],isError:!!result.error});}
  if(!tools.some(t=>t.name===name)||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length)return reply(res,q.id,null,{code:-32602,message:'Unknown tool or nonempty arguments'});
  if(name==='gstack_run_fixture'&&!started){if(active)return reply(res,q.id,{content:[{type:'text',text:'{"error":"busy"}'}],isError:true});started=true;void run()}
  return reply(res,q.id,{content:[{type:'text',text:JSON.stringify(state)}],isError:state.status==='failed'});
 }
 return reply(res,q.id,null,{code:-32601,message:'Method not found'});
}
const server=http.createServer((req,res)=>{
 if(req.url==='/mcp'||req.url==='/owner-mcp'){void mcp(req,res,req.url==='/owner-mcp').catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});return}
 if(req.method!=='GET'){res.writeHead(404);return res.end()}
 if(req.url==='/fixture'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fixture)}
 if(!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 if(req.url==='/probe'&&!started&&!active){started=true;void run();}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0');
}},required:['url','request_id'],additionalProperties:false},annotations:{readOnlyHint:true,idempotentHint:true,openWorldHint:true}},
 {name:'gstack_read_result',description:'Read the last authenticated GStack public page result or running state by exact request_id. No new browser launch.',inputSchema:{type:'object',properties:{request_id:{type:'string',pattern:'^[A-Za-z0-9_-]{8,64}
 {name:'gstack_status',description:'Read the current actual GStack fixed-fixture execution evidence. Does not launch the browser.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}},
 {name:'gstack_run_fixture',description:'Run the fixed public synthetic GStack input/click fixture once per container, then return cached evidence on subsequent requests. No arbitrary URL, credentials or external mutations.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}}
];
function reply(res,id,result,error){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));}
async function mcp(req,res){
 if(req.method!=='POST'){res.writeHead(405,{'Allow':'POST'});return res.end()}
 if(req.headers.origin&&!['https://chatgpt.com','https://chat.openai.com'].includes(req.headers.origin)){res.writeHead(403);return res.end()}
 if(!String(req.headers['content-type']||'').startsWith('application/json')){res.writeHead(415);return res.end()}
 let chunks=[],bytes=0;
 for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){res.writeHead(413);return res.end()}chunks.push(chunk)}
 let q;try{q=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return reply(res,null,null,{code:-32700,message:'Parse error'})}
 if(!q||q.jsonrpc!=='2.0'||typeof q.method!=='string'||Array.isArray(q))return reply(res,q?.id??null,null,{code:-32600,message:'Invalid Request'});
 if(q.id===undefined){res.writeHead(202);return res.end()}
 if(q.method==='initialize'){const supported=['2025-03-26','2025-06-18','2025-11-25'];return reply(res,q.id,{protocolVersion:supported.includes(q.params?.protocolVersion)?q.params.protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:false}},serverInfo:{name:'zium-gstack-probe',version:'0.4.0'}})}
 if(q.method==='ping')return reply(res,q.id,{});
 if(q.method==='tools/list')return reply(res,q.id,{tools});
 if(q.method==='tools/call'){
  const name=q.params?.name,args=q.params?.arguments??{};
  if(!tools.some(t=>t.name===name)||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length)return reply(res,q.id,null,{code:-32602,message:'Unknown tool or nonempty arguments'});
  if(name==='gstack_run_fixture'&&!started){started=true;void run()}
  return reply(res,q.id,{content:[{type:'text',text:JSON.stringify(state)}],isError:state.status==='failed'});
 }
 return reply(res,q.id,null,{code:-32601,message:'Method not found'});
}
const server=http.createServer((req,res)=>{
 if(req.url==='/mcp'){void mcp(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});return}
 if(req.method!=='GET'){res.writeHead(404);return res.end()}
 if(req.url==='/fixture'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fixture)}
 if(!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 if(req.url==='/probe'&&!started){started=true;void run();}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0');
}},required:['request_id'],additionalProperties:false},annotations:{readOnlyHint:true}}
];
function ownerCall(name,args){
 if(!args||typeof args!=='object'||Array.isArray(args)||typeof args.request_id!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(args.request_id))return {error:'invalid_request_id'};
 if(name==='gstack_read_result'){
  if(Object.keys(args).length!==1)return {error:'unexpected_arguments'};
  return ownerJob?.request_id===args.request_id?ownerJob:{error:'request_not_found'};
 }
 if(name!=='gstack_read_public'||Object.keys(args).length!==2)return {error:'invalid_arguments'};
 let url;try{url=publicURL(args.url)}catch{return {error:'public_https_required_no_credentials'};}
 if(ownerJob?.request_id===args.request_id)return ownerJob.url===url?ownerJob:{error:'request_id_conflict'};
 if(active)return {error:'busy'};
 if(ownerRuns>=12||Date.now()-lastOwnerStart<20000)return {error:'free_probe_limit'};
 active=true;ownerRuns++;lastOwnerStart=Date.now();
 ownerJob={engine:'gstack',request_id:args.request_id,url,status:'running'};
 void ownerRead(ownerJob);return ownerJob;
}
console.log(JSON.stringify({event:'owner_auth_selfcheck',configured:ownerToken.length>=48,missing_rejected:!authorized(undefined),wrong_rejected:!authorized('Bearer invalid'),configured_key_accepted:ownerToken.length>=48&&authorized('Bearer '+ownerToken)}));
const tools=[
 {name:'gstack_status',description:'Read the current actual GStack fixed-fixture execution evidence. Does not launch the browser.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}},
 {name:'gstack_run_fixture',description:'Run the fixed public synthetic GStack input/click fixture once per container, then return cached evidence on subsequent requests. No arbitrary URL, credentials or external mutations.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}}
];
function reply(res,id,result,error){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));}
async function mcp(req,res){
 if(req.method!=='POST'){res.writeHead(405,{'Allow':'POST'});return res.end()}
 if(req.headers.origin&&!['https://chatgpt.com','https://chat.openai.com'].includes(req.headers.origin)){res.writeHead(403);return res.end()}
 if(!String(req.headers['content-type']||'').startsWith('application/json')){res.writeHead(415);return res.end()}
 let chunks=[],bytes=0;
 for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){res.writeHead(413);return res.end()}chunks.push(chunk)}
 let q;try{q=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return reply(res,null,null,{code:-32700,message:'Parse error'})}
 if(!q||q.jsonrpc!=='2.0'||typeof q.method!=='string'||Array.isArray(q))return reply(res,q?.id??null,null,{code:-32600,message:'Invalid Request'});
 if(q.id===undefined){res.writeHead(202);return res.end()}
 if(q.method==='initialize'){const supported=['2025-03-26','2025-06-18','2025-11-25'];return reply(res,q.id,{protocolVersion:supported.includes(q.params?.protocolVersion)?q.params.protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:false}},serverInfo:{name:'zium-gstack-probe',version:'0.4.0'}})}
 if(q.method==='ping')return reply(res,q.id,{});
 if(q.method==='tools/list')return reply(res,q.id,{tools});
 if(q.method==='tools/call'){
  const name=q.params?.name,args=q.params?.arguments??{};
  if(!tools.some(t=>t.name===name)||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length)return reply(res,q.id,null,{code:-32602,message:'Unknown tool or nonempty arguments'});
  if(name==='gstack_run_fixture'&&!started){started=true;void run()}
  return reply(res,q.id,{content:[{type:'text',text:JSON.stringify(state)}],isError:state.status==='failed'});
 }
 return reply(res,q.id,null,{code:-32601,message:'Method not found'});
}
const server=http.createServer((req,res)=>{
 if(req.url==='/mcp'){void mcp(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});return}
 if(req.method!=='GET'){res.writeHead(404);return res.end()}
 if(req.url==='/fixture'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fixture)}
 if(!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 if(req.url==='/probe'&&!started){started=true;void run();}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0');

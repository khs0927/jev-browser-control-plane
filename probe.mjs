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
let state={engine:'gstack',upstream_sha:sha,probe_version:7,status:'ready',passed:false};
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
 if(state.passed&&state.stop==='completed')await verifyOwnerReader();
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
const idPattern='^[A-Za-z0-9_-]{8,64}$';
const ownerTools=[
 {name:'gstack_read_public',description:'Start one authenticated on-demand read-only GStack visit to a public HTTPS URL. Poll result with same request_id. No login or credential-bearing URLs.',inputSchema:{type:'object',properties:{url:{type:'string',maxLength:900},request_id:{type:'string',pattern:idPattern}},required:['url','request_id'],additionalProperties:false},annotations:{readOnlyHint:true,idempotentHint:true,openWorldHint:true}},
 {name:'gstack_read_result',description:'Read the last authenticated public page result by exact request_id. No new browser launch.',inputSchema:{type:'object',properties:{request_id:{type:'string',pattern:idPattern}},required:['request_id'],additionalProperties:false},annotations:{readOnlyHint:true}}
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
async function verifyOwnerReader(){
 // Fixed synthetic integration test. Never accepts a URL or credential from the public caller.
 if(state.owner_verification)return;
 const proof={status:'running',checks:{}};
 state.owner_verification=proof;
 const q=proof.checks;
 const endpoint='http://127.0.0.1:'+Number(process.env.PORT||10000)+'/owner-mcp';
 let seq=0;
 async function rpc(method,params,auth='valid'){
  const headers={'Content-Type':'application/json','Accept':'application/json, text/event-stream'};
  if(auth!=='missing')headers.Authorization='Bearer '+(auth==='valid'?ownerToken:'invalid-test-key');
  const res=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params}),signal:AbortSignal.timeout(10000)});
  return {code:res.status,body:res.status===200?await res.json():null};
 }
 async function call(name,args){
  const r=await rpc('tools/call',{name,arguments:args});
  if(r.code!==200||!r.body?.result?.content?.[0]?.text)throw Error('rpc_failed');
  return JSON.parse(r.body.result.content[0].text);
 }
 try{
  if(ownerToken.length<48||active||ownerJob)throw Error('verification_unavailable');
  q.missing_key=(await rpc('tools/list',{},'missing')).code===401;
  q.wrong_key=(await rpc('tools/list',{},'wrong')).code===401;
  const init=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'owner-selfcheck',version:'1'}});
  q.authenticated_initialize=init.code===200&&init.body?.result?.serverInfo?.name==='zium-gstack-probe';
  const list=await rpc('tools/list',{});
  q.owner_tools=list.code===200&&list.body?.result?.tools?.map(t=>t.name).sort().join(',')==='gstack_read_public,gstack_read_result';
  q.local_rejected=(await call('gstack_read_public',{url:'https://localhost/',request_id:'test-local-01'})).error==='public_https_required_no_credentials';
  q.ip_rejected=(await call('gstack_read_public',{url:'https://127.0.0.1/',request_id:'test-ip-001'})).error==='public_https_required_no_credentials';
  q.credential_url_rejected=(await call('gstack_read_public',{url:'https://example.com/?token=synthetic',request_id:'test-secret-01'})).error==='public_https_required_no_credentials';
  if(Object.values(q).some(v=>!v))throw Error('preflight_failed');
  const id='gstack-fixed-owner-read-v6',url='https://www.iana.org/help/example-domains';
  let job=await call('gstack_read_public',{url,request_id:id});
  q.actual_start=job.status==='running';
  q.idempotent=(await call('gstack_read_public',{url,request_id:id})).request_id===id;
  q.id_conflict=(await call('gstack_read_public',{url:'https://example.com/',request_id:id})).error==='request_id_conflict';
  q.concurrent_rejected=(await call('gstack_read_public',{url:'https://example.com/',request_id:'fixed-busy-test-v6'})).error==='busy';
  for(let i=0;i<36&&job.status==='running';i++){
   await new Promise(resolve=>setTimeout(resolve,1500));
   job=await call('gstack_read_result',{request_id:id});
  }
  q.actual_completed=job.status==='completed';
  const data=job.result||{};
  q.expected_url=typeof data.final_url==='string'&&new URL(data.final_url).hostname==='www.iana.org'&&new URL(data.final_url).pathname.replace(/\/$/,'')==='/help/example-domains';
  q.expected_title=typeof data.title==='string'&&/example domains/i.test(data.title);
  q.page_content=typeof data.text==='string'&&data.text.length>50&&/example/i.test(data.text);
  q.snapshot=typeof data.snapshot==='string'&&data.snapshot.length>40;
  q.stop=job.stop==='completed';
  proof.elapsed_ms=job.elapsed_ms??null;proof.memory_bytes=job.memory_bytes??null;
  proof.status=Object.values(q).every(Boolean)?'passed':'failed';
 }catch{proof.status='failed';}
 console.log(JSON.stringify({event:'owner_http_integration_test',...proof}));
}
const tools=[
 {name:'gstack_status',description:'Read the current actual GStack fixed-fixture execution evidence. Does not launch the browser.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}},
 {name:'gstack_run_fixture',description:'Run the fixed public synthetic GStack input/click fixture once per container, then return cached evidence on subsequent requests. No arbitrary URL, credentials or external mutations.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}}
];
function reply(res,id,result,error){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));}
async function mcp(req,res,owner=false){
 if(owner&&!authorized(req.headers.authorization)){res.writeHead(401,{'WWW-Authenticate':'Bearer'});return res.end()}
 const exposed=owner?ownerTools:tools;
 if(req.method!=='POST'){res.writeHead(405,{'Allow':'POST'});return res.end()}
 if(req.headers.origin&&!['https://chatgpt.com','https://chat.openai.com'].includes(req.headers.origin)&&!(owner&&req.headers.origin==='https://zium-gstack-probe.onrender.com')){res.writeHead(403);return res.end()}
 if(!String(req.headers['content-type']||'').startsWith('application/json')){res.writeHead(415);return res.end()}
 let chunks=[],bytes=0;
 for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){res.writeHead(413);return res.end()}chunks.push(chunk)}
 let q;try{q=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return reply(res,null,null,{code:-32700,message:'Parse error'})}
 if(!q||q.jsonrpc!=='2.0'||typeof q.method!=='string'||Array.isArray(q))return reply(res,q?.id??null,null,{code:-32600,message:'Invalid Request'});
 if(q.id===undefined){res.writeHead(202);return res.end()}
 if(q.method==='initialize'){const supported=['2025-03-26','2025-06-18','2025-11-25'];return reply(res,q.id,{protocolVersion:supported.includes(q.params?.protocolVersion)?q.params.protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:false}},serverInfo:{name:'zium-gstack-probe',version:'0.5.2'}})}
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
const mobileHTML="<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><meta name=\"referrer\" content=\"no-referrer\"><title>ZIUM GStack Mobile</title><link rel=\"stylesheet\" href=\"/mobile.css\"><script src=\"/mobile.js\" defer></script></head><body><main><header><span>ZIuM / CLOUD BROWSER</span><h1>GStack Mobile</h1><p>원본 GStack으로 공개 HTTPS 페이지를 읽습니다. 로그인·외부 사이트 변경은 지원하지 않습니다.</p></header><section><h2>소유자 연결</h2><p>Render에 등록된 전용 키를 이 화면에 직접 입력하세요. 키는 이 탭의 메모리에만 유지됩니다.</p><label for=\"key\">전용 인증키</label><input id=\"key\" type=\"password\" autocomplete=\"off\" autocapitalize=\"off\" spellcheck=\"false\" placeholder=\"인증키\"><button id=\"connect\" type=\"button\">인증 확인</button><button id=\"lock\" type=\"button\" disabled>연결 해제</button><p id=\"auth\" role=\"status\" aria-live=\"polite\">연결 전</p></section><section><h2>페이지 읽기</h2><form id=\"read\" autocomplete=\"off\"><label for=\"url\">공개 HTTPS 주소</label><input id=\"url\" type=\"url\" value=\"https://www.iana.org/help/example-domains\" required disabled><button id=\"run\" disabled>GStack 실행</button></form><p id=\"status\" role=\"status\" aria-live=\"polite\">인증 후 실행 가능</p><p id=\"finalurl\"></p><h3 id=\"title\"></h3><pre id=\"content\"></pre><details><summary>접근성 스냅샷</summary><pre id=\"snapshot\"></pre></details></section><footer>Render Free · 요청형 실행 · 읽기 전용 · <a href=\"/health\">서버 상태</a></footer></main></body></html>";
const mobileCSS=":root{color-scheme:dark;font-family:system-ui,-apple-system,sans-serif;background:#0b111b;color:#f2f5f9}*{box-sizing:border-box}body{margin:0}main{max-width:640px;margin:auto;padding:24px 16px 48px}header span,footer{font-size:12px;color:#a8b7cb;letter-spacing:.08em}h1{font-size:30px;margin:10px 0}h2{font-size:17px}h3{font-size:16px}p{color:#b6c5d6;font-size:14px;line-height:1.6;overflow-wrap:anywhere}section{background:#142031;border:1px solid #304056;border-radius:16px;padding:16px;margin:16px 0}label{display:block;font-size:13px;margin:12px 0 6px}input,button{font:inherit;width:100%;border-radius:10px;padding:12px;margin:4px 0}input{background:#0b111b;color:#fff;border:1px solid #52647a;font-size:16px}button{background:#a6d4ff;color:#101e2d;border:0;font-weight:700}button:disabled{opacity:.45}#lock{background:#34475c;color:#fff}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 system-ui;margin:10px 0;max-height:60vh;overflow:auto}a{color:#a6d4ff}summary{cursor:pointer}";
const mobileJS="'use strict';\nconst $=id=>document.getElementById(id);\nlet token='',sequence=0,generation=0,busy=false;\nconst msg=(id,value)=>{$(id).textContent=value};\nfunction controls(){ $('connect').disabled=busy||!!token; $('key').disabled=busy||!!token; $('lock').disabled=!token&&!busy; $('url').disabled=!token||busy; $('run').disabled=!token||busy;}\nfunction clearResult(){for(const id of ['finalurl','title','content','snapshot'])msg(id,'');}\nfunction lock(){generation++;token='';busy=false;$('key').value='';clearResult();msg('auth','연결 해제');msg('status','인증 후 실행 가능');controls();}\nwindow.addEventListener('pagehide',lock);\nasync function rpc(method,params,credential){\n const response=await fetch('/owner-mcp',{method:'POST',credentials:'omit',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json','Accept':'application/json','Authorization':'Bearer '+credential},body:JSON.stringify({jsonrpc:'2.0',id:++sequence,method,params}),signal:AbortSignal.timeout(12000)});\n if(response.status===401)throw Error('인증키가 일치하지 않습니다.');\n if(!response.ok)throw Error('HTTP '+response.status);\n const value=await response.json();if(value.error)throw Error('MCP 요청 오류');\n return value.result;\n}\n$('connect').addEventListener('click',async()=>{\n if(busy||token)return;\n const credential=$('key').value.trim();$('key').value='';\n if(credential.length<48){msg('auth','등록된 전용 키를 확인하세요.');return;}\n const g=++generation;busy=true;controls();msg('auth','인증 확인 중');\n try{const r=await rpc('tools/list',{},credential);if(g!==generation)return;\n  if(!r.tools?.some(t=>t.name==='gstack_read_public')||!r.tools?.some(t=>t.name==='gstack_read_result'))throw Error('도구 연결 미확인');\n  token=credential;msg('auth','인증 성공 · GStack 읽기 도구 연결');msg('status','실행 가능');\n }catch(e){if(g===generation)msg('auth',e.message==='인증키가 일치하지 않습니다.'?e.message:'연결 실패 · 서버 상태를 확인하세요.');}\n finally{if(g===generation){busy=false;controls();}}\n});\n$('lock').addEventListener('click',lock);\nasync function tool(name,args,credential){const r=await rpc('tools/call',{name,arguments:args},credential);if(!r?.content?.[0]?.text)throw Error('도구 응답 오류');return JSON.parse(r.content[0].text);}\n$('read').addEventListener('submit',async event=>{\n event.preventDefault();if(!token||busy)return;\n let url;try{url=new URL($('url').value);if(url.protocol!=='https:'||url.username||url.password||url.port)throw Error();}catch{msg('status','자격증명 없는 공개 HTTPS 주소만 입력하세요.');return;}\n const request_id='mobile-'+crypto.randomUUID(),g=++generation,credential=token;busy=true;controls();clearResult();msg('status','GStack 실행 중');\n try{\n  let job=await tool('gstack_read_public',{url:url.href,request_id},credential);\n  for(let i=0;i<75&&job.status==='running';i++){\n   if(g!==generation)return;\n   await new Promise(resolve=>setTimeout(resolve,2000));\n   if(g!==generation)return;\n   job=await tool('gstack_read_result',{request_id},credential);\n  }\n  if(g!==generation)return;\n  if(job.error||job.status!=='completed'){msg('status','미완료: '+(typeof job.error==='string'?job.error:job.error?.stage||job.status||'unknown'));return;}\n  const result=job.result||{};\n  msg('status','완료 · '+Math.round((job.elapsed_ms||0)/1000)+'초 · 종료 명령: '+job.stop);\n  msg('finalurl',result.final_url||'');msg('title',result.title||'');msg('content',result.text||'');msg('snapshot',result.snapshot||'');\n }catch(e){if(g===generation)msg('status','연결 또는 읽기 실패 · 요청을 확인하세요.');}\n finally{if(g===generation){busy=false;controls();}}\n});controls();";
function mobileAsset(req,res){const assets={'/mobile':['text/html; charset=utf-8',mobileHTML],'/mobile.css':['text/css; charset=utf-8',mobileCSS],'/mobile.js':['text/javascript; charset=utf-8',mobileJS]};const a=assets[req.url];if(!a)return false;res.writeHead(200,{'Content-Type':a[0],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"});res.end(a[1]);return true;}
const server=http.createServer((req,res)=>{
 if(req.url==='/mcp'||req.url==='/owner-mcp'){void mcp(req,res,req.url==='/owner-mcp').catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});return}
 if(req.method!=='GET'){res.writeHead(404);return res.end()}
 if(mobileAsset(req,res))return;
 if(req.url==='/fixture'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fixture)}
 if(!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 if(req.url==='/probe'&&!started&&!active){started=true;void run();}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0');

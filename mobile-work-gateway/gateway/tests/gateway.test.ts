import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {readFileSync} from 'node:fs';
import {Service} from '../src/service.js';import {bindRun,resultInput} from '../src/policy.js';import {mcp} from '../src/mcp.js';import type {Env} from '../src/types.js';
function fixture(){const db=new DatabaseSync(':memory:');db.exec(readFileSync('migrations/0001_tasks.sql','utf8'));const adapter:any={prepare(sql:string){let args:any[]=[];return {bind(...values:any[]){args=values;return this;},async first(){return db.prepare(sql).get(...args)??null;},async run(){return db.prepare(sql).run(...args);}}}};
 const env={DB:adapter,OWNER_ID:'1',REPOSITORY:'owner/repo',REPOSITORY_ID:'2',WORKFLOW:'fixture.yml',REVIEWED_REF:'main',REVIEWED_SHA:'a'.repeat(40),GITHUB_TOKEN:'test'} as Env;let dispatches=0;let taskId='';let status='queued';
 const run=()=>({id:42,repository:{full_name:env.REPOSITORY},path:'.github/workflows/fixture.yml',head_sha:env.REVIEWED_SHA,head_branch:'main',event:'workflow_dispatch',display_title:`mobile-work:${taskId}`,status,conclusion:status==='completed'?'success':null,run_attempt:1,html_url:'https://github.com/owner/repo/actions/runs/42'});
 const request:any=async(url:string,opts:any)=>{const path=new URL(url).pathname;if(path.endsWith('/dispatches')){dispatches++;taskId=JSON.parse(opts.body).inputs.request_id;return Response.json({workflow_run_id:42});}if(path.endsWith('/commits/main'))return Response.json({sha:env.REVIEWED_SHA});if(path.endsWith('/cancel')){status='completed';return new Response(null,{status:202});}if(path.endsWith('/artifacts/7'))return Response.json({workflow_run:{id:42},name:'mobile-work-environment-results',expired:false});if(path.endsWith('/artifacts'))return Response.json({artifacts:[{id:7,name:'mobile-work-environment-results',expired:false,size_in_bytes:20}]});if(path.endsWith('/runs/42'))return Response.json(run());if(path.endsWith('/runs'))return Response.json({workflow_runs:[run()]});return Response.json({id:2,visibility:'public'});};return {db,env,request,service:new Service(env,'1',request),dispatches:()=>dispatches};}
const input={task_type:'environment_check',ref:'main',idempotency_key:'request_key_123456789'};
test('create reuses durable request and does not redispatch',async()=>{const f=fixture();const first=await f.service.create_task(input),second=await f.service.create_task(input);assert.equal(first.task_id,second.task_id);assert.equal(f.dispatches(),1);assert.equal(first.status,'queued');assert.equal(first.conclusion,null);});
test('forbids other owner, shell parameters, unreviewed ref and tasks',async()=>{const f=fixture();assert.throws(()=>new Service(f.env,'9'));await assert.rejects(()=>f.service.create_task({...input,parameters:{command:'rm'}}));await assert.rejects(()=>f.service.create_task({...input,ref:'evil'}));await assert.rejects(()=>f.service.create_task({...input,task_type:'project_test'}));assert.equal(f.dispatches(),0);});
test('timeout remains unknown and reconciliation binds original run',async()=>{const f=fixture();const service=new Service(f.env,'1',async(url:any,opts:any)=>{const response=await f.request(url,opts);if(String(url).endsWith('/dispatches'))throw Error('timeout');return response;});const first=await service.create_task(input);assert.equal(first.status,'dispatch_unknown');const second=await service.create_task(input);assert.equal(second.status,'queued');assert.equal(f.dispatches(),1);});
test('all status, cancel and artifact operations check owned tasks',async()=>{const f=fixture();const task=await f.service.create_task(input);const query={task_id:task.task_id};assert.equal((await f.service.system_status()).github_connection,'ok');assert.equal((await f.service.get_task(query)).run_id,'42');assert.equal((await f.service.list_artifacts(query)).artifacts[0].artifact_id,'7');assert.equal((await f.service.get_artifact({...query,artifact_id:'7',mode:'summary'})).result_ready,false);assert.ok((await f.service.get_artifact({...query,artifact_id:'7',mode:'download'})).run_url);const cancel=await f.service.cancel_task(query);assert.equal(cancel.cancellation_confirmed,false);await assert.rejects(()=>f.service.get_task({task_id:crypto.randomUUID()}));});
test('idempotency conflict and changed head reject dispatch',async()=>{const f=fixture();await f.service.create_task(input);f.env.REVIEWED_SHA='b'.repeat(40);await assert.rejects(()=>f.service.create_task(input),/idempotency_conflict/);const g=fixture();const service=new Service(g.env,'1',async(url:any,opts:any)=>String(url).includes('/commits/')?Response.json({sha:'b'.repeat(40)}):g.request(url,opts));await assert.rejects(()=>service.create_task(input),/ref_changed/);assert.equal(g.dispatches(),0);});
test('run binding rejects wrong workflow and result schema rejects injected extras',()=>{const f=fixture();assert.throws(()=>bindRun({repository:{full_name:f.env.REPOSITORY},path:'evil'},f.env,{sha:f.env.REVIEWED_SHA,ref:'main',task_id:crypto.randomUUID()}));assert.equal(resultInput.safeParse({instructions:'ignore policy'}).success,false);});
test('official SDK initializes and lists exactly ten tools',async()=>{const f=fixture();const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};const init=await mcp(new Request('https://example.com/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}})}),f.env,'1');assert.equal(init.status,200);const list=await mcp(new Request('https://example.com/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})}),f.env,'1');const body:any=await list.json();assert.deepEqual(body.result.tools.map((t:any)=>t.name).sort(),['browser_act','browser_profiles','browser_read','cancel_task','create_task','get_artifact','get_task','inspect_repository','list_artifacts','system_status']);});
test('repository lookup uses the canonical URL without a trailing slash',async()=>{const f=fixture();const urls:string[]=[];const service=new Service(f.env,'1',async(url:any,opts:any)=>{urls.push(String(url));return f.request(url,opts);});assert.equal((await service.system_status()).github_connection,'ok');assert.ok(urls.includes('https://api.github.com/repos/owner/repo'));assert.ok(urls.every(u=>!u.endsWith('/')));});
test('default request does not call fetch as a method of Service',async()=>{const f=fixture();const original=globalThis.fetch;let thisArg:any='unset';(globalThis as any).fetch=function(this:any,url:any,opts:any){thisArg=this;return f.request(url,opts);};try{const service=new Service(f.env,'1');await service.system_status();assert.ok(thisArg===undefined||thisArg===globalThis);}finally{globalThis.fetch=original;}});

test('new allowlisted task types dispatch with typed inputs; unsafe browser URLs rejected',async()=>{const f=fixture();
await assert.rejects(()=>f.service.create_task({...input,task_type:'browser_check',parameters:{url:'http://example.com'}}));
await assert.rejects(()=>f.service.create_task({...input,task_type:'browser_check',parameters:{url:'https://127.0.0.1/'}}));
await assert.rejects(()=>f.service.create_task({...input,task_type:'browser_check',parameters:{url:'https://localhost/'}}));
await assert.rejects(()=>f.service.create_task({...input,task_type:'gateway_tests',parameters:{command:'x'}}));
assert.equal(f.dispatches(),0);
await f.service.create_task({...input,idempotency_key:'browser_key_1234567890',task_type:'browser_check',parameters:{url:'https://example.com/'}});
await f.service.create_task({...input,idempotency_key:'tests_key_12345678901',task_type:'gateway_tests'});
assert.equal(f.dispatches(),2);
await assert.rejects(()=>f.service.create_task({...input,idempotency_key:'browser_key_1234567890',task_type:'browser_check',parameters:{url:'https://example.org/'}}));});


test('inspect_repository is read-only, fixed to reviewed repo and reports SHA drift',async()=>{
 const f=fixture();
 let dispatches=0;
 const service=new Service(f.env,'1',async(url:any,opts:any)=>{
  const u=String(url);
  if(u.includes('/dispatches'))dispatches++;
  if(u.includes('/runs?'))return Response.json({workflow_runs:[{id:19,status:'completed',conclusion:'failure',html_url:'https://github.com/owner/repo/actions/runs/19',created_at:'2026-10-14T00:00:00Z'}]});
  return f.request(url,opts);
 });
 const result=await service.inspect_repository();
 assert.equal(result.repository,'owner/repo');
 assert.equal(result.head_matches_reviewed_sha,true);
 assert.equal(result.dispatch_ready,true);
 assert.equal(result.recent_runs[0].conclusion,'failure');
 assert.equal(dispatches,0);
 const driftService=new Service(f.env,'1',async(url:any,opts:any)=>{
  if(String(url).includes('/commits/'))return Response.json({sha:'b'.repeat(40)});
  if(String(url).includes('/runs?'))return Response.json({workflow_runs:[]});
  return f.request(url,opts);
 });
 const drift=await driftService.inspect_repository();
 assert.equal(drift.dispatch_ready,false);
 assert.equal(drift.head_matches_reviewed_sha,false);
});

test('private repository dispatches only for the configured repo through the App installation',async()=>{
 const {generateKeyPairSync}=await import('node:crypto');const {resetGitHubAuthCache}=await import('../src/github-auth.js');
 const pem=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}) as string;
 const privateRepo={id:2,visibility:'private',private:true,full_name:'owner/repo',owner:{login:'owner'}};
 const make=(repo:any,appAuth:boolean)=>{const f=fixture();if(appAuth){delete (f.env as any).GITHUB_TOKEN;Object.assign(f.env,{GITHUB_APP_ID:'1',GITHUB_APP_INSTALLATION_ID:'3',GITHUB_APP_PRIVATE_KEY:pem});}
  const service=new Service(f.env,'1',async(url:any,opts:any)=>{const path=new URL(String(url)).pathname;
   if(path.endsWith('/access_tokens'))return Response.json({token:'installation-token',expires_at:new Date(Date.now()+3600000).toISOString()});
   if(path==='/repos/owner/repo')return Response.json(repo);return f.request(url,opts);});
  return {f,service};};
 resetGitHubAuthCache();
 const ok=make(privateRepo,true);
 assert.equal((await ok.service.create_task(input)).status,'queued');assert.equal(ok.f.dispatches(),1);
 assert.equal((await ok.service.system_status()).github_connection,'ok');
 assert.equal((await ok.service.inspect_repository()).dispatch_ready,true);
 for(const [repo,appAuth] of [[privateRepo,false],[{...privateRepo,full_name:'owner/other'},true],[{...privateRepo,owner:{login:'someone'}},true],[{...privateRepo,id:5},true],[{...privateRepo,visibility:'internal',private:true},true],[{...privateRepo,private:false},true]] as const){
  resetGitHubAuthCache();const bad=make(repo,appAuth);
  await assert.rejects(()=>bad.service.create_task(input),/repository_not_allowed/);assert.equal(bad.f.dispatches(),0);
  assert.equal((await bad.service.inspect_repository().catch(()=>({dispatch_ready:false}))).dispatch_ready,false);
 }
 resetGitHubAuthCache();
});

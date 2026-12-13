import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
const exec=promisify(execFile);
const sha='f14f19666c6209291571bdb62e6dc53418a50922';
let state={engine:'gstack',upstream_sha:sha,probe_version:2,status:'starting',passed:false};
const target='https://example.com/';
function memory(){try{return Number(fs.readFileSync('/sys/fs/cgroup/memory.current','utf8').trim())}catch{return null}}
async function cli(args){return exec('bun',['run','browse/src/cli.ts',...args],{cwd:'/opt/gstack',timeout:45000,maxBuffer:1024*1024,env:process.env})}
function summary(s){return {bytes:Buffer.byteLength(s),expected_text:s.includes('Example Domain'),blank:s.includes('about:blank'),error_page:s.includes('chrome-error:'),expected_url:s.includes(target),blocked:/blocked|denied|not allowed|ERR_/.test(s)}}
async function run(){
 const start=Date.now(),diagnostics={};
 let stage='navigate';
 try{
  diagnostics.goto=summary((await cli(['goto',target])).stdout);
  stage='read_first';
  diagnostics.text_first=summary((await cli(['text'])).stdout);
  stage='url';
  diagnostics.url=summary((await cli(['url'])).stdout);
  stage='title';
  diagnostics.title=summary((await cli(['js','document.title'])).stdout);
  await delay(2000);
  stage='snapshot';
  diagnostics.snapshot=summary((await cli(['snapshot'])).stdout);
  stage='read_second';
  diagnostics.text_second=summary((await cli(['text'])).stdout);
  stage='verify';
  const pageVerified=diagnostics.url.expected_url&&diagnostics.title.expected_text&&(diagnostics.text_second.expected_text||diagnostics.snapshot.expected_text);
  const passed=pageVerified&&diagnostics.text_first.expected_text;
  state={...state,status:passed?'passed':'failed',passed,page_verified:pageVerified,stage,diagnostics,elapsed_ms:Date.now()-start,memory_bytes:memory()};
 }catch(e){state={...state,status:'failed',passed:false,stage,diagnostics,exit_code:typeof e.code==='number'?e.code:null,timeout:e.killed===true,elapsed_ms:Date.now()-start,memory_bytes:memory()};}
 finally {try{await cli(['stop']);state.stop='completed'}catch{state.stop='unverified'}console.log(JSON.stringify(state));}
}
const server=http.createServer((req,res)=>{
 if(req.method!=='GET'||!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>{void run()});

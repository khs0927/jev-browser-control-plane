import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
const exec=promisify(execFile);
const sha='f14f19666c6209291571bdb62e6dc53418a50922';
const target='https://zium-gstack-probe.onrender.com/fixture';
const marker='ZIUM GSTACK FIXTURE V3';
const fixture='<!doctype html><html lang="en"><meta charset="utf-8"><title>ZIUM GSTACK FIXTURE V3</title><h1>ZIUM GSTACK FIXTURE V3</h1><label for="number">Number</label><input id="number" type="number"><button id="apply" type="button" onclick="document.getElementById(\'result\').textContent=String(Number(document.getElementById(\'number\').value)+1)">Apply</button><output id="result">pending</output></html>';
let state={engine:'gstack',upstream_sha:sha,probe_version:3,status:'ready',passed:false};
let started=false;
function memory(){try{return Number(fs.readFileSync('/sys/fs/cgroup/memory.current','utf8').trim())}catch{return null}}
async function cli(args){return exec('bun',['run','browse/src/cli.ts',...args],{cwd:'/opt/gstack',timeout:40000,maxBuffer:256*1024,env:{...process.env,BROWSE_SESSION:'zium-fixture-v3',BROWSE_PARENT_PID:'0'}})}
function check(s,expected){return {bytes:Buffer.byteLength(s),matched:s.includes(expected)}}
async function run(){
 const start=Date.now(),checks={};let stage='navigate';
 state={...state,status:'running'};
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
 finally{try{await cli(['stop']);state.stop='completed'}catch{state.stop='unverified'}console.log(JSON.stringify(state));}
}
const server=http.createServer((req,res)=>{
 if(req.method!=='GET'){res.writeHead(404);return res.end()}
 if(req.url==='/fixture'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fixture)}
 if(!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 if(req.url==='/probe'&&!started){started=true;void run();}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0');

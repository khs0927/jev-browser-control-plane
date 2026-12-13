import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
const exec=promisify(execFile);
const sha='f14f19666c6209291571bdb62e6dc53418a50922';
let state={engine:'gstack',upstream_sha:sha,status:'starting',passed:false};
function memory(){try{return Number(fs.readFileSync('/sys/fs/cgroup/memory.current','utf8').trim())}catch{return null}}
async function cli(args){return exec('bun',['run','browse/src/cli.ts',...args],{cwd:'/opt/gstack',timeout:60000,maxBuffer:1024*1024,env:process.env})}
async function run(){
 const start=Date.now();
 let stage='navigate';
 try{
  await cli(['goto','https://example.com']);
  stage='read';
  const {stdout}=await cli(['text']);
  if(!stdout.includes('Example Domain'))throw Error('unexpected_public_page');
  state={...state,status:'passed',passed:true,stage:'read',elapsed_ms:Date.now()-start,memory_bytes:memory()};
 }catch(e){state={...state,status:'failed',passed:false,stage,exit_code:typeof e.code==='number'?e.code:null,timeout:e.killed===true,elapsed_ms:Date.now()-start,memory_bytes:memory()};}
 finally {try{await cli(['stop']);state.stop='completed'}catch{state.stop='unverified'}}
}
const server=http.createServer((req,res)=>{
 if(req.method!=='GET'||!['/','/health','/probe'].includes(req.url)){res.writeHead(404);return res.end()}
 res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(state));
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>{void run()});

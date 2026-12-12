import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

/**
 * Strip JSONC comments (// and /* *\/) and trailing commas while preserving string literals.
 */
export function stripJsonc(input){
 let out='';
 let inString=false;
 let escaped=false;
 let inLineComment=false;
 let inBlockComment=false;
 for(let i=0;i<input.length;i++){
  const ch=input[i];
  const next=input[i+1];
  if(inLineComment){
   if(ch==='\n'){inLineComment=false;out+=ch;}
   continue;
  }
  if(inBlockComment){
   if(ch==='*'&&next==='/'){inBlockComment=false;i++;continue;}
   if(ch==='\n')out+=ch;
   continue;
  }
  if(inString){
   out+=ch;
   if(escaped){escaped=false;}
   else if(ch==='\\'){escaped=true;}
   else if(ch==='"'){inString=false;}
   continue;
  }
  if(ch==='"'){inString=true;out+=ch;continue;}
  if(ch==='/'&&next==='/'){inLineComment=true;i++;continue;}
  if(ch==='/'&&next==='*'){inBlockComment=true;i++;continue;}
  out+=ch;
 }
 if(inBlockComment)throw Error('Unterminated block comment in wrangler.jsonc');
 // Remove trailing commas before closing } or ] outside strings.
 let clean='';
 inString=false;
 escaped=false;
 for(let i=0;i<out.length;i++){
  const ch=out[i];
  if(inString){
   clean+=ch;
   if(escaped){escaped=false;}
   else if(ch==='\\'){escaped=true;}
   else if(ch==='"'){inString=false;}
   continue;
  }
  if(ch==='"'){inString=true;clean+=ch;continue;}
  if(ch===','){
   let j=i+1;
   while(j<out.length&&/\s/.test(out[j]))j++;
   if(out[j]==='}'||out[j]===']')continue;
  }
  clean+=ch;
 }
 return clean;
}

export function buildDeployConfig(jsoncText,env){
 const D1_ID=env.D1_ID?.trim()??'';
 const KV_ID=env.KV_ID?.trim()??'';
 const PUBLIC_URL_RAW=env.PUBLIC_URL?.trim()??'';
 const REVIEWED_SHA=env.REVIEWED_SHA?.trim()??'';
 if(!D1_ID||!KV_ID||!PUBLIC_URL_RAW||!REVIEWED_SHA){
  throw Error('Provisioned D1, OAuth KV, public URL and reviewed SHA required');
 }
 let parsedUrl;
 try{parsedUrl=new URL(PUBLIC_URL_RAW);}catch{throw Error('Invalid reviewed SHA or public URL');}
 if(
  !/^[a-f0-9]{40}$/.test(REVIEWED_SHA)||
  parsedUrl.protocol!=='https:'||
  parsedUrl.username||
  parsedUrl.password||
  parsedUrl.search||
  parsedUrl.hash||
  (parsedUrl.pathname&&parsedUrl.pathname!=='/')
 ){
  throw Error('Invalid reviewed SHA or public URL');
 }
 const PUBLIC_URL=parsedUrl.origin;
 const config=JSON.parse(stripJsonc(jsoncText));
 if(!config||typeof config!=='object'||Array.isArray(config)){
  throw Error('Invalid wrangler.jsonc root object');
 }
 if(!config.vars||typeof config.vars!=='object'||Array.isArray(config.vars)){
  config.vars={};
 }
 config.vars.PUBLIC_URL=PUBLIC_URL;
 config.vars.REVIEWED_SHA=REVIEWED_SHA;
 config.d1_databases=[{binding:'DB',database_name:'mobile-work-gateway',database_id:D1_ID,migrations_dir:'migrations'}];
 config.kv_namespaces=[{binding:'OAUTH_KV',id:KV_ID}];
 return config;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const config=buildDeployConfig(readFileSync('wrangler.jsonc','utf8'),process.env);
 writeFileSync('wrangler.deploy.json',JSON.stringify(config,null,2)+'\n');
}

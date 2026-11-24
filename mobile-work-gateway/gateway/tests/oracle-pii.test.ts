import test from 'node:test';
import assert from 'node:assert/strict';
import {scanOracleText} from '../src/oracle-pii.js';
import type {Env} from '../src/types.js';

const env={ORCH_SECURITY_ENABLED:'true',
 ORCH_SECURITY_URL:'https://oracle.example.invalid/webhook/test/orch/v1/dispatch',
 ORCH_SECURITY_API_KEY:'TEST_ONLY_NOT_REAL'} as Env;
const ok={status:'ok',action:'security_scan',verdict:'allowed',rule_based_only:true,raw_values_returned:false};

test('safe response returns only metadata and authenticates to Oracle',async()=>{
 const mock=(async (input:RequestInfo|URL,init?:RequestInit)=>{
  assert.equal(String(input),env.ORCH_SECURITY_URL);
  assert.equal((init?.headers as Record<string,string>)['X-ORCH-API-KEY'],'TEST_ONLY_NOT_REAL');
  assert.equal(JSON.parse(String(init?.body)).context.action,'security_scan');
  return Response.json(ok);
 }) as typeof fetch;
 const r=await scanOracleText(env,'Normal CAD task',mock);
 assert.equal(r.allowed,true);
 assert.equal(JSON.stringify(r).includes('CAD task'),false);
});
test('sensitive text is not returned after 403',async()=>{
 const mock=(async()=>new Response('{}',{status:403})) as typeof fetch;
 const r=await scanOracleText(env,'nvapi-FAKE1234567890123456',mock);
 assert.equal(r.allowed,false);
 assert.equal(JSON.stringify(r).includes('FAKE123'),false);
});
test('malformed response must not pass',async()=>{
 const mock=(async()=>Response.json({verdict:'allowed'})) as typeof fetch;
 await assert.rejects(scanOracleText(env,'ordinary',mock),/oracle_pii_bad_response/);
});
test('missing key and disabled mode must not request',async()=>{
 for(const option of [{...env,ORCH_SECURITY_API_KEY:undefined},{...env,ORCH_SECURITY_ENABLED:'false'}]){
  await assert.rejects(scanOracleText(option as Env,'ordinary', (async()=>{throw Error('network called')}) as typeof fetch),/oracle_pii_not_configured/);
 }
});
test('network errors fail closed',async()=>{
 await assert.rejects(scanOracleText(env,'ordinary',(async()=>{throw Error('offline')}) as typeof fetch),/oracle_pii_unavailable/);
});
test('redirects and oversized inputs fail closed',async()=>{
 await assert.rejects(scanOracleText(env,'ordinary',(async()=>new Response('',{status:302})) as typeof fetch),/oracle_pii_http_error/);
 await assert.rejects(scanOracleText(env,'x'.repeat(10001)),/invalid_scan_input/);
});

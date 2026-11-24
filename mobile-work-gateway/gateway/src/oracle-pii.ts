/** Oracle n8n metadata-only, authenticated secret scan; no credential values in output. */
import type {Env} from './types.js';

export type OracleScan = {allowed:boolean; reason:string; rule_based_only:true; raw_values_returned:false};

export async function scanOracleText(env:Env, text:string,
  fetcher:typeof fetch = fetch): Promise<OracleScan> {
  if(env.ORCH_SECURITY_ENABLED!=='true' || !env.ORCH_SECURITY_URL || !env.ORCH_SECURITY_API_KEY)
    throw Error('oracle_pii_not_configured');
  if(typeof text!=='string' || text.length<1 || text.length>10000)
    throw Error('invalid_scan_input');
  let url:URL;
  try{url=new URL(env.ORCH_SECURITY_URL)}catch{throw Error('invalid_scan_endpoint')}
  if(url.protocol!=='https:' || url.username || url.password || url.hash || url.search ||
     !url.pathname.endsWith('/orch/v1/dispatch'))throw Error('invalid_scan_endpoint');
  let response:Response;
  try {
    response=await fetcher(url.href,{
      method:'POST',
      redirect:'manual',
      headers:{'Content-Type':'application/json',Accept:'application/json','X-ORCH-API-KEY':env.ORCH_SECURITY_API_KEY},
      body:JSON.stringify({task:text,context:{action:'security_scan'}}),
      signal:AbortSignal.timeout(9000)
    });
  }catch{throw Error('oracle_pii_unavailable')}
  if(response.status===403)return {allowed:false,reason:'sensitive_content',rule_based_only:true,raw_values_returned:false};
  if(response.status!==200)throw Error('oracle_pii_http_error');
  let body:unknown;
  try{body=await response.json()}catch{throw Error('oracle_pii_bad_response')}
  if(!body || typeof body!=='object')throw Error('oracle_pii_bad_response');
  const result=body as Record<string,unknown>;
  if(result.status!=='ok' || result.action!=='security_scan' || result.verdict!=='allowed' ||
     result.rule_based_only!==true || result.raw_values_returned!==false)
     throw Error('oracle_pii_bad_response');
  return {allowed:true,reason:'no_known_pattern',rule_based_only:true,raw_values_returned:false};
}

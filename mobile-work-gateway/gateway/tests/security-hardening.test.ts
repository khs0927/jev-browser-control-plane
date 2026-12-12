import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {createInput} from '../src/policy.js';
import {readInput} from '../src/browser.js';
import {getGitHubToken,resetGitHubAuthCache} from '../src/github-auth.js';
import {applyConsentSecurityHeaders} from '../src/oauth-consent.js';
import {graphifyPath} from '../src/graphify-snapshot.js';

const KEY='a'.repeat(20);

test('policy.ts rejects trailing-dot, reserved TLD, single-label, and non-443 URLs',()=>{
 for(const url of [
  'https://localhost./',
  'https://printer.local./',
  'https://service.internal./',
  'https://app.localhost/',
  'https://staging.test/',
  'https://bad.invalid/',
  'https://router.home.arpa/',
  'https://metadata/',
  'https://example.com:8443/',
  'http://example.com/',
 ]){
  assert.equal(
   createInput.safeParse({task_type:'browser_check',ref:'main',idempotency_key:KEY,parameters:{url}}).success,
   false,
   `expected policy to reject ${url}`
  );
 }
 assert.equal(
  createInput.safeParse({task_type:'browser_check',ref:'main',idempotency_key:KEY,parameters:{url:'https://example.com/'}}).success,
  true
 );
 assert.equal(
  createInput.safeParse({task_type:'browser_check',ref:'main',idempotency_key:KEY,parameters:{url:'https://example.com:443/path'}}).success,
  true
 );
});

test('browser.ts rejects trailing-dot, reserved TLD, and single-label hosts',()=>{
 for(const url of [
  'https://localhost./',
  'https://printer.local./',
  'https://service.internal./',
  'https://sub.localhost/',
  'https://demo.test/',
  'https://bad.invalid/',
  'https://nas.home.arpa/',
  'http://metadata/',
 ]){
  assert.equal(readInput.safeParse({url}).success,false,`expected browserUrl to reject ${url}`);
 }
 assert.equal(readInput.safeParse({url:'https://example.com/'}).success,true);
});

test('github-auth.ts scopes installation token cache by appId and installationId',async()=>{
 resetGitHubAuthCache();
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const pem=privateKey.export({type:'pkcs8',format:'pem'}).toString();
 let calls=0;
 const mockFetch=async(input:RequestInfo|URL)=>{
  calls++;
  const url=String(input);
  const inst=url.includes('/1001/')?'tok-1001':'tok-2002';
  return new Response(JSON.stringify({token:inst,expires_at:new Date(Date.now()+3600_000).toISOString()}),{status:201});
 };
 const t1=await getGitHubToken({GITHUB_APP_ID:'1',GITHUB_APP_INSTALLATION_ID:'1001',GITHUB_APP_PRIVATE_KEY:pem},mockFetch as typeof fetch);
 const t2=await getGitHubToken({GITHUB_APP_ID:'1',GITHUB_APP_INSTALLATION_ID:'1001',GITHUB_APP_PRIVATE_KEY:pem},mockFetch as typeof fetch);
 const t3=await getGitHubToken({GITHUB_APP_ID:'1',GITHUB_APP_INSTALLATION_ID:'2002',GITHUB_APP_PRIVATE_KEY:pem},mockFetch as typeof fetch);
 assert.equal(t1,'tok-1001');
 assert.equal(t2,'tok-1001');
 assert.equal(t3,'tok-2002');
 assert.equal(calls,2);
 resetGitHubAuthCache();
});

test('applyConsentSecurityHeaders sets clickjacking, CSP, and no-store headers',()=>{
 const h=new Headers({'Set-Cookie':'consent=1'});
 applyConsentSecurityHeaders(h);
 assert.equal(h.get('X-Frame-Options'),'DENY');
 assert.equal(h.get('X-Content-Type-Options'),'nosniff');
 assert.equal(h.get('Referrer-Policy'),'no-referrer');
 assert.equal(h.get('Cache-Control'),'no-store');
 assert.match(String(h.get('Content-Security-Policy')),/frame-ancestors 'none'/);
 assert.equal(h.get('Set-Cookie'),'consent=1');
});

test('graphifyPath respects maxHops boundary with O(V+E) depth tracking',()=>{
 const graph={
  nodes:[{id:'a'},{id:'b'},{id:'c'},{id:'d'}],
  edges:[{source:'a',target:'b'},{source:'b',target:'c'},{source:'c',target:'d'}],
 };
 const blocked=graphifyPath(graph,'a','d',2);
 assert.equal(blocked.found,false);
 const found=graphifyPath(graph,'a','d',3);
 assert.equal(found.found,true);
 assert.equal(found.hops,3);
});

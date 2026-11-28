import {test} from 'node:test';import assert from 'node:assert/strict';
import {rememberConsent,authFailure} from '../src/oauth-consent.js';
test('rememberConsent needs a 32+ char secret',()=>{
 assert.equal(rememberConsent({}),undefined);
 assert.equal(rememberConsent({CONSENT_SECRET:'short'}),undefined);
 const remembered=rememberConsent({CONSENT_SECRET:'a'.repeat(32)});
 assert.equal(remembered?.subject,'owner');
 assert.equal(remembered?.maxAgeSeconds,30*24*60*60);
});
test('authFailure redirects when the client redirect was validated',()=>{
 const response=authFailure({name:'AuthorizationError',code:'access_denied',redirectTo:'https://chatgpt.com/connector_platform_oauth_redirect?error=access_denied'},'/authorize');
 assert.equal(response.status,302);
 assert.ok(String(response.headers.get('Location')).startsWith('https://chatgpt.com/'));
});
test('authFailure renders validated errors locally without redirect',()=>{
 const response=authFailure({name:'AuthorizationError',code:'invalid_scope',description:'unsupported scope'},'/authorize');
 assert.equal(response.status,400);
 assert.equal(response.headers.get('Location'),null);
});
test('authFailure keeps client-verification failures generic',()=>{
 const response=authFailure({name:'CimdFetchError',reason:'fetch_failed'},'/authorize');
 assert.equal(response.status,400);
});
test('authFailure surfaces unknown failures as 500, never silently',async()=>{
 const response=authFailure(new TypeError('boom'),'/mcp');
 assert.equal(response.status,500);
 assert.equal(await response.text(),'authorization_unavailable');
});

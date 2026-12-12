import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,join} from 'node:path';
import {stripJsonc,buildDeployConfig} from './deploy-config.mjs';

const HERE=dirname(fileURLToPath(import.meta.url));
const WRANGLER_PATH=join(HERE,'..','gateway','wrangler.jsonc');
const VALID_ENV={
 D1_ID:'11111111-2222-3333-4444-555555555555',
 KV_ID:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
 PUBLIC_URL:'https://gateway.example.com/',
 REVIEWED_SHA:'a'.repeat(40),
};

test('stripJsonc removes line/block comments and trailing commas while preserving URL strings',()=>{
 const raw=`{
  // Secrets are configured via wrangler secret put
  "name": "mobile-work-gateway",
  /* Multi-line
     block comment */
  "url": "https://example.com//path/*not-comment*/",
  "escaped": "quote \\" // still string",
  "list": [1, 2,],
 }`;
 const parsed=JSON.parse(stripJsonc(raw));
 assert.equal(parsed.name,'mobile-work-gateway');
 assert.equal(parsed.url,'https://example.com//path/*not-comment*/');
 assert.equal(parsed.escaped,'quote " // still string');
 assert.deepEqual(parsed.list,[1,2]);
});

test('stripJsonc rejects unterminated block comments',()=>{
 assert.throws(()=>stripJsonc('{"a":1 /* unterminated'),/Unterminated block comment/);
});

test('buildDeployConfig parses actual repository wrangler.jsonc and normalizes PUBLIC_URL',()=>{
 const raw=readFileSync(WRANGLER_PATH,'utf8');
 const cfg=buildDeployConfig(raw,VALID_ENV);
 assert.equal(cfg.name,'mobile-work-gateway');
 assert.equal(cfg.vars.PUBLIC_URL,'https://gateway.example.com');
 assert.equal(cfg.vars.REVIEWED_SHA,VALID_ENV.REVIEWED_SHA);
 assert.equal(cfg.d1_databases[0].database_id,VALID_ENV.D1_ID);
 assert.equal(cfg.kv_namespaces[0].id,VALID_ENV.KV_ID);
});

test('buildDeployConfig parses commented wrangler.jsonc without failing',()=>{
 const raw=`// Comment header\n`+readFileSync(WRANGLER_PATH,'utf8').replace('"vars": {','"vars": { /* inline */');
 const cfg=buildDeployConfig(raw,VALID_ENV);
 assert.equal(cfg.vars.PUBLIC_URL,'https://gateway.example.com');
});

test('buildDeployConfig fails closed on invalid env inputs',()=>{
 const raw=readFileSync(WRANGLER_PATH,'utf8');
 assert.throws(()=>buildDeployConfig(raw,{...VALID_ENV,D1_ID:''}),/required/);
 assert.throws(()=>buildDeployConfig(raw,{...VALID_ENV,REVIEWED_SHA:'not-a-sha'}),/Invalid reviewed SHA/);
 assert.throws(()=>buildDeployConfig(raw,{...VALID_ENV,PUBLIC_URL:'http://gateway.example.com'}),/Invalid reviewed SHA/);
 assert.throws(()=>buildDeployConfig(raw,{...VALID_ENV,PUBLIC_URL:'https://user:pass@gateway.example.com'}),/Invalid reviewed SHA/);
 assert.throws(()=>buildDeployConfig(raw,{...VALID_ENV,PUBLIC_URL:'https://gateway.example.com/subpath'}),/Invalid reviewed SHA/);
});

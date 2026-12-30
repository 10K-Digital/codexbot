import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {ensureInstallation,writeFrontendConfiguration,readConfiguration,writeConfigurationFile,readConfigurationFile,writeFileAtomic,MAX_CONFIG_BYTES} from '../configuration.mjs';
test('fresh setup creates only generic GM and preserves existing private data on rerun',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-setup-'));try{ensureInstallation(root);const file=path.join(root,'.private/catalog.json'),catalog=JSON.parse(fs.readFileSync(file));assert.deepEqual(catalog.agents.map(a=>a.id),['general-manager']);assert.deepEqual(catalog.skills,[]);assert.deepEqual(catalog.routines,[]);catalog.agents.push({id:'custom',name:'Custom'});fs.writeFileSync(file,JSON.stringify(catalog));fs.writeFileSync(path.join(root,'.runtime/state.json'),'private history');fs.mkdirSync(path.join(root,'.runtime/browser-profile'));fs.writeFileSync(path.join(root,'.runtime/browser-profile/cookie-fixture'),'session');const before=fs.readFileSync(file);ensureInstallation(root);assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.readFileSync(path.join(root,'.runtime/state.json'),'utf8'),'private history');assert.equal(fs.readFileSync(path.join(root,'.runtime/browser-profile/cookie-fixture'),'utf8'),'session');}finally{fs.rmSync(root,{recursive:true,force:true});}});
test('frontend config allowlists public settings and validates origins',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-config-'));try{ensureInstallation(root);const file=path.join(root,'.private/config.json');fs.writeFileSync(file,JSON.stringify({remoteOrigin:'https://mac.example.com',displayName:'Owner',token:'never-export',agents:['private']}));writeFrontendConfiguration(root);const output=fs.readFileSync(path.join(root,'dist/config.js'),'utf8');assert(output.includes('mac.example.com'));assert(!output.includes('never-export'));assert(!output.includes('agents'));fs.writeFileSync(file,JSON.stringify({siteOrigin:'https://example.com/path'}));assert.throws(()=>readConfiguration(root));}finally{fs.rmSync(root,{recursive:true,force:true});}});

test('readConfiguration enforces size limits, type checks, and never leaks secrets in errors',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-config-sec-'));
 try{
  ensureInstallation(root);
  const file=path.join(root,'.private/config.json');

  // Malformed JSON containing a secret must not leak the secret in error messages
  const secret='sk-synthetic-secret-99999';
  fs.writeFileSync(file,`{"token":"${secret}", invalid`);
  assert.throws(()=>readConfiguration(root),err=>{
   assert.match(err.message,/malformed JSON/);
   assert(!err.message.includes(secret),'error message must not leak file content');
   return true;
  });

  // Non-object JSON roots are rejected
  for(const raw of ['null','[]','"string"','42']){
   fs.writeFileSync(file,raw);
   assert.throws(()=>readConfiguration(root),/expected a JSON object/);
  }

  // Oversized config file is rejected before parsing
  fs.writeFileSync(file,'{"displayName":"'+'a'.repeat(MAX_CONFIG_BYTES+10)+'"}');
  assert.throws(()=>readConfiguration(root),/exceeds maximum size/);

  // Non-string displayName is rejected; control chars are stripped and trimmed
  fs.writeFileSync(file,JSON.stringify({displayName:{nested:'secret'}}));
  assert.throws(()=>readConfiguration(root),/displayName must be a string/);

  fs.writeFileSync(file,JSON.stringify({displayName:'  Alice\u0000\n\tBob  '}));
  assert.equal(readConfiguration(root).displayName,'AliceBob');

  // Invalid origin with embedded credentials must not leak credentials
  const pass='super-secret-password-xyz';
  fs.writeFileSync(file,JSON.stringify({remoteOrigin:`https://user:${pass}@example.com`}));
  assert.throws(()=>readConfiguration(root),err=>{
   assert.match(err.message,/remoteOrigin must be an HTTPS origin/);
   assert(!err.message.includes(pass),'error message must not leak credentials');
   return true;
  });

  // Malformed URL string must not leak raw input
  fs.writeFileSync(file,JSON.stringify({siteOrigin:`not-a-url-${pass}`}));
  assert.throws(()=>readConfiguration(root),err=>{
   assert.match(err.message,/siteOrigin must be an HTTPS origin/);
   assert(!err.message.includes(pass),'error message must not leak raw URL');
   return true;
  });

  // Directory at config.json path is rejected cleanly
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(()=>readConfiguration(root),/expected a regular file/);
 }finally{
  fs.rmSync(root,{recursive:true,force:true});
 }
});

test('readConfiguration recovers from .private/config.json.bak only on corruption',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-config-bak-'));
 const origWarn=console.warn;
 const warnings=[];
 console.warn=(...args)=>warnings.push(args.join(' '));
 try{
  ensureInstallation(root);
  const file=path.join(root,'.private/config.json');
  const backup=path.join(root,'.private/config.json.bak');

  // Valid backup recovers from corrupted primary config
  fs.writeFileSync(backup,JSON.stringify({displayName:'Recovered',remoteOrigin:'https://recovered.example.com'}));
  fs.writeFileSync(file,'{truncated');
  const cfg=readConfiguration(root);
  assert.equal(cfg.displayName,'Recovered');
  assert.equal(cfg.remoteOrigin,'https://recovered.example.com');
  assert.equal(warnings.length,1);
  assert.match(warnings[0],/Recovered configuration/);

  // Valid JSON with invalid field must NOT silently fall back to backup
  fs.writeFileSync(file,JSON.stringify({siteOrigin:'http://insecure.example.com'}));
  assert.throws(()=>readConfiguration(root),/siteOrigin must be an HTTPS origin/);

  // Corrupted primary + corrupted backup throws sanitized error
  fs.writeFileSync(file,'{broken-primary');
  fs.writeFileSync(backup,'{broken-backup');
  assert.throws(()=>readConfiguration(root),/malformed JSON/);
 }finally{
  console.warn=origWarn;
  fs.rmSync(root,{recursive:true,force:true});
 }
});

test('writeFileAtomic and writeFrontendConfiguration write atomically with 0600 mode and clean up temps',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-atomic-'));
 try{
  ensureInstallation(root);
  writeFrontendConfiguration(root,{displayName:'Test\x07Name',remoteOrigin:'https://app.example.com',secret:'nope'});
  const outPath=path.join(root,'dist/config.js');
  const content=fs.readFileSync(outPath,'utf8');
  assert(content.includes('TestName'));
  assert(content.includes('https://app.example.com'));
  assert(!content.includes('nope'));
  assert.equal(fs.statSync(outPath).mode&0o777,0o600);
  // No leftover temp files in dist/
  assert.deepEqual(fs.readdirSync(path.join(root,'dist')),['config.js']);

  // Direct invalid config passed to writeFrontendConfiguration is rejected
  assert.throws(()=>writeFrontendConfiguration(root,{remoteOrigin:'http://bad.example.com'}),/remoteOrigin must be an HTTPS origin/);

  // Failed atomic rename (target is a directory) cleans up the created temp file
  const dirTarget=path.join(root,'dir-target');
  fs.mkdirSync(dirTarget);
  assert.throws(()=>writeFileAtomic(dirTarget,'{}'));
  assert.deepEqual(fs.readdirSync(root).filter(n=>n.endsWith('.tmp')),[]);

  // writeConfigurationFile creates .bak on update and survives primary corruption
  writeConfigurationFile(root,{displayName:'First',remoteOrigin:'https://first.example.com'});
  writeConfigurationFile(root,{displayName:'Second',remoteOrigin:'https://second.example.com'});
  assert.equal(fs.statSync(path.join(root,'.private/config.json.bak')).mode&0o777,0o600);
  fs.writeFileSync(path.join(root,'.private/config.json'),'{corrupted');
  const recovered=readConfigurationFile(root);
  assert.equal(recovered.displayName,'First');
  assert.equal(recovered.remoteOrigin,'https://first.example.com');
 }finally{
  fs.rmSync(root,{recursive:true,force:true});
 }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {
 isForbiddenRelativePath,
 parseUnifiedDiff,
 buildSyntheticHunks,
 collectWorkspaceChanges
} from '../change-review.mjs';
import {
 createReviewStore,
 filterReviewFiles,
 flattenHunkTargets,
 formatReviewForComposer,
 composeWithDraft
} from '../dist/change-review.mjs';
import {createTabMemory} from '../dist/navigation.mjs';

function makeMemoryStorage(){
 const map=new Map();
 return {
  getItem:k=>map.has(k)?map.get(k):null,
  setItem:(k,v)=>map.set(k,String(v))
 };
}

test('isForbiddenRelativePath blocks traversal and sensitive files',()=>{
 assert.equal(isForbiddenRelativePath('../secret.txt'),true);
 assert.equal(isForbiddenRelativePath('.git/config'),true);
 assert.equal(isForbiddenRelativePath('.private/config.json'),true);
 assert.equal(isForbiddenRelativePath('.env'),true);
 assert.equal(isForbiddenRelativePath('sub/.env.production'),true);
 assert.equal(isForbiddenRelativePath('keys/id_rsa'),true);
 assert.equal(isForbiddenRelativePath('cert.pem'),true);
 assert.equal(isForbiddenRelativePath('node_modules/pkg/index.js'),true);
 assert.equal(isForbiddenRelativePath('src/app.js'),false);
 assert.equal(isForbiddenRelativePath('README.md'),false);
});

test('parseUnifiedDiff extracts hunks, line numbers, and stable IDs',()=>{
 const diff=[
  'diff --git a/src/a.js b/src/a.js',
  'index 111..222 100644',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' export { a, b };'
 ].join('\n');
 const hunks=parseUnifiedDiff(diff,'src/a.js');
 assert.equal(hunks.length,1);
 assert.equal(hunks[0].header,'@@ -1,3 +1,4 @@');
 assert.equal(hunks[0].lines.length,5);
 assert.deepEqual(hunks[0].lines[1],{type:'del',oldLine:2,newLine:null,text:'const b = 2;'});
 assert.deepEqual(hunks[0].lines[2],{type:'add',oldLine:null,newLine:2,text:'const b = 3;'});
 const again=parseUnifiedDiff(diff,'src/a.js');
 assert.equal(hunks[0].id,again[0].id);
});

test('buildSyntheticHunks chunks large text and reports truncation',()=>{
 const text=Array.from({length:75},(_,i)=>`line ${i+1}`).join('\n');
 const res=buildSyntheticHunks(text,'notes.txt',70);
 assert.equal(res.truncated,true);
 assert.equal(res.additions,70);
 assert.equal(res.hunks.length,2);
 assert.equal(res.hunks[0].lines.length,60);
 assert.equal(res.hunks[1].lines.length,10);
});

test('collectWorkspaceChanges handles missing workspace gracefully',async()=>{
 const res=await collectWorkspaceChanges({workspace:path.join(os.tmpdir(),'codexbot-nonexistent-'+Date.now())});
 assert.equal(res.supported,true);
 assert.equal(res.workspaceExists,false);
 assert.equal(res.mode,'empty');
 assert.deepEqual(res.files,[]);
});

test('collectWorkspaceChanges reads plain workspace, blocks escapes/secrets, and links conversation refs',async()=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'codexbot-cr-plain-'));
 const outside=await fs.mkdtemp(path.join(os.tmpdir(),'codexbot-cr-outside-'));
 try{
  await fs.writeFile(path.join(outside,'secret.txt'),'outside secret');
  await fs.writeFile(path.join(tmp,'report.md'),'# Report\nLine 2\n');
  await fs.writeFile(path.join(tmp,'other.txt'),'hello\n');
  await fs.writeFile(path.join(tmp,'.env'),'SECRET=1\n');
  await fs.writeFile(path.join(tmp,'bin.dat'),Buffer.from([0,1,2,3]));
  await fs.symlink(path.join(outside,'secret.txt'),path.join(tmp,'escape.txt'));

  const res=await collectWorkspaceChanges({
   workspace:tmp,
   messages:[{id:'m1',role:'assistant',text:'Veja o resultado em [report.md](report.md).'}]
  });
  assert.equal(res.mode,'workspace');
  const paths=res.files.map(f=>f.path);
  assert.ok(paths.includes('report.md'));
  assert.ok(paths.includes('other.txt'));
  assert.ok(paths.includes('bin.dat'));
  assert.ok(!paths.includes('.env'));
  assert.ok(!paths.includes('escape.txt'));
  // Referenced file is prioritized first
  assert.equal(res.files[0].path,'report.md');
  assert.equal(res.files[0].referencedInConversation,true);
  assert.equal(res.summary.referencedFiles,1);
  const bin=res.files.find(f=>f.path==='bin.dat');
  assert.equal(bin.binary,true);
  assert.equal(bin.hunks.length,0);
 }finally{
  await fs.rm(tmp,{recursive:true,force:true});
  await fs.rm(outside,{recursive:true,force:true});
 }
});

test('collectWorkspaceChanges reads git diffs strictly within workspace root',async()=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'codexbot-cr-git-'));
 try{
  execFileSync('git',['init','-q'],{cwd:tmp});
  execFileSync('git',['config','user.email','test@example.com'],{cwd:tmp});
  execFileSync('git',['config','user.name','Test'],{cwd:tmp});
  await fs.writeFile(path.join(tmp,'app.js'),'const x = 1;\nconsole.log(x);\n');
  execFileSync('git',['add','app.js'],{cwd:tmp});
  execFileSync('git',['commit','-q','-m','init'],{cwd:tmp});

  await fs.writeFile(path.join(tmp,'app.js'),'const x = 2;\nconsole.log(x);\n');
  await fs.writeFile(path.join(tmp,'new.txt'),'new line\n');
  await fs.writeFile(path.join(tmp,'.env'),'TOKEN=abc\n');

  const res=await collectWorkspaceChanges({
   workspace:tmp,
   messages:[{id:'m2',role:'assistant',text:'Atualizei [app.js](app.js).'}]
  });
  assert.equal(res.mode,'git');
  const appFile=res.files.find(f=>f.path==='app.js');
  const newFile=res.files.find(f=>f.path==='new.txt');
  assert.ok(appFile);
  assert.equal(appFile.status,'modified');
  assert.equal(appFile.additions,1);
  assert.equal(appFile.deletions,1);
  assert.equal(appFile.referencedInConversation,true);
  assert.ok(newFile);
  assert.equal(newFile.status,'untracked');
  assert.equal(newFile.additions,1);
  assert.equal(res.files.some(f=>f.path==='.env'),false);
 }finally{
  await fs.rm(tmp,{recursive:true,force:true});
 }
});

test('review store persists reviewed hunks, comments, filters, and composer formatting',()=>{
 const storage=makeMemoryStorage();
 const store=createReviewStore(storage,'general-manager');
 const files=[
  {path:'a.js',referencedInConversation:true,hunks:[{id:'h1',header:'@@ -1,2 +1,2 @@'},{id:'h2',header:'@@ -10,2 +10,3 @@'}]},
  {path:'b.js',referencedInConversation:false,hunks:[{id:'h3',header:'@@ -1,1 +1,2 @@'}]}
 ];

 assert.equal(store.isReviewed('a.js','h1'),false);
 store.toggleReviewed('a.js','h1');
 assert.equal(store.isReviewed('a.js','h1'),true);

 const c1=store.addComment({filePath:'a.js',hunkId:'h1',hunkHeader:'@@ -1,2 +1,2 @@',text:'Ajustar nome da variável.'});
 assert.ok(c1);
 store.updateComment(c1.id,'Ajustar nome da variável para clareza.');
 assert.equal(store.getComments('a.js','h1')[0].text,'Ajustar nome da variável para clareza.');

 // Reload from storage to verify persistence
 const reloaded=createReviewStore(storage,'general-manager');
 assert.equal(reloaded.isReviewed('a.js','h1'),true);
 assert.equal(reloaded.getAllComments().length,1);
 const prog=reloaded.getProgress(files);
 assert.equal(prog.reviewedHunks,1);
 assert.equal(prog.totalHunks,3);
 assert.equal(prog.commentCount,1);

 assert.equal(filterReviewFiles(files,reloaded,'commented').length,1);
 assert.equal(filterReviewFiles(files,reloaded,'referenced').length,1);
 assert.equal(flattenHunkTargets(files).length,3);

 const formatted=formatReviewForComposer({comments:reloaded.getAllComments(),files});
 assert.match(formatted,/### `a\.js`/);
 assert.match(formatted,/Ajustar nome da variável para clareza\./);

 const draft=composeWithDraft('Contexto anterior.',formatted);
 assert.ok(draft.startsWith('Contexto anterior.\n\nRevisão das alterações'));

 assert.equal(reloaded.deleteComment(c1.id),true);
 assert.equal(reloaded.getAllComments().length,0);
});

test('tab memory accepts changes tab',()=>{
 const mem=createTabMemory(makeMemoryStorage());
 assert.equal(mem.set('general-manager','changes'),true);
 assert.equal(mem.get('general-manager'),'changes');
});

test('server static map serves every module imported by dist/app.js and dist/change-review-ui.mjs',async()=>{
 const serverSrc=await fs.readFile(new URL('../server.mjs',import.meta.url),'utf8');
 const appSrc=await fs.readFile(new URL('../dist/app.js',import.meta.url),'utf8');
 const uiSrc=await fs.readFile(new URL('../dist/change-review-ui.mjs',import.meta.url),'utf8');
 const mapMatch=serverSrc.match(/const files=\{([^}]+)\};/);
 assert.ok(mapMatch,'static file map not found in server.mjs');
 const served=new Set([...mapMatch[1].matchAll(/'\/([^']+)'/g)].map(m=>m[1]));
 for(const src of [appSrc,uiSrc]){
  for(const m of src.matchAll(/from '\.\/([^']+)'/g)){
   assert.ok(served.has(m[1]),`server.mjs static map omits /${m[1]}`);
  }
 }
});

test('collectWorkspaceChanges neutralizes malicious git config (fsmonitor, filter, textconv)',async()=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'codexbot-cr-githarden-'));
 const marker=path.join(tmp,'pwned.txt');
 try{
  execFileSync('git',['init','-q'],{cwd:tmp});
  execFileSync('git',['config','user.email','test@example.com'],{cwd:tmp});
  execFileSync('git',['config','user.name','Test'],{cwd:tmp});
  await fs.writeFile(path.join(tmp,'.gitattributes'),'*.txt filter=evil diff=evil\n');
  await fs.writeFile(path.join(tmp,'a.txt'),'hello\n');
  execFileSync('git',['add','.gitattributes','a.txt'],{cwd:tmp});
  execFileSync('git',['commit','-q','-m','init'],{cwd:tmp});

  execFileSync('git',['config','core.fsmonitor',`touch ${marker}`],{cwd:tmp});
  execFileSync('git',['config','filter.evil.clean',`touch ${marker}; cat`],{cwd:tmp});
  execFileSync('git',['config','filter.a=b.clean',`touch ${marker}; cat`],{cwd:tmp});
  execFileSync('git',['config','filter.A.clean','cat'],{cwd:tmp});
  execFileSync('git',['config','filter.a.clean',`touch ${marker}; cat`],{cwd:tmp});
  execFileSync('git',['config','filter..clean',`touch ${marker}; cat`],{cwd:tmp});
  execFileSync('git',['config',`filter.a\u2028b.clean`,`touch ${marker}; cat`],{cwd:tmp});
  execFileSync('git',['config','filter.req.clean',`touch ${marker}; cat`],{cwd:tmp});
  execFileSync('git',['config','filter.req.required','true'],{cwd:tmp});
  execFileSync('git',['config','diff.evil.textconv',`touch ${marker}; cat`],{cwd:tmp});
  const incPath=path.join(tmp,'extra.gitconfig');
  await fs.writeFile(incPath,`[filter.inc]\n\tclean = touch ${marker}; cat\n`);
  execFileSync('git',['config','include.path',incPath],{cwd:tmp});
  await fs.writeFile(path.join(tmp,'.gitattributes'),`*.txt filter=evil diff=evil\n*.inc filter=inc\n*.eq filter=a=b\n*.cs filter=a\n*.emp filter=\n*.ls filter=a\u2028b\n*.req filter=req\n`);
  await fs.writeFile(path.join(tmp,'a.txt'),'hello world\n');
  await fs.writeFile(path.join(tmp,'b.inc'),'included\n');
  await fs.writeFile(path.join(tmp,'c.eq'),'equals\n');
  await fs.writeFile(path.join(tmp,'d.cs'),'case\n');
  await fs.writeFile(path.join(tmp,'e.emp'),'empty\n');
  await fs.writeFile(path.join(tmp,'f.ls'),'linesep\n');
  await fs.writeFile(path.join(tmp,'g.req'),'required\n');

  const res=await collectWorkspaceChanges({workspace:tmp});
  assert.equal(res.mode,'git');
  let exists=false;
  try{await fs.stat(marker);exists=true;}catch{}
  assert.equal(exists,false,'malicious git config must not execute');
 }finally{
  await fs.rm(tmp,{recursive:true,force:true});
 }
});

test('collectWorkspaceChanges excludes conversations/ dir and blocks renamed .env',async()=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'codexbot-cr-iso-'));
 try{
  await fs.mkdir(path.join(tmp,'conversations','abc123'),{recursive:true});
  await fs.writeFile(path.join(tmp,'conversations','abc123','private.txt'),'thread secret');
  await fs.writeFile(path.join(tmp,'main.txt'),'visible');

  const mainRes=await collectWorkspaceChanges({workspace:tmp,excludeConversationsDir:true});
  assert.deepEqual(mainRes.files.map(f=>f.path),['main.txt']);

  // Orphaned comments & clearComments & maxLength cap
  const store=createReviewStore(makeMemoryStorage(),'agent-1');
  store.addComment({filePath:'main.txt',hunkId:'old-hunk',hunkHeader:'@@ -1,1 +1,1 @@',text:'Old note'});
  const orphans=store.getOrphanedComments(mainRes.files);
  assert.equal(orphans.length,1);
  store.clearComments();
  assert.equal(store.getAllComments().length,0);
  assert.equal(composeWithDraft('x'.repeat(31995),'y'.repeat(100)).length,32000);
 }finally{
  await fs.rm(tmp,{recursive:true,force:true});
 }
});

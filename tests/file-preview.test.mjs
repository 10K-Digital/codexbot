import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {markdownLinks,localFileTarget} from '../dist/file-links.mjs';
import {previewMessageFile,createFilePreviewCache} from '../file-preview.mjs';
test('markdown file destinations support spaces, parentheses, encoding and line references',()=>{
 const links=markdownLinks('Estado [sync_state.json](</workspace/Application Support/sync_state.json>). [Other](report(1).md) [Web](https://example.com)');
 assert.equal(links.length,3);assert.equal(links[0].target,'/workspace/Application Support/sync_state.json');assert.equal(links[1].target,'report(1).md');
 assert.equal(localFileTarget('file:///workspace/a%20b.json:12'),'/workspace/a b.json');assert.equal(localFileTarget('file:///workspace/a.md#L4'),'/workspace/a.md');
 for(const value of ['https://example.com','javascript:alert(1)','data:text/html,x','//example.com/a','file://remote/etc/passwd'])assert.equal(localFileTarget(value),null);
});
test('preview renders referenced workspace text inertly, handles missing files and blocks escape',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'preview-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const workspace=path.join(root,'agent');await fs.mkdir(workspace);
 const load=target=>previewMessageFile({workspace,target,message:{text:`[file](<${target}>)`}});
 await fs.writeFile(path.join(workspace,'state file.json'),' {"ok":true}');
 assert.equal((await load('state file.json')).text,' {"ok":true}');assert.equal((await load(path.join(workspace,'state file.json'))).name,'state file.json');
 await fs.writeFile(path.join(workspace,'page.html'),'<script>alert(1)</script>');assert.equal((await load('page.html')).mime,'text/plain');
 await assert.rejects(previewMessageFile({workspace,target:'state file.json',message:{text:'no link'}}),/vinculado/);
 await assert.rejects(load('missing.json'),/não encontrado/);
 await fs.writeFile(path.join(root,'outside.txt'),'private');await assert.rejects(load('../outside.txt'),/não pode/);
 await fs.symlink(path.join(root,'outside.txt'),path.join(workspace,'linked.txt'));await assert.rejects(load('linked.txt'),/não pode/);
 await fs.writeFile(path.join(workspace,'.env'),'SECRET');await assert.rejects(load('.env'),/não pode/);
 await fs.writeFile(path.join(workspace,'huge.txt'),Buffer.alloc(8*1024*1024+1));await assert.rejects(load('huge.txt'),/grande demais/);
 await fs.writeFile(path.join(workspace,'image.png'),Buffer.from([137,80,78,71,13,10,26,10]));assert.equal((await load('image.png')).mime,'image/png');
});
test('preview cache hits on unchanged file, invalidates on update, evicts LRU, and respects AbortSignal',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'preview-cache-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const workspace=path.join(root,'agent');await fs.mkdir(workspace);
 const cache=createFilePreviewCache({maxEntries:2,maxBytes:1024});
 await fs.writeFile(path.join(workspace,'a.txt'),'alpha');
 await fs.writeFile(path.join(workspace,'b.txt'),'beta');
 await fs.writeFile(path.join(workspace,'c.txt'),'gamma');
 const load=(target,signal)=>previewMessageFile({workspace,target,cache,signal,message:{text:`[f](<${target}>)`}});

 const first=await load('a.txt');
 assert.equal(first.text,'alpha');
 assert.equal(first.cached,undefined);

 const second=await load('a.txt');
 assert.equal(second.text,'alpha');
 assert.equal(second.cached,true);

 await fs.writeFile(path.join(workspace,'a.txt'),'alpha-updated');
 const updated=await load('a.txt');
 assert.equal(updated.text,'alpha-updated');
 assert.equal(updated.cached,undefined);

 await load('b.txt');
 await load('c.txt');
 assert.equal(cache.stats().entries,2);

 const ac=new AbortController();
 ac.abort();
 await assert.rejects(load('c.txt',ac.signal),err=>err.name==='AbortError');
});
test('preview cache enforces TTL, maxBytes budget, and authorization before cache hit',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'preview-ttl-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const workspace=path.join(root,'agent');await fs.mkdir(workspace);
 let clock=1000;
 const cache=createFilePreviewCache({maxEntries:5,maxBytes:12,ttlMs:500,now:()=>clock});
 await fs.writeFile(path.join(workspace,'one.txt'),'12345678');
 await fs.writeFile(path.join(workspace,'two.txt'),'abcdefgh');
 const load=target=>previewMessageFile({workspace,target,cache,message:{text:`[f](<${target}>)`}});

 const first=await load('one.txt');
 assert.equal(first.cached,undefined);
 assert.equal((await load('one.txt')).cached,true);

 // Authorization is still enforced even when file is already cached
 await assert.rejects(previewMessageFile({workspace,target:'one.txt',cache,message:{text:'no link here'}}),/vinculado/);

 // TTL expiration invalidates cached entry
 clock+=600;
 assert.equal((await load('one.txt')).cached,undefined);

 // maxBytes budget evicts older entry (8 + 8 > 12)
 await load('two.txt');
 assert.equal(cache.stats().entries,1);
 assert.equal(cache.stats().bytes,8);
});

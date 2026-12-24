import test from 'node:test';
import assert from 'node:assert/strict';
import {localFileTarget} from '../dist/file-links.mjs';
import {localDateInput} from '../dist/timezone.mjs';
import {createTabMemory} from '../dist/navigation.mjs';
import {approvalPresentation,renderCard} from '../dist/cards.mjs';

test('localFileTarget rejects decoded control characters and whitespace-only paths, and handles uppercase file:// scheme',()=>{
 assert.equal(localFileTarget('notes%00.md'),null);
 assert.equal(localFileTarget('notes%0a.md'),null);
 assert.equal(localFileTarget('notes%7f.md'),null);
 assert.equal(localFileTarget('file:///tmp/a%00b.txt'),null);
 assert.equal(localFileTarget('   '),null);
 assert.equal(localFileTarget('FILE:///workspace/report.md'),'/workspace/report.md');
});

test('localDateInput throws localized Data inválida error for invalid timestamps',()=>{
 assert.throws(()=>localDateInput('not-a-date','UTC'),/Data inválida/);
 assert.throws(()=>localDateInput(NaN,'America/Sao_Paulo'),/Data inválida/);
 assert.throws(()=>localDateInput(undefined,'UTC'),/Data inválida/);
});

test('createTabMemory ignores invalid agent ids and isolates loaded storage from prototype keys',()=>{
 const store=new Map([['equipe-agent-tabs','{"__proto__":{"polluted":"skills"},"agent-1":"routines"}']]);
 const storage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)};
 const mem=createTabMemory(storage);
 assert.equal(mem.get('agent-1'),'routines');
 assert.equal(mem.get('polluted'),'chat');
 assert.equal(mem.get(null),'chat');
 assert.equal(mem.set('','skills'),false);
 assert.equal(mem.set(null,'skills'),false);
 assert.equal(mem.set(undefined,'skills'),false);
 assert.equal(mem.set('agent-2','skills'),true);
 assert.equal(mem.get('agent-2'),'skills');
});

test('approvalPresentation handles null/malformed requests, non-array required/permissions, and null items safely',()=>{
 const empty=approvalPresentation(null);
 assert.equal(empty.kind,'approval');
 assert.equal(empty.details,'');

 const badSchema=approvalPresentation({
  method:'mcpServer/elicitation/request',
  params:{requestedSchema:{type:'object',properties:{name:{type:'string'}},required:'name'}},
 });
 assert.equal(badSchema.kind,'form');
 assert.equal(badSchema.supported,false);
 assert.deepEqual(badSchema.required,[]);

 const malformedApproval=approvalPresentation({
  method:'item/commandExecution/requestApproval',
  params:{
   commandActions:[null,{command:'ls -la'}],
   changes:{'a.txt':null,'b.txt':{diff:'+ok'}},
   permissions:{fileSystem:{read:'/tmp/a',write:['/tmp/b']}},
  },
 });
 assert.equal(malformedApproval.kind,'approval');
 assert.match(malformedApproval.details,/ls -la/);
 assert.match(malformedApproval.details,/b\.txt/);
 assert.match(malformedApproval.details,/\/tmp\/b/);
 assert.doesNotMatch(malformedApproval.details,/^\/$/m);
});

test('renderCard diagram skips edges referencing missing nodes instead of crashing',()=>{
 class FakeNode{
  constructor(tag,attrs={},text=''){this.tag=tag;this.attrs=attrs;this.textContent=text;this.children=[];}
  append(...nodes){this.children.push(...nodes);}
  setAttribute(k,v){this.attrs[k]=v;}
  querySelectorAll(){return [];}
 }
 const prevDoc=globalThis.document;
 globalThis.document={createElementNS:(_ns,tag)=>new FakeNode(tag)};
 try{
  const el=(tag,attrs,text)=>new FakeNode(tag,attrs,text);
  const card=renderCard({
   id:'c1',
   title:'Diagram',
   blocks:[{
    type:'diagram',
    nodes:[{id:'a',label:'Start'},{id:'b',label:'End'}],
    edges:[{from:'a',to:'missing',label:'broken'},{from:'a',to:'b',label:'ok'}],
   }],
   actions:[],
  },{el,button:()=>new FakeNode('button'),richText:t=>new FakeNode('p',{},t),submit:async()=>{}});
  assert.ok(card);
 }finally{
  globalThis.document=prevDoc;
 }
});

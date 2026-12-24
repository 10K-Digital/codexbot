import test from 'node:test';
import assert from 'node:assert/strict';
import {localFileTarget} from '../dist/file-links.mjs';
import {localDateInput} from '../dist/timezone.mjs';
import {createTabMemory} from '../dist/navigation.mjs';
import {approvalPresentation,buildApprovalResult,renderApproval,renderCard} from '../dist/cards.mjs';
import {t} from '../dist/i18n.mjs';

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

 const badProps=approvalPresentation({
  method:'mcpServer/elicitation/request',
  params:{requestedSchema:{type:'object',properties:['not-an-object']}},
 });
 assert.equal(badProps.kind,'form');
 assert.equal(badProps.supported,false);

 const nullProps=approvalPresentation({
  method:'mcpServer/elicitation/request',
  params:{requestedSchema:{type:'object',properties:null}},
 });
 assert.equal(nullProps.kind,'form');
 assert.equal(nullProps.supported,false);

 const malformedApproval=approvalPresentation({
  method:'item/commandExecution/requestApproval',
  params:{
   commandActions:[null,{command:'ls -la'}],
   changes:{'a.txt':null,'b.txt':{diff:'+ok'}},
   permissions:{fileSystem:{read:'/tmp/a',write:['/tmp/b']}},
  },
 });
 assert.equal(malformedApproval.kind,'approval');
 assert.equal(malformedApproval.valid,false);
 assert.match(malformedApproval.details,/ls -la/);
 assert.match(malformedApproval.details,/b\.txt/);
 assert.doesNotMatch(malformedApproval.details,/\/tmp\/b/);
 assert.doesNotMatch(malformedApproval.details,/^\/$/m);
});

test('renderApproval and buildApprovalResult reject malformed permissions and questions, allowing only refusal',()=>{
 class Node{
  constructor(tag,attrs={},text=''){this.tag=tag;this.attrs=attrs;this.text=text;this.children=[];}
  append(...nodes){this.children.push(...nodes);}
  querySelectorAll(tag){return this.children.flatMap(n=>[...(n.tag===tag?[n]:[]),...n.querySelectorAll(tag)]);}
  reportValidity(){return true;}
  setAttribute(k,v){this.attrs[k]=v;}
 }
 const el=(...args)=>new Node(...args);
 const button=(text,click,cls)=>{const n=el('button',{class:cls},text);n.click=click;return n;};

 const badPermReq={
  method:'item/permissions/requestApproval',
  params:{reason:'Need access',permissions:{fileSystem:{read:'/tmp/a',write:['/tmp/b']}}},
 };
 const permCard=renderApproval(badPermReq,{el,button,submit:async()=>{}});
 assert.deepEqual(permCard.querySelectorAll('button').map(n=>n.text),[t('Não continuar')]);
 assert.throws(()=>buildApprovalResult(badPermReq,{approved:true}),/Pedido de permissão inválido/);
 assert.deepEqual(buildApprovalResult(badPermReq,{approved:false}),{permissions:{},scope:'turn'});

 const badCmdPermReq={
  method:'item/commandExecution/requestApproval',
  params:{command:'ls -la',permissions:{fileSystem:{write:'not-an-array'}}},
 };
 const cmdCard=renderApproval(badCmdPermReq,{el,button,submit:async()=>{}});
 assert.deepEqual(cmdCard.querySelectorAll('button').map(n=>n.text),[t('Não continuar')]);
 assert.throws(()=>buildApprovalResult(badCmdPermReq,{approved:true}),/Pedido de permissão inválido/);
 assert.deepEqual(buildApprovalResult(badCmdPermReq,{approved:false}),{decision:'decline'});

 const badQuestionsReq={
  method:'item/tool/requestUserInput',
  params:{questions:{q1:'Qual é o nome?'}},
 };
 const qView=approvalPresentation(badQuestionsReq);
 assert.equal(qView.kind,'questions');
 assert.equal(qView.valid,false);
 const qCard=renderApproval(badQuestionsReq,{el,button,submit:async()=>{}});
 assert.deepEqual(qCard.querySelectorAll('button').map(n=>n.text),[t('Não continuar')]);
 assert.throws(()=>buildApprovalResult(badQuestionsReq,{answers:{}}),/Pedido de perguntas inválido/);
 assert.deepEqual(buildApprovalResult(badQuestionsReq,{approved:false}),{answers:{}});

 const nullablePermReq={
  method:'item/permissions/requestApproval',
  params:{permissions:{network:null,fileSystem:{read:['/tmp/ok'],write:null}}},
 };
 const nullablePermView=approvalPresentation(nullablePermReq);
 assert.equal(nullablePermView.valid,true);
 assert.match(nullablePermView.details,/\/tmp\/ok/);
 assert.deepEqual(buildApprovalResult(nullablePermReq,{approved:true}),{permissions:nullablePermReq.params.permissions,scope:'turn'});

 const nullCmdPermReq={
  method:'item/commandExecution/requestApproval',
  params:{command:'ls -la',permissions:null},
 };
 assert.equal(approvalPresentation(nullCmdPermReq).valid,true);
 assert.deepEqual(buildApprovalResult(nullCmdPermReq,{approved:true}),{decision:'accept'});

 const badQuestionItemReq={
  method:'item/tool/requestUserInput',
  params:{questions:[{id:'q1',question:''}]},
 };
 assert.equal(approvalPresentation(badQuestionItemReq).valid,false);
 assert.throws(()=>buildApprovalResult(badQuestionItemReq,{answers:{q1:'ok'}}),/Pedido de perguntas inválido/);

 const validQuestionsReq={
  method:'item/tool/requestUserInput',
  params:{questions:[{id:'q1',question:'Qual é o nome?'}]},
 };
 assert.equal(approvalPresentation(validQuestionsReq).valid,true);
 assert.deepEqual(buildApprovalResult(validQuestionsReq,{answers:{q1:'Codex'}}),{answers:{q1:{answers:['Codex']}}});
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

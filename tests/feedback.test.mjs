import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createFeedback,nextFeedbackReview,redactSensitiveText} from '../feedback.mjs';
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-feedback-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.cpSync(new URL('../builtin-skills',import.meta.url),path.join(root,'builtin-skills'),{recursive:true});const agent={id:'general-manager',name:'General Manager',description:'Keep existing rules.',skills:[]},catalog={agents:[agent],skills:[]},state={timezone:'America/Sao_Paulo',jobs:[],messages:[{id:'q',role:'user',agentId:agent.id,text:'Explain this'},{id:'a',role:'assistant',agentId:agent.id,text:'An answer.'}]};let calls=0,clock=Date.parse('2026-09-18T12:00:00Z');const manage={installNativeSkill:s=>{const a={...s,id:'codexbot-feedback-review'};catalog.skills.push(a);return a;},agent:a=>Object.assign(agent,a)};const args={root,state,catalog,manage,enqueue:()=>{calls++;const j={id:'job'+calls,agentId:agent.id,status:'running'};state.jobs.push(j);return j;},now:()=>clock};const f=createFeedback(args);return {f,root,args,agent,state,catalog,calls:()=>calls,time:x=>clock=x,rate:()=>f.rate({messageId:'a',rating:-1,comment:'Please use examples.'}),submit:()=>{const job=state.jobs.at(-1),b=f.review(job,{action:'read'});return f.review(job,{action:'submit',batchId:b.batchId,suggestions:[{agentId:agent.id,feedbackIds:b.feedback.map(x=>x.id),title:'Add examples',rationale:'User asked for examples.',instruction:'Include a concise example when explaining.'}],dismissals:[]});}};}
test('native skill installs once, empty weekly catch-up never invokes AI',t=>{const x=fixture(t);assert.equal(x.catalog.skills.length,1);createFeedback(x.args);assert.equal(x.catalog.skills.length,1);assert.equal(x.f.startReview().reason,'empty');x.time(Date.parse('2026-09-21T15:00:00Z'));x.f.tick();x.f.tick();assert.equal(x.calls(),0);assert.equal(x.f.publicState().nextReviewAt,'2026-09-28T12:00:00.000Z');});
test('feedback persists, deduplicates and review requires its reserved job',t=>{const x=fixture(t);x.rate();x.rate();assert.equal(x.f.publicState().pendingCount,1);assert.equal(createFeedback(x.args).publicState().ratings.a.rating,-1);x.f.startReview();assert.equal(x.f.startReview().reason,'running');assert.equal(x.calls(),1);assert.throws(()=>x.f.review({id:'other'},{action:'read'}));x.submit();assert.equal(x.agent.description,'Keep existing rules.');assert.equal(x.f.publicState().pendingCount,0);assert.equal(x.f.startReview().reason,'empty');const s=x.f.publicState().suggestions[0];x.state.jobs[0].status='completed';x.f.decide({id:s.id,action:'approve'});assert.match(x.agent.description,/Keep existing rules\.\n\nInclude/);x.f.tick();assert.equal(x.agent.description.split('Include').length,2);});
test('automatic incorporation waits for idle; changed instructions require explicit re-review',t=>{const x=fixture(t);x.f.settings({enabled:true,autoApply:true});x.rate();x.f.startReview();x.submit();assert.equal(x.agent.description,'Keep existing rules.');x.agent.description='User edited rules.';x.state.jobs[0].status='completed';x.f.tick();const s=x.f.publicState().suggestions[0];assert(s.conflict);assert.throws(()=>x.f.decide({id:s.id,action:'approve'}));x.f.decide({id:s.id,action:'approve',currentHash:x.f.detail(s.id).currentHash});assert.match(x.agent.description,/^User edited rules\.\n\nInclude/);});
test('rejection leaves instructions untouched and edited feedback is reprocessed',t=>{const x=fixture(t);x.rate();x.f.startReview();x.submit();const s=x.f.publicState().suggestions[0];x.f.decide({id:s.id,action:'reject'});x.f.settings({enabled:true,autoApply:true});assert.equal(x.agent.description,'Keep existing rules.');x.f.rate({messageId:'a',rating:1,comment:'Actually useful'});assert.equal(x.f.publicState().pendingCount,1);});
test('incomplete and stale reviews cannot mark feedback processed',t=>{const x=fixture(t);x.rate();x.f.startReview();const j=x.state.jobs[0],b=x.f.review(j,{action:'read'});assert.throws(()=>x.f.review(j,{action:'submit',batchId:b.batchId,suggestions:[],dismissals:[]}));x.f.rate({messageId:'a',rating:-1,comment:'Updated'});assert.throws(()=>x.submit());assert.equal(x.f.publicState().pendingCount,1);j.status='completed';x.f.tick();assert.equal(x.f.publicState().batch,null);});
test('schedule uses Monday 09:00 São Paulo',()=>assert.equal(nextFeedbackReview(Date.parse('2026-09-20T12:00:00Z')),'2026-09-21T12:00:00.000Z'));

test('redactSensitiveText removes tokens, secrets, emails, and home paths',()=>{
 const sample='Authorization: Bearer sk-1234567890abcdefghij email alice@example.com path '+'/'+'Users/example/secret.txt password=supersecret';
 const r=redactSensitiveText(sample);
 assert.ok(r.redactions>=4);
 assert.doesNotMatch(r.text,/sk-1234567890abcdefghij/);
 assert.doesNotMatch(r.text,/alice@example\.com/);
 assert.doesNotMatch(r.text,/example\/secret\.txt/);
 assert.doesNotMatch(r.text,/supersecret/);
});

test('previewContext redacts sensitive data for response and conversation scopes',t=>{
 const x=fixture(t);
 x.state.messages.push(
  {id:'u2',role:'user',agentId:x.agent.id,text:'Use token=ghp_1234567890abcdefghij123456 and contact bob@corp.io'},
  {id:'a2',role:'assistant',agentId:x.agent.id,text:'Saved to '+'/'+'Users/alice/project/config.json'}
 );
 const respPreview=x.f.previewContext({messageId:'a2'});
 assert.equal(respPreview.scope,'response');
 assert.ok(respPreview.redactionCount>=3);
 assert.doesNotMatch(respPreview.preview,/ghp_1234567890/);
 assert.doesNotMatch(respPreview.preview,/bob@corp\.io/);
 assert.doesNotMatch(respPreview.preview,/alice\/project/);

 const convPreview=x.f.previewContext({conversationId:x.agent.id});
 assert.equal(convPreview.scope,'conversation');
 assert.equal(convPreview.conversationId,x.agent.id);
 assert.ok(convPreview.messageCount>=2);
 assert.doesNotMatch(convPreview.preview,/ghp_1234567890/);
});

test('conversation feedback, status/priority updates, manual groups, and local export',t=>{
 const x=fixture(t);
 const s1=x.f.create({conversationId:x.agent.id,rating:-1,title:'Respostas longas',comment:'Ficou prolixo demais com email dev@test.com',priority:'high',category:'ux'});
 assert.equal(s1.items.length,1);
 const item=s1.items[0];
 assert.equal(item.source,'conversation');
 assert.equal(item.status,'open');
 assert.equal(item.priority,'high');
 assert.equal(item.conversationId,x.agent.id);

 const s2=x.f.update({id:item.id,status:'in_review',priority:'critical'});
 assert.equal(s2.items[0].status,'in_review');
 assert.equal(s2.items[0].priority,'critical');
 assert.throws(()=>x.f.update({id:item.id,status:'invalid'}));

 const gRes=x.f.groupAction({action:'create',name:'Tom e clareza',description:'Ajustes de concisão',feedbackIds:[item.id]});
 assert.equal(gRes.groups.length,1);
 assert.equal(gRes.groups[0].count,1);
 assert.equal(gRes.items[0].groupId,gRes.group.id);
 assert.throws(()=>x.f.groupAction({action:'create',name:'tom e clareza'}));

 const md=x.f.exportSummary({format:'markdown',groupId:gRes.group.id});
 assert.equal(md.count,1);
 assert.match(md.content,/Tom e clareza/);
 assert.match(md.content,/CRITICAL/);
 assert.doesNotMatch(md.content,/dev@test\.com/);

 const js=x.f.exportSummary({format:'json',status:'in_review'});
 const parsed=JSON.parse(js.content);
 assert.equal(parsed.localOnly,true);
 assert.equal(parsed.total,1);
 assert.doesNotMatch(js.content,/dev@test\.com/);

 const afterDel=x.f.groupAction({action:'delete',id:gRes.group.id});
 assert.equal(afterDel.groups.length,0);
 assert.equal(afterDel.items[0].groupId,null);
});

test('backward compatibility with legacy feedback.json without groups or status fields',t=>{
 const x=fixture(t);
 const file=path.join(x.root,'.runtime/feedback.json');
 fs.writeFileSync(file,JSON.stringify({
  version:1,
  timezone:'America/Sao_Paulo',
  settings:{autoApply:false,enabled:true},
  nextReviewAt:'2026-09-28T12:00:00.000Z',
  feedback:[{id:'legacy-1',messageId:'a',agentId:x.agent.id,rating:-1,comment:'Antigo',createdAt:'2026-09-10T10:00:00.000Z'}],
  suggestions:[],
  reviews:[],
  batch:null
 }));
 const loaded=createFeedback(x.args).publicState();
 assert.equal(loaded.items.length,1);
 assert.equal(loaded.items[0].status,'open');
 assert.equal(loaded.items[0].priority,'medium');
 assert.equal(loaded.items[0].conversationId,x.agent.id);
 assert.deepEqual(loaded.groups,[]);
});

import {isImportedWrapper,inlineImportedInstructions} from './imported-skills.mjs';
import fs from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
const nativeIds=new Set(['codexbot-feedback-review']);
export const isNativeSkill=s=>!!s&&(nativeIds.has(s.id)||s.native===true);
export const publicSkill=s=>({id:s.id,name:s.name,description:s.description,native:isNativeSkill(s),canRead:!isNativeSkill(s),canEdit:!isNativeSkill(s)});
export const slug=value=>String(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
export function resolveTargets(text,agents,defaultIds){
 const source=typeof text==='string'?text:'';
 const names=(Array.isArray(agents)?agents:[]).filter(a=>a&&typeof a.name==='string'&&a.name).slice().sort((a,b)=>b.name.length-a.name.length),hits=new Set();
 for(const match of source.matchAll(/(?:^|\s)@/gu)){const rest=source.slice(match.index+match[0].length);const found=names.find(a=>rest.toLocaleLowerCase().startsWith(a.name.toLocaleLowerCase())&&(!rest[a.name.length]||/[\s,.;:!?]/u.test(rest[a.name.length])));if(found)hits.add(found.id);}
 return hits.size?[...hits]:[...new Set(Array.isArray(defaultIds)?defaultIds:[])];
}
export function management({catalog,state,root,persist,byAgent,resetAgent}){
 const catalogFile=path.join(root,'.private/catalog.json');const save=()=>{fs.writeFileSync(catalogFile+'.tmp',JSON.stringify(catalog,null,2),{mode:0o600});fs.renameSync(catalogFile+'.tmp',catalogFile);};
 const text=(v,max)=>{if(typeof v!=='string'||!v.trim()||v.length>max)throw Error('Texto inválido.');return v.trim();};
 const isObject=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
 const restoreObject=(target,prev)=>{for(const k of Object.keys(target))if(!Object.hasOwn(prev,k))delete target[k];Object.assign(target,prev);};
 function agent(b){if(!isObject(b))throw Error('Dados inválidos.');const name=text(b.name,80),description=text(b.description,32000);let existing=b.id?catalog.agents.find(a=>a.id===b.id):null;if(b.id&&!existing)throw Error('Agente não encontrado.');
 let id=existing?.id||slug(name)||'agente-'+randomUUID().slice(0,8);if(!existing&&catalog.deletedAgents?.some(a=>a.id===id))id+='-'+randomUUID();if(!existing&&byAgent.has(id))throw Error('Já existe um agente com esse nome.');
 const skills=Array.isArray(b.skills)?[...new Set(b.skills)]:[];if(skills.some(id=>!catalog.skills.some(s=>s.id===id)))throw Error('Skill desconhecida.');
 const prev=existing?{...existing}:null;const a={...existing,id,name,description,skills,browser:b.browser===true};if(existing)Object.assign(existing,a);else catalog.agents.push(a);byAgent.set(id,existing||a);try{save();}catch(e){if(existing){restoreObject(existing,prev);byAgent.set(id,existing);}else{catalog.agents.pop();byAgent.delete(id);}throw e;}resetAgent(id);return existing||a;
 }
 // Catalogue tombstones make reference cleanup repeatable after an interrupted save.
 function reconcileDeletedAgents(){
  const ids=new Set((catalog.deletedAgents||[]).map(a=>a.id));if(!ids.size)return;
  state.routines=(state.routines||[]).filter(r=>!ids.has(r.agentId));
  state.messageThreads=(state.messageThreads||[]).filter(t=>!ids.has(t.agentId)&&!ids.has(t.baseConversationId));
  for(const c of state.channels||[])c.members=c.members.filter(id=>!ids.has(id));
  for(const r of catalog.deletedAgents)for(const id of r.routineIds||[])if(state.scheduleSlots)delete state.scheduleSlots[id];
  persist();
 }
 function deleteAgent(input){
  if(!isObject(input))throw Error('Agente não encontrado.');
  const {id,confirmed}=input;
  const a=byAgent.get(id);if(!a)throw Error('Agente não encontrado.');
  if(confirmed!==true)throw Error('Confirme a exclusão do agente antes de continuar.');
  if((state.jobs||[]).some(j=>j.agentId===id&&['queued','running','waiting'].includes(j.status)))throw Error('Conclua ou cancele as tarefas pendentes deste agente antes de excluí-lo.');
  resetAgent(id);
  const routines=(state.routines||[]).filter(r=>r.agentId===id),deletedAt=new Date().toISOString();
  const archive=path.join(root,'.runtime/deleted-agents');fs.mkdirSync(archive,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(archive,randomUUID()+'.json'),JSON.stringify({agent:a,deletedAt,routines,channels:(state.channels||[]).filter(c=>c.members.includes(id)),messageThreads:(state.messageThreads||[]).filter(t=>t.agentId===id||t.baseConversationId===id)},null,2),{mode:0o600});
  const previous={agents:catalog.agents,routines:catalog.routines,deletedAgents:catalog.deletedAgents};
  catalog.agents=catalog.agents.filter(a=>a.id!==id);catalog.routines=(catalog.routines||[]).filter(r=>r.agentId!==id);
  catalog.deletedAgents=[...(catalog.deletedAgents||[]),{id,name:a.name,deletedAt,routineIds:routines.map(r=>r.id)}];
  try{save();}catch(e){Object.assign(catalog,previous);throw e;}
  byAgent.delete(id);reconcileDeletedAgents();return {ok:true};
 }
 reconcileDeletedAgents();
 function skill(b,internal=false){if(!isObject(b))throw Error('Dados inválidos.');const name=text(b.name,120),description=text(b.description,1200),instructions=text(b.instructions,100000);const existing=b.id?catalog.skills.find(s=>s.id===b.id):null;if(b.id&&!existing)throw Error('Skill não encontrada.');
 const id=existing?.id||slug(name)||'skill-'+randomUUID().slice(0,8);if(!existing&&catalog.skills.some(s=>s.id===id))throw Error('Já existe uma skill com esse nome.');
 if(!internal&&(isNativeSkill(existing)||nativeIds.has(id)||b.native===true))throw Error('As instruções de skills nativas são gerenciadas pelo sistema.');
 const dir=path.join(root,'.private/skills',id);const dirExisted=fs.existsSync(dir);fs.mkdirSync(dir,{recursive:true,mode:0o700});const target=path.join(dir,'SKILL.md');
 const prevContent=fs.existsSync(target)?fs.readFileSync(target,'utf8'):null;
 if(prevContent!==null){const backup=path.join(root,'.runtime/skill-history');fs.mkdirSync(backup,{recursive:true,mode:0o700});fs.copyFileSync(target,path.join(backup,id+'-'+Date.now()+'.md'));}
 fs.writeFileSync(target,instructions,{mode:0o600});if(!fs.existsSync(path.join(dir,'source.md')))fs.writeFileSync(path.join(dir,'source.md'),instructions,{mode:0o600});
 const prev=existing?{...existing}:null;const s={...existing,id,name,description,path:target,...(internal?{native:true}:{})};if(existing)Object.assign(existing,s);else catalog.skills.push(s);try{save();}catch(e){if(existing){restoreObject(existing,prev);if(prevContent!==null)fs.writeFileSync(target,prevContent,{mode:0o600});}else{catalog.skills.pop();if(!dirExisted)fs.rmSync(dir,{recursive:true,force:true});else if(prevContent!==null)fs.writeFileSync(target,prevContent,{mode:0o600});}throw e;}return publicSkill(existing||s);
 }
 function deleteSkill(input){
  if(!isObject(input))throw Error('Skill não encontrada.');
  const {id}=input;
  const skill=catalog.skills.find(s=>s.id===id);if(!skill)throw Error('Skill não encontrada.');
  if(isNativeSkill(skill))throw Error('Skills nativas são gerenciadas pelo sistema e não podem ser excluídas.');
  const affected=catalog.agents.filter(a=>a.skills?.includes(id));
  const archive=path.join(root,'.runtime/deleted-skills');fs.mkdirSync(archive,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(archive,randomUUID()+'.json'),JSON.stringify({skill,agentIds:affected.map(a=>a.id),instructions:skill.path&&fs.existsSync(skill.path)?fs.readFileSync(skill.path,'utf8'):null,deletedAt:new Date().toISOString()},null,2),{mode:0o600});
  const previousSkills=catalog.skills,previousAgentSkills=affected.map(a=>[a,a.skills]);
  catalog.skills=catalog.skills.filter(s=>s.id!==id);for(const a of affected)a.skills=a.skills.filter(s=>s!==id);
  try{save();}catch(e){catalog.skills=previousSkills;for(const [a,skills] of previousAgentSkills)a.skills=skills;throw e;}
  return {ok:true};
 }
 function channel(b){if(!isObject(b))throw Error('Dados inválidos.');const name=text(b.name,80),members=Array.isArray(b.members)?[...new Set(b.members)]:[];if(!members.length||members.length>20||members.some(id=>!byAgent.has(id)))throw Error('Selecione entre 1 e 20 agentes válidos.');const existing=b.id?state.channels.find(c=>c.id===b.id):null;if(b.id&&!existing)throw Error('Canal não encontrado.');const prev=existing?{...existing}:null;const c={id:existing?.id||randomUUID(),name,description:String(b.description||'').slice(0,2000),members};if(existing)Object.assign(existing,c);else state.channels.push(c);try{persist();}catch(e){if(existing)restoreObject(existing,prev);else state.channels.pop();throw e;}return existing||c;
 }
 function readTextFile(file,message){if(!file)throw Error(message);try{return fs.readFileSync(file,'utf8');}catch{throw Error(message);}}
 function migrateImportedSkills(){let count=0;for(const s of [...catalog.skills]){if(isNativeSkill(s))continue;let instructions;try{instructions=readTextFile(s.path,'As instruções da skill não estão disponíveis.');}catch{continue;}if(!isImportedWrapper(instructions))continue;let source;try{source=readTextFile(path.join(path.dirname(s.path),'source.md'),'A referência completa da skill importada não está disponível.');}catch{continue;}skill({...s,instructions:inlineImportedInstructions(instructions,source)});count++;}return count;}
 function readSkill(id){const s=catalog.skills.find(s=>s.id===id);if(!s)throw Error('Skill não encontrada.');if(isNativeSkill(s))throw Error('As instruções de skills nativas são gerenciadas pelo sistema.');const instructions=readTextFile(s.path,'As instruções da skill não estão disponíveis.');return {...publicSkill(s),instructions:isImportedWrapper(instructions)?inlineImportedInstructions(instructions,readTextFile(path.join(path.dirname(s.path),'source.md'),'A referência completa da skill importada não está disponível.')):instructions};}
 function installNativeSkill(b){if(!isObject(b))throw Error('Skill nativa desconhecida.');const id=b.id||slug(b.name);if(!nativeIds.has(id))throw Error('Skill nativa desconhecida.');return skill(b,true);}
 return {agent,deleteAgent,skill,deleteSkill,channel,readSkill,installNativeSkill,migrateImportedSkills};
}

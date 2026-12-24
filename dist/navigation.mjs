const tabs=new Set(['chat','skills','routines','activity','computer']);
export function createTabMemory(storage){
 let saved=Object.create(null);try{const value=JSON.parse(storage.getItem('equipe-agent-tabs')||'{}');if(value&&typeof value==='object'&&!Array.isArray(value))for(const [k,v] of Object.entries(value))if(k&&tabs.has(v))saved[k]=v;}catch{}
 return {get(id){return typeof id==='string'&&id&&Object.hasOwn(saved,id)&&tabs.has(saved[id])?saved[id]:'chat';},set(id,tab){if(typeof id!=='string'||!id||!tabs.has(tab))return false;saved=Object.assign(Object.create(null),saved,{[id]:tab});try{storage.setItem('equipe-agent-tabs',JSON.stringify(saved));}catch{}return true;}};
}

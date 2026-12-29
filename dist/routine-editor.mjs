import {detectedTimezone,localDateInput,localToInstant} from './timezone.mjs';
import {scheduleToCron,describeSchedule,routineSchedule,describeRoutine,onceDate} from './schedule.mjs';
const readNumber=input=>Number.isFinite(input.valueAsNumber)?input.valueAsNumber:(input.value===''||input.value==null?NaN:Number(input.value));
const safeOnceInput=(at,timezone)=>{
 const parsed=at?Date.parse(at):NaN;
 return localDateInput(Number.isFinite(parsed)?parsed:Date.now()+3600000,timezone);
};
export function routineEditor(r,{el,button,t,save,timezone=detectedTimezone()}){
 if(!r||typeof r!=='object')throw new TypeError(t?t('Rotina inválida.'):'Rotina inválida.');
 const box=el('div',{class:'routine-editor'}),prompt=el('textarea',{rows:9},r.prompt??''),promptLabel=el('label',{},t('Instruções da rotina'));promptLabel.append(prompt);box.append(promptLabel);if(r.timezone&&r.timezone!==timezone)box.append(el('p',{class:'muted'},t('Agenda atual: {zone}. Ao alterar os horários, será usado {local}.',{zone:r.timezone,local:timezone})));
 const existing=routineSchedule(r),initial=existing||{kind:'weekly',days:[1,2,3,4,5],hours:[9],minute:0};let changed=false,saving=false;
 const frequency=el('select'),fields=el('div',{class:'schedule-fields'}),summary=el('p',{class:'muted','aria-live':'polite'}),error=el('p',{role:'alert',class:'form-error'});
 for(const [value,label] of [['once','Uma única vez'],['weekly','Dias e horários'],['interval','A cada algumas horas'],['monthly','Mensal']])frequency.append(el('option',{value},t(label)));
 frequency.value=initial.kind;const label=el('label',{},t('Frequência'));label.append(frequency);box.append(label,fields,summary);
 let read;
 const update=()=>{try{const current=read();summary.textContent=(current.kind==='once'?describeRoutine({schedule:current,timezone},t):describeSchedule(scheduleToCron(current),t))+' · '+t('Fuso horário: {zone}',{zone:timezone});error.textContent='';}catch(e){summary.textContent=t(e?.message||'Agendamento inválido.');}};
 const markChanged=()=>{changed=true;update();};
 prompt.oninput=()=>{error.textContent='';prompt.removeAttribute?.('aria-invalid');};
 function render(){
  fields.replaceChildren();const kind=frequency.value,controls={};
  const number=(key,title,value,min,max)=>{const input=el('input',{type:'number',min,max,value});const label=el('label',{},t(title));label.append(input);fields.append(label);controls[key]=input;};
  if(kind==='once'){
   const input=el('input',{type:'datetime-local',value:safeOnceInput(initial.at,timezone)}),label=el('label',{},t('Data e horário'));label.append(input);fields.append(label);
   read=()=>({kind:'once',at:localToInstant(input.value,timezone)});
   fields.oninput=markChanged;fields.onchange=markChanged;update();return;
  }
  let days=[],hours=[];
  if(kind!=='monthly'){
   const group=el('fieldset'),legend=el('legend',{},t('Dias da semana'));group.append(legend);
   ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'].forEach((name,i)=>{const check=el('input',{type:'checkbox'});check.checked=(initial.days||[1,2,3,4,5]).includes(i);const label=el('label',{class:'schedule-check'},t(name));label.prepend(check);group.append(label);days.push(check);});fields.append(group);
  }else number('day','Dia do mês',initial.day||1,1,31);
  if(kind==='interval'){number('every','A cada quantas horas?',initial.every||2,1,23);number('start','Hora inicial',initial.start??8,0,23);number('end','Hora final',initial.end??20,0,23);}
  else{
   const group=el('fieldset'),legend=el('legend',{},t('Horários'));group.append(legend);
   for(let i=0;i<24;i++){const check=el('input',{type:'checkbox'});check.checked=(initial.hours||[9]).includes(i);const label=el('label',{class:'schedule-check'},String(i).padStart(2,'0')+'h');label.prepend(check);group.append(label);hours.push(check);}fields.append(group);
  }
  number('minute','Minuto de cada hora selecionada',initial.minute??0,0,59);
  read=()=>({kind,minute:readNumber(controls.minute),...(kind==='monthly'?{day:readNumber(controls.day)}:{days:days.flatMap((x,i)=>x.checked?[i]:[])}),...(kind==='interval'?{start:readNumber(controls.start),end:readNumber(controls.end),every:readNumber(controls.every)}:{hours:hours.flatMap((x,i)=>x.checked?[i]:[])})});
  fields.oninput=markChanged;fields.onchange=markChanged;update();
 }
 frequency.onchange=()=>{changed=true;render();};render();
 if(!existing)summary.textContent=t('Agendamento personalizado preservado. Altere a frequência apenas se desejar substituí-lo.');
 box.append(el('p',{class:'muted'},t('Agendamentos únicos executam quando o Mac voltar a ficar disponível e são desativados após o disparo. Horários recorrentes perdidos com o Mac desligado não são recuperados. Dias 29–31 só executam nos meses que possuem esse dia. Pausar não interrompe tarefas em andamento.')),error);
 const submit=button(t('Salvar alterações'),async()=>{
  if(saving)return;
  saving=true;
  try{
   error.textContent='';
   const promptValue=String(prompt.value??'');
   if(!promptValue.trim()){prompt.setAttribute?.('aria-invalid','true');throw Error('Informe as instruções da rotina.');}
   prompt.removeAttribute?.('aria-invalid');
   const body={id:r.id,prompt:promptValue};
   if(changed){
    body.timezone=timezone;
    body.schedule=read();
    if(body.schedule.kind==='once')onceDate(body.schedule.at,{future:true});
    else scheduleToCron(body.schedule);
   }
   submit.disabled=true;
   submit.setAttribute?.('aria-busy','true');
   await save(body);
  }catch(e){
   error.textContent=t(e?.message||'Não foi possível salvar a rotina.');
  }finally{
   saving=false;
   submit.disabled=false;
   submit.removeAttribute?.('aria-busy');
  }
 },'primary');
 box.append(submit);return box;
}

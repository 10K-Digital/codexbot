#!/usr/bin/env node
import {readFileSync,realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {
 formatIcs,
 formatTextReport,
 loadRoutinesFromFile,
 parseExportPayload,
 simulateOutageRecovery,
 simulateSchedule
} from '../routine-simulator.mjs';

const HELP=`Usage: node scripts/simulate-routines.mjs --input <file|-> [options]

Offline routine schedule simulator and previewer for CodexBot.
Reads exported routine definitions without executing any routine or touching live user data.

Options:
  -i, --input <path>           Path to exported routines JSON file, or "-" for stdin (required)
      --from <ISO>             Window start timestamp (default: now)
      --to <ISO>               Window end timestamp (overrides --hours/--days)
      --hours <n>              Window duration in hours (default: 168)
      --days <n>               Window duration in days (shorthand for --hours <n*24>)
      --timezone <IANA>        Default timezone override
  -f, --format <text|json|ics> Output format (default: text)
      --outage-start <ISO>     Optional outage start for recovery simulation
      --outage-end <ISO>       Optional outage end for recovery simulation
      --duration-minutes <n>   Estimated run duration for concurrency/ICS (default: 5)
      --concurrency-limit <n>  Concurrency limit threshold (default: 2)
      --max-runs-per-day <n>   Excessive frequency threshold per day (default: 24)
      --min-interval-min <n>   Minimum interval between runs in minutes (default: 15)
      --include-disabled       Include disabled routines in preview
      --strict                 Exit with code 2 on validation errors or critical findings
  -h, --help                   Show this help message
`;

function parsePositiveNumber(value,flag){
 const n=Number(value);
 if(!Number.isFinite(n)||n<=0)throw Error(`Valor inválido para ${flag}: "${value}".`);
 return n;
}

export function runCli(argv=process.argv.slice(2),{stdinText=null}={}){
 const {values}=parseArgs({
  args:argv,
  options:{
   input:{type:'string',short:'i'},
   from:{type:'string'},
   to:{type:'string'},
   hours:{type:'string'},
   days:{type:'string'},
   timezone:{type:'string'},
   format:{type:'string',short:'f',default:'text'},
   'outage-start':{type:'string'},
   'outage-end':{type:'string'},
   'duration-minutes':{type:'string'},
   'concurrency-limit':{type:'string'},
   'max-runs-per-day':{type:'string'},
   'min-interval-min':{type:'string'},
   'include-disabled':{type:'boolean',default:false},
   strict:{type:'boolean',default:false},
   help:{type:'boolean',short:'h',default:false}
  },
  strict:true
 });

 if(values.help)return {exitCode:0,stdout:HELP,stderr:''};
 if(!values.input)throw Error('Informe o arquivo de entrada com --input <arquivo|->. Use --help para ajuda.');

 const format=values.format;
 if(!['text','json','ics'].includes(format)){
  throw Error(`Formato inválido "${format}". Use text, json ou ics.`);
 }

 const payload=values.input==='-'
  ?parseExportPayload(stdinText!==null?stdinText:readFileSync(0,'utf8'),{defaultTimezone:values.timezone})
  :loadRoutinesFromFile(values.input,{defaultTimezone:values.timezone});

 let windowHours=168;
 if(values.days!==undefined)windowHours=parsePositiveNumber(values.days,'--days')*24;
 if(values.hours!==undefined)windowHours=parsePositiveNumber(values.hours,'--hours');

 const estimatedDurationMinutes=values['duration-minutes']!==undefined
  ?parsePositiveNumber(values['duration-minutes'],'--duration-minutes')
  :5;
 const concurrencyLimit=values['concurrency-limit']!==undefined
  ?parsePositiveNumber(values['concurrency-limit'],'--concurrency-limit')
  :2;
 const maxRunsPerDay=values['max-runs-per-day']!==undefined
  ?parsePositiveNumber(values['max-runs-per-day'],'--max-runs-per-day')
  :24;
 const minIntervalMinutes=values['min-interval-min']!==undefined
  ?parsePositiveNumber(values['min-interval-min'],'--min-interval-min')
  :15;

 const report=simulateSchedule(payload,{
  from:values.from??Date.now(),
  to:values.to??null,
  windowHours,
  defaultTimezone:values.timezone,
  timezoneOverride:values.timezone,
  includeDisabled:values['include-disabled'],
  estimatedDurationMinutes,
  concurrencyLimit,
  maxRunsPerDay,
  minIntervalMinutes
 });

 let outage=null;
 if(values['outage-start']||values['outage-end']){
  if(!values['outage-start']||!values['outage-end']){
   throw Error('Informe tanto --outage-start quanto --outage-end para simular recuperação após indisponibilidade.');
  }
  outage=simulateOutageRecovery(payload,{
   outageStart:values['outage-start'],
   outageEnd:values['outage-end'],
   defaultTimezone:values.timezone,
   timezoneOverride:values.timezone
  });
 }

 let stdout='';
 if(format==='json'){
  stdout=JSON.stringify(outage?{...report,outage}:report,null,2)+'\n';
 }else if(format==='ics'){
  stdout=formatIcs(report,{durationMinutes:estimatedDurationMinutes});
 }else{
  stdout=formatTextReport(report,outage);
 }

 const hasCritical=
  !report.validation.ok||
  report.analysis.neverFires.some(x=>x.reason==='impossible_schedule')||
  report.analysis.agentCollisions.length>0;

 const exitCode=values.strict&&hasCritical?2:0;
 return {exitCode,stdout,stderr:''};
}

const isMain=Boolean(process.argv[1])&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href;
if(isMain){
 try{
  const result=runCli();
  if(result.stdout)process.stdout.write(result.stdout);
  if(result.stderr)process.stderr.write(result.stderr);
  process.exitCode=result.exitCode;
 }catch(e){
  process.stderr.write(`Erro: ${e.message}\n`);
  process.exitCode=1;
 }
}

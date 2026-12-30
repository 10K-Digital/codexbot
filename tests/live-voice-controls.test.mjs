import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('live button toggles off during microphone permission and releases a late stream',async()=>{
 let resolveStream,stopped=0,removed=0;
 const states=[],requests=[];
 const node=()=>({append(){},after(){},remove(){removed++;},pause(){},close(){},setAttribute(){}});
 const context=vm.createContext({
  t:x=>x,document:{querySelector:()=>({...node(),textContent:'Misc'}),addEventListener(){},removeEventListener(){}},
  window:{addEventListener(){},removeEventListener(){}},
  navigator:{mediaDevices:{getUserMedia:()=>new Promise(r=>resolveStream=r)}},
  RTCPeerConnection:class{},clearInterval,clearTimeout,setInterval,setTimeout
 });
 vm.runInContext(fs.readFileSync(new URL('../dist/live-voice.js',import.meta.url),'utf8').replace(/^import .*;\n/,'').replace('export function','function')+'\nglobalThis.control=liveVoiceControl;',context);
 const toggle=context.control({api:async(...args)=>requests.push(args),el:node,button:node,toast:()=>{},onState:s=>states.push(s)});
 const pending=toggle('misc');
 assert.deepEqual(states,[true]);
 await toggle('misc');
 assert.deepEqual(states,[true,false]);
 resolveStream({getTracks:()=>[{stop(){stopped++;}}]});
 await pending;
 assert.equal(stopped,1);assert.equal(removed,1);assert.deepEqual(requests,[]);
});

test('closing during setRemoteDescription prevents timer leaks, uses keepalive stop, and suppresses late error toast',async()=>{
 let rejectRemote,intervals=0,timeouts=0,localStopped=0,remoteStopped=0,pcClosed=0,lastPc;
 const apiCalls=[],toasts=[];
 const node=()=>({append(){},after(){},remove(){},play(){return Promise.resolve();},pause(){},close(){},setAttribute(){},srcObject:null});
 const context=vm.createContext({
  t:x=>x,document:{querySelector:()=>({...node(),textContent:'Misc'}),addEventListener(){},removeEventListener(){}},
  window:{addEventListener(){},removeEventListener(){}},
  navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){localStopped++;}}],getAudioTracks:()=>[]})}},
  RTCPeerConnection:class{
   constructor(){lastPc=this;this.connectionState='connecting';}
   addTrack(){}
   createDataChannel(){}
   async createOffer(){return {type:'offer',sdp:'v=0 offer'};}
   async setLocalDescription(d){this.localDescription=d;}
   setRemoteDescription(){return new Promise((_,rej)=>rejectRemote=rej);}
   close(){pcClosed++;}
  },
  clearInterval,clearTimeout,
  setInterval:()=>{intervals++;return 1;},
  setTimeout:()=>{timeouts++;return 1;}
 });
 vm.runInContext(fs.readFileSync(new URL('../dist/live-voice.js',import.meta.url),'utf8').replace(/^import .*;\n/,'').replace('export function','function')+'\nglobalThis.control=liveVoiceControl;',context);
 const toggle=context.control({api:async(...args)=>{apiCalls.push(args);return args[0]==='voice/live/start'?{sessionId:'s1',sdp:'v=0 answer'}:{ok:true};},el:node,button:node,toast:m=>toasts.push(m)});
 const pending=toggle('misc');
 while(!rejectRemote)await new Promise(r=>setTimeout(r,1));
 lastPc.ontrack({streams:[{getTracks:()=>[{stop(){remoteStopped++;}}]}]});
 await toggle('misc');
 rejectRemote(Error('closed pc'));
 await pending;
 assert.equal(intervals,0);assert.equal(timeouts,0);
 assert.equal(localStopped,1);assert.equal(remoteStopped,1);assert.equal(pcClosed,1);
 assert.equal(lastPc.ontrack,null);assert.equal(lastPc.onconnectionstatechange,null);
 assert.equal(apiCalls[1][0],'voice/live/stop');assert.equal(apiCalls[1][1].sessionId,'s1');assert.equal(apiCalls[1][2].keepalive,true);
 assert.deepEqual(toasts,[]);
});

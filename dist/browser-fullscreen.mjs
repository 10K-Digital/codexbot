// Edge-to-edge application fullscreen also works in webviews and mobile browsers.
export function browserFullscreen({shell,button,t,onChange=()=>{},doc=document}){
 let active=false,marker=null,background=[];
 // The Escape handler only exists while fullscreen is open, so panels that are rebuilt never leak document listeners.
 const onKey=event=>{if(active&&event.key==='Escape'&&!shell.querySelector('dialog[open]')){event.preventDefault();event.stopImmediatePropagation();restore();}};
 function paint(){const label=t(active?'Sair da tela cheia':'Tela cheia');button.title=label;button.setAttribute('aria-label',label);button.setAttribute('aria-pressed',String(active));}
 function restore(){
  active=false;doc.removeEventListener('keydown',onKey,true);shell.classList.remove('browser-fullscreen');doc.body.classList.remove('browser-fullscreen-open');
  for(const [element,inert] of background)element.inert=inert;background=[];
  // If the original position was removed while fullscreen was open, drop the orphaned shell instead of leaving it on the page.
  if(marker){if(marker.isConnected)marker.replaceWith(shell);else shell.remove();marker=null;}
  paint();button.focus();onChange(active);
 }
 function toggle(){
  if(active){restore();return;}
  marker=doc.createComment('browser position');shell.replaceWith(marker);doc.body.append(shell);
  background=[...doc.body.children].filter(element=>element!==shell).map(element=>[element,element.inert]);for(const [element] of background)element.inert=true;
  active=true;doc.addEventListener('keydown',onKey,true);shell.classList.add('browser-fullscreen');doc.body.classList.add('browser-fullscreen-open');paint();button.focus();onChange(active);
 }
 paint();return {toggle};
}

'use strict';
// Router Bridge window. Everything comes from window.bridge (preload.cjs); the
// snapshot refreshes every 2.5 s, so renderers only rebuild what changed.
let actionPending=false;
let bridgeRunning=false;
let codexPending=false;
let expandedId=null;
let lastRequests=[];
let lastSnap=null;
const detailCache=new Map();
const analysisBusy=new Set();
const $=id=>document.getElementById(id);
const cleanIpcError=err=>String(err?.message||err).replace(/^Error invoking remote method '[^']+': (Error: )?/,'');
const cap=s=>s?s[0].toUpperCase()+s.slice(1):'';

// ── Small DOM helpers ──
function el(tag,props={},...kids){
 const e=document.createElement(tag);
 for(const [k,v] of Object.entries(props||{})){
  if(v==null||v===false)continue;
  if(k==='class')e.className=v;
  else if(k==='text')e.textContent=v;
  else if(k==='dataset')Object.assign(e.dataset,v);
  else if(k==='style')e.style.cssText=v;
  else if(k.startsWith('on')&&typeof v==='function')e.addEventListener(k.slice(2),v);
  else e.setAttribute(k,v===true?'':String(v));
 }
 for(const kid of kids.flat()){if(kid==null||kid===false)continue;e.append(kid instanceof Node?kid:document.createTextNode(String(kid)));}
 return e;
}
const ICONS={
 home:'<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/><path d="M10 19.5v-5h4v5"/>',
 layers:'<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 12.5 9 5 9-5"/><path d="m3 17 9 5 9-5" opacity=".55"/>',
 users:'<circle cx="9" cy="8" r="3.6"/><path d="M2.5 20c.6-3.6 3.2-6 6.5-6s5.9 2.4 6.5 6"/><path d="M15.5 4.6a3.6 3.6 0 0 1 0 6.8"/><path d="M18 14.4c2 .8 3.2 2.8 3.5 5.6"/>',
 key:'<circle cx="7.5" cy="15.5" r="4"/><path d="m10.4 12.6 9.1-9.1"/><path d="m16.5 6.5 3 3"/><path d="m14 9 2 2"/>',
 activity:'<path d="M3 12h4l2.5-7 5 14 2.5-7h4"/>',
 flask:'<path d="M9 3h6"/><path d="M10 3v5.5L4.6 18.2A2 2 0 0 0 6.4 21h11.2a2 2 0 0 0 1.8-2.8L14 8.5V3"/><path d="M7.5 15h9"/>',
 sliders:'<path d="M4 7h9"/><path d="M17 7h3"/><circle cx="15" cy="7" r="2"/><path d="M4 17h3"/><path d="M11 17h9"/><circle cx="9" cy="17" r="2"/>',
 book:'<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3"/><path d="M9 7h6"/>',
 copy:'<rect x="8.5" y="8.5" width="12" height="12" rx="2.2"/><path d="M15.5 8.5V5.7a2.2 2.2 0 0 0-2.2-2.2H5.7a2.2 2.2 0 0 0-2.2 2.2v7.6a2.2 2.2 0 0 0 2.2 2.2h2.8"/>',
 check:'<path d="M5 12.5 10 17.5 19.5 7"/>',
 eye:'<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
 eyeoff:'<path d="m3 3 18 18"/><path d="M10.6 5.6A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-3 3.8"/><path d="M6.6 6.6A16.4 16.4 0 0 0 2.5 12S6 18.5 12 18.5a9.4 9.4 0 0 0 4.4-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
 more:'<circle cx="5.5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18.5" cy="12" r="1.7"/>',
 plus:'<path d="M12 5v14M5 12h14"/>',
 x:'<path d="M6 6l12 12M18 6 6 18"/>',
 restart:'<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>',
 cloud:'<path d="M7 19a4.5 4.5 0 0 1-.9-8.9A6.5 6.5 0 0 1 18.6 9 4.8 4.8 0 0 1 17.5 19z"/>',
 clipboard:'<rect x="5" y="4.5" width="14" height="17" rx="2.2"/><path d="M9 4.5v-.7a1.3 1.3 0 0 1 1.3-1.3h3.4A1.3 1.3 0 0 1 15 3.8v.7"/><path d="M9 11h6M9 15h4"/>',
 clock:'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
 globe:'<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5z"/>',
 spark:'<path d="M12 3.5 13.9 9l5.6 2-5.6 2L12 18.5 10.1 13l-5.6-2 5.6-2z"/><path d="M19 3v3M17.5 4.5h3"/>',
 arrow:'<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
 external:'<path d="M14 4h6v6"/><path d="m20 4-9 9"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>',
 send:'<path d="M21 3 10 14"/><path d="m21 3-6.5 18-4.5-7-7-4.5z"/>',
 info:'<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 7.6v.1"/>',
 list:'<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.1M4.5 12h.1M4.5 18h.1"/>',
 folder:'<path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h4.2l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5v8.3A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/>',
 terminal:'<rect x="3" y="4.5" width="18" height="15" rx="2.2"/><path d="m7 9.5 3 2.5-3 2.5"/><path d="M12.5 15h4.5"/>',
 cursor:'<path d="m5 3.5 14 7-6 1.8-2 6.2z"/>',
 trash:'<path d="M4.5 7h15"/><path d="M9.5 7V4.8a1.3 1.3 0 0 1 1.3-1.3h2.4a1.3 1.3 0 0 1 1.3 1.3V7"/><path d="m6.5 7 .9 12.1a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4L17.5 7"/>',
 rotate:'<path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5"/><path d="M20 4v4.5h-4.5"/><path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.5"/><path d="M4 20v-4.5h4.5"/>',
 history:'<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6"/><path d="M3.5 4.5V9H8"/><path d="M12 8v4.5l3 1.8"/>',
 stop:'<circle cx="12" cy="12" r="8.5"/><path d="M9 9h6v6H9z"/>',
 warn:'<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5"/><path d="M12 17.2v.1"/>',
};
const svg=name=>`<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]||''}</svg>`;
function icon(name){const i=document.createElement('i');i.className='ic'+(name==='more'?' fill':'');i.innerHTML=svg(name);return i;}
function hydrateIcons(root=document){root.querySelectorAll('i.ic[data-icon]').forEach(i=>{const n=i.dataset.icon;if(n==='more')i.classList.add('fill');i.innerHTML=svg(n);i.removeAttribute('data-icon');});}
hydrateIcons();

function toast(text,kind='ok'){
 if(!text)return;
 const box=$('toasts');
 const t=el('div',{class:`toast ${kind}`,role:kind==='error'?'alert':'status'},icon(kind==='ok'?'check':kind==='error'?'warn':'info'),el('span',{text}));
 box.append(t);
 while(box.children.length>4)box.firstElementChild.remove();
 setTimeout(()=>{t.classList.add('out');t.addEventListener('animationend',()=>t.remove(),{once:true});setTimeout(()=>t.remove(),600);},Math.min(9000,2600+text.length*35));
}
function say(id,text,kind=''){const e=$(id);if(!e)return;e.textContent=text||'';e.className='inline-msg'+(kind?` ${kind}`:'');}
function flashDone(btn){
 if(!btn)return;
 const i=btn.querySelector('.ic');
 if(!btn.dataset.iconHtml&&i)btn.dataset.iconHtml=i.innerHTML;
 btn.classList.add('done');
 if(i)i.innerHTML=svg('check');
 clearTimeout(btn._doneTimer);
 btn._doneTimer=setTimeout(()=>{btn.classList.remove('done');if(i&&btn.dataset.iconHtml)i.innerHTML=btn.dataset.iconHtml;},1500);
}
async function copyText(text,btn,message='Copied'){
 try{await navigator.clipboard.writeText(text);}
 catch{const ta=el('textarea',{style:'position:fixed;opacity:0'});ta.value=text;document.body.append(ta);ta.select();document.execCommand('copy');ta.remove();}
 flashDone(btn);toast(message);
}
async function busy(btn,fn){
 if(btn){btn.disabled=true;btn.classList.add('is-loading');}
 try{return await fn();}finally{if(btn){btn.disabled=false;btn.classList.remove('is-loading');}}
}
// A styled confirmation instead of window.confirm. Resolves true on Continue.
function ask({title,body='',ok='Continue',danger=false,extra=null}){
 const d=$('confirm-dialog');
 $('confirm-title').textContent=title;
 $('confirm-body').textContent=body;
 $('confirm-body').style.whiteSpace='pre-line';
 $('confirm-extra').replaceChildren(...(extra?[extra]:[]));
 const okb=$('confirm-ok');
 okb.textContent=ok;
 okb.className='btn '+(danger?'danger solid':'primary');
 d.returnValue='';
 d.showModal();
 (danger?$('confirm-cancel'):okb).focus();
 return new Promise(resolve=>d.addEventListener('close',()=>resolve(d.returnValue==='ok'),{once:true}));
}
document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>b.closest('dialog')?.close()));

const fmtAgo=iso=>{
 const s=Math.max(0,(Date.now()-Date.parse(iso))/1000);
 if(s<45)return 'just now';
 if(s<3600)return `${Math.round(s/60)} min ago`;
 if(s<86400)return `${Math.round(s/3600)} h ago`;
 return new Date(iso).toLocaleDateString(undefined,{day:'numeric',month:'short'});
};
function tokensCell(r){
 if(!r.usage)return '—';
 const cached=r.usage.cachedTokens?` (${r.usage.cachedTokens.toLocaleString()})`:'';
 return `${(r.usage.inputTokens||0).toLocaleString()}${cached} / ${(r.usage.outputTokens||0).toLocaleString()}`;
}
function fmtWait(ms){
 if(!ms)return '0s';
 if(ms<1000)return `${Math.round(ms)}ms`;
 const s=ms/1000;
 return s<60?`${s.toFixed(s<10?1:0)}s`:`${Math.floor(s/60)}m ${Math.round(s%60)}s`;
}
const fmtTok=n=>Math.round(n||0).toLocaleString();

// ── Navigation ──
const PAGES=[...document.querySelectorAll('#nav button')].map(b=>b.dataset.page);
let currentPage='overview';
function moveIndicator(){
 const b=document.querySelector('#nav button.active'),ind=$('nav-indicator');
 if(!b){ind.style.opacity='0';return;}
 ind.style.opacity='1';
 ind.style.transform=`translateY(${b.offsetTop+(b.offsetHeight-20)/2}px)`;
}
function goSub(sub){
 document.querySelectorAll('.subnav button').forEach(b=>{const on=b.dataset.sub===sub;b.classList.toggle('active',on);b.setAttribute('aria-selected',String(on));});
 document.querySelectorAll('.sub').forEach(s=>s.classList.toggle('active',s.dataset.sub===sub));
}
function goTo(page,sub){
 if(!PAGES.includes(page))return;
 const changed=page!==currentPage;
 currentPage=page;
 document.querySelectorAll('#nav button').forEach(b=>{const on=b.dataset.page===page;b.classList.toggle('active',on);if(on)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');});
 document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.dataset.page===page));
 const p=document.querySelector(`.page[data-page="${page}"]`);
 $('page-title').textContent=p.dataset.title;
 $('page-sub').textContent=p.dataset.sub;
 if(sub)goSub(sub);
 // Keys shown in full are hidden again when you leave the page.
 if(page!=='access'&&revealed.size){revealed.clear();keysSig='';renderKeys(lastKeys);}
 closeMenus();
 moveIndicator();
 if(changed)$('content').scrollTo({top:0});
}
document.querySelectorAll('#nav button').forEach(b=>b.addEventListener('click',()=>goTo(b.dataset.page)));
document.querySelectorAll('[data-goto]').forEach(b=>b.addEventListener('click',()=>goTo(b.dataset.goto,b.dataset.sub)));
document.querySelectorAll('.subnav button').forEach(b=>b.addEventListener('click',()=>goSub(b.dataset.sub)));
document.addEventListener('keydown',e=>{
 if((e.ctrlKey||e.metaKey)&&!e.shiftKey&&!e.altKey&&/^[1-8]$/.test(e.key)&&!document.querySelector('dialog[open]')){e.preventDefault();goTo(PAGES[Number(e.key)-1]);}
});
window.addEventListener('resize',moveIndicator);
requestAnimationFrame(moveIndicator);

// ── Overview ──
function endpointView(s){
 const off=s.mode==='off';
 const url=off?(s.localUrl||''):(s.baseUrl||'');
 if(off)return {url,kind:'Local only',cls:'info',dot:'',note:'The public URL is off (Settings → Public URL). This local URL works for Codex and OpenCode on this computer; Cursor needs a public URL.'};
 if(s.baseUrl&&s.mode==='named')return {url,kind:'Permanent URL',cls:'ok',dot:'on',note:'It stays the same across restarts and reboots. Keep this computer on while you use the bridge.'};
 if(s.baseUrl)return {url,kind:'Temporary URL',cls:'warn',dot:'warn',note:`It changes each time the bridge starts. Connect Cloudflare for one that stays.${s.tunnelNote?` ${s.tunnelNote}`:''}`};
 if(!s.running)return {url:'',kind:'Bridge stopped',cls:'bad',dot:'bad',note:'Start the bridge (bottom left) to get an endpoint.'};
 return {url:'',kind:s.tunnel?.error?'Public URL failed':'Connecting',cls:s.tunnel?.error?'bad':'info',dot:s.tunnel?.error?'bad':'busy',note:s.tunnel?.error?`The bridge works locally. Public URL failed: ${s.tunnel.error}`:'Publishing the public URL through Cloudflare…'};
}
function renderEndpoint(s){
 const v=endpointView(s);
 $('url').textContent=v.url||(s.running?'Connecting…':'No endpoint yet');
 $('url-kind').textContent=v.kind;
 $('url-kind').className=`pill ${v.cls}`;
 $('url-note').textContent=v.note;
 $('chip-url-text').textContent=v.url?v.url.replace(/^https?:\/\//,''):(s.running?'Connecting…':'Bridge stopped');
 $('chip-dot').className=`dot ${v.dot}`;
}
let setupSig='';
function setupSteps(s){
 const c=s.claudeCli||{},g=s.chatgpt||{};
 const claudeOk=Boolean(c.loggedIn),gptOk=Boolean(g.loggedIn&&g.account?.method!=='api-key');
 const named=s.mode==='named'&&Boolean(s.baseUrl),any=Boolean(s.baseUrl);
 const cursorSeen=(s.requests||[]).some(r=>/cursor/i.test(r.client||''));
 const signed=[claudeOk&&'Claude',gptOk&&'ChatGPT'].filter(Boolean);
 return [
  {done:signed.length>0,title:signed.length?`Signed in to ${signed.join(' and ')}`:'Sign in to Claude or ChatGPT',
   detail:signed.length===2?'Both plans are ready.':signed.length?`You can add ${claudeOk?'ChatGPT':'Claude'} too, under Accounts.`:(c.checked||g.checked)?'The bridge answers with your own plan. Claude needs Claude Code; ChatGPT needs the Codex app.':'Checking this computer…',
   action:signed.length?null:{label:'Open Accounts',run:()=>goTo('accounts')}},
  {done:named,partial:any&&!named,title:named?'Permanent public URL':any?'Temporary public URL':'Get a public URL',
   detail:named?s.baseUrl.replace(/\/v1$/,''):any?'It changes every time the bridge starts. Connect Cloudflare for one that stays.':s.mode==='off'?'The public URL is off. Cursor needs one.':s.running?'Connecting…':'Start the bridge first.',
   action:named?null:{label:'Connect Cloudflare',primary:any,run:openCloudflare}},
  {done:cursorSeen,title:'Add the bridge to Cursor',
   detail:cursorSeen?'Cursor has sent requests through the bridge.':'Cursor Settings → Models: paste the base URL and your API key, then add a model such as bridge-claude-opus.',
   action:cursorSeen?null:{label:'Copy setup',run:btn=>copyOwnerSetup(btn)}},
 ];
}
function renderSetup(s){
 const steps=setupSteps(s);
 const done=steps.filter(x=>x.done).length;
 const hidden=localStorage.getItem('setup-hidden')==='1';
 const allDone=done===steps.length;
 $('setup-card').hidden=hidden||allDone;
 $('setup-show-wrap').hidden=!hidden||allDone;
 $('setup-count').textContent=`${done}/${steps.length}`;
 $('setup-prog').style.strokeDashoffset=String(119.4*(1-done/steps.length));
 const sig=JSON.stringify(steps.map(x=>[x.done,x.partial,x.title,x.detail,x.action?.label]));
 if(sig===setupSig)return;
 setupSig=sig;
 $('setup-steps').replaceChildren(...steps.map((x,i)=>{
  const mark=el('span',{class:'mark'},x.done?icon('check'):String(i+1));
  const li=el('li',{class:'step'+(x.done?' done':x.partial?' partial':'')},mark,el('div',{},el('b',{text:x.title}),el('small',{text:x.detail})));
  if(x.action){const b=el('button',{class:'btn sm'+(x.action.primary||!x.partial&&i===steps.findIndex(y=>!y.done)?' primary':''),type:'button',text:x.action.label});b.addEventListener('click',()=>x.action.run(b));li.append(b);}
  else li.append(el('span'));
  return li;
 }));
}
$('setup-hide').addEventListener('click',()=>{localStorage.setItem('setup-hidden','1');renderSetup(lastSnap||{});});
$('setup-show').addEventListener('click',()=>{localStorage.removeItem('setup-hidden');setupSig='';renderSetup(lastSnap||{});});
async function copyOwnerSetup(btn){
 try{const r=await window.bridge.keys({action:'copy-setup',id:'owner'});flashDone(btn);toast(r.message||'Setup details copied');}
 catch(err){toast(cleanIpcError(err),'error');}
}
$('copy-owner-setup').addEventListener('click',e=>copyOwnerSetup(e.currentTarget));

function renderGlance(s){
 const put=(id,text,cls='')=>{const e=$(id);e.textContent=text;e.className=cls;};
 for(const [kind,a] of [['claude',s.claudeCli],['chatgpt',s.chatgpt]]){
  if(!a)continue;
  const id=`glance-${kind}`,acc=a.loggedIn&&a.account;
  if(!a.installed)put(id,`${ACCOUNT_KINDS[kind].cli} is not installed`,'warn');
  else if(acc)put(id,[ACCOUNT_KINDS[kind].plan(acc),acc.email].filter(x=>x&&x!=='—').join(' · ')||'Signed in','ok');
  else put(id,a.signedOut?'Signed out':a.checked?'Not signed in':'Checking…',a.checked?'warn':'');
 }
 const ms=s.models||[];
 put('glance-models',`${ms.filter(m=>m.protocol!=='chatgpt').length} Claude · ${ms.filter(m=>m.protocol==='chatgpt').length} ChatGPT`);
 const keys=s.apiKeys||[],guests=keys.filter(k=>k.kind==='guest').length,temps=keys.filter(k=>k.kind==='temporary').length;
 put('glance-keys',['Owner key',guests?`${guests} guest`:'',temps?`${temps} temporary`:''].filter(Boolean).join(' · '));
 const level=s.appSettings?.optimizerLevel||'off';
 put('glance-optimizer',cap(level),level==='off'?'':'ok');
 const v=endpointView(s);
 put('glance-url',v.kind,v.cls==='ok'?'ok':v.cls==='warn'||v.cls==='bad'?'warn':'');
}
let activitySig='',seenActivity=null;
function renderActivity(requests){
 const list=(requests||[]).slice(0,6);
 $('activity-empty').hidden=list.length>0;
 const sig=JSON.stringify(list.map(r=>[r.id,r.status,r.error]));
 if(sig===activitySig){
  document.querySelectorAll('#activity .when').forEach(w=>{w.textContent=fmtAgo(w.dataset.at);});
  return;
 }
 activitySig=sig;
 const first=seenActivity===null;
 $('activity').replaceChildren(...list.map(r=>{
  const ok=r.status!=='failed',queued=r.status==='queued';
  return el('li',{class:!first&&!seenActivity.has(r.id)?'is-new':''},
   el('span',{class:'when',dataset:{at:r.at},text:fmtAgo(r.at)}),
   el('div',{class:'what'},el('b',{text:`${r.model}${r.effort?` · ${r.effort}`:''}`}),el('small',{text:[r.client||'Unknown client',r.via==='public'?'public URL':'local',r.key&&r.key!=='Owner'?`key: ${r.key}`:''].filter(Boolean).join(' · ')})),
   el('span',{class:`status-chip ${queued?'warn':ok?'ok':'failed'}`,title:r.error||'',text:queued?'queued':ok?(r.usage?`${fmtTok((r.usage.inputTokens||0)+(r.usage.outputTokens||0))} tok`:'ok'):'failed'}));
 }));
 seenActivity=new Set(list.map(r=>r.id));
}

// ── Models ──
let lastModels=[];
let modelCardsSig='';
const cardNotes={};
function modelSource(m){
 if(m.protocol==='claude-cli')return `${m.deployment} · your Claude subscription`;
 const via=m.family?` · newest ${cap(m.family)} in your plan`:m.fromCatalog?' · listed by your plan':'';
 return `${m.deployment}${via} · owner key only`;
}
const kTok=n=>n>=1000000?`${+(n/1000000).toFixed(1)}M`:n>=1000?`${Math.round(n/1000)}K`:String(n||0);
function renderModelCards(models){
 const sig=JSON.stringify((models||[]).map(m=>[m.id,m.label,m.deployment,m.contextWindow,m.maxOutputTokens,m.tokensPerMinute,m.defaultEffort,m.family,m.fromCatalog]));
 if(sig===modelCardsSig)return;
 modelCardsSig=sig;
 $('model-cards').replaceChildren(...(models||[]).map(m=>{
  const claude=m.protocol==='claude-cli';
  const sel=el('select',{id:`effort-${m.id}`});
  for(const [v,t] of [['low','Low'],['medium','Medium'],['high','High'],['xhigh','Extra High'],['max','Max']])sel.append(el('option',{value:v,text:t}));
  sel.value=m.defaultEffort||'medium';
  sel.addEventListener('change',()=>saveModelCard(m));
  const recent=cardNotes[m.id];
  const copy=el('button',{class:'icon-copy',title:`Copy ${m.id}`,'aria-label':`Copy ${m.id}`},icon('copy'));
  copy.addEventListener('click',()=>copyText(m.id,copy,`Copied ${m.id}`));
  return el('article',{class:'model-card'},
   el('div',{class:'mc-top'},el('span',{class:`prov ${claude?'claude':'chatgpt'}`,text:claude?'Claude':'ChatGPT'}),m.family?el('span',{class:'badge ok',text:'newest'}):m.fromCatalog?el('span',{class:'badge',text:'from plan'}):null),
   el('div',{class:'modelname',text:m.label||m.id}),
   el('div',{class:'mc-id'},el('code',{text:m.id}),copy),
   el('p',{text:modelSource(m)}),
   el('div',{class:'stats'},el('span',{class:'stat',text:`${kTok(m.contextWindow)} context`}),el('span',{class:'stat',text:`${kTok(m.maxOutputTokens||128000)} output`}),el('span',{class:'stat',text:m.tokensPerMinute?`${kTok(m.tokensPerMinute)} TPM budget`:'No TPM budget'})),
   el('label',{for:`effort-${m.id}`,text:'Reasoning mode'}),sel,
   el('p',{class:'card-saved',id:`saved-${m.id}`,role:'status',text:recent&&Date.now()-recent.at<6000?recent.text:''}),
   el('p',{class:'card-note',text:claude?`Cursor uses this unless you pick a suffixed name such as ${m.id}-high.`:`Suffix the name (${m.id}-high) to choose per request.`}));
 }));
}
async function saveModelCard(m){
 const sel=$(`effort-${m.id}`);
 const note=text=>{cardNotes[m.id]={text,at:Date.now()};const e=$(`saved-${m.id}`);if(e)e.textContent=text;};
 note('Saving…');
 try{
  await window.bridge.models({action:'save',model:{id:m.id,label:m.label,deployment:m.deployment,protocol:m.protocol,contextWindow:m.contextWindow,maxOutputTokens:m.maxOutputTokens,tokensPerMinute:m.tokensPerMinute||0,defaultEffort:sel.value}});
  const t=`Saved: ${sel.selectedOptions[0]?.textContent||sel.value} from the next request`;
  note(t);toast(`${m.label||m.id}: ${sel.selectedOptions[0]?.textContent||sel.value}`);
 }catch(err){note(cleanIpcError(err));}
 await refresh();
}
function showModelForm(title,saveText){$('cm-form').hidden=false;$('cm-form-title').textContent=title;$('cm-save').textContent=saveText;say('cm-message','');}
function resetModelForm(){
 $('cm-id').value='';$('cm-label').value='';$('cm-deployment').value='';$('cm-id').disabled=false;
 $('cm-protocol').value='claude-cli';$('cm-context').value=1000000;
 $('cm-maxout').value=128000;$('cm-tpm').value=0;$('cm-effort').value='medium';
}
function editModel(m){
 resetModelForm();
 $('cm-id').value=m.id;$('cm-label').value=m.label||'';$('cm-deployment').value=m.deployment;
 $('cm-protocol').value=m.protocol;$('cm-context').value=m.contextWindow||1000000;
 $('cm-maxout').value=m.maxOutputTokens||128000;$('cm-tpm').value=m.tokensPerMinute||0;
 $('cm-effort').value=m.defaultEffort||m.effort||'medium';
 showModelForm(`Edit ${m.id}`,m.fromCatalog?'Save as my model':'Save changes');
 $('cm-form').scrollIntoView({behavior:'smooth',block:'center'});
 setTimeout(()=>$('cm-maxout').focus(),250);
}
$('cm-open').addEventListener('click',()=>{if(!$('cm-form').hidden&&$('cm-form-title').textContent==='Add a model'){$('cm-form').hidden=true;return;}resetModelForm();showModelForm('Add a model','Add model');$('cm-id').focus();});
$('cm-cancel').addEventListener('click',()=>{$('cm-form').hidden=true;resetModelForm();});
let modelListSig='';
function renderCustomModels(models){
 const sig=JSON.stringify((models||[]).map(m=>[m.id,m.label,m.deployment,m.protocol,m.contextWindow,m.maxOutputTokens,m.tokensPerMinute,m.defaultEffort,m.family,m.fromCatalog]));
 if(sig===modelListSig)return;
 modelListSig=sig;
 $('custom-models').replaceChildren(...(models||[]).map(m=>{
  const tr=el('tr',{},
   el('td',{},el('code',{text:m.id}),m.fromCatalog?el('span',{class:'badge',text:'from plan'}):null),
   el('td',{text:m.deployment+(m.family?' (newest)':'')}),
   el('td',{},el('span',{class:`prov ${m.protocol==='claude-cli'?'claude':'chatgpt'}`,text:{'claude-cli':'Claude',chatgpt:'ChatGPT'}[m.protocol]||m.protocol})),
   el('td',{text:(m.contextWindow||0).toLocaleString()}),
   el('td',{text:(m.maxOutputTokens||128000).toLocaleString()}),
   el('td',{text:m.tokensPerMinute?m.tokensPerMinute.toLocaleString():'Off'}),
   el('td',{text:cap(m.defaultEffort||'medium')}));
  const edit=el('button',{class:'btn sm ghost',text:'Edit'});
  edit.addEventListener('click',()=>editModel(m));
  const td=el('td',{style:'white-space:nowrap;text-align:right'},edit);
  if(!m.fromCatalog){
   const rm=el('button',{class:'btn sm ghost',text:'Remove'});
   rm.addEventListener('click',async()=>{
    if(!await ask({title:`Remove ${m.id}?`,body:'Requests that name this model will fail.',ok:'Remove',danger:true}))return;
    try{const r=await window.bridge.models({action:'delete',id:m.id});toast(r.message||'Removed');}
    catch(err){toast(cleanIpcError(err),'error');}
    await refresh();
   });
   td.append(rm);
  }
  tr.append(td);
  return tr;
 }));
}
let playModelsSig='';
function renderPlayModels(models){
 const sig=(models||[]).map(m=>m.id).join(',');
 if(sig===playModelsSig)return;
 playModelsSig=sig;
 const sel=$('play-model'),current=sel.value;
 sel.replaceChildren(...(models||[]).map(m=>el('option',{value:m.id,text:`${m.label||m.id} (${m.id})`})));
 if([...sel.options].some(o=>o.value===current))sel.value=current;
}
$('cm-save').addEventListener('click',()=>busy($('cm-save'),async()=>{
 try{
  const r=await window.bridge.models({action:'save',model:{id:$('cm-id').value,label:$('cm-label').value,deployment:$('cm-deployment').value,protocol:$('cm-protocol').value,contextWindow:Number($('cm-context').value),maxOutputTokens:Number($('cm-maxout').value),tokensPerMinute:Number($('cm-tpm').value),defaultEffort:$('cm-effort').value}});
  toast(r.message||'Saved');
  resetModelForm();$('cm-form').hidden=true;
 }catch(err){say('cm-message',cleanIpcError(err),'error');}
 await refresh();
}));

// ── Accounts ──
const planLabel=a=>a&&a.plan?cap(a.plan)+' plan':'';
const claudeOrgPlan=a=>a?[a.org,planLabel(a)].filter(Boolean).join(' · ')||'—':'—';
const chatgptPlan=a=>{
 if(!a)return '—';
 if(a.method==='api-key')return 'API key (no ChatGPT plan)';
 const until=a.activeUntil&&!Number.isNaN(Date.parse(a.activeUntil))?` · renews ${new Date(a.activeUntil).toLocaleDateString()}`:'';
 return (planLabel(a)||'—')+until;
};
const ACCOUNT_KINDS={
 claude:{name:'Claude',cli:'Claude Code',signOutToo:'Also sign Claude Code out on this computer',link:'claudeCode',call:r=>window.bridge.claudeAccount(r),plan:claudeOrgPlan,via:a=>a.method&&a.method!=='claude.ai'?` · via ${a.method}`:''},
 chatgpt:{name:'ChatGPT',cli:'Codex',signOutToo:'Also sign Codex out on this computer (the Codex app and CLI)',link:'codex',call:r=>window.bridge.chatgptAccount(r),plan:chatgptPlan,via:()=>''},
};
async function accountAction(kind,request,btn){
 return busy(btn,async()=>{
  try{const r=await ACCOUNT_KINDS[kind].call(request);say(`${kind}-message`,r.message);if(r.message)toast(r.message,'info');}
  catch(err){say(`${kind}-message`,cleanIpcError(err),'error');}
  await refresh();
 });
}
function describePlan(kind,a){
 const k=ACCOUNT_KINDS[kind];
 const own=a.id==='default'?` (this computer’s ${k.cli} login)`:'';
 if(!a.account)return a.id==='default'?`This computer’s ${k.cli} login: not signed in`:`${a.label}: not signed in`;
 return `${k.plan(a.account)} · ${a.account.email||'signed in'}${own}`;
}
const accountState={};
function renderAccountPanel(kind,s){
 if(!s)return;
 accountState[kind]=s;
 const k=ACCOUNT_KINDS[kind];
 const a=s.loggedIn&&s.account,out=Boolean(s.signedOut),accounts=s.accounts||[];
 const own=accounts.find(x=>x.id==='default');
 $(`${kind}-account`).textContent=a?(a.email||'(email not reported)')+k.via(a):out?'signed out':s.checked?'not signed in':'checking…';
 $(`${kind}-org`).textContent=k.plan(a);
 const pill=$(`${kind}-pill`);
 if(!s.installed&&s.checked!==false){pill.textContent='Not installed';pill.className='pill bad';}
 else if(a){pill.textContent='Signed in';pill.className='pill ok';}
 else if(out){pill.textContent='Signed out';pill.className='pill warn';}
 else if(s.checked){pill.textContent='Not signed in';pill.className='pill warn';}
 else{pill.textContent='Checking';pill.className='pill';}
 const login=$(`${kind}-login`),back=out&&own?.loggedIn;
 login.hidden=!s.installed||!s.checked||s.loggedIn;
 login.textContent=back?'Sign back in':`Log in with ${k.name}`;
 login.title=back?`Uses this computer’s ${k.cli} login${own.account?.email?`: ${own.account.email}`:''}`:'';
 $(`${kind}-get`).hidden=Boolean(s.installed);
 const choices=accounts.filter(x=>x.loggedIn||x.active);
 const pending=accounts.filter(x=>!x.loggedIn&&!x.active&&x.checked&&!(out&&x.id==='default'));
 const sel=$(`${kind}-plan`);
 if(document.activeElement!==sel){
  const sig=JSON.stringify([out,choices.map(x=>[x.id,x.loggedIn,x.account])]);
  if(sel.dataset.sig!==sig){sel.dataset.sig=sig;sel.replaceChildren(...(out?[el('option',{value:s.active,text:choices.length?'Signed out: choose a plan to use':'Signed out: no plan in use'})]:[]),...choices.map(x=>el('option',{value:x.id,text:describePlan(kind,x)})));}
  sel.value=s.active;
 }
 sel.disabled=!choices.some(x=>!x.active);
 // A plan whose sign-in was never finished has nothing to sign out of: it can only be removed.
 const unfinished=!out&&!s.loggedIn&&s.checked&&s.active!=='default',signout=$(`${kind}-signout`);
 signout.hidden=!s.loggedIn&&!unfinished;
 signout.textContent=unfinished?'Remove this plan':'Sign out';
 $(`${kind}-relogin`).hidden=!s.installed||!s.loggedIn;
 $(`${kind}-add`).disabled=!s.installed;
 const box=$(`${kind}-pending`);
 const psig=JSON.stringify(pending.map(x=>x.id));
 if(box.dataset.sig!==psig){
  box.dataset.sig=psig;
  box.replaceChildren();
  box.hidden=!pending.length;
  if(pending.length){
   box.append('Sign-in not finished: ');
   for(const p of pending){
    const finish=el('button',{class:'btn sm',text:'Finish sign-in'});
    finish.addEventListener('click',()=>accountAction(kind,{action:'login',id:p.id},finish));
    // This computer's own login is not a saved plan, so there is nothing to remove.
    const drop=p.id==='default'?null:el('button',{class:'btn sm ghost',text:'Remove'});
    drop?.addEventListener('click',()=>accountAction(kind,{action:'remove',id:p.id},drop));
    box.append(...[el('b',{text:p.label}),finish,drop,' '].filter(Boolean));
   }
  }
 }
}
for(const kind of Object.keys(ACCOUNT_KINDS)){
 const k=ACCOUNT_KINDS[kind];
 $(`${kind}-plan`).addEventListener('change',e=>{
  const id=e.target.value;
  e.target.blur();
  if(id!==accountState[kind]?.active)accountAction(kind,{action:'use',id});
 });
 $(`${kind}-login`).addEventListener('click',e=>accountAction(kind,{action:'login-active'},e.currentTarget));
 $(`${kind}-add`).addEventListener('click',e=>accountAction(kind,{action:'add'},e.currentTarget));
 $(`${kind}-get`).addEventListener('click',e=>{e.preventDefault();window.bridge.openLink(k.link).catch(err=>toast(cleanIpcError(err),'error'));});
 $(`${kind}-relogin`).addEventListener('click',async e=>{
  const s=accountState[kind],btn=e.currentTarget;
  if(!s)return;
  if(s.active==='default'&&s.loggedIn&&!await ask({title:'Log in again here?',body:`This also changes the account ${k.cli} itself uses on this computer. To add another plan without changing that, use “Sign in to another plan” instead.`,ok:'Log in again'}))return;
  accountAction(kind,{action:'login',id:s.active},btn);
 });
 $(`${kind}-signout`).addEventListener('click',async e=>{
  const s=accountState[kind],btn=e.currentTarget;
  if(!s||s.signedOut)return;
  if(!s.loggedIn){
   if(await ask({title:`Remove this ${k.name} plan?`,body:'It isn’t signed in. Its saved login folder is deleted, and you then choose which plan to use.',ok:'Remove plan',danger:true}))accountAction(kind,{action:'remove',id:s.active},btn);
   return;
  }
  const who=s.account?.email||'this plan';
  const off=`${k.name} models stop working in Router Bridge until you sign back in or pick another plan.`;
  const box=s.active==='default'?el('label',{class:'check'},el('input',{type:'checkbox',id:'signout-everywhere'}),k.signOutToo):null;
  const body=box?`Router Bridge stops using ${who}. ${off}\n\n${k.cli} itself stays signed in unless you tick the box below.`
   :`Router Bridge signs out of ${who} and deletes that login from this computer. ${off} ${k.cli}’s own login is not affected.`;
  if(!await ask({title:`Sign out of ${k.name}?`,body,ok:'Sign out',danger:true,extra:box}))return;
  accountAction(kind,{action:'sign-out',id:s.active,everywhere:Boolean(box?.querySelector('input').checked)},btn);
 });
}

// ── Requests ──
let reqSig='',seenReqs=null;
function toggleDetail(id){
 expandedId=expandedId===id?null:id;
 if(expandedId===id&&!detailCache.has(id)){
  window.bridge.requestDetail(id)
   .then(d=>{detailCache.set(id,d);reqSig='';renderRequests(lastRequests);})
   .catch(err=>{detailCache.set(id,{error:cleanIpcError(err)});reqSig='';renderRequests(lastRequests);});
 }
 reqSig='';
 renderRequests(lastRequests);
}
function buildDetailRow(id){
 const td=el('td',{colspan:'5'});
 const tr=el('tr',{class:'detail-row'},td);
 const d=detailCache.get(id);
 if(d===undefined){td.append(el('div',{class:'thinking'},el('i'),el('i'),el('i'),el('span',{text:'Loading breakdown…'})));return tr;}
 if(d.error){td.textContent=d.error;return tr;}
 const wrap=el('div',{class:'detail-wrap'});
 td.append(wrap);
 wrap.append(el('p',{text:`${d.client||'Unknown client'} · via ${d.via==='public'?'public URL (through Cloudflare)':'localhost'} · ${d.protocol} protocol · effort ${d.effort}`+(d.userAgent?` · UA: ${d.userAgent}`:'')}));
 if(d.optimize){
  const o=d.optimize,saved=Math.max(0,(o.beforeChars||0)-(o.afterChars||0));
  const line=el('p',{class:'trim-line'});
  if(o.error)line.textContent=`Prompt optimizer (${o.level}) could not run, so the request went through as sent: ${o.error}`;
  else if(o.skipped)line.textContent=`Prompt optimizer (${o.level}): nothing removed (${o.skipped==='small'?'the instructions were already small':o.skipped}).`;
  else if(!o.sectionsRemoved&&!o.toolsRemoved)line.textContent=`Prompt optimizer (${o.level}): everything in the instructions looked relevant, so nothing was removed${o.cached?' (decision reused)':''}.`;
  else{
   const what=[o.sectionsRemoved&&`${o.sectionsRemoved} instruction section${o.sectionsRemoved===1?'':'s'}`,o.toolsRemoved&&`${o.toolsRemoved} tool definition${o.toolsRemoved===1?'':'s'}`].filter(Boolean).join(' and ');
   line.textContent=`Prompt optimizer (${o.level}): left out ${what}: ${o.beforeChars.toLocaleString()} → ${o.afterChars.toLocaleString()} characters of instructions and tools (−${o.beforeChars?Math.round(saved/o.beforeChars*100):0}%, about ${Math.round(saved/4).toLocaleString()} tokens)${o.cached?' · decision reused':''}.`;
   const list=[...(o.removedSections||[]).map(x=>`section: ${x}`),...(o.removedTools||[]).map(x=>`tool: ${x}`)];
   if(list.length)line.title=list.join('\n');
  }
  wrap.append(line);
 }
 if(d.trim){
  const t=d.trim,saved=Math.max(0,t.beforeChars-t.afterChars);
  const parts=[t.shortened&&`${t.shortened} shortened`,t.deduped&&`${t.deduped} duplicates removed`,t.cleaned&&`${t.cleaned} tidied`,t.imagesRemoved&&`${t.imagesRemoved} old images removed`,t.summarizedTurns&&`${t.summarizedTurns} early turns summarized${t.summaryCached?' (cached)':''}`,t.summaryError&&`summary failed: ${t.summaryError}`].filter(Boolean);
  wrap.append(el('p',{class:'trim-line',text:`Bloat remover (${t.level}): ${t.beforeChars.toLocaleString()} → ${t.afterChars.toLocaleString()} characters of conversation sent upstream (−${t.beforeChars?Math.round(saved/t.beforeChars*100):0}%, about ${Math.round(saved/4).toLocaleString()} tokens)${parts.length?' · '+parts.join(' · '):''}. The breakdown below shows what the client sent.`}));
 }
 const u=d.result?.usage;
 if(u){const fresh=Math.max(0,(u.inputTokens||0)-(u.cachedTokens||0));wrap.append(el('p',{text:`Exact usage: ${(u.inputTokens||0).toLocaleString()} tokens in (${(u.cachedTokens||0).toLocaleString()} from the prompt cache, ${fresh.toLocaleString()} fresh), ${(u.outputTokens||0).toLocaleString()} out.`}));}
 const groups={scaffolding:{label:'Scaffolding (instructions & tools)',est:0,parts:[]},conversation:{label:'Conversation (messages & tool flow)',est:0,parts:[]}};
 for(const c of Object.values(d.categories||{})){
  const g=groups[c.group]||groups.conversation;
  g.est+=c.estTokens||0;
  if(c.count)g.parts.push(`${c.label}: ~${(c.estTokens||0).toLocaleString()} tok (${c.count})`);
 }
 for(const g of Object.values(groups))wrap.append(el('p',{class:'group-line',text:`${g.label}: ~${g.est.toLocaleString()} tokens est.`+(g.parts.length?`: ${g.parts.join(' · ')}`:': none')}));
 const bar=el('div',{class:'bar'});
 const colors={system:'#3fb8f5',tools:'#a26bf0',user:'#2fe3c4',assistant:'#f5c04f',toolflow:'#ff7b7b'};
 const total=Math.max(1,d.estTokens||1);
 for(const [k,c] of Object.entries(d.categories||{})){
  if(!c.chars)continue;
  bar.append(el('span',{style:`width:${100*(c.estTokens||0)/total}%;background:${colors[k]||'#666'}`,title:`${c.label}: ~${(c.estTokens||0).toLocaleString()} tokens`}));
 }
 wrap.append(bar);
 const msgs=el('div',{class:'msg-list'});
 for(const m of (d.messages||[]).slice(0,40))msgs.append(el('div',{class:'msg'},el('b',{text:`${m.role} · ~${Math.ceil((m.chars||0)/4).toLocaleString()} tok`}),el('span',{text:' '+(m.preview||'').slice(0,200)})));
 if((d.messages||[]).length>40)msgs.append(el('div',{class:'msg',text:`… ${d.messages.length-40} more parts`}));
 wrap.append(msgs);
 const btn=el('button',{class:'btn sm'+(analysisBusy.has(id)?' is-loading':''),text:d.analysis?.text?'Analyze again with AI':'Analyze with AI'});
 btn.disabled=analysisBusy.has(id);
 btn.addEventListener('click',async e=>{
  e.stopPropagation();
  analysisBusy.add(id);reqSig='';renderRequests(lastRequests);
  try{d.analysis={text:await window.bridge.analyze(id,Boolean(d.analysis?.text))};}
  catch(err){d.analysis={text:'Analysis failed: '+cleanIpcError(err)};}
  finally{analysisBusy.delete(id);reqSig='';renderRequests(lastRequests);}
 });
 wrap.append(el('div',{class:'actions'},btn));
 if(d.analysis?.text)wrap.append(el('p',{class:'analysis',text:d.analysis.text}));
 return tr;
}
function renderRequests(requests){
 lastRequests=requests||[];
 $('empty').hidden=lastRequests.length>0;
 const shown=lastRequests.slice(0,15);
 const sig=JSON.stringify([shown.map(r=>[r.id,r.status,r.error,r.usage?.inputTokens,r.usage?.outputTokens,r.queueMs]),expandedId]);
 if(sig===reqSig)return;
 reqSig=sig;
 const first=seenReqs===null;
 const rows=[];
 for(const r of shown){
  const source=(r.client?`${r.client} · ${r.via==='public'?'public':'local'}`:'—')+(r.key&&r.key!=='Owner'?` · key: ${r.key}`:'');
  const extra=[r.queueMs>=1000?`waited ${fmtWait(r.queueMs)} in queue`:'',r.queueJumped>0?'went ahead of a larger request':''].filter(Boolean).join(' · ');
  const cls=r.status==='failed'?'failed':r.status==='queued'?'warn':'ok';
  const tr=el('tr',{class:'req-row'+(expandedId===r.id?' open':'')+(!first&&!seenReqs.has(r.id)?' is-new':''),tabindex:'0'},
   el('td',{text:new Date(r.at).toLocaleTimeString()}),
   el('td',{text:source}),
   el('td',{},el('code',{text:r.model}),el('span',{class:'req-extra',text:r.effort||'default effort'})),
   el('td',{},el('span',{class:`status-chip ${cls}`,text:r.error||r.status}),extra?el('span',{class:'req-extra',text:extra}):null),
   el('td',{text:tokensCell(r)}));
  tr.addEventListener('click',()=>toggleDetail(r.id));
  tr.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();toggleDetail(r.id);}});
  rows.push(tr);
  if(expandedId===r.id)rows.push(buildDetailRow(r.id));
 }
 $('requests').replaceChildren(...rows);
 seenReqs=new Set(shown.map(r=>r.id));
}
function renderQueue(live,models){
 const box=$('queue-live');
 box.replaceChildren();
 const budgeted=(models||[]).filter(m=>m.tokensPerMinute>0);
 const byDeployment=new Map((live?.deployments||[]).map(d=>[d.deployment,d]));
 if(!live)box.append(el('p',{class:'queue-meta',text:'Live queue unavailable: the bridge is not running.'}));
 for(const m of budgeted){
  const d=byDeployment.get(m.deployment);
  const limit=m.tokensPerMinute;
  const raw=d?d.available:limit;
  const available=Math.max(0,Math.min(limit,raw));
  const pct=100*available/limit;
  const waiting=d?.waiting||[];
  const badges=el('span');
  if(d?.pausedForMs>0)badges.append(el('span',{class:'badge hot',text:`throttled · paused ${fmtWait(d.pausedForMs)}`}));
  if(waiting.length)badges.append(el('span',{class:'badge warn',text:`${waiting.length} waiting`}));
  if(!waiting.length&&!(d?.pausedForMs>0))badges.append(el('span',{class:'badge ok',text:'flowing'}));
  const card=el('div',{class:'queue-model'},
   el('div',{class:'queue-head'},el('b',{text:`${m.label||m.id} (${m.id})`}),badges),
   el('div',{class:'budget-track'},el('div',{class:'budget-fill'+(pct<5?' empty':pct<25?' low':''),style:`width:${pct.toFixed(1)}%`})),
   el('div',{class:'queue-meta',text:`${fmtTok(available)} of ${fmtTok(limit)} tokens available this minute · refills ${fmtTok(limit/60)} per second`+(raw<0?` · ${fmtTok(-raw)} over budget after a large request, refilling`:'')}));
  if(waiting.length){
   const tbody=el('tbody');
   for(const w of waiting){
    const tags=[w.priority?'next up (priority)':'',w.oversized?'larger than the whole budget: goes alone when full':''].filter(Boolean).join(' · ');
    tbody.append(el('tr',{},...[`${w.client||'client'} · ${w.model||m.id}`,`${fmtTok(w.tokens)} tokens`,fmtWait(w.waitedMs),tags].map(v=>el('td',{text:v}))));
   }
   const thead=el('thead',{},el('tr',{},...['Waiting request','Needs','Waited',''].map(v=>el('th',{text:v}))));
   card.append(el('div',{class:'table-wrap'},el('table',{class:'queue-waiting'},thead,tbody)));
  }
  box.append(card);
 }
 const free=(models||[]).filter(m=>!(m.tokensPerMinute>0)).map(m=>m.id);
 if(free.length)box.append(el('p',{class:'queue-meta',text:`No budget, so requests flow freely without queuing: ${free.join(', ')}. Set a tokens-per-minute budget on the Models tab to queue a model.`}));
}
function renderQueueStats(stats){
 const rows=[];
 for(const [key,label] of [['today','Today'],['week','Last 7 days']]){
  for(const [model,q] of Object.entries(stats?.[key]||{})){
   if(!q.admitted&&!q.throttled)continue;
   const pctWaited=q.admitted?Math.round(100*q.queued/q.admitted):0;
   const avg=q.queued?q.waitMs/q.queued:0;
   rows.push(el('tr',{},...[model,label,String(q.admitted),`${q.queued} (${pctWaited}%)`,q.queued?`${fmtWait(avg)} / ${fmtWait(q.maxWaitMs)}`:'—',String(q.jumped),String(q.throttled)].map(v=>el('td',{text:v}))));
  }
 }
 $('queue-stats').replaceChildren(...rows);
 $('queue-stats-empty').hidden=rows.length>0;
}

// ── Access keys ──
let lastKeys=[],keysSig='',seenKeys=null,openMenuId=null,expandedKeyId=null;
const revealed=new Map(); // key id → {masked, value} for keys shown in full
const KIND_LABELS={owner:'Owner',guest:'Guest',temporary:'Temporary'};
const AVATARS=['#20a58f','#3a7fe0','#8d5be0','#d0774a','#c49331','#cf5274','#3e9e6c','#5b6fd6'];
const avatarColor=s=>{let h=7;for(const c of String(s))h=(h*31+c.charCodeAt(0))>>>0;return AVATARS[h%AVATARS.length];};
const initials=s=>(String(s||'?').split(/\s+/).filter(Boolean).slice(0,2).map(w=>w[0].toUpperCase()).join(''))||'?';
const fmtEnd=iso=>new Date(iso).toLocaleString(undefined,{weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
function fmtLeft(ms){
 if(ms<=0)return 'ending now';
 if(ms<60000)return 'under a minute left';
 const m=Math.floor(ms/60000);
 if(m<60)return `${m} min left`;
 const h=Math.floor(m/60);
 if(h<48)return `${h} h ${m%60} min left`;
 return `${Math.floor(h/24)} days left`;
}
async function keyCall(cmd,messageId='keys-message'){
 try{const r=await window.bridge.keys(cmd);if(messageId)say(messageId,'');return r;}
 catch(err){const m=cleanIpcError(err);if(messageId)say(messageId,m,'error');toast(m,'error');return null;}
}
function fillEnds(box,k){
 const uses=k.kind==='owner'?'':`${k.requests||0} request${k.requests===1?'':'s'}${k.lastUsedAt?` · last ${fmtAgo(k.lastUsedAt)}`:''}`;
 if(k.kind==='owner'){box.replaceChildren(el('span',{text:'Never ends'}),el('small',{text:'Until you rotate it'}));return;}
 if(!k.expiresAt){box.replaceChildren(el('span',{text:'No end'}),el('small',{text:uses}));return;}
 const end=Date.parse(k.expiresAt),start=Date.parse(k.createdAt||'')||end-86400000;
 const frac=Math.max(0,Math.min(1,(end-Date.now())/Math.max(1,end-start)));
 const life=el('div',{class:'life'+(frac<.15?' low':'')},el('span',{style:`width:${(frac*100).toFixed(1)}%`}));
 const prev=box.querySelector('.life span');
 if(prev){prev.style.width=`${(frac*100).toFixed(1)}%`;prev.parentElement.className='life'+(frac<.15?' low':'');box.firstChild.textContent=fmtEnd(k.expiresAt);box.children[1].textContent=`${fmtLeft(end-Date.now())} · ${uses}`;return;}
 box.replaceChildren(el('span',{text:fmtEnd(k.expiresAt)}),el('small',{text:`${fmtLeft(end-Date.now())} · ${uses}`}),life);
}
function updateKeyTimes(){for(const k of lastKeys){const box=document.querySelector(`.key-row[data-id="${CSS.escape(k.id)}"] .key-ends`);if(box)fillEnds(box,k);}}
function renderKeys(list){
 lastKeys=list||[];
 for(const [id,r] of revealed){const k=lastKeys.find(x=>x.id===id);if(!k||k.masked!==r.masked)revealed.delete(id);}
 const sig=JSON.stringify([lastKeys.map(k=>[k.id,k.label,k.kind,k.masked,k.status,k.expiresAt,k.history?.length]),[...revealed.keys()],expandedKeyId]);
 if(sig===keysSig||openMenuId){updateKeyTimes();return;}
 keysSig=sig;
 const first=seenKeys===null;
 $('keys').replaceChildren(...lastKeys.map(k=>keyRow(k,!first&&!seenKeys.has(k.id))));
 seenKeys=new Set(lastKeys.map(k=>k.id));
 updateKeyTimes();
}
function keyRow(k,isNew){
 const off=k.status==='disabled';
 const row=el('div',{class:'key-row'+(isNew?' is-new':'')+(off?' off':''),dataset:{id:k.id}});
 const avatar=k.kind==='owner'?el('span',{class:'avatar',style:'background:linear-gradient(135deg,#2fe3c4,#3fb8f5);color:#03231d'},icon('key')):el('span',{class:'avatar',style:`background:${avatarColor(k.label||k.id)}`,text:initials(k.label)});
 row.append(el('div',{class:'key-who'},avatar,el('div',{style:'min-width:0'},el('b',{text:k.label}),el('small',{},el('span',{class:'pill '+(k.kind==='owner'?'accent':k.kind==='temporary'?'info':''),style:'padding:0 8px;font-size:11px',text:KIND_LABELS[k.kind]||k.kind}),el('span',{class:off?'failed':'ok',text:off?'Off':'Active'})))));
 const shown=revealed.get(k.id);
 const eye=el('button',{class:'icon-copy',title:shown?'Hide the key':'Show the full key','aria-label':shown?'Hide the key':'Show the full key'},icon(shown?'eyeoff':'eye'));
 eye.addEventListener('click',async()=>{
  if(revealed.has(k.id))revealed.delete(k.id);
  else{const r=await keyCall({action:'reveal',id:k.id});if(r?.key)revealed.set(k.id,{masked:k.masked,value:r.key});}
  keysSig='';renderKeys(lastKeys);
 });
 const copy=el('button',{class:'icon-copy',title:'Copy the key','aria-label':'Copy the key'},icon('copy'));
 copy.addEventListener('click',async()=>{const r=await keyCall({action:'copy',id:k.id});if(r){flashDone(copy);toast(r.message||'Key copied');}});
 row.append(el('div',{class:'key-secret'},el('code',{class:'key-value'+(shown?' revealed':''),text:shown?.value||k.masked}),eye,copy));
 row.append(el('div',{class:'key-ends'}));
 const actions=el('div',{class:'key-actions'});
 const setup=el('button',{class:'btn sm',title:'Copy the base URL, key, models and end time'},icon('clipboard'),'Setup details');
 setup.addEventListener('click',async()=>{const r=await keyCall({action:'copy-setup',id:k.id});if(r){flashDone(setup);toast(r.message||'Setup details copied');}});
 actions.append(setup);
 if(k.kind!=='owner'){
  const sw=el('button',{class:'switch',role:'switch','aria-checked':String(!off),title:off?'Turn on':'Turn off','aria-label':`${off?'Turn on':'Turn off'} ${k.label}`});
  sw.addEventListener('click',async()=>{sw.setAttribute('aria-checked',String(off));sw.disabled=true;const r=await keyCall({action:'toggle',id:k.id});if(r)toast(r.message||(off?'Key turned on':'Key turned off'));await refresh();});
  actions.append(sw);
 }
 actions.append(menuButton(k));
 row.append(actions);
 if(expandedKeyId===k.id&&k.history?.length){
  const box=el('div',{class:'key-versions'});
  for(const h of k.history.slice().reverse()){
   const rb=el('button',{class:'btn sm',text:'Go back to this'});
   rb.addEventListener('click',async()=>{
    if(!await ask({title:`Go back to v${h.v} of “${k.label}”?`,body:'The current value moves into history and this one works from the next request.',ok:'Go back'}))return;
    const r=await keyCall({action:'revert',id:k.id,v:h.v});if(r)toast(r.message||'Done');await refresh();
   });
   box.append(el('div',{class:'msg'},el('span',{text:`v${h.v} · ${h.masked} · created ${new Date(h.createdAt).toLocaleString()}`}),rb));
  }
  row.append(box);
 }
 return row;
}
async function keyAction(k,cmd,confirmation){
 if(confirmation&&!await ask(confirmation))return;
 const r=await keyCall({...cmd,id:k.id});
 if(r)toast(r.message||'Done');
 await refresh();
}
function menuButton(k){
 const wrap=el('div',{class:'menu-wrap'});
 const b=el('button',{class:'btn icon sm ghost',title:'More actions','aria-label':`More actions for ${k.label}`,'aria-haspopup':'menu','aria-expanded':'false'},icon('more'));
 b.addEventListener('click',e=>{e.stopPropagation();if(openMenuId===k.id){closeMenus();return;}closeMenus();openMenu(wrap,b,k);});
 wrap.append(b);
 return wrap;
}
function openMenu(wrap,b,k){
 openMenuId=k.id;
 b.setAttribute('aria-expanded','true');
 const m=el('div',{class:'menu',role:'menu'});
 const item=(ic,text,fn,danger)=>{const it=el('button',{role:'menuitem',class:danger?'danger':null},icon(ic),el('span',{text}));it.addEventListener('click',async e=>{e.stopPropagation();closeMenus();await fn();});m.append(it);};
 item(revealed.has(k.id)?'eyeoff':'eye',revealed.has(k.id)?'Hide the key':'Show the full key',async()=>{if(revealed.has(k.id))revealed.delete(k.id);else{const r=await keyCall({action:'reveal',id:k.id});if(r?.key)revealed.set(k.id,{masked:k.masked,value:r.key});}keysSig='';renderKeys(lastKeys);});
 if(k.kind==='owner'){
  m.append(el('hr'));
  item('rotate','Rotate key…',()=>keyAction(k,{action:'rotate-owner'},{title:'Rotate the owner key?',body:'The current key stops working immediately: Cursor and anything else using it fail until you paste in the new key, which is copied to the clipboard. Codex bridge mode picks it up by itself.',ok:'Rotate key',danger:true}),true);
 }else if(k.kind==='temporary'){
  m.append(el('hr'));
  item('stop','End now…',()=>keyAction(k,{action:'delete'},{title:`End “${k.label}” now?`,body:'The key stops working immediately and is deleted.',ok:'End now',danger:true}),true);
 }else{
  if(k.history?.length)item('history',expandedKeyId===k.id?'Hide versions':`Versions (${k.history.length})`,async()=>{expandedKeyId=expandedKeyId===k.id?null:k.id;keysSig='';renderKeys(lastKeys);});
  item('rotate','Reset value…',()=>keyAction(k,{action:'reset'},{title:`Reset “${k.label}”?`,body:'It gets a new value. The old one stops working immediately but is kept as a version you can go back to.',ok:'Reset'}));
  m.append(el('hr'));
  item('trash','Delete…',()=>keyAction(k,{action:'delete'},{title:`Delete “${k.label}”?`,body:'The key and its version history are deleted permanently.',ok:'Delete',danger:true}),true);
 }
 wrap.append(m);
 if(m.getBoundingClientRect().bottom>window.innerHeight-12)m.classList.add('up');
}
function closeMenus(){
 document.querySelectorAll('.menu').forEach(m=>m.remove());
 document.querySelectorAll('.menu-wrap [aria-expanded="true"]').forEach(b=>b.setAttribute('aria-expanded','false'));
 const had=openMenuId;
 openMenuId=null;
 if(had)renderKeys(lastKeys);
}
document.addEventListener('click',e=>{if(openMenuId&&!e.target.closest('.menu'))closeMenus();});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&openMenuId)closeMenus();});

// New key dialog
const expiryValue=()=>document.querySelector('input[name="key-expiry"]:checked')?.value||'24';
const localInputValue=d=>{const p=n=>String(n).padStart(2,'0');return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;};
function updateKeyForm(){
 const v=expiryValue();
 $('key-until-wrap').hidden=v!=='until';
 if(v==='until'){
  $('key-until').min=localInputValue(new Date(Date.now()+120000));
  if(!$('key-until').value)$('key-until').value=localInputValue(new Date(Date.now()+86400000));
 }
 $('key-create').textContent=v==='0'?'Create guest key':'Create temporary key';
 const note=$('key-create-note');
 note.className='field-note';
 note.textContent=v==='0'?'A guest key works until you turn it off or delete it.':v==='until'?'It stops working at that time and is deleted.':`It ends ${fmtEnd(new Date(Date.now()+Number(v)*3600000).toISOString())}, then it is deleted.`;
}
document.querySelectorAll('input[name="key-expiry"]').forEach(r=>r.addEventListener('change',updateKeyForm));
function openKeyDialog(){
 $('key-form-view').hidden=false;
 $('key-created').hidden=true;
 $('key-label').value='';
 document.querySelector('input[name="key-expiry"][value="24"]').checked=true;
 $('key-until').value='';
 updateKeyForm();
 $('key-dialog').showModal();
 setTimeout(()=>$('key-label').focus(),60);
}
$('key-new').addEventListener('click',openKeyDialog);
$('key-dialog').addEventListener('close',()=>{$('key-created-key').textContent='';});
function showCreatedKey(c,message){
 $('key-form-view').hidden=true;
 $('key-created').hidden=false;
 $('key-created').dataset.id=c.id;
 hydrateIcons($('key-created'));
 const mark=$('key-created').querySelector('.success-mark');
 mark.replaceWith(mark.cloneNode(true)); // replay the check animation
 $('key-created-title').textContent=c.expiresAt?'Temporary key created':'Guest key created';
 $('key-created-note').textContent=`${message} Send these details to the person you are giving access to.`;
 $('key-created-url').textContent=c.baseUrl+(c.local?' (this computer only: the public URL is off)':'');
 $('key-created-key').textContent=c.key;
 $('key-created-models').textContent=(c.models||[]).join(', ');
 $('key-created-ends').textContent=c.expiresAt?`${fmtEnd(c.expiresAt)}, then the key is deleted`:'Never: works until you turn it off or delete it';
 say('key-created-message','');
}
$('key-create').addEventListener('click',()=>busy($('key-create'),async()=>{
 const v=expiryValue(),note=$('key-create-note');
 const cmd={action:'create',label:$('key-label').value.trim()};
 if(v==='until'){
  const at=$('key-until').value;
  if(!at){note.className='field-note failed';note.textContent='Pick when the key should end.';return;}
  cmd.until=new Date(at).toISOString();
 }else cmd.hours=Number(v);
 try{
  const r=await window.bridge.keys(cmd);
  showCreatedKey(r.created,r.message);
  toast('Key created and copied to the clipboard');
 }catch(err){note.className='field-note failed';note.textContent=cleanIpcError(err);}
 await refresh();
}));
$('key-label').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();$('key-create').click();}});
$('key-created-copy-key').addEventListener('click',async e=>{const b=e.currentTarget;const r=await keyCall({action:'copy',id:$('key-created').dataset.id},'key-created-message');if(r){flashDone(b);toast(r.message||'Key copied');}});
$('key-created-copy-all').addEventListener('click',async e=>{const b=e.currentTarget;const r=await keyCall({action:'copy-setup',id:$('key-created').dataset.id},'key-created-message');if(r){flashDone(b);toast(r.message||'Setup details copied');}});
$('key-created-done').addEventListener('click',()=>$('key-dialog').close());
document.querySelectorAll('[data-copy-from]').forEach(b=>b.addEventListener('click',()=>copyText($(b.dataset.copyFrom).textContent.replace(/ \(this computer only.*$/,''),b)));

// ── Bridge lifecycle & status ──
const lifecycleButtons=()=>[...document.querySelectorAll('[data-action="toggle"],[data-action="restart"]')];
function setLifecycleDisabled(disabled){for(const b of lifecycleButtons())b.disabled=disabled;}
function setToggleState({running,busy}){
 const button=$('bridge-toggle');
 const pending=Boolean(busy)||actionPending;
 const stopping=busy==='stop';
 const on=stopping||running;
 button.classList.toggle('is-on',on);
 button.classList.toggle('is-busy',pending);
 button.setAttribute('aria-checked',String(on));
 button.dataset.nextAction=on?'stop':'start';
 const label=pending?(stopping?'Stopping':'Starting'):(on?'On':'Off');
 button.querySelector('.toggle-label').textContent=label;
 button.setAttribute('aria-label',on?'Stop bridge':'Start bridge');
 button.title=on?'Stop the bridge':'Start the bridge';
}
function renderStatus(s){
 $('status').textContent=s.busy?(s.busy==='restart'?'Restarting…':s.busy==='stop'?'Stopping…':'Starting…'):(s.running?'Bridge running':'Bridge stopped');
 $('status-dot').className='dot '+(s.busy?'busy':s.running?'on':'bad');
 $('status-sub').textContent=s.running?(s.mode==='off'?'Local only':s.baseUrl?(s.mode==='named'?'Permanent URL':'Temporary URL'):'Public URL not connected'):'Not serving requests';
 setLifecycleDisabled(Boolean(s.busy)||actionPending);
 setToggleState(s);
}
function renderCodexSwitch(codex,models,platform){
 $('codex-card').hidden=platform&&platform!=='win32';
 const button=$('codex-toggle');
 const on=Boolean(codex?.enabled);
 button.classList.toggle('is-on',on);
 button.classList.toggle('is-busy',codexPending);
 button.setAttribute('aria-checked',String(on));
 button.disabled=codexPending||Boolean(codex?.error)||(Boolean(codex?.managed)&&!on);
 button.querySelector('.toggle-label').textContent=codexPending?'Switching…':on?'On':'Off';
 $('codex-mode').textContent=codex?.error?`Codex settings unavailable: ${codex.error}`:codex?.managed&&!on?'Codex settings changed outside the bridge; resolve that before switching':on?'Codex uses the bridge (adds your Claude models)':'Codex uses your OpenAI models';
 $('codex-model-list').textContent=`Bridge mode adds: ${(models||[]).filter(m=>m.protocol!=='chatgpt').map(m=>m.label||m.id).join(' · ')||'none (add a Claude model first)'}. Choose reasoning effort in Codex.`;
}
$('codex-toggle').addEventListener('click',async()=>{
 const enabled=$('codex-toggle').getAttribute('aria-checked')!=='true';
 if(!await ask({title:enabled?'Use the bridge in Codex?':'Go back to your OpenAI setup in Codex?',body:`Codex ${enabled?'gets your Claude models from the bridge':'goes back to your previous OpenAI setup'}. It restarts now and any running tasks stop.`,ok:'Switch and restart Codex'}))return;
 codexPending=true;
 say('codex-message','Saving Codex settings and restarting the desktop app…');
 try{const result=await window.bridge.codexSwitch(enabled);say('codex-message',result.message,'ok');toast(result.message,'info');}
 catch(error){say('codex-message',cleanIpcError(error),'error');}
 finally{codexPending=false;await refresh();}
});
document.querySelectorAll('[data-action]').forEach(button=>button.addEventListener('click',async()=>{
 const raw=button.dataset.action;
 if(raw==='copy-url'||raw==='copy-key'){
  try{const m=await window.bridge.action(raw);flashDone(button);toast(m);}
  catch(error){toast(cleanIpcError(error),'error');}
  return;
 }
 const action=raw==='toggle'?button.dataset.nextAction:raw;
 if(action==='stop'&&!await ask({title:'Stop the bridge?',body:'Cursor, Codex and everyone with a key lose access until you start it again.',ok:'Stop bridge',danger:true}))return;
 actionPending=true;
 setLifecycleDisabled(true);
 setToggleState({running:action==='stop'||bridgeRunning,busy:action});
 $('status-dot').className='dot busy';
 try{
  say('message',action==='restart'?'Restarting bridge…':action==='stop'?'Stopping bridge…':'Starting bridge…');
  const m=await window.bridge.action(action);
  say('message',m,'ok');toast(m);
 }catch(error){say('message',cleanIpcError(error),'error');toast(cleanIpcError(error),'error');}
 finally{actionPending=false;await refresh();}
}));
window.bridge.onLifecycleError(message=>{say('message',`Automatic start failed: ${message}`,'error');toast(`Automatic start failed: ${message}`,'error');});

// ── Settings ──
// Form fields are filled from the bridge until the user edits them, so the
// 2.5 s refresh never overwrites what is being typed.
const editing=new Set();
document.querySelectorAll('[data-page="settings"] input,[data-page="settings"] select').forEach(e=>{
 if(e.name==='data-part')return;
 e.addEventListener('input',()=>editing.add(e.id||e.name));
 e.addEventListener('change',()=>editing.add(e.id||e.name));
});
const fill=(id,value)=>{if(!editing.has(id))$(id).value=value;};
const fmtBytes=n=>n>=1048576?`${(n/1048576).toFixed(1)} MB`:`${Math.max(1,Math.round(n/1024))} KB`;
let analyzerSig='',bloatModelSig='',forceTunnelOptions=false;
function renderTunnel(s){
 const a=s.appSettings||{},t=s.tunnelConfig||{};
 const v=endpointView(s);
 $('tunnel-dot').className=`dot ${v.dot}`;
 $('tunnel-now').textContent=v.url?v.url.replace(/\/v1$/,''):v.kind;
 $('tunnel-sub').textContent=s.mode==='off'?'The public URL is off. Codex and other apps on this computer keep working; Cursor needs one of the options below.':v.url?v.note:(s.tunnel?.error||v.note);
 $('tunnel-reconnect').hidden=s.mode==='off'||!s.running;
 $('tunnel-pill').textContent=v.kind;
 $('tunnel-pill').className=`pill ${v.cls}`;
 const configured=Boolean(t.hostname&&t.hasToken);
 $('cf-options').hidden=configured&&!forceTunnelOptions;
 $('cf-connected').hidden=!configured;
 if(configured){
  $('cf-host').textContent=t.hostname;
  $('cf-source').textContent=t.managed?`Created by Router Bridge in your Cloudflare account${t.zone?` (${t.zone})`:''}`:'Your own tunnel from the Cloudflare dashboard';
  $('tunnel-token-state').textContent=t.hasToken?'Saved (encrypted)':'None';
 }
 if(!editing.has('tunnel-mode'))document.querySelectorAll('input[name="tunnel-mode"]').forEach(r=>{r.checked=r.value===(a.tunnelMode||'auto');});
 if(!editing.has('tunnel-fallback'))$('tunnel-fallback').checked=a.tunnelFallback!==false;
 const port=((s.localUrl||'').match(/:(\d+)\//)||[])[1]||'17834';
 $('tunnel-service').textContent=`localhost:${port}`;
 $('tunnel-service-2').textContent=`localhost:${port}`;
}
function renderSettings(s){
 const a=s.appSettings||{},sys=s.system||{},d=s.data||{};
 renderTunnel(s);
 $('sys-version').textContent=`${sys.version||'—'} · ${({win32:'Windows',darwin:'macOS',linux:'Linux'})[sys.platform]||sys.platform||''}`;
 if(sys.version)$('side-version').textContent=`Version ${sys.version}`;
 const port=((s.localUrl||'').match(/:(\d+)\//)||[])[1]||'17834';
 fill('srv-port',port);
 $('srv-login-wrap').hidden=!sys.loginItemSupported;
 if(!editing.has('srv-login'))$('srv-login').checked=Boolean(sys.openAtLogin);
 const tool=(c,custom)=>c?.found?`${c.path}${c.custom?' (set in Settings)':' (found automatically)'}`:custom?`Not found at ${custom}`:'Not found: install it to use these models';
 $('tool-claude').textContent=tool(sys.claudeCli,a.claudeCliPath);
 $('tool-codex').textContent=tool(sys.codexCli,a.codexCliPath);
 fill('set-claude-path',a.claudeCliPath||'');
 fill('set-codex-path',a.codexCliPath||'');
 const sig=JSON.stringify((s.models||[]).map(m=>m.id));
 const options=()=>(s.models||[]).map(m=>el('option',{value:m.id,text:`${m.label||m.id} (${m.id})`}));
 if(sig!==analyzerSig&&!editing.has('set-analyzer')){analyzerSig=sig;$('set-analyzer').replaceChildren(...options());}
 if(!editing.has('set-analyzer'))$('set-analyzer').value=a.analyzerModel||'bridge-claude-haiku';
 if(!editing.has('bloat-level'))document.querySelectorAll('input[name="bloat-level"]').forEach(r=>{r.checked=r.value===(a.bloatLevel||'off');});
 if(sig!==bloatModelSig&&!editing.has('set-bloat-model')){bloatModelSig=sig;$('set-bloat-model').replaceChildren(...options());}
 if(!editing.has('set-bloat-model'))$('set-bloat-model').value=a.bloatModel||'bridge-claude-haiku';
 if(!editing.has('optimizer-level'))document.querySelectorAll('input[name="optimizer-level"]').forEach(r=>{r.checked=r.value===(a.optimizerLevel||'off');});
 const lvl=a.optimizerLevel||'off';
 $('optimizer-state').textContent=lvl!=='off'?`On · ${cap(lvl)}`:'Off';
 $('optimizer-state').className='pill'+(lvl!=='off'?' ok':'');
 $('data-file').textContent=d.file||'—';
 $('data-size').textContent=d.bytes?fmtBytes(d.bytes):'—';
 $('data-counts').textContent=`${(d.requests||0).toLocaleString()} requests · ${(d.breakdowns||0).toLocaleString()} breakdowns · ${(d.guestKeys||0).toLocaleString()} guest and temporary keys`;
 fill('set-history',a.requestHistoryLimit||500);
 fill('set-breakdowns',a.breakdownLimit||60);
}
async function settingsCall(messageId,btn,fn,clearIds){
 return busy(btn,async()=>{
  say(messageId,'');
  try{const r=await fn();if(r?.message){toast(r.message);}(clearIds||[]).forEach(id=>editing.delete(id));return r;}
  catch(err){say(messageId,cleanIpcError(err),'error');toast(cleanIpcError(err),'error');}
  finally{await refresh();}
 });
}
// Levels apply the moment you pick one.
for(const [name,key,label] of [['optimizer-level','optimizerLevel','Prompt optimizer'],['bloat-level','bloatLevel','Bloat remover']]){
 document.querySelectorAll(`input[name="${name}"]`).forEach(r=>r.addEventListener('change',async()=>{
  editing.add(name);
  try{await window.bridge.appSettings({[key]:r.value});toast(`${label}: ${cap(r.value)}`);say(name==='optimizer-level'?'optimizer-message':'bloat-message','');}
  catch(err){say(name==='optimizer-level'?'optimizer-message':'bloat-message',cleanIpcError(err),'error');}
  editing.delete(name);
  await refresh();
 }));
}
$('set-bloat-model').addEventListener('change',async()=>{
 try{await window.bridge.appSettings({bloatModel:$('set-bloat-model').value});toast('Deep summaries model saved');}
 catch(err){say('bloat-message',cleanIpcError(err),'error');}
 editing.delete('set-bloat-model');await refresh();
});
$('tunnel-save').addEventListener('click',async()=>{
 const mode=document.querySelector('input[name="tunnel-mode"]:checked')?.value||'auto';
 if(mode==='off'&&!await ask({title:'Turn the public URL off?',body:'Cursor can’t reach the bridge until you turn it back on. Codex and other clients on this computer keep working.',ok:'Turn off',danger:true}))return;
 settingsCall('tunnel-message',$('tunnel-save'),()=>window.bridge.tunnel({action:'save',mode,fallback:$('tunnel-fallback').checked}),['tunnel-mode','tunnel-fallback']);
});
$('tunnel-reconnect').addEventListener('click',e=>settingsCall('tunnel-message',e.currentTarget,()=>window.bridge.tunnel({action:'reconnect'})));
$('tunnel-remove').addEventListener('click',async()=>{
 const t=lastSnap?.tunnelConfig||{};
 const box=t.managed?el('label',{class:'check'},el('input',{type:'checkbox',id:'cf-delete-too',checked:true}),` Also delete the tunnel and ${t.hostname} from my Cloudflare account`):null;
 if(!await ask({title:`Disconnect ${t.hostname||'your tunnel'}?`,body:'This computer stops using the tunnel and switches to a temporary public URL. Anyone using the permanent URL loses access.',ok:'Disconnect',danger:true,extra:box}))return;
 const deleteInCloudflare=Boolean(box?.querySelector('input')?.checked);
 forceTunnelOptions=false;
 settingsCall('tunnel-message',$('tunnel-remove'),()=>window.bridge.tunnel({action:'remove',deleteInCloudflare}),['tunnel-mode']);
});
$('cf-change').addEventListener('click',()=>{forceTunnelOptions=!forceTunnelOptions;$('cf-change').textContent=forceTunnelOptions?'Keep this tunnel':'Use a different tunnel';if(lastSnap)renderTunnel(lastSnap);});
$('cf-dashboard').addEventListener('click',()=>window.bridge.cloudflare({action:'open-dashboard'}).catch(err=>toast(cleanIpcError(err),'error')));
$('cf-start').addEventListener('click',openCloudflare);
$('cf-quick').addEventListener('click',async()=>{
 if(!await ask({title:'Use a temporary URL?',body:'Free and needs no account. The URL changes every time the bridge starts, so you paste the new one into Cursor after each restart.',ok:'Use a temporary URL'}))return;
 forceTunnelOptions=false;
 settingsCall('tunnel-message',$('cf-quick'),()=>window.bridge.tunnel({action:'save',mode:'quick',fallback:$('tunnel-fallback').checked}),['tunnel-mode']);
});
$('cf-paste').addEventListener('click',()=>{
 $('tunnel-hostname').value=lastSnap?.tunnelConfig?.managed?'':(lastSnap?.tunnelConfig?.hostname||'');
 $('tunnel-token').value='';
 say('tunnel-dialog-message','','error');
 $('tunnel-dialog').showModal();
 setTimeout(()=>$('tunnel-hostname').focus(),60);
});
$('tunnel-token-save').addEventListener('click',()=>busy($('tunnel-token-save'),async()=>{
 try{
  const r=await window.bridge.tunnel({action:'save',mode:'named',hostname:$('tunnel-hostname').value,token:$('tunnel-token').value,fallback:$('tunnel-fallback').checked});
  $('tunnel-token').value='';
  $('tunnel-dialog').close();
  forceTunnelOptions=false;
  toast(r.message||'Saved');
 }catch(err){say('tunnel-dialog-message',cleanIpcError(err),'error');}
 await refresh();
}));
$('srv-port-save').addEventListener('click',async()=>{
 const port=Number($('srv-port').value);
 if(!await ask({title:`Move the bridge to port ${port}?`,body:'It restarts now, which interrupts requests in progress.',ok:'Change port'}))return;
 settingsCall('srv-message',$('srv-port-save'),()=>window.bridge.server({action:'port',port}),['srv-port']);
});
$('srv-login').addEventListener('change',()=>settingsCall('srv-message',null,()=>window.bridge.server({action:'login-item',enabled:$('srv-login').checked}),['srv-login']));
$('tools-save').addEventListener('click',()=>settingsCall('tools-message',$('tools-save'),()=>window.bridge.appSettings({claudeCliPath:$('set-claude-path').value,codexCliPath:$('set-codex-path').value,analyzerModel:$('set-analyzer').value}),['set-claude-path','set-codex-path','set-analyzer']));
$('history-save').addEventListener('click',()=>settingsCall('data-message',$('history-save'),()=>window.bridge.appSettings({requestHistoryLimit:Number($('set-history').value),breakdownLimit:Number($('set-breakdowns').value)}),['set-history','set-breakdowns']));
$('data-open').addEventListener('click',e=>settingsCall('data-message',e.currentTarget,()=>window.bridge.data({action:'open-folder'})));
$('data-compact').addEventListener('click',e=>settingsCall('data-message',e.currentTarget,()=>window.bridge.data({action:'compact'})));
$('data-select-all').addEventListener('click',()=>{
 const boxes=[...document.querySelectorAll('input[name="data-part"]')];
 const all=boxes.every(b=>b.checked);
 boxes.forEach(b=>{b.checked=!all;});
 $('data-select-all').textContent=all?'Select everything':'Select none';
});
$('data-clear').addEventListener('click',async()=>{
 const boxes=[...document.querySelectorAll('input[name="data-part"]:checked')];
 if(!boxes.length){say('data-message','Choose what to clear first.','error');return;}
 const list=boxes.map(b=>`• ${b.parentElement.textContent.trim()}`).join('\n');
 if(!await ask({title:'Clear these from this computer?',body:`This can’t be undone.\n\n${list}`,ok:'Clear',danger:true}))return;
 settingsCall('data-message',$('data-clear'),async()=>{
  const r=await window.bridge.data({action:'clear',parts:boxes.map(b=>b.value)});
  document.querySelectorAll('input[name="data-part"]').forEach(b=>{b.checked=false;});
  $('data-select-all').textContent='Select everything';
  return r;
 },[...editing]);
});

// ── Connect Cloudflare wizard ──
let cfPoll=null,cfOpen=false,cfState=null,cfViewKey='',cfHostDraft='';
async function openCloudflare(){
 try{
  let st=await window.bridge.cloudflare({action:'status'});
  if(st.step==='done'||st.step==='error')st=await window.bridge.cloudflare({action:'reset'});
  cfOpen=true;cfHostDraft='';cfViewKey='';
  renderCf(st);
  $('cf-dialog').showModal();
  clearInterval(cfPoll);
  cfPoll=setInterval(async()=>{if(!cfOpen)return;try{renderCf(await window.bridge.cloudflare({action:'status'}));}catch{}},700);
 }catch(err){toast(cleanIpcError(err),'error');}
}
function closeCf(){$('cf-dialog').close();}
$('cf-x').addEventListener('click',closeCf);
$('cf-dialog').addEventListener('close',()=>{
 cfOpen=false;clearInterval(cfPoll);
 if(cfState?.step==='signing-in')window.bridge.cloudflare({action:'cancel'}).catch(()=>{});
 else if(cfState?.step==='done'||cfState?.step==='error')window.bridge.cloudflare({action:'reset'}).catch(()=>{});
 refresh();
});
const put=(parent,...kids)=>{parent.append(...kids.flat().filter(k=>k!=null&&k!==false));return parent;};
function cfActions(...buttons){return el('div',{class:'actions'},...buttons);}
function cfButton(text,cls,fn,iconName){const b=el('button',{class:`btn ${cls||''}`,type:'button'},iconName?icon(iconName):null,text);b.addEventListener('click',()=>fn(b));return b;}
function renderCf(st){
 cfState=st;
 const step=st.step==='idle'&&st.signedIn?'signed-in':st.step;
 const key=JSON.stringify([step,st.error,st.progress,st.url?1:0,st.zone,st.hostname]);
 if(key===cfViewKey)return;
 if(step==='signed-in'&&$('cf-hostname'))cfHostDraft=$('cf-hostname').value;
 cfViewKey=key;
 const body=$('cf-body');
 const view=el('div',{class:'view'});
 const current=lastSnap?.tunnelConfig||{};
 if(step==='idle'){
  $('cf-lead').textContent='A permanent URL on your own domain, created for you.';
  put(view,
   el('ol',{class:'progress-list',style:'margin:0 0 6px'},
    el('li',{},icon('cloud'),el('span',{},'Sign in to Cloudflare in your browser and ',el('b',{text:'pick a domain'}),' that is on your account.')),
    el('li',{},icon('globe'),el('span',{text:'Router Bridge creates a tunnel and a hostname such as router-bridge.yourdomain.com there.'})),
    el('li',{},icon('check'),el('span',{text:'This computer connects to it. The URL stays the same across restarts.'}))),
   st.error?el('div',{class:'callout warn',style:'margin-top:14px'},icon('warn'),el('p',{text:st.error})):null,
   el('p',{class:'fast-note',style:'margin-top:14px'},'You need a free Cloudflare account with at least one domain on it. ',(()=>{const a=el('a',{href:'#',text:'Create a Cloudflare account'});a.addEventListener('click',e=>{e.preventDefault();window.bridge.openLink('cloudflareSignup');});return a;})(),'. Your own tunnels and the cloudflared setup on this computer are never touched.'),
   cfActions(cfButton('Cancel','ghost',closeCf),cfButton('Open Cloudflare sign-in','primary',b=>busy(b,async()=>{try{renderCf(await window.bridge.cloudflare({action:'login'}));}catch(err){toast(cleanIpcError(err),'error');}}),'external')));
 }else if(step==='signing-in'){
  $('cf-lead').textContent='Finish in your browser, then come back here.';
  put(view,el('div',{class:'wait'},el('div',{class:'spinner'}),el('b',{text:'Waiting for Cloudflare…'}),el('p',{style:'margin:0'},'In the Cloudflare page: log in, ',el('b',{text:'click the domain to use'}),', then ',el('b',{text:'Authorize'}),'.'),el('p',{class:'fast-note',style:'margin:0'},st.url?'If no browser page opened, use the button below.':'Starting cloudflared…')),
   cfActions(cfButton('Cancel','ghost',async()=>{renderCf(await window.bridge.cloudflare({action:'cancel'}));}),st.url?cfButton('Open the sign-in page','',async()=>{await window.bridge.cloudflare({action:'open-login'}).catch(err=>toast(cleanIpcError(err),'error'));},'external'):null));
 }else if(step==='signed-in'){
  $('cf-lead').textContent='Choose the address for your bridge.';
  const zone=st.zone;
  const input=el('input',{id:'cf-hostname',type:'text',autocomplete:'off',spellcheck:'false',placeholder:zone?`router-bridge.${zone}`:'bridge.yourdomain.com'});
  input.value=cfHostDraft||(zone?`router-bridge.${zone}`:'');
  const create=cfButton('Create my URL','primary',b=>cfCreate(b),'check');
  input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();create.click();}});
  put(view,
   el('div',{class:'signed'},icon('check'),el('span',{},'Signed in to Cloudflare',zone?el('span',{},' · domain ',el('b',{text:zone})):null)),
   el('label',{style:'margin-top:16px'},'Hostname',input),
   el('p',{class:'field-note',text:zone?`Any name ending in .${zone}. It must not be in use in your DNS yet.`:'A name on the domain you picked when you signed in, for example bridge.yourdomain.com.'}),
   current.hostname?el('div',{class:'callout',style:'margin-top:14px'},icon('info'),el('p',{text:`This replaces ${current.hostname} on this computer.${current.managed?'':' That tunnel stays in your Cloudflare dashboard.'}`})):null,
   st.error?el('div',{class:'callout warn',style:'margin-top:14px'},icon('warn'),el('p',{text:st.error})):null,
   cfActions(cfButton('Use another account or domain','ghost',async b=>{await window.bridge.cloudflare({action:'sign-out'});busy(b,async()=>renderCf(await window.bridge.cloudflare({action:'login'})));}),cfButton('Cancel','ghost',closeCf),create));
  setTimeout(()=>{if(document.activeElement===document.body||!document.activeElement?.closest('#cf-dialog'))input.focus();},50);
 }else if(step==='creating'||step==='connecting'){
  $('cf-lead').textContent='Setting up your permanent URL. This takes up to a minute.';
  const items=(st.progress||[]).map((p,i,arr)=>{const now=i===arr.length-1;return el('li',{class:now?'now':''},now?el('span',{class:'mini-spin'}):icon('check'),el('span',{text:p}));});
  put(view,el('ul',{class:'progress-list'},...items),el('p',{class:'fast-note',style:'margin-top:14px',text:'You can close this window; setup carries on and the result shows under Settings → Public URL.'}),cfActions(cfButton('Close','ghost',closeCf)));
 }else if(step==='done'){
  const url=`https://${st.hostname}/v1`;
  $('cf-lead').textContent='Your bridge has a permanent URL.';
  const copy=el('button',{class:'icon-copy',title:'Copy'},icon('copy'));
  copy.addEventListener('click',()=>copyText(url,copy,'Base URL copied'));
  put(view,el('div',{class:'success-mark'},icon('check')),el('h2',{style:'text-align:center',text:'You’re connected'}),el('p',{style:'text-align:center',text:'Use this as the base URL in Cursor. It stays the same across restarts and reboots.'}),
   el('div',{class:'created-box',style:'margin-top:14px'},el('div',{class:'created-line'},el('span',{text:'Base URL'}),el('code',{text:url}),copy)),
   cfActions(cfButton('Copy setup for Cursor','',b=>copyOwnerSetup(b),'clipboard'),cfButton('Done','primary',closeCf)));
 }else{
  $('cf-lead').textContent='Something went wrong.';
  put(view,el('div',{class:'callout warn'},icon('warn'),el('p',{text:st.error||'The Cloudflare sign-in did not finish.'})),
   cfActions(cfButton('Close','ghost',closeCf),cfButton('Try again','primary',b=>busy(b,async()=>{try{renderCf(await window.bridge.cloudflare({action:'login'}));}catch(err){toast(cleanIpcError(err),'error');}}))));
 }
 body.replaceChildren(view);
}
async function cfCreate(btn){
 const hostname=$('cf-hostname')?.value||'';
 cfHostDraft=hostname;
 await busy(btn,async()=>{
  try{
   const pending=window.bridge.cloudflare({action:'create',hostname});
   setTimeout(async()=>{try{renderCf(await window.bridge.cloudflare({action:'status'}));}catch{}},150);
   const r=await pending;
   if(r.ok)toast(r.message);else toast(r.message||'The new tunnel did not connect.','error');
   cfViewKey='';renderCf(r);
  }catch(err){
   toast(cleanIpcError(err),'error');
   cfViewKey='';
   try{renderCf(await window.bridge.cloudflare({action:'status'}));}catch{}
  }
 });
 await refresh();
}

// ── Docs ──
function prepPre(id){
 const pre=$(id);
 const code=el('code');
 const copy=el('button',{class:'icon-copy',title:'Copy','aria-label':'Copy'},icon('copy'));
 copy.addEventListener('click',()=>copyText(code.textContent,copy));
 pre.replaceChildren(code,copy);
 return code;
}
const docCodex=prepPre('doc-codex'),docCurl=prepPre('doc-curl');
function docSnippets(baseUrl){
 const base=baseUrl||'https://<your-bridge-url>/v1';
 const codex=`model = "bridge-claude-opus"\nmodel_provider = "router_bridge"\n\n[model_providers.router_bridge]\nname = "Router Bridge"\nbase_url = "${base}"\nenv_key = "ROUTER_BRIDGE_API_KEY"\nwire_api = "responses"`;
 if(docCodex.textContent!==codex)docCodex.textContent=codex;
 const origin=base.replace(/\/v1$/,'');
 const curl=`curl ${origin}/health\n\ncurl -H "Authorization: Bearer <your key>" ${origin}/v1/models\n\ncurl -X POST ${origin}/v1/chat/completions \\\n  -H "Authorization: Bearer <your key>" -H "Content-Type: application/json" \\\n  -d '{"model":"bridge-claude-haiku","messages":[{"role":"user","content":"Say hi"}]}'`;
 if(docCurl.textContent!==curl)docCurl.textContent=curl;
}

// ── Playground ──
async function sendPlay(){
 const button=$('play-send');
 await busy(button,async()=>{
  $('play-empty').hidden=true;
  $('play-response').hidden=true;
  $('play-thinking').hidden=false;
  $('play-status').hidden=true;
  $('play-meta').textContent=`Sending to ${$('play-model').value}…`;
  try{
   const result=await window.bridge.test({model:$('play-model').value,target:$('play-target').value,prompt:$('play-prompt').value});
   $('play-status').textContent='Success';$('play-status').className='pill ok';
   $('play-response').textContent=result.text||'(empty response)';
   $('play-response').className='reply';
   const u=result.usage;
   $('play-meta').textContent=`${result.model} via ${result.base} · ${(result.durationMs/1000).toFixed(1)}s`+(u?` · ${u.prompt_tokens} tokens in / ${u.completion_tokens} out`:'');
  }catch(error){
   $('play-status').textContent='Failed';$('play-status').className='pill bad';
   $('play-response').textContent=cleanIpcError(error);
   $('play-response').className='reply failed';
   $('play-meta').textContent='The request did not go through.';
  }finally{
   $('play-thinking').hidden=true;$('play-status').hidden=false;
   $('play-response').hidden=false;
   const r=$('play-response');r.style.animation='none';void r.offsetWidth;r.style.animation='';
  }
 });
 refresh();
}
let playTargetTouched=false;
$('play-target').addEventListener('change',()=>{playTargetTouched=true;});
function renderPlayTarget(s){
 const sel=$('play-target'),pub=sel.querySelector('option[value="public"]');
 pub.disabled=!s.baseUrl;
 pub.textContent=s.baseUrl?'Public URL (through Cloudflare)':'Public URL (not connected)';
 if(!s.baseUrl&&sel.value==='public')sel.value='local';
 else if(!playTargetTouched)sel.value=s.baseUrl?'public':'local';
}
$('play-send').addEventListener('click',sendPlay);
$('play-prompt').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();if(!$('play-send').disabled)sendPlay();}});

// ── Refresh loop ──
let refreshSeq=0;
async function refresh(){
 const seq=++refreshSeq;
 try{
  const s=await window.bridge.snapshot();
  if(seq!==refreshSeq)return; // a newer snapshot is on its way
  lastSnap=s;
  bridgeRunning=s.running;
  renderStatus(s);
  renderEndpoint(s);
  renderModelCards(s.models);
  renderCodexSwitch(s.codex,s.models,s.system?.platform);
  if(!codexPending&&s.codexRestart?.startsWith('Codex restart failed:'))say('codex-message',s.codexRestart,'error');
  if(s.chatgpt){
   $('chatgpt-status').textContent=s.chatgpt.installed?(s.chatgpt.loggedIn?(s.chatgpt.account?.method==='api-key'?'Found · signed in with an API key: sign in with ChatGPT to use plan models':'Found · signed in with ChatGPT'):s.chatgpt.signedOut?'Found · Router Bridge is signed out: ChatGPT models are off':'Found · not signed in: ChatGPT models fail until you log in'):'Not found: install the Codex app';
   renderAccountPanel('chatgpt',s.chatgpt);
  }
  if(s.claudeCli){
   $('claude-cli-status').textContent=s.claudeCli.installed?(s.claudeCli.loggedIn?'Installed · logged in':s.claudeCli.signedOut?'Installed · Router Bridge is signed out: Claude models are off':'Installed · not logged in: Claude models fail until you log in'):'Not installed';
   renderAccountPanel('claude',s.claudeCli);
  }
  const noPlan=Boolean(s.claudeCli?.checked&&s.chatgpt?.checked&&!s.claudeCli.loggedIn&&!s.chatgpt.loggedIn);
  $('nav-badge-accounts').hidden=!noPlan;
  const off=s.mode==='off';
  $('detail-public').textContent=s.baseUrl||(off?'Off':'Tunnel not running');
  $('detail-local').textContent=s.localUrl||'—';
  $('detail-tunnel').textContent=off?'Off: local only':s.baseUrl?(s.mode==='named'?(s.tunnelName?`Your Cloudflare tunnel “${s.tunnelName}”: permanent URL`:'Your Cloudflare tunnel: permanent URL'):'Temporary public URL: changes on restart'):'—';
  renderSettings(s);
  lastModels=s.models||[];
  renderCustomModels(lastModels);
  renderPlayModels(lastModels);
  renderPlayTarget(s);
  renderGlance(s);
  renderSetup(s);
  renderActivity(s.requests);
  docSnippets(s.baseUrl);
  renderQueue(s.queueLive,s.models);
  renderQueueStats(s.queueStats);
  renderRequests(s.requests);
  renderKeys(s.apiKeys);
  if(document.body.classList.contains('loading')){document.body.classList.remove('loading');moveIndicator();}
 }catch(error){
  say('message',cleanIpcError(error),'error');
 }
}
const bootAt=Date.now();
const settling=s=>!s||Date.now()-bootAt<15000||actionPending||codexPending||Boolean(s.busy)||(s.running&&s.mode!=='off'&&!s.baseUrl&&!s.tunnel?.error)||!(s.claudeCli?.checked&&s.chatgpt?.checked);
(async function loop(){await refresh();setTimeout(loop,settling(lastSnap)?1000:2500);})();

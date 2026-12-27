/* IGRI AMS — device store and Google Drive sync.
   Each business's books are one JSON file in the signed-in user's Google Drive, in the app's own hidden folder
   (drive.appdata). A copy is kept on this device (IndexedDB) so the app opens and bills without internet.
   A dated backup is also written once a day to a visible "IGRI AMS backups" folder in the user's Drive (drive.file).
   Nothing is sent to any IGRI server: the browser talks to Google directly. */
(function(){
"use strict";
const CFG=window.AMS_CONFIG||{};
const SCOPES="openid email profile https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/drive.file";
const API="https://www.googleapis.com/drive/v3",UP="https://www.googleapis.com/upload/drive/v3";
const LAST="igri-ams-last-user";
const PRIVATE_KEY="igri-ams-gstkey"; // an older version could keep a lookup key here; it is never written to the visible backups
let token=null,tokenExp=0,tokenClient=null,user=null,idb=null;
const mem={},meta={};          // key -> text ; key -> {id,version,dirty,remoteSeen}
let status={state:"local",at:0,msg:""};const timers={};let flushing=Promise.resolve();

/* ---------- IndexedDB (one database per Google account) ---------- */
function openDb(email){return new Promise((res,rej)=>{const r=indexedDB.open("igri-ams:"+email,1);r.onupgradeneeded=()=>{r.result.createObjectStore("kv");r.result.createObjectStore("meta");};r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});}
function idbAll(store){return new Promise((res,rej)=>{const out={};const tx=idb.transaction(store);const c=tx.objectStore(store).openCursor();c.onsuccess=()=>{const cur=c.result;if(cur){out[cur.key]=cur.value;cur.continue();}else res(out);};c.onerror=()=>rej(c.error);});}
function idbPut(store,k,v){return new Promise(res=>{const tx=idb.transaction(store,"readwrite");v===undefined?tx.objectStore(store).delete(k):tx.objectStore(store).put(v,k);tx.oncomplete=()=>res();tx.onerror=()=>res();});}

/* ---------- Google sign-in (token model; the token stays in memory only) ---------- */
function loadGis(){return new Promise((res,rej)=>{if(window.google?.accounts?.oauth2)return res();const s=document.createElement("script");s.src="https://accounts.google.com/gsi/client";s.async=true;s.onload=()=>res();s.onerror=()=>rej(new Error("gis"));document.head.appendChild(s);});}
function getToken(prompt){return new Promise((res,rej)=>{
  if(!tokenClient)tokenClient=google.accounts.oauth2.initTokenClient({client_id:CFG.googleClientId,scope:SCOPES,callback:()=>{},error_callback:()=>{}});
  tokenClient.callback=r=>{if(r.error)return rej(new Error(r.error));token=r.access_token;tokenExp=Date.now()+(+r.expires_in||3600)*1000-60000;res(token);};
  tokenClient.error_callback=e=>rej(new Error(e?.type||"popup"));
  tokenClient.requestAccessToken({prompt:prompt??"",login_hint:user?.email||localStorage.getItem(LAST)||undefined});});}
/* For the GST lookup service: a separate Google token that only tells who is signed in. It cannot open Drive. */
let whoClient=null;
window.AMS_WHO_TOKEN=async()=>{await loadGis();return new Promise((res,rej)=>{
  whoClient=whoClient||google.accounts.oauth2.initTokenClient({client_id:CFG.googleClientId,scope:"openid https://www.googleapis.com/auth/userinfo.email",include_granted_scopes:false,callback:()=>{},error_callback:()=>{}});
  whoClient.callback=r=>r.error||/\/auth\/drive/.test(r.scope||"")?rej(new Error(r.error||"scope")):res(r.access_token);whoClient.error_callback=e=>rej(new Error(e?.type||"popup"));
  whoClient.requestAccessToken({prompt:"",login_hint:user&&!user.local?user.email:undefined});});};
async function api(url,opt={},retry=true){
  if(!token||Date.now()>tokenExp){try{await getToken("");}catch(e){throw new Error("auth");}}
  const r=await fetch(url,{...opt,headers:{...(opt.headers||{}),Authorization:"Bearer "+token}});
  if(r.status===401&&retry){token=null;return api(url,opt,false);}
  if(!r.ok)throw new Error("Drive "+r.status);return r;}

/* ---------- email from the user's own Gmail ----------
   A separate Google permission that can only send, asked for the first time someone sends. It is kept apart from the Drive
   sign-in, so people who never send are never asked. The token stays in memory; which Gmail a business uses is kept on this device. */
const SEND_SCOPE="https://www.googleapis.com/auth/gmail.send",mailKey=b=>"igri-ams-mail:"+b;let mails={};
const mErr=(m,unsure)=>{const e=new Error(m);e.unsure=!!unsure;return e;};
function mailToken(hint,prompt){return new Promise((res,rej)=>{const cl=google.accounts.oauth2.initTokenClient({client_id:CFG.googleClientId,scope:"openid email "+SEND_SCOPE,include_granted_scopes:false,
  callback:r=>{if(r.error)return rej(mErr(r.error==="access_denied"?"Google did not give AMS permission to send.":"Google sign-in did not finish. Try again."));if(!google.accounts.oauth2.hasGrantedAllScopes(r,SEND_SCOPE))return rej(mErr("The box that lets AMS send email was not ticked in the Google window. Try again and tick it."));res({t:r.access_token,exp:Date.now()+(+r.expires_in||3600)*1000-60000});},
  error_callback:e=>rej(mErr(e&&e.type==="popup_failed_to_open"?"The browser blocked Google's window. Allow pop-ups for this site and try again.":"Google's window was closed before it finished. Try again."))});
  cl.requestAccessToken({prompt,login_hint:hint||undefined});});}
async function mailGet(biz,hint,prompt){try{await loadGis();}catch(e){throw mErr("Google could not be reached. Check the internet connection.");}
  const k=await mailToken(hint,prompt);let p;try{const r=await fetch("https://www.googleapis.com/oauth2/v3/userinfo",{headers:{Authorization:"Bearer "+k.t}});p=r.ok&&await r.json();}catch(e){}if(!p||!p.email)throw mErr("Google did not say which account this is. Try again.");k.email=p.email;return k;}
if(CFG.googleClientId){window.AMS_MAIL={name:"google",from:biz=>localStorage.getItem(mailKey(biz))||"",off(biz){localStorage.removeItem(mailKey(biz));delete mails[biz];},
  async connect(biz,other){const k=await mailGet(biz,other?undefined:user&&!user.local?user.email:undefined,other?"select_account":"");mails[biz]=k;localStorage.setItem(mailKey(biz),k.email);return k.email;},
  /* called straight after a press, because the browser lets Google's window open only then */
  async ready(biz){const from=localStorage.getItem(mailKey(biz));if(mails[biz]&&Date.now()<mails[biz].exp&&mails[biz].email===from)return;const k=await mailGet(biz,from,"");
    if(k.email!==from)throw mErr(`This business sends from ${from}, but you chose ${k.email}. Choose ${from}, or press “use another Gmail” first.`);mails[biz]=k;},
  async send(o){const k=mails[o.biz];if(!k)throw mErr("Google sign-in has run out. Press Send again.");const raw=await window.AMS_MAILTEXT(o);let r;
    try{r=await fetch("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media",{method:"POST",headers:{Authorization:"Bearer "+k.t,"Content-Type":"message/rfc822"},body:raw});}catch(e){throw mErr("Gmail did not answer, so the email may or may not have gone.",true);}
    if(r.ok)return ((await r.json().catch(()=>({}))).id)||"";
    const j=await r.json().catch(()=>null),x=j&&j.error||{},why=JSON.stringify(x);if(r.status===401){delete mails[o.biz];throw mErr("Google sign-in has run out. Press Send again.");}
    if(/SERVICE_DISABLED|accessNotConfigured/.test(why))throw mErr("Gmail sending is not switched on for AMS at Google yet. IGRI has to do this once.");if(/insufficient|SCOPE/i.test(why)){delete mails[o.biz];throw mErr("AMS does not have permission to send from this Gmail. Press Send again and allow it.");}
    if(r.status===429||/limit|quota/i.test(why))throw mErr("Gmail's sending limit for this account has been reached. Try again later or tomorrow.");if(r.status>=500)throw mErr("Gmail had a problem, so the email may or may not have gone.",true);
    throw mErr("Gmail did not take the email"+(x.message?": "+String(x.message).slice(0,160):"."));}};}

/* ---------- Drive files ---------- */
const fname=k=>"ams--"+k.replace(/[^A-Za-z0-9:_-]/g,"_")+".json";
async function listRemote(){const out={};let pageToken="";do{const r=await api(`${API}/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,version,modifiedTime)${pageToken?"&pageToken="+pageToken:""}`);const j=await r.json();(j.files||[]).forEach(f=>{if(f.name.startsWith("ams--"))out[f.name]=f;});pageToken=j.nextPageToken||"";}while(pageToken);return out;}
async function download(id){return (await api(`${API}/files/${id}?alt=media`)).text();}
async function upload(k,text){const m=meta[k]||(meta[k]={});
  if(m.id){
    const cur=await (await api(`${API}/files/${m.id}?fields=version`)).json().catch(()=>null);
    if(cur&&m.version&&cur.version!==m.version)return conflict(k,text);
    const r=await api(`${UP}/files/${m.id}?uploadType=media&fields=id,version`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:text});const j=await r.json();m.version=j.version;
  }else{
    const b="ams"+Math.random().toString(36).slice(2);const body=`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name:fname(k),parents:["appDataFolder"]})}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${text}\r\n--${b}--`;
    const r=await api(`${UP}/files?uploadType=multipart&fields=id,version`,{method:"POST",headers:{"Content-Type":"multipart/related; boundary="+b},body});const j=await r.json();m.id=j.id;m.version=j.version;}
  m.dirty=false;await idbPut("meta",k,m);}
/* Another device changed this business since we last synced: keep theirs in the app, save ours as a copy. */
async function conflict(k,ours){const m=meta[k];const theirs=await download(m.id);
  if(k!==PRIVATE_KEY&&ours!==undefined)await backupFile(`conflict-${k.replace(/[^A-Za-z0-9]/g,"-")}-${new Date().toISOString().replace(/[:.]/g,"-")}.json`,ours);
  const cur=await (await api(`${API}/files/${m.id}?fields=version`)).json();m.version=cur.version;m.dirty=false;
  mem[k]=theirs;await idbPut("kv",k,theirs);await idbPut("meta",k,m);
  window.AMS_NOTICE&&window.AMS_NOTICE("These books were changed on another device. AMS now shows that version; your changes from this device were saved in the IGRI AMS backups folder in your Google Drive.");
  reloadApp();}
async function removeRemote(k){const m=meta[k];if(m?.id){try{await api(`${API}/files/${m.id}`,{method:"DELETE"});}catch(e){}}delete meta[k];await idbPut("meta",k,undefined);}

/* ---------- daily visible backup ---------- */
let folderId=null;
async function backupFolder(){if(folderId)return folderId;folderId=localStorage.getItem("igri-ams-bkfolder:"+user.email);
  if(folderId){const r=await api(`${API}/files/${folderId}?fields=id,trashed`).catch(()=>null);const j=r&&await r.json();if(j&&!j.trashed)return folderId;}
  const r=await api(`${API}/files?fields=id`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"IGRI AMS backups",mimeType:"application/vnd.google-apps.folder"})});folderId=(await r.json()).id;localStorage.setItem("igri-ams-bkfolder:"+user.email,folderId);return folderId;}
async function backupFile(name,text){const f=await backupFolder();const b="bk"+Math.random().toString(36).slice(2);
  const r=await api(`${UP}/files?uploadType=multipart&fields=id,size`,{method:"POST",headers:{"Content-Type":"multipart/related; boundary="+b},body:`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name,parents:[f]})}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${text}\r\n--${b}--`});return r.json();}
/* One file a day. The first save of the day makes it; later changes refresh the same file at most every 20 minutes, and
   the file's size in Drive is compared with what was sent. The result is kept so the app can show when it last worked. */
const BK=()=>"igri-ams-lastbackup:"+user.email;
function bkRead(){try{const v=localStorage.getItem(BK());return v&&v[0]==="{"?JSON.parse(v):{};}catch(e){return{};}}
function bkSave(o){try{localStorage.setItem(BK(),JSON.stringify({...bkRead(),...o}));}catch(e){}}
let bkTimer=null;
async function dailyBackup(force){const p=n=>String(n).padStart(2,"0"),n=new Date(),d=`${n.getFullYear()}-${p(n.getMonth()+1)}-${p(n.getDate())}`;const was=bkRead();
  if(!force&&was.day===d&&!was.err&&Date.now()-new Date(was.at)<20*60000){clearTimeout(bkTimer);bkTimer=setTimeout(()=>dailyBackup(true).catch(()=>{}),20*60000);return true;}
  clearTimeout(bkTimer);try{const all={};Object.keys(mem).filter(x=>x!==PRIVATE_KEY).forEach(x=>{try{all[x]=JSON.parse(mem[x]);}catch(e){}});const text=JSON.stringify({app:"IGRI AMS",user:user.email,date:d,data:all});const size=new Blob([text]).size;let id=was.day===d?was.id:null,j=null;
    if(id){const r=await api(`${UP}/files/${id}?uploadType=media&fields=id,size,trashed`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:text}).catch(()=>null);j=r&&await r.json();if(!j||j.trashed)id=null;}
    if(!id)j=await backupFile(`IGRI-AMS-backup-${d}.json`,text);
    if(+j.size!==size)throw new Error("the file in Drive is not complete");
    bkSave({day:d,at:new Date().toISOString(),id:j.id,err:""});return true;}
  catch(e){bkSave({err:e.message==="auth"?"Google Drive needs you to sign in again":e.message||"Google Drive did not take the file",errAt:new Date().toISOString()});return false;}}
window.AMS_BACKUP_INFO=()=>user&&!user.local?{at:bkRead().at||"",err:bkRead().err||""}:null;
window.AMS_BACKUP_NOW=async()=>user&&!user.local&&navigator.onLine?dailyBackup(true):false;

/* ---------- photos and PDFs of bills: a visible folder in the user's Drive; each file carries its AMS id ---------- */
let billFolder=null;
async function billsFolder(){if(billFolder)return billFolder;const q=encodeURIComponent("name='IGRI AMS bills' and mimeType='application/vnd.google-apps.folder' and trashed=false");const j=await (await api(`${API}/files?q=${q}&fields=files(id)`)).json();
  if(j.files&&j.files[0])return billFolder=j.files[0].id;const r=await api(`${API}/files?fields=id`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"IGRI AMS bills",mimeType:"application/vnd.google-apps.folder"})});return billFolder=(await r.json()).id;}
async function billFile(id){const q=encodeURIComponent(`appProperties has { key='amsId' and value='${id.replace(/[^A-Za-z0-9]/g,"")}' } and trashed=false`);const j=await (await api(`${API}/files?q=${q}&fields=files(id,size)`)).json();return j.files&&j.files[0]||null;}
window.AMS_FILE_CLOUD={on:()=>!!(user&&!user.local&&navigator.onLine),ready:()=>!!token,who:()=>user?user.email:"",
  async put(m,blob){if(await billFile(m.id))return;const f=await billsFolder();const b="bl"+Math.random().toString(36).slice(2);
    const body=new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name:m.name,parents:[f],appProperties:{amsId:m.id}})}\r\n--${b}\r\nContent-Type: ${m.type||"application/octet-stream"}\r\n\r\n`,blob,`\r\n--${b}--`]);
    const j=await (await api(`${UP}/files?uploadType=multipart&fields=id,size`,{method:"POST",headers:{"Content-Type":"multipart/related; boundary="+b},body})).json();if(+j.size!==blob.size)throw new Error("A file in Google Drive is not complete");},
  async get(id){const f=await billFile(id);return f?(await api(`${API}/files/${f.id}?alt=media`)).blob():null;},
  /* to the Drive bin, where it can be brought back for 30 days */
  async del(id){const f=await billFile(id);if(f)await api(`${API}/files/${f.id}`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({trashed:true})});}};

/* ---------- sync ---------- */
function setStatus(state,msg){const was=status.state;status={state,at:Date.now(),msg:msg||""};const el=document.getElementById("ams-sync");if(el)el.innerHTML=statusText();window.AMS_PAINT&&window.AMS_PAINT();const b=document.getElementById("ams-banner");if(b&&window.AMS_BANNER)b.outerHTML=window.AMS_BANNER();}
/* the short status for the light in the top bar */
window.AMS_STATE=()=>user&&user.local?["wait","Only on this computer"]:({local:["ok","On this device"],syncing:["wait","Saving…"],ok:["ok","All saved"],offline:["wait","Offline"],error:["bad","Not saved to Drive"],auth:["bad","Reconnect Drive"]})[status.state];
function schedule(k){clearTimeout(timers[k]);timers[k]=setTimeout(()=>flush(),1500);}
function flush(){flushing=flushing.then(async()=>{const dirty=Object.keys(meta).filter(k=>meta[k].dirty);if(!dirty.length||!navigator.onLine){if(dirty.length)setStatus("offline");return;}
  setStatus("syncing");try{for(const k of dirty){if(mem[k]===undefined)await removeRemote(k);else await upload(k,mem[k]);}await dailyBackup().catch(()=>{});setStatus("ok");}catch(e){setStatus(e.message==="auth"?"auth":navigator.onLine?"error":"offline",e.message);}});return flushing;}
async function pull(){const remote=await listRemote();let changed=false;
  for(const [name,f] of Object.entries(remote)){const k=Object.keys(meta).find(x=>meta[x].id===f.id)||name.slice(5,-5);const m=meta[k]||(meta[k]={});
    if(m.dirty&&m.version&&m.version!==f.version){m.id=f.id;await conflict(k,mem[k]);continue;}
    if(m.dirty){m.id=f.id;continue;}
    if(m.version!==f.version||mem[k]===undefined){const t=await download(f.id);mem[k]=t;await idbPut("kv",k,t);m.id=f.id;m.version=f.version;await idbPut("meta",k,m);changed=true;}}
  // businesses made on this device while offline, never uploaded yet
  Object.keys(mem).forEach(k=>{if(!meta[k]?.id){(meta[k]||(meta[k]={})).dirty=true;}});
  return changed;}
function reloadApp(){if(window.reg!==undefined||true){try{window.AMS_RELOAD&&window.AMS_RELOAD();}catch(e){}}}

/* ---------- the store the app uses ---------- */
window.AMS_CLOUD=true;
window.AMS_STORE={get:k=>mem[k]??null,
  set(k,v){if(mem[k]===v)return;mem[k]=v;idb&&idbPut("kv",k,v);if(user&&user.local)return;const m=meta[k]||(meta[k]={});m.dirty=true;idb&&idbPut("meta",k,m);schedule(k);},
  del(k){delete mem[k];idb&&idbPut("kv",k,undefined);if(user&&user.local)return;const m=meta[k]||(meta[k]={});m.dirty=true;schedule(k);}};
function statusText(){const ago=s=>{const m=Math.round((Date.now()-s)/60000);return m<1?"just now":m<60?m+" min ago":Math.round(m/60)+" h ago";};
  if(user&&user.local)return `<span style="color:var(--bad);font-weight:600">Only on this computer · not backed up</span>`;
  const t={local:"On this device",syncing:"Saving to Google Drive…",ok:"Saved to Google Drive "+ago(status.at),offline:"Offline · will sync when online",error:"Could not reach Google Drive · will retry",auth:`<a href="#" style="color:var(--bad)" onclick="event.preventDefault();AMS_RECONNECT()">Reconnect to Google Drive</a>`}[status.state];
  return `<span title="${user?user.email:""}">${t}</span>${user?`<br><span style="opacity:.8">${user.email.replace(/[<>&"]/g,"")}</span> · <a href="#" style="color:inherit" onclick="event.preventDefault();AMS_SIGNOUT()">Sign out</a>`:""}`;}
window.AMS_RECONNECT=async()=>{try{await loadGis();await getToken("");flush();}catch(e){setStatus("auth");}};
const dirtyCount=()=>Object.values(meta).filter(m=>m.dirty).length;
window.AMS_BANNER=()=>{
  if(user&&user.local)return `<div id="ams-banner" class="note" style="border:2px solid var(--bad);background:color-mix(in srgb,var(--bad) 10%,var(--card));display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:240px"><b>These books are saved only on this computer and are not backed up online.</b> If this computer is lost, damaged or its browser data is cleared, they are gone. Back them up to your Google Drive now, or export them.</div><button class="btn pri" onclick="AMS_TO_DRIVE()">Back up to Google Drive now</button><button class="btn" onclick="App.exportAll()">Export</button></div>`;
  const n=dirtyCount();if(n&&(status.state==="offline"||status.state==="error"||status.state==="auth"))return `<div id="ams-banner" class="note" style="border:2px solid var(--warn);display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:240px"><b>${n} change${n>1?"s are":" is"} saved only on this device</b> and not yet in your Google Drive${status.state==="offline"?" because you are offline":""}. Sync now so a computer problem cannot lose ${n>1?"them":"it"}.</div><button class="btn pri" onclick="AMS_SYNC_NOW()">Sync now</button></div>`;
  return `<span id="ams-banner"></span>`;};
window.AMS_SYNC_NOW=async()=>{if(!navigator.onLine)return window.AMS_NOTICE&&window.AMS_NOTICE("This device is offline. Connect to the internet, then press Sync now.");if(status.state==="auth")await window.AMS_RECONNECT();await flush();window.AMS_RELOAD&&window.AMS_RELOAD();};
window.AMS_REAUTH=async()=>{if(!user||user.local)return true;try{await loadGis();await getToken("consent");return true;}catch(e){return false;}};
window.AMS_STATUS=()=>`<span id="ams-sync">${statusText()}</span>`;
window.AMS_SIGNOUT=async()=>{await flush().catch(()=>{});if(Object.values(meta).some(m=>m.dirty)&&!confirm("Some changes have not reached Google Drive yet. Sign out anyway? They stay on this device."))return;
  try{token&&google.accounts.oauth2.revoke(token,()=>{});}catch(e){}localStorage.removeItem(LAST);location.hash="";location.reload();};
window.AMS_RELOAD=()=>{try{bookRev++;reg=readReg();db=load();if(db.demoGstins)seedDemoDir();render();}catch(e){}};
window.addEventListener("online",()=>{if(user&&!user.local)flush();});
setInterval(()=>{if(user&&!user.local&&navigator.onLine&&token&&document.visibilityState==="visible")pull().then(c=>{if(c)window.AMS_RELOAD();return flush();}).catch(()=>{});},120000);
setInterval(()=>{const el=document.getElementById("ams-sync");if(el)el.innerHTML=statusText();},30000);
window.addEventListener("beforeunload",e=>{if(Object.values(meta).some(m=>m.dirty)&&navigator.onLine){flush();e.preventDefault();e.returnValue="";}});

/* ---------- move books kept only on this computer into the user's Google Drive ---------- */
window.AMS_TO_DRIVE=async()=>{
  if(!CFG.googleClientId)return window.AMS_NOTICE&&window.AMS_NOTICE("This copy of IGRI AMS has no Google client ID yet, so it cannot reach Google Drive. Export your books meanwhile (Settings).");
  if(!navigator.onLine)return window.AMS_NOTICE&&window.AMS_NOTICE("This computer is offline. Connect to the internet and try again.");
  const localMem={...mem};let p;
  try{await loadGis();await getToken("consent");p=await (await api("https://www.googleapis.com/oauth2/v3/userinfo")).json();}catch(e){return window.AMS_NOTICE&&window.AMS_NOTICE("Google sign-in was not completed. Your books are still on this computer.");}
  if(!allowed(p.email))return window.AMS_NOTICE&&window.AMS_NOTICE(p.email+" is not on this AMS's list of users.");
  Object.keys(mem).forEach(k=>delete mem[k]);Object.keys(meta).forEach(k=>delete meta[k]);
  await startWith(p.email,p);try{await pull();}catch(e){return window.AMS_NOTICE&&window.AMS_NOTICE("Could not read your Google Drive. Your books are still on this computer; try again.");}
  const R="igri-ams-companies",lreg=JSON.parse(localMem[R]||'{"list":[]}');const rreg=mem[R]?JSON.parse(mem[R]):null;const key=id=>id==="c1"?"igri-ams-v1":"igri-ams-v1:"+id;
  if(!rreg){Object.entries(localMem).forEach(([k,v])=>window.AMS_STORE.set(k,v));}
  else{rreg.bin=rreg.bin||[];lreg.list.filter(c=>c.name&&localMem[key(c.id)]).forEach(c=>{const nid=Math.random().toString(36).slice(2,10);window.AMS_STORE.set(key(nid),localMem[key(c.id)]);const T="igri-ams-trail:";Object.keys(localMem).filter(k=>k.startsWith(T+c.id+":")).forEach(k=>window.AMS_STORE.set(T+nid+k.slice((T+c.id).length),localMem[k]));rreg.list.push({id:nid,name:c.name,gstin:c.gstin});});window.AMS_STORE.set(R,JSON.stringify(rreg));}
  await flush();
  if(dirtyCount())return window.AMS_NOTICE&&window.AMS_NOTICE("Upload did not finish. Your books are safe on this device; press Sync now.");
  try{indexedDB.deleteDatabase("igri-ams:local-device");}catch(e){}localStorage.setItem("igri-ams-mode","drive");
  setStatus("ok");window.AMS_RELOAD&&window.AMS_RELOAD();window.AMS_NOTICE&&window.AMS_NOTICE("Done. Your books are now in your Google Drive ("+p.email+") and on this computer, and they stay in sync from now on.");};
const allowed=e=>!(CFG.allowedEmails&&CFG.allowedEmails.length)||CFG.allowedEmails.map(x=>x.toLowerCase()).includes((e||"").toLowerCase());

/* ---------- sign-in screen ---------- */
function gate(html){return new Promise(res=>{const d=document.createElement("div");d.id="ams-gate";d.style.cssText="position:fixed;inset:0;z-index:50;background:var(--bg);color:var(--ink);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:max(20px,7vh) 16px 20px";d.innerHTML=html;document.body.appendChild(d);res(d);});}
async function startLocal(){user={email:"this computer",local:true};idb=await openDb("local-device");Object.assign(mem,await idbAll("kv"));localStorage.setItem("igri-ams-mode","local");}
async function startWith(email,profile){user={email,name:profile?.name||""};localStorage.setItem(LAST,email);localStorage.setItem("igri-ams-mode","drive");idb=await openDb(email);
  Object.assign(mem,await idbAll("kv"));Object.assign(meta,await idbAll("meta"));}
window.AMS_BOOT=async function(){
  if(localStorage.getItem("igri-ams-mode")==="local"){await startLocal();return;}
  const last=localStorage.getItem(LAST);const gisReady=CFG.googleClientId?loadGis().catch(()=>null):null;
  const g=await gate(`<div class="card" style="max-width:460px;width:100%;padding:28px;display:grid;gap:12px"><div style="background:#fff;width:fit-content;padding:4px;border-radius:6px;margin:-4px"><img src="logo.svg" alt="IGRI" style="display:block;height:44px"></div>
<div><h1>IGRI AMS</h1><p style="color:var(--muted);margin:4px 0 0">GST billing, accounts and income tax.</p></div>
<h2 style="margin-top:8px">Where should your books be kept?</h2>
<button id="ams-in" class="btn pri" style="min-height:62px;display:block;text-align:left">Sign in with Google<br><span style="font-weight:400;font-size:14.5px">In your own Google Drive and on this device, recommended</span></button>
<button id="ams-local" class="btn" style="min-height:62px;display:block;text-align:left">Use on this computer only<br><span style="font-weight:400;font-size:14.5px;color:var(--bad)">Not backed up online. You can move it to Google Drive later.</span></button>
${last?`<button id="ams-off" class="btn">Continue offline as ${last.replace(/[<>&"]/g,"")}</button>`:""}
<p id="ams-msg" role="status" style="color:var(--bad);min-height:22px;margin:0"></p>
<div class="note">Your books stay with you: in your own Google Drive or on this computer. IGRI keeps no copy and cannot recover books that are deleted or lost, so keep your own backups.</div>
<p class="sub" style="margin:0">AMS asks Google for your name and email, its own hidden folder in your Drive, and files it creates (the backups). It cannot see your other Drive files.</p></div>`);
  if(!CFG.googleClientId){g.querySelector("#ams-msg").textContent="This copy of IGRI AMS has no Google client ID yet. Add it to config.js (see the setup guide).";}
  await new Promise(done=>{
    g.querySelector("#ams-local").onclick=async()=>{await startLocal();g.remove();done();};
    const off=g.querySelector("#ams-off");if(off)off.onclick=async()=>{await startWith(last);setStatus("offline");g.remove();done();};
    g.querySelector("#ams-in").onclick=async()=>{const msg=g.querySelector("#ams-msg");msg.textContent="";
      try{if(!window.google?.accounts?.oauth2)await (gisReady||loadGis());if(!window.google?.accounts?.oauth2)throw new Error("gis");await getToken(last?"":"consent");
        const p=await (await api("https://www.googleapis.com/oauth2/v3/userinfo")).json();
        if(!allowed(p.email)){msg.textContent=`${p.email} is not on this AMS's list of users. Ask the administrator to add you.`;return;}
        await startWith(p.email,p);msg.style.color="var(--muted)";msg.textContent="Fetching your books from Google Drive…";
        try{await pull();}catch(e){setStatus("error",e.message);}
        g.remove();setStatus("ok");flush();done();
      }catch(e){msg.textContent=e.message==="gis"?"Could not reach Google. Check the internet connection, or continue offline.":"Sign-in was not completed. Try again.";}};
  });
};
})();

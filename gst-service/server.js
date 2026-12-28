/* IGRI GST lookup: a small service that lets signed-in IGRI AMS users fill in company details from a GSTIN.
   It holds the lookup provider's key, so nobody using AMS needs one. It needs no packages and no database.

   What it receives: a Google token that shows only who is asking (never one that can open Google Drive), and the GSTIN.
   What it keeps on disk: how many lookups were made today and this month, per person under a scrambled name.
   It does not write down GSTINs, names, addresses, email addresses or anything from the books.

   Filing GST returns is in filing.js, and stays off until its own keys are set there.

   Settings (environment variables): PROVIDER_KEY is the only one that must be set.
     PROVIDER      appyflow (default) or gstinapi
     USER_DAY      lookups one person may make in a day (default 40)
     ALL_DAY       lookups everybody together may make in a day (default 200)
     ALL_MONTH     and in a month (default 1500) */
"use strict";
const http=require("http"),fs=require("fs"),os=require("os"),path=require("path"),crypto=require("crypto");
const E=process.env,num=(k,d)=>{const n=parseInt(E[k],10);return n>=0?n:d;};
const CFG={key:(E.PROVIDER_KEY||"").trim(),provider:E.PROVIDER||"appyflow",site:E.SITE||"https://ams.igri.in",client:E.GOOGLE_CLIENT_ID||"549140653538-6scru3l6612edjdlkkvl66egrkt9hala.apps.googleusercontent.com",
  admin:(E.ADMIN_EMAIL||"nirzar@igri.in").toLowerCase(),userDay:num("USER_DAY",40),allDay:num("ALL_DAY",200),allMonth:num("ALL_MONTH",1500),file:E.USAGE_FILE||path.join(os.homedir(),".igri-gst-lookup","usage.json"),
  google:E.TEST_GOOGLE||"https://oauth2.googleapis.com/tokeninfo",api:E.TEST_API||""};
const SESSION_DAYS=30,KEEP_MS=24*3600e3,LOW=100;
const secret=crypto.createHash("sha256").update("igri-gst-session:"+CFG.key).digest();
const sign=s=>crypto.createHmac("sha256",secret).update(s).digest("base64url");
class Say extends Error{constructor(status,code){super(code);this.status=status;this.code=code;}}
const getJson=async(url,opt={})=>{const r=await fetch(url,{...opt,signal:AbortSignal.timeout(15000)});let j=null;try{j=await r.json();}catch(e){}return{status:r.status,j};};

/* ---------- who is asking ---------- */
/* The same list that decides who may use AMS (allowedEmails in the website's config.js), so people are added in one place. */
let allow=null,allowAt=0;
async function allowedList(){if(allow&&Date.now()-allowAt<10*60e3)return allow;
  try{const r=await fetch(CFG.site+"/config.js",{signal:AbortSignal.timeout(10000)});const m=r.ok&&(await r.text()).match(/allowedEmails\s*:\s*(\[[^\]]*\])/);if(!m)throw 0;allow=JSON.parse(m[1]).map(x=>String(x).toLowerCase());allowAt=Date.now();}
  catch(e){if(!allow)throw new Say(503,"down");}
  return allow;}
async function mayUse(email){const l=await allowedList();return !l.length||l.includes(email);}
async function startSession(token){if(typeof token!=="string"||!token||token.length>4096)throw new Say(400,"signin");
  const {status,j}=await getJson(CFG.google+"?access_token="+encodeURIComponent(token)).catch(()=>{throw new Say(503,"down");});
  if(status!==200||!j||j.aud!==CFG.client||String(j.email_verified)!=="true"||!j.email)throw new Say(401,"signin");
  const email=j.email.toLowerCase();if(!await mayUse(email))throw new Say(403,"notallowed");
  const body=Buffer.from(JSON.stringify({e:email,x:Date.now()+SESSION_DAYS*864e5})).toString("base64url");return{session:body+"."+sign(body)};}
async function whoIs(req){const m=(req.headers.authorization||"").match(/^Bearer ([\w-]+)\.([\w-]+)$/);if(!m)throw new Say(401,"signin");
  const a=Buffer.from(sign(m[1])),b=Buffer.from(m[2]);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))throw new Say(401,"signin");
  const s=JSON.parse(Buffer.from(m[1],"base64url").toString());if(!(s.x>Date.now()))throw new Say(401,"signin");if(!await mayUse(s.e))throw new Say(403,"notallowed");return s.e;}

/* ---------- limits ---------- */
const ist=()=>new Date(Date.now()+5.5*3600e3).toISOString().slice(0,10);
let use=null;
function usage(){const d=ist();if(!use){try{use=JSON.parse(fs.readFileSync(CFG.file,"utf8"));}catch(e){use={};}}
  if(use.day!==d){use={day:d,month:d.slice(0,7),inMonth:use.month===d.slice(0,7)?use.inMonth||0:0,calls:use.month===d.slice(0,7)?use.calls||0:0,inDay:0,by:{}};}return use;}
function saveUsage(){try{fs.mkdirSync(path.dirname(CFG.file),{recursive:true});fs.writeFileSync(CFG.file+".new",JSON.stringify(use));fs.renameSync(CFG.file+".new",CFG.file);}catch(e){console.error("Could not save the usage count:",e.code||e.message);}}
/* Counted before asking, and given back if the provider did not charge, so many requests at once cannot pass the limit. */
function take(email){const u=usage(),k=sign("user:"+email).slice(0,16);
  if((u.by[k]||0)>=CFG.userDay)throw new Say(429,"limit_you");if(u.inDay>=CFG.allDay||u.inMonth>=CFG.allMonth)throw new Say(429,"limit_all");
  u.by[k]=(u.by[k]||0)+1;u.inDay++;u.inMonth++;saveUsage();return()=>{u.by[k]--;u.inDay--;u.inMonth--;saveUsage();};}

/* ---------- the provider ---------- */
const S=x=>x==null?"":String(x).replace(/\s+/g," ").trim();
const dmy=x=>{const m=S(x).match(/^(\d{4})-(\d\d)-(\d\d)/);return m?`${m[3]}/${m[2]}/${m[1]}`:S(x);};
const PROVIDERS={
  async gstinapi(g){const {status,j}=await getJson((CFG.api||"https://www.gstinapi.in/v1/gstin/")+g+"?include=profile",{headers:{"x-api-key":CFG.key}});
    if(status===404)throw new Say(404,"notfound");if(status===402)throw new Say(503,"credits");if(status===401||status===403)throw new Say(503,"key");
    const d=j&&j.success&&j.data;if(status!==200||!d||!d.legal_name)throw new Say(503,"down");const a=d.address_details||{};
    return{left:j.credits_remaining,data:{gstin:S(d.gstin||j.gstin).toUpperCase(),name:S(d.legal_name),tradeName:S(d.trade_name),regDate:dmy(d.registration_date),constitution:S(d.business_constitution),gstStatus:S(d.status),taxpayerType:S(d.taxpayer_type),pincode:S(d.pincode||a.pincode),city:S(d.city||a.city||a.district),
      parts:[a.floor,a.building_number,a.building_name,a.street,a.landmark,a.locality,a.city,a.district].map(S).filter(Boolean),address:S(d.address)}};},
  async appyflow(g){const {j}=await getJson(CFG.api||"https://appyflow.in/api/verifyGST",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({gstNo:g,key_secret:CFG.key})});
    const t=j&&j.taxpayerInfo;if(!j||j.error||!t||!t.lgnm){const m=S(j&&j.message);throw /key/i.test(m)?new Say(503,"key"):/credit|balance|recharge|quota/i.test(m)?new Say(503,"credits"):/not found|no record|invalid gst/i.test(m)?new Say(404,"notfound"):new Say(503,"down");}
    /* on free credits Appyflow answers every GSTIN with its own company, as a sample */
    if(S(t.gstin).toUpperCase()!==g)throw new Say(503,/credit/i.test(S(j.message))?"credits":"down");
    const a=(t.pradr&&t.pradr.addr)||{};return{data:{gstin:S(t.gstin).toUpperCase(),name:S(t.lgnm),tradeName:S(t.tradeNam),regDate:S(t.rgdt),constitution:S(t.ctb),gstStatus:S(t.sts),taxpayerType:S(t.dty),pincode:S(a.pncd),city:S(a.city||a.dst||a.loc),parts:[a.flno,a.bno,a.bnm,a.st,a.landMark,a.loc,a.city,a.dst].map(S).filter(Boolean),address:""}};}};
const B36="0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function valid(g){if(!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g))return false;let s=0;for(let i=0;i<14;i++){const p=B36.indexOf(g[i])*(i%2?2:1);s+=Math.floor(p/36)+p%36;}return g[14]===B36[(36-s%36)%36];}
const kept=new Map(); // answers of the last day, in memory only: asking again costs nothing
async function lookup(g,email){if(!valid(g))throw new Say(400,"invalid");if(!CFG.key||!PROVIDERS[CFG.provider])throw new Say(503,"key");
  const k=kept.get(g);if(k&&Date.now()-k.at<KEEP_MS)return k.out;
  const back=take(email);let r;try{r=await PROVIDERS[CFG.provider](g);if(r.data.gstin!==g)throw new Say(503,"down");}catch(e){back();if(e instanceof Say)throw e;throw new Say(503,"down");}
  const out={data:r.data};if(kept.size>=2000)kept.delete(kept.keys().next().value);kept.set(g,{at:Date.now(),out});
  return email===CFG.admin&&typeof r.left==="number"&&r.left<LOW?{...out,left:r.left}:out;}

/* ---------- web ---------- */
const filing=require("./filing.js")({Say,valid,usage,saveUsage,env:E});
const FILE_BODY=6*1024*1024; // a month of invoices
const readBody=(req,max=8192)=>new Promise((ok,no)=>{let b="";req.setEncoding("utf8");req.on("data",c=>{b+=c;if(b.length>max){no(new Say(413,"invalid"));req.destroy();}});req.on("end",()=>{try{ok(JSON.parse(b));}catch(e){no(new Say(400,"invalid"));}});req.on("error",no);});
let tries=[];const busy=()=>{const t=Date.now();tries=tries.filter(x=>t-x<60e3);if(tries.length>=60)throw new Say(429,"busy");tries.push(t);};
const server=http.createServer(async(req,res)=>{const u=new URL(req.url,"http://x");
  const H={"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff",Vary:"Origin"};if(req.headers.origin===CFG.site){H["Access-Control-Allow-Origin"]=CFG.site;H["Access-Control-Allow-Headers"]="Authorization, Content-Type";H["Access-Control-Allow-Methods"]="GET, POST";H["Access-Control-Max-Age"]="86400";}
  const send=(s,o)=>{res.writeHead(s,H);res.end(o===undefined?"":JSON.stringify(o));};
  try{if(req.method==="OPTIONS")return send(204);
    if(req.method==="GET"&&u.pathname==="/")return send(200,{service:"IGRI GST lookup",ready:!!CFG.key,provider:CFG.provider,filing:filing.mode()});
    if(req.method==="POST"&&u.pathname==="/session"){busy();const b=await readBody(req);return send(200,await startSession(b&&b.token));}
    const m=u.pathname.match(/^\/gst\/([0-9A-Za-z]{15})$/);if(req.method==="GET"&&m)return send(200,await lookup(m[1].toUpperCase(),await whoIs(req)));
    if(req.method==="POST"&&(u.pathname==="/file/connect"||u.pathname==="/file/step")){if(filing.mode()==="off")throw new Say(503,"off");const email=await whoIs(req);const b=await readBody(req,u.pathname==="/file/step"?FILE_BODY:8192);if(!b||typeof b!=="object")throw new Say(400,"invalid");return send(200,u.pathname==="/file/connect"?await filing.connect(b,email):await filing.step(b,email));}
    return send(404,{error:"nopage"});
  }catch(e){if(!(e instanceof Say))console.error(e.message);if(e.code==="credits"||e.code==="key")console.error("Lookup provider says:",e.code);if(!res.headersSent)send(e instanceof Say?e.status:500,{error:e instanceof Say?e.code:"down",...(e.cd!==undefined?{cd:e.cd,say:e.say}:{}),...(e.more||{})});}});
server.listen(E.PORT||3000,()=>console.log("IGRI GST lookup is running"));

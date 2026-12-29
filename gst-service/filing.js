/* GST return filing for IGRI AMS, through Sandbox (sandbox.co.in), which works through authorised GST Suvidha Providers.

   It only knows the steps of filing GSTR-1 and GSTR-3B; it is not an open door to every Sandbox call.
   What passes through and is NOT kept: the return figures, the GST username, the OTPs, the PAN, balances and answers.
   What is kept on disk: how many Sandbox calls were made this month (a number).
   The GST portal's permission for a business is sealed (encrypted) and handed back to the browser that asked, tied to that
   person and that GSTIN. The service keeps no copy, so nothing here can open anybody's GST account by itself.

   Settings (environment variables): filing stays off until both keys are set.
     SANDBOX_KEY, SANDBOX_SECRET   from the Sandbox console
     SANDBOX_MODE                  test (default; Sandbox's own sample answers, nothing reaches the GST portal),
                                   check (the real GST portal, but paying and filing are refused here) or live
     FILING_MONTH                  most Sandbox calls in a month (default 950, just under the 1,000 of the first plan) */
"use strict";
const crypto=require("crypto");
module.exports=({Say,valid,usage,saveUsage,env:E})=>{
const KEY=(E.SANDBOX_KEY||"").trim(),SECRET=(E.SANDBOX_SECRET||"").trim(),CHECK=E.SANDBOX_MODE==="check",LIVE=E.SANDBOX_MODE==="live"||CHECK,MONTH=parseInt(E.FILING_MONTH,10)>=0?parseInt(E.FILING_MONTH,10):950;
const BASE=(E.TEST_SANDBOX||(LIVE?"https://api.sandbox.co.in":"https://test-api.sandbox.co.in")),TP="/gst/compliance/tax-payer";
const mode=()=>!KEY||!SECRET?"off":CHECK?"check":LIVE?"live":"test";
const HOUR=3600e3,REFRESH_BEFORE=2*HOUR;
/* An error from the GST portal keeps its own words; the browser shows them. */
const portal=(cd,msg)=>{const e=new Say(422,"portal");e.cd=String(cd||"").slice(0,40);e.say=String(msg||"").replace(/\s+/g," ").trim().slice(0,600);return e;};

/* ---------- the sealed permission ---------- */
const box=crypto.createHash("sha256").update("igri-gst-filing:"+mode()+":"+SECRET).digest();
function seal(o){const iv=crypto.randomBytes(12),c=crypto.createCipheriv("aes-256-gcm",box,iv);const b=Buffer.concat([c.update(JSON.stringify(o),"utf8"),c.final()]);return Buffer.concat([iv,c.getAuthTag(),b]).toString("base64url");}
function open(s,email){try{const b=Buffer.from(String(s),"base64url"),d=crypto.createDecipheriv("aes-256-gcm",box,b.subarray(0,12));d.setAuthTag(b.subarray(12,28));const o=JSON.parse(Buffer.concat([d.update(b.subarray(28)),d.final()]).toString("utf8"));if(o.e===email&&o.x>Date.now())return o;}catch(e){}throw new Say(401,"connect");}

/* ---------- calls to Sandbox ---------- */
function count(){const u=usage();if((u.calls||0)>=MONTH)throw new Say(429,"limit_all");u.calls=(u.calls||0)+1;saveUsage();}
/* risky: a step that must not be repeated when its answer is lost (payment, filing) */
async function call(method,path,token,body,risky){count();let r,j=null;
  try{r=await fetch(BASE+path,{method,headers:{accept:"application/json","x-api-key":KEY,"x-api-version":"1.0.0",...(token?{authorization:token}:{"x-api-secret":SECRET}),...(body?{"content-type":"application/json"}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(risky?60000:30000)});j=await r.json();}
  catch(e){throw new Say(503,risky?"unsure":"down");}
  if(r.status===401||r.status===403)throw new Say(401,"denied");
  if(r.status>=500||!j)throw new Say(503,risky?"unsure":"down");
  if(r.status===429)throw new Say(503,"busy");if(r.status===402)throw new Say(503,"credits");
  if(r.status>=400)throw portal(r.status,j.message||"The request was not accepted.");
  const d=j.data||{};
  if(String(d.status_cd)==="0"||d.error){const x=d.error||{};if(/^(AUTH4033|AUTH4037|AUTH158)$/.test(x.error_cd))throw new Say(401,"connect");throw portal(x.error_cd,x.message);}
  return d;}
let own=null,ownAt=0;
async function ownToken(){if(own&&Date.now()-ownAt<23*HOUR)return own;const d=await call("POST","/authenticate","",null).catch(e=>{throw e.code==="denied"?new Say(503,"key"):e;});if(!d.access_token)throw new Say(503,"key");own=d.access_token;ownAt=Date.now();return own;}
async function asOwn(path,body){for(let again=0;;again++){try{return await call("POST",path,await ownToken(),body);}catch(e){if(e.code!=="denied"||again)throw e.code==="denied"?new Say(503,"key"):e;own=null;}}}

/* ---------- what a browser may ask ---------- */
const need=(ok,what)=>{if(!ok)throw new Say(400,what||"invalid");};
const passFor=(d,o,email)=>{const x=Math.min(+d.token_expiry||Infinity,+d.session_expiry||Infinity,Date.now()+6*HOUR);need(d.access_token,"down");return{pass:seal({e:email,g:o.g,t:d.access_token,x}),until:x};};
const otpOk=s=>/^\d{4,8}$/.test(s||""),panOk=s=>/^[A-Z]{5}\d{4}[A-Z]$/.test(s||"");
async function connect(b,email){need(valid(b.gstin||""),"invalid");need(typeof b.user==="string"&&b.user.trim()&&b.user.length<=100,"user");const who={username:b.user.trim(),gstin:b.gstin};
  if(b.otp===undefined){await asOwn(TP+"/otp",who);return{sent:true};}
  need(otpOk(b.otp),"otp");return passFor(await asOwn(TP+"/otp/verify?otp="+b.otp,who),{g:b.gstin},email);}

const RET={r1:["gstr-1","GSTR1"],r3b:["gstr-3b","GSTR3B"]};
/* File wants the payment lines named a little differently from how Details gives them. */
function fileBody3b(d){const o=structuredClone(d);for(const k of["tx_py","adjnegliab","net_tax_pay","pdnls"])for(const x of(o.tx_pmt&&o.tx_pmt[k])||[])if("tran_desc"in x){x.trans_desc=String(x.tran_desc).replace(/^Other than Reverse Charge/,"Other than reverse charge").replace(/^Reverse Charge/,"Reverse charge");delete x.tran_desc;}return o;}
async function step(b,email){
  const s=open(b.pass,email);need(RET[b.ret]&&/^\d{4}-(0[1-9]|1[0-2])$/.test(b.month||""));
  const out={};let tok=s.t;
  if(s.x-Date.now()<REFRESH_BEFORE){try{const n=passFor(await call("POST",TP+"/session/refresh",tok,null),{g:s.g},email);Object.assign(out,n);tok=open(n.pass,email).t;}catch(e){if(e.code==="connect"||e.code==="denied")throw new Say(401,"connect");}}
  const[y,m]=b.month.split("-"),mm=String(+m),per=m+y,[name,track]=RET[b.ret],P=TP+"/gstrs/"+name+"/"+y+"/"+mm,G=TP+"/gstrs/"+y+"/"+mm;
  const go=(...a)=>call(...a).catch(e=>{throw e.code==="denied"?new Say(401,"connect"):e;});
  const same=(o,k)=>{need(o&&typeof o==="object"&&o.gstin===s.g&&o[k]===per);return o;};
  const refOf=d=>{const r=d.data&&d.data.reference_id;if(!r)throw new Say(503,"down");return r;};
  const OPS={
    save:async()=>({ref:refOf(await go("POST",P,tok,same(b.body,b.ret==="r1"?"fp":"ret_period")))}),
    reset:async()=>{need(b.ret==="r1");return{ref:refOf(await go("POST",P+"/reset",tok,null))};},
    status:async()=>{need(/^[\w-]{8,80}$/.test(b.ref||""));const d=(await go("GET",G+"/status?reference_id="+b.ref,tok)).data||{};return{st:d.status_cd||"",report:d.error_report||null};},
    proceed:async()=>{need(b.ret==="r1");return{ref:refOf(await go("POST",P+"/new-proceed?is_nil="+(b.nil?"Y":"N"),tok,{gstin:s.g,ret_period:per}))};},
    summary:async()=>{need(b.ret==="r1");const d=(await go("GET",P,tok)).data||{};return{sec:d.sec_sum||[],sum:d.chksum||""};},
    details:async()=>{need(b.ret==="r3b");return{ret:(await go("GET",P,tok)).data||{}};},
    balance:async()=>({bal:(await go("GET",TP+"/ledgers/bal/"+y+"/"+mm,tok)).data||{}}),
    offset:async()=>{need(b.ret==="r3b"&&b.body&&Array.isArray(b.body.pdcash)&&Array.isArray(b.body.nettaxpay));const{pdcash,pditc,nettaxpay}=b.body;await go("POST",P+"/offset-liability",tok,{pdcash,...(pditc?{pditc}:{}),nettaxpay},true);return{paid:true};},
    otp:async()=>{need(panOk(b.pan),"pan");await go("POST",TP+"/evc/otp?gstr="+name,tok,{pan:b.pan});return{sent:true};},
    file:async()=>{need(panOk(b.pan),"pan");need(otpOk(b.otp),"otp");let body;
      if(b.nil)body={ret_period:per,gstin:s.g,isnil:"Y"};
      else if(b.ret==="r1"){const d=(await go("GET",P,tok)).data||{};need(d.chksum&&d.sec_sum,"down");if(d.chksum!==b.sum)throw new Say(409,"changed");body={gstin:s.g,ret_period:per,newSumFlag:true,sec_sum:d.sec_sum,chksum:d.chksum};}
      else body=fileBody3b((await go("GET",P,tok)).data||{});
      const d=await go("POST",P+"/file?pan="+b.pan+"&otp="+b.otp,tok,body,true);return{ack:String(d.data&&d.data.ack_num||"")};},
    track:async()=>{const l=((await go("GET",G+"/track?return_type="+name,tok)).data||{}).EFiledlist||[];const x=l.find(z=>z.ret_prd===per&&String(z.rtntype).replace(/[^A-Z0-9]/gi,"").toUpperCase()===track&&z.status==="Filed");return x?{filed:true,arn:String(x.arn||""),on:String(x.dof||"")}:{filed:false};}};
  need(Object.hasOwn(OPS,b.op));if(CHECK&&["offset","otp","file"].includes(b.op))throw new Say(403,"locked");
  try{return{...out,...await OPS[b.op]()};}catch(e){if(out.pass&&e instanceof Say)e.more=out;throw e;}}
return{mode,connect,step};};

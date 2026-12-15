document.addEventListener('DOMContentLoaded',function(){
const {createApp,ref,computed,watch,onMounted}=Vue;
const app=createApp({setup(){
// Local calendar date (toISOString alone is UTC: before 05:30 in Sri Lanka it would give yesterday)
const ymd=dt=>new Date(dt.getTime()-dt.getTimezoneOffset()*60000).toISOString().slice(0,10);
// Kept current: a tab left open overnight must not date new bills / payments yesterday
let today=ymd(new Date());
setInterval(()=>{today=ymd(new Date());},30000);
const d=new Date();
const todayStr=String(d.getDate()).padStart(2,'0')+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+d.getFullYear();
const tok=ref(localStorage.getItem('sos_tok')||'');
const me=ref(JSON.parse(localStorage.getItem('sos_me')||'null'));
const lf=ref({u:'',p:''});const lerr=ref('');const lding=ref(false);const spwd=ref(false);
const pw=ref({cur:'',nw:'',cf:''});const pwErr=ref('');const pwOk=ref('');
function can(r){const o=['viewer','cashier','manager','admin'];return o.indexOf(me.value?.role)>=o.indexOf(r);}
// What this user may use — worked out by the server (Users screen switches, or the role's preset)
function perm(k){return me.value?.role==='admin'||me.value?.effectivePermissions?.[k]===true;}
// Page → permission it needs (prof — your own profile — is always allowed)
const PAGE_PERM={dash:'dashboard',inv:'invoices',pro:'proformas',undel:'undelivered',cust:'customers',po:'purchases',sup:'suppliers',
  stk:'inventory',cat:'categories',cash:'cashAccounts',exp:'expenses',bank:'banking',recon:'banking',chq:'cheques',cn:'creditNotes',led:'ledger',
  laccs:'chartOfAccounts',tbal:'trialBalance',txacc:'taxAccounts',drpt:'dailyReport',taxr:'taxReport',taxm:'monthlyTax',
  invt:'invoiceSettings',loc:'locations',txrt:'taxRates',usr:'userManagement',cosettings:'companySettings'};
function canPage(p){const k=PAGE_PERM[p];return !k||perm(k);}
function firstPage(){return Object.keys(PAGE_PERM).find(canPage)||'prof';}
async function refreshMe(){try{const u=await api('GET','/auth/me');me.value=u;localStorage.setItem('sos_me',JSON.stringify(u));if(!canPage(pg.value))pg.value=firstPage();}catch(e){}}
async function login(){
  lerr.value='';if(!lf.value.u||!lf.value.p){lerr.value='Enter username and password';return;}
  lding.value=true;
  try{const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:lf.value.u,password:lf.value.p})});
    const data=await r.json();if(!r.ok){lerr.value=data.error||'Login failed';lding.value=false;return;}
    tok.value=data.token;me.value=data.user;localStorage.setItem('sos_tok',data.token);localStorage.setItem('sos_me',JSON.stringify(data.user));
    lf.value={u:'',p:''};pg.value=canPage('dash')?'dash':firstPage();if(perm('dashboard'))loadDash();loadTxRates();loadCas();loadInvTypes();loadLocs();loadSavedCats();loadCats();loadBrands();loadCoSettings();
  }catch(e){lerr.value='Connection error. Is the server running?';}
  lding.value=false;
}
function logout(){tok.value='';me.value=null;localStorage.removeItem('sos_tok');localStorage.removeItem('sos_me');pg.value='dash';}
async function changePw(){
  pwErr.value='';pwOk.value='';
  if(!pw.value.cur){pwErr.value='Enter current password';return;}
  if(pw.value.nw!==pw.value.cf){pwErr.value='Passwords do not match';return;}
  if(pw.value.nw.length<6){pwErr.value='Min 6 characters';return;}
  saving.value=true;
  try{await api('POST','/auth/change-password',{currentPassword:pw.value.cur,newPassword:pw.value.nw});pwOk.value='Password changed!';}catch(e){pwErr.value=e.message;}
  saving.value=false;
}
const pg=ref('dash');const saving=ref(false);const mErr=ref('');
// Safe number conversion — treats empty/null/NaN as 0
function n(v){
  if(v===null||v===undefined||v===''||v==='-'||v==='.'||v==='-.')return 0;
  const x=parseFloat(String(v));
  return isNaN(x)||!isFinite(x)?0:x;
}

// Saves carry a one-time code: the same save sent again (a double click, or Save pressed again after
// "Cannot reach server" when the first one did go through) gets the first answer instead of being done twice.
// The code is this round's id + what is being saved; a new round starts after each save that went through.
let saveRound=Math.random().toString(36).slice(2)+Date.now().toString(36);
const strHash=s=>{let h1=0xdeadbeef,h2=0x41c6ce57;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);h1=Math.imul(h1^c,2654435761);h2=Math.imul(h2^c,1597334677);}
  h1=Math.imul(h1^(h1>>>16),2246822507)^Math.imul(h2^(h2>>>13),3266489909);h2=Math.imul(h2^(h2>>>16),2246822507)^Math.imul(h1^(h1>>>13),3266489909);
  return (h2>>>0).toString(36)+(h1>>>0).toString(36);};
async function api(method,path,body){
  try{
    const o={method,headers:{'Content-Type':'application/json','Authorization':'Bearer '+tok.value}};
    if(body)o.body=JSON.stringify(body);
    const saving=method!=='GET'&&!/^\/auth(\/|$)/.test(path);
    if(saving)o.headers['Idempotency-Key']=saveRound+'-'+strHash(method+' '+path+' '+(o.body||''));
    const r=await fetch('/api'+path,o);
    if(saving&&r.ok)saveRound=Math.random().toString(36).slice(2)+Date.now().toString(36);
    if(r.status===401){logout();throw new Error('Session expired - please log in again');}
    if(r.status===404){throw new Error('Not found');}
    let data={};
    try{data=await r.json();}catch(je){if(!r.ok)throw new Error('Server error: '+r.statusText);}
    if(!r.ok)throw new Error(data.error||data.message||'Request failed ('+r.status+')');
    return data;
  }catch(e){
    if(e.message==='Failed to fetch'||e.name==='TypeError'){
      throw new Error('Cannot reach server — check your connection');
    }
    throw e;
  }
}
const dash=ref({});const prods=ref([]);const invs=ref([]);const pos=ref([]);
const custs=ref([]);const supps=ref([]);const cats=ref([]);
const txRates=ref([]);const allTxRates=ref([]);const taxRpt=ref({});
const users=ref([]);const invTypes=ref([]);const locs=ref([]);
const cas=ref([]);const xfers=ref([]);const exps=ref([]);const exSumm=ref([]);const expCats=ref([]);
const cashLedgerAcc=ref(null);const cashLedRows=ref([]);const cashLedFr=ref('');const cashLedTo=ref('');
const baccs=ref([]);const btxs=ref([]);const btab=ref('accounts');const btf=ref({acc:'',typ:'',fr:'',to:''});
const chqs=ref([]);const chqf=ref({dir:'',sts:''});
const ledDays=ref([]);const trial=ref({rows:[],grandDebit:0,grandCredit:0});
const ledV=ref('daily');const ledFr=ref(ymd(new Date(d.getFullYear(),d.getMonth(),1)));
const ledTo=ref(today);const ledAccList=ref([]);const ledAcc=ref('');const accLedRows=ref([]);
const txFr=ref(ymd(new Date(d.getFullYear(),d.getMonth(),1)));const txTo=ref(today);
const mTaxDetail=ref(false);const taxDetailData=ref({});
const txYear=ref(d.getFullYear());const txYears=[0,1,2,3,4].map(i=>d.getFullYear()-i);const curYear=d.getFullYear();const curMonth=d.getMonth()+1;
const txMonthly=ref({months:[],totals:null});
const rpt=ref({});const rptDate=ref(today);const rptTab=ref('trad');
// ── THEME ──────────────────────────────────────────────────────────────────
const isDark=ref(true);
function toggleTheme(){
  isDark.value=!isDark.value;
  document.documentElement.setAttribute('data-theme',isDark.value?'dark':'light');
  localStorage.setItem('storeos_theme',isDark.value?'dark':'light');
}
// Apply saved theme on load
(function(){const t=localStorage.getItem('storeos_theme');if(t==='light'){isDark.value=false;document.documentElement.setAttribute('data-theme','light');}})();

// ── COMPANY SETTINGS ────────────────────────────────────────────────────────
const mCoSettings=ref(false);
const coSettingsOk=ref('');
const coSettings=ref({companyName:'',tin:'',vrn:'',phone:'',fax:'',email:'',address:'',website:'',footer:'Thank you for your business!',logoData:''});
async function loadCoSettings(){
  try{
    const s=await api('GET','/settings');
    coSettings.value={...coSettings.value,...s};
    if(s.invoiceLayout){
      invoiceLayout.value={...invoiceLayout.value,...s.invoiceLayout};
      if(s.invoiceLayout.sectionOrder?.length)invoiceLayout.value.sectionOrder=[...s.invoiceLayout.sectionOrder];
    }
  }catch(e){}
}
async function saveCoSettings(){
  mErr.value='';coSettingsOk.value='';saving.value=true;
  try{
    const{companyName,tin,vrn,phone,fax,email,address,website,footer,logoData,defaultLandingCostAccount}=coSettings.value;
    await api('PUT','/settings',{companyName,tin,vrn,phone,fax,email,address,website,footer,logoData,defaultLandingCostAccount:defaultLandingCostAccount||'Landing Costs'});
    coSettingsOk.value='Settings saved successfully!';
    mCoSettings.value=false;
  }catch(e){mErr.value=e.message;}
  saving.value=false;
}
function onLogoUpload(e){
  const file=e.target.files[0];if(!file)return;
  if(file.size>1024*1024){mErr.value='Logo must be under 1 MB';return;}
  const r=new FileReader();r.onload=()=>{coSettings.value.logoData=r.result;};r.readAsDataURL(file);
}

// ── JOURNAL ENTRY (direct posting to ledger accounts) ───────────────────────
const mJournalEntry=ref(false);
const eJournalEntry=ref({});
function openJournalEntry(account){
  if(!cas.value.length) loadCas();
  if(!baccs.value.length) loadBaccs();
  eJournalEntry.value={
    accountId: account._id,
    accountName: account.name,
    accountType: account.type,
    date: today,
    entryType: ['expense','asset'].includes(account.type) ? 'debit' : 'credit',
    amount: 0,
    description: '',
    reference: '',
    paymentMethod: '',
    cashAccount: '',
    bankAccount: '',
    chequeNo: ''
  };
  mErr.value='';
  mJournalEntry.value=true;
}
// Where the money moved, as one side of a journal (see utils/journal.js on the server)
function journalMoneySide(e){
  if(e.paymentMethod==='cash')return e.cashAccount?{cashAccount:e.cashAccount}:'Select the cash account';
  if(e.paymentMethod==='bank')return e.bankAccount?{bankAccount:e.bankAccount}:'Select the bank account';
  if(e.paymentMethod==='cheque')return e.chequeNo?{method:'cheque'}:'Enter the cheque number';
  if(e.paymentMethod==='credit')return {method:'credit'};
  return 'Choose how it was paid / received';
}
async function postJournal(e,debit,credit){
  await api('POST','/ledger/journal',{date:e.date,amount:e.amount,description:e.description+(e.reference?' Ref:'+e.reference:''),
    reference:e.reference||'',chequeNo:e.chequeNo||'',debit,credit});
  if(e.paymentMethod==='cash')loadCas();
  if(e.paymentMethod==='bank')loadBaccs();
}
async function saveJournalEntry(){
  const e=eJournalEntry.value;
  if(!e.amount||e.amount<=0){mErr.value='Amount must be greater than 0';return;}
  if(!e.description){mErr.value='Description is required';return;}
  const m=journalMoneySide(e);if(typeof m==='string'){mErr.value=m;return;}
  saving.value=true;mErr.value='';
  try{
    // Debit = money out of the cash/bank (expense, cost); Credit = money in (income)
    const acc={ledgerAccount:e.accountId};
    await postJournal(e,e.entryType==='debit'?acc:m,e.entryType==='debit'?m:acc);
    mJournalEntry.value=false;
    // Refresh ledger detail if open
    if(mLedgerAccDetail.value&&ledgerAccDetail.value.account?._id){
      await viewLedgerAcc(ledgerAccDetail.value.account._id);
    }
    if(rpt.value&&rpt.value.date) loadRpt();
  }catch(err){mErr.value=err.message;}
  saving.value=false;
}

// ── CASH ACCOUNT ENTRY EDIT / DELETE ────────────────────────────────────────
const selectedCashRow=ref(null);
const mEditCashEntry=ref(false);
const eCashEntry=ref({});

function editCashEntry(row){
  const d=new Date(row.date);
  const dateStr=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  eCashEntry.value={
    accountId: cashLedgerAcc.value?._id || cashLedgerAcc.value,  // current cash account
    source: row.source,
    sourceId: row.sourceId,
    date: dateStr,
    amount: row.amount,
    description: row.description
  };
  mErr.value='';
  mEditCashEntry.value=true;
}

async function saveCashEntry(){
  const e=eCashEntry.value;
  if(!e.amount||e.amount<=0){mErr.value='Amount must be greater than 0';return;}
  if(e.kind==='ledger'&&!e.description){mErr.value='Description required';return;}
  saving.value=true;mErr.value='';
  try{
    if(e.kind==='ledger'){
      await api('PUT','/ledger-accounts/entries/'+e._id,{date:e.date,description:e.description,reference:e.reference||'',
        debit:e.debit>0?e.amount:0,credit:e.credit>0?e.amount:0});
      mEditCashEntry.value=false;
      if(ledgerAccDetail.value.account?._id) await viewLedgerAcc(ledgerAccDetail.value.account._id);
      saving.value=false;return;
    }
    const accId=e.accountId?._id||e.accountId;
    await api('PUT','/cash-accounts/'+accId+'/entries/'+e.source+'/'+e.sourceId,{
      amount:e.amount, description:e.description, date:e.date
    });
    mEditCashEntry.value=false;
    loadCashLedger(); loadCas();
  }catch(err){mErr.value=err.message;}
  saving.value=false;
}

async function delCashEntry(row){
  const label = row.source==='expense' ? 'this expense' : 'this journal entry';
  if(!confirm('Delete '+label+'? This will restore the cash balance and cannot be undone.'))return;
  try{
    await api('DELETE','/cash-accounts/'+(cashLedgerAcc.value?._id||cashLedgerAcc.value)+'/entries/'+row.source+'/'+row.sourceId);
    loadCashLedger(); loadCas();
  }catch(e){alert(e.message);}
}

// ── LEDGER ENTRY EDIT — same window as the cash/bank entry edit ─────────────
function editLedgerEntry(entry){
  eCashEntry.value={kind:'ledger',_id:entry._id,date:ymd(new Date(entry.date)),description:entry.description,reference:entry.reference||'',
    debit:entry.debit||0,credit:entry.credit||0,amount:entry.debit||entry.credit||0};
  mErr.value='';mEditCashEntry.value=true;
}
async function delLedgerEntry(entryId){
  if(!confirm('Delete this journal entry? This cannot be undone.'))return;
  try{
    await api('DELETE','/ledger-accounts/entries/'+entryId);
    // Refresh
    if(ledgerAccDetail.value.account?._id) await viewLedgerAcc(ledgerAccDetail.value.account._id);
  }catch(e){alert(e.message);}
}

// ── QUICK JOURNAL ENTRY (from Daily Report balance sheet) ──────────────────
const mQuickJournal=ref(false);
const eQuickJournal=ref({});

// Group ledger accounts by type for the select optgroups
const qjAccountGroups=computed(()=>{
  const order=['asset','liability','equity','income','expense'];
  const labels={asset:'Assets',liability:'Liabilities',equity:'Equity',income:'Income',expense:'Expenses'};
  const groups={};
  for(const a of ledgerAccs.value){
    if(!groups[a.type])groups[a.type]={type:a.type,label:labels[a.type]||a.type,items:[]};
    groups[a.type].items.push(a);
  }
  return order.filter(t=>groups[t]).map(t=>groups[t]);
});

function openQuickJournal(){
  eQuickJournal.value={
    date:rptDate.value||today,
    entryType:'expense',
    amount:0,
    debitAccountId:'',debitAccountName:'',
    creditAccountId:'',creditAccountName:'',
    paymentMethod:'',cashAccount:'',bankAccount:'',chequeNo:'',
    description:'',reference:''
  };
  mErr.value='';
  if(!ledgerAccs.value.length) loadLedgerAccs();
  if(!cas.value.length) loadCas();
  if(!baccs.value.length) loadBaccs();
  mQuickJournal.value=true;
}
function onQJTypeChange(){
  // Reset account selections when switching type
  eQuickJournal.value.debitAccountId='';
  eQuickJournal.value.debitAccountName='';
  eQuickJournal.value.creditAccountId='';
  eQuickJournal.value.creditAccountName='';
}
function onQJDebitChange(){
  const acc=ledgerAccs.value.find(a=>a._id===eQuickJournal.value.debitAccountId);
  eQuickJournal.value.debitAccountName=acc?acc.name:'';
}
function onQJCreditChange(){
  const acc=ledgerAccs.value.find(a=>a._id===eQuickJournal.value.creditAccountId);
  eQuickJournal.value.creditAccountName=acc?acc.name:'';
}
async function saveQuickJournal(){
  const e=eQuickJournal.value;
  if(!e.amount||e.amount<=0){mErr.value='Amount must be greater than 0';return;}
  if(!e.description){mErr.value='Description is required';return;}
  mErr.value='';
  // The user picks one account; the other side is where the money moved
  let debit,credit;
  if(e.entryType==='expense'){
    if(!e.debitAccountId){mErr.value='Select an expense account';return;}
    const m=journalMoneySide(e);if(typeof m==='string'){mErr.value=m;return;}
    debit={ledgerAccount:e.debitAccountId};credit=m;
  } else if(e.entryType==='income'){
    if(!e.creditAccountId){mErr.value='Select an income account';return;}
    const m=journalMoneySide(e);if(typeof m==='string'){mErr.value=m;return;}
    debit=m;credit={ledgerAccount:e.creditAccountId};
  } else {
    if(!e.debitAccountId){mErr.value='Select a debit account';return;}
    if(!e.creditAccountId){mErr.value='Select a credit account';return;}
    if(e.debitAccountId===e.creditAccountId){mErr.value='Debit and credit must be different';return;}
    debit={ledgerAccount:e.debitAccountId};credit={ledgerAccount:e.creditAccountId};
  }
  saving.value=true;
  try{
    await postJournal(e,debit,credit);
    mQuickJournal.value=false;
    if(rpt.value&&rpt.value.date) loadRpt();
  }catch(err){mErr.value=err.message;}
  saving.value=false;
}

// ── LEDGER ACCOUNTS (Chart of Accounts) ─────────────────────────────────────
const ledgerAccs=ref([]);
const mLedgerAcc=ref(false);
const eLedgerAcc=ref({});
const mLedgerAccDetail=ref(false);
const ledgerAccDetail=ref({});
const trialBalance=ref({accounts:[],totalDr:0,totalCr:0,balanced:true});
const expAccFilter=ref('');

const ledgerAccsByType=computed(()=>{
  const typeOrder=['expense','income','asset','liability','equity'];
  const labels={expense:'Expenses',income:'Income',asset:'Assets',liability:'Liabilities',equity:'Equity'};
  const groups={};
  for(const a of ledgerAccs.value){
    if(!groups[a.type])groups[a.type]={type:a.type,label:labels[a.type]||a.type,items:[]};
    groups[a.type].items.push(a);
  }
  return typeOrder.filter(t=>groups[t]).map(t=>groups[t]);
});

async function loadLedgerAccs(){
  try{ledgerAccs.value=await api('GET','/ledger-accounts?active=all');}catch(e){console.error('loadLedgerAccs:',e.message);}
}
function openLedgerAcc(a){
  eLedgerAcc.value=a&&a._id?{...a}:{name:'',code:'',type:(a&&a.type)||'expense',description:'',openingBalance:0};
  mErr.value='';mLedgerAcc.value=true;
}
async function saveLedgerAcc(){
  if(!eLedgerAcc.value.name){mErr.value='Account name is required';return;}
  if(!eLedgerAcc.value.type){mErr.value='Type is required';return;}
  try{
    if(eLedgerAcc.value._id) await api('PUT','/ledger-accounts/'+eLedgerAcc.value._id,eLedgerAcc.value);
    else await api('POST','/ledger-accounts',eLedgerAcc.value);
    mLedgerAcc.value=false;
    await loadLedgerAccs();
  }catch(e){mErr.value=e.message;}
}
async function delLedgerAcc(id){
  if(!confirm('Delete this account? Any past transactions will remain but no new ones can post here.'))return;
  try{await api('DELETE','/ledger-accounts/'+id);await loadLedgerAccs();}catch(e){alert(e.message);}
}
async function viewLedgerAcc(id){
  try{
    ledgerAccDetail.value=await api('GET','/ledger-accounts/'+id);
    mLedgerAccDetail.value=true;
  }catch(e){alert(e.message);}
}
// ── TRIAL BALANCE: as-at date, books check, drill-down, export ──
const tbTo=ref(today);const tbHealth=ref(null);const tbHealthOpen=ref(false);
const mTbDrill=ref(false);const tbDrill=ref({account:'',rows:[],opening:0});
async function loadTbHealth(){try{tbHealth.value=await api('GET','/ledger/health');}catch(e){tbHealth.value={error:e.message};}}
// Open the document behind a ledger row (invoices incl. credit notes, purchases)
async function openLedgerSource(x){
  try{
    if(x.sourceType==='invoice'){openInvDetail(await api('GET','/invoices/'+x.sourceId));return true;}
    if(x.sourceType==='purchase'){openPODetail(await api('GET','/purchases/'+x.sourceId));return true;}
  }catch(e){alert(e.message);}
  return false;
}
async function openTbAccount(r,to){
  try{
    const asAt=to===undefined?tbTo.value:to;
    const rows=await api('GET','/ledger/account?account='+encodeURIComponent(r.account)+(asAt?'&to='+asAt:''));
    const opening=r.opening||0;
    tbDrill.value={account:r.account,type:r.type,opening,to:asAt,rows:rows.map(e=>({...e,runningBalance:e.runningBalance+opening}))};
    mTbDrill.value=true;
  }catch(e){alert(e.message);}
}
const tbCanOpen=x=>!!x.sourceId&&['invoice','purchase'].includes(x.sourceType);
const tbEsc=v=>String(v??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const tbDrCr=b=>b>0.004?'Dr':b<-0.004?'Cr':'';
// ── SHARED PRINT / CSV HELPERS ───────────────────────────────────────────────
// Every report prints through this popup: Close + Print / Save PDF bar, A4, table headers repeat per page.
function openPrintWindow(title,bodyHtml,opts){
  const o=opts||{};
  const w=window.open('','storeosPrint','width=900,height=1000');
  if(!w){alert('Please allow popups for this site to print.');return;}
  w.document.write('<!doctype html><html><head><title>'+tbEsc(title)+'</title><style>body{margin:0;font-family:Arial,sans-serif;background:#f5f5f5}'+
    '.bar{position:sticky;top:0;display:flex;gap:8px;justify-content:flex-end;padding:12px;background:#fff;border-bottom:1px solid #ddd}'+
    '.bar button{padding:8px 18px;border-radius:6px;border:none;cursor:pointer;font-size:14px;font-weight:600}.pr{background:#204d4a;color:#fff}.cl{background:#eee;color:#333}'+
    'thead{display:table-header-group}tfoot{display:table-footer-group}tr{page-break-inside:avoid}'+
    '@page{size:A4'+(o.landscape?' landscape':'')+';margin:12mm}'+
    '@media print{.bar{display:none}body{background:#fff}.sheet{padding:0!important}}</style></head><body><div class="bar"><button class="cl" onclick="window.close()">Close</button><button class="pr" onclick="window.print()">Print / Save PDF</button></div>'+
    '<div class="sheet" style="padding:20px;background:#fff">'+bodyHtml+'</div></body></html>');
  w.document.close();
}
// Standard report header: logo (if set in Company settings), title in teal, company · subtitle, printed time
function printHeader(title,subtitle){
  const c=coSettings.value||{};
  const logo=c.logoData&&/^data:image\//.test(c.logoData)&&invoiceLayout.value.logoShow!==false?'<img src="'+tbEsc(c.logoData)+'" style="max-height:48px;max-width:160px;float:right;margin-left:12px">':'';
  const sub=[c.companyName,subtitle].filter(Boolean).map(tbEsc).join(' · ');
  return logo+'<h2 style="margin:0 0 4px;color:#204d4a">'+tbEsc(title)+'</h2><div style="color:#555;margin-bottom:2px">'+sub+'</div>'+
    '<div style="color:#999;font-size:11px;margin-bottom:14px">Printed '+tbEsc(new Date().toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))+'</div><div style="clear:both"></div>';
}
// Shared table cell styles for printed reports
const PR_TD='padding:5px 8px;border-bottom:1px solid #ddd';const PR_TDR=PR_TD+';text-align:right;font-variant-numeric:tabular-nums';
const prTh=(h,right)=>'<th style="padding:6px 8px;text-align:'+(right?'right':'left')+'">'+h+'</th>';
const prHeadRow=cols=>'<thead><tr style="background:#204d4a;color:#fff">'+cols.map(c=>Array.isArray(c)?prTh(c[0],c[1]):prTh(c)).join('')+'</tr></thead>';
// rows: arrays of cells; numbers are written with 2 decimals. Excel-friendly (BOM + CRLF).
const csvNum=x=>(Math.round((x||0)*100)/100).toFixed(2);
function downloadCsv(filename,rows){
  const q=v=>typeof v==='number'?csvNum(v):'"'+String(v??'').replace(/"/g,'""')+'"';
  const url=URL.createObjectURL(new Blob(['﻿'+rows.map(r=>r.map(q).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function printTrialBalance(){
  const t=trialBalance.value;const rows=t.accounts||[];
  const td=PR_TD;const tdr=PR_TDR;
  const html=printHeader('Trial Balance','as at '+fd(tbTo.value||new Date()))+
    '<table style="width:100%;border-collapse:collapse;font-size:13px">'+prHeadRow(['Account','Type',['Debit',1],['Credit',1],['Balance',1]])+'<tbody>'+
    rows.map(r=>'<tr><td style="'+td+'">'+tbEsc(r.account)+'</td><td style="'+td+'">'+tbEsc(r.type)+'</td><td style="'+tdr+'">'+(r.balanceDr?f(r.balanceDr):'')+'</td><td style="'+tdr+'">'+(r.balanceCr?f(r.balanceCr):'')+'</td><td style="'+tdr+'">'+f(Math.abs(r.balance||0))+' '+tbDrCr(r.balance)+'</td></tr>').join('')+
    '</tbody><tfoot><tr style="font-weight:700"><td style="'+td+'" colspan="2">Totals</td><td style="'+tdr+'">'+f(t.totalDr||0)+'</td><td style="'+tdr+'">'+f(t.totalCr||0)+'</td><td style="'+td+'"></td></tr></tfoot></table>'+
    '<div style="margin-top:12px;font-weight:700;color:'+(t.balanced?'#1b7a4b':'#b42318')+'">'+(t.balanced?'Balanced':'Out of balance by '+f(Math.abs((t.totalDr||0)-(t.totalCr||0))))+'</div>';
  openPrintWindow('Trial Balance',html);
}
function downloadTbCsv(){
  const t=trialBalance.value;
  const rows=[['Account','Type','Debit','Credit','Balance','Dr/Cr']];
  for(const r of (t.accounts||[]))rows.push([r.account,r.type,r.balanceDr||0,r.balanceCr||0,Math.abs(r.balance||0),tbDrCr(r.balance)]);
  rows.push(['Totals','',t.totalDr||0,t.totalCr||0,'','']);
  downloadCsv('trial-balance-'+(tbTo.value||today)+'.csv',rows);
}

// Entries behind one account (Trial Balance drill-down, also Tax Accounts → Statement)
function printTbDrill(){
  const t=tbDrill.value;const td=PR_TD;const tdr=PR_TDR;
  let html=printHeader(t.account,'as at '+fd(t.to||tbTo.value||new Date()))+'<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Date','Description','Ref',['Debit',1],['Credit',1],['Balance',1]])+'<tbody>';
  if(t.opening)html+='<tr><td colspan="5" style="'+td+';font-weight:700">Opening balance</td><td style="'+tdr+'">'+f(Math.abs(t.opening))+' '+tbDrCr(t.opening)+'</td></tr>';
  for(const e of t.rows||[])html+='<tr><td style="'+td+';white-space:nowrap">'+tbEsc(fd(e.date))+'</td><td style="'+td+'">'+tbEsc(e.description)+'</td><td style="'+td+'">'+tbEsc(e.reference||'')+'</td><td style="'+tdr+'">'+(e.debit?f(e.debit):'')+'</td><td style="'+tdr+'">'+(e.credit?f(e.credit):'')+'</td><td style="'+tdr+';font-weight:600">'+f(Math.abs(e.runningBalance))+' '+tbDrCr(e.runningBalance)+'</td></tr>';
  if(!(t.rows||[]).length)html+='<tr><td colspan="6" style="'+td+';text-align:center;color:#888">No entries up to this date</td></tr>';
  const last=(t.rows||[]).length?t.rows[t.rows.length-1].runningBalance:(t.opening||0);
  html+='</tbody></table><div style="margin-top:12px;font-weight:700">Closing balance '+f(Math.abs(last))+' '+tbDrCr(last)+'</div>';
  openPrintWindow(t.account,html);
}
function downloadTbDrillCsv(){
  const t=tbDrill.value;const rows=[['Date','Description','Ref','Debit','Credit','Balance','Dr/Cr']];
  if(t.opening)rows.push(['','Opening balance','','','',Math.abs(t.opening),tbDrCr(t.opening)]);
  for(const e of t.rows||[])rows.push([ymd(new Date(e.date)),e.description||'',e.reference||'',e.debit||0,e.credit||0,Math.abs(e.runningBalance),tbDrCr(e.runningBalance)]);
  downloadCsv((t.account||'account').replace(/[^\w-]+/g,'-')+'-'+(t.to||today)+'.csv',rows);
}

// ── DAILY REPORT print: the Traditional table; item rows when the Detailed tab is open (or a row is expanded) ──
function printDailyReport(){
  const r=rpt.value;if(!r.date)return;
  const td=PR_TD;const tdr=PR_TDR;const all=rptTab.value==='detail';
  let html=printHeader('Daily Cash Balance',fd(r.date))+'<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Description',['Debit (Out)',1],['Credit (In)',1]])+'<tbody>';
  (r.rows||[]).forEach((row,ri)=>{
    html+='<tr><td style="'+td+(row.type==='opening'?';font-weight:700':'')+'">'+tbEsc(row.label)+(row.count?' <span style="color:#888;font-size:10px">('+row.count+')</span>':'')+(row.type==='receivable'?' <span style="color:#b42318;font-size:10px">A/R</span>':'')+'</td><td style="'+tdr+'">'+(row.debit?f(row.debit):'')+'</td><td style="'+tdr+'">'+(row.credit?f(row.credit):'')+'</td></tr>';
    if((all||expandedRptRows.value.has(ri))&&row.items&&row.items.length)
      for(const it of row.items)html+='<tr style="color:#555;font-size:11px"><td style="'+td+';padding-left:24px">'+tbEsc(it.ref||'—')+' &nbsp;'+tbEsc(it.name||it.description||'')+(it.vendor?' · '+tbEsc(it.vendor):'')+(it.status?' <span style="color:#888">['+tbEsc(it.status)+']</span>':'')+'</td>'+
        '<td style="'+tdr+'">'+(row.type==='receivable'?f(it.balance||0):row.debit?f(it.amount):'')+'</td><td style="'+tdr+'">'+(row.credit?f(it.amount):'')+'</td></tr>';
  });
  const tot=(l,v,st)=>'<tr style="'+(st||'')+'"><td style="'+td+'">'+l+'</td><td style="'+td+'"></td><td style="'+tdr+'">'+v+'</td></tr>';
  html+='</tbody><tfoot><tr style="font-weight:700"><td style="'+td+'">Total</td><td style="'+tdr+'">'+f(r.totalDebit||0)+'</td><td style="'+tdr+'">'+f(r.totalCredit||0)+'</td></tr>'+
    tot('Cash in Hand',f(r.cashInHand||0),'font-weight:700');
  if(Math.abs(r.reportDifference||0)>0.01)html+='<tr><td colspan="3" style="'+td+';color:#b42318;font-size:11px">Credit − Debit is '+f((r.totalCredit||0)-(r.totalDebit||0))+', but the tills hold '+f(r.cashInHand||0)+' and cheques in hand are '+f(r.chequesInHand||0)+'. Difference '+f(r.reportDifference)+'.</td></tr>';
  html+=tot('Cheques in Hand (received, not yet deposited)',f(r.chequesInHand||0));
  html+=tot('Total in Hand (Cash + Cheques)',f(r.cashInHandWithCheques||0),'font-weight:700;color:#204d4a')+'</tfoot></table>';
  if((r.cashAccounts||[]).length)html+='<div style="margin-top:14px;font-size:12px"><div style="font-weight:700;color:#204d4a;margin-bottom:4px">Cash Account Breakdown</div>'+
    r.cashAccounts.map(a=>'<div style="display:flex;justify-content:space-between;max-width:360px;border-bottom:1px solid #eee;padding:2px 0"><span>'+tbEsc(a.name)+'</span><span>'+f(a.balance)+'</span></div>').join('')+'</div>';
  openPrintWindow('Daily Cash Balance '+ymd(new Date(r.date)),html);
}

// ── TAX REPORT / MONTHLY TAX / TAX ACCOUNTS print + CSV ──
function printTaxReport(){
  const t=taxRpt.value;const td=PR_TD;const tdr=PR_TDR;
  const block=(title,list)=>{
    let h='<h3 style="color:#204d4a;margin:14px 0 6px">'+title+'</h3><table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Tax','Code',['Rate',1],['Amount (LKR)',1]])+'<tbody>';
    for(const x of list||[])h+='<tr><td style="'+td+'">'+tbEsc(x.name)+'</td><td style="'+td+'">'+tbEsc(x.code)+' — '+(x.creditable?'Creditable':'Non-creditable')+'</td><td style="'+tdr+'">'+tbEsc(x.rate)+'%</td><td style="'+tdr+'">'+f(x.amount)+'</td></tr>';
    if(!(list||[]).length)h+='<tr><td colspan="4" style="'+td+';text-align:center;color:#888">None for this period</td></tr>';
    return h+'</tbody><tfoot><tr style="font-weight:700"><td colspan="3" style="'+td+'">Total</td><td style="'+tdr+'">'+f((list||[]).reduce((s,x)=>s+(x.amount||0),0))+'</td></tr></tfoot></table>';
  };
  let html=printHeader('Tax Report',txRange.value)+block('Output Tax (Sales)',t.outputTaxes)+block('Input Tax (Purchases)',t.inputTaxes);
  if((t.irdPositions||[]).length){
    html+='<h3 style="color:#204d4a;margin:14px 0 6px">IRD Tax Positions</h3><table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Tax',['Output (Sales)',1],['Input (Purchases)',1],['Position',1]])+'<tbody>';
    for(const p of t.irdPositions)html+='<tr><td style="'+td+'">'+tbEsc(p.name)+' <span style="color:#888">'+tbEsc(p.code)+' '+tbEsc(p.rate)+'%</span></td><td style="'+tdr+'">'+f(p.outputAmount)+'</td><td style="'+tdr+'">('+f(p.inputAmount)+')</td><td style="'+tdr+';font-weight:700">'+(p.netPayable>0?'Payable to IRD ':'Refundable ')+f(Math.abs(p.netPayable))+'</td></tr>';
    html+='</tbody></table>';
  }
  openPrintWindow('Tax Report',html);
}
function downloadTaxReportCsv(){
  const t=taxRpt.value;const rows=[['Section','Tax','Code','Creditable','Rate %','Amount']];
  for(const x of t.outputTaxes||[])rows.push(['Output (Sales)',x.name,x.code,x.creditable?'Yes':'No',String(x.rate),x.amount||0]);
  for(const x of t.inputTaxes||[])rows.push(['Input (Purchases)',x.name,x.code,x.creditable?'Yes':'No',String(x.rate),x.amount||0]);
  for(const p of t.irdPositions||[])rows.push(['IRD position',p.name,p.code,'Yes',String(p.rate),p.netPayable||0]);
  downloadCsv('tax-report-'+(txFr.value||'start')+'-to-'+(txTo.value||'today')+'.csv',rows);
}
const taxmStatus=v=>v>0?'Payable':v<0?'Refundable':'Nil';
function printTaxMonthly(){
  const t=txMonthly.value;const td=PR_TD;const tdr=PR_TDR;
  const row=(m,label,b)=>'<tr style="'+(b?'font-weight:700':'')+'"><td style="'+td+'">'+label+'</td><td style="'+tdr+'">'+f(m.totalSales)+'</td><td style="'+tdr+'">'+f(m.outputVAT)+'</td><td style="'+tdr+'">'+f(m.totalPurch)+'</td><td style="'+tdr+'">'+f(m.inputVAT)+'</td><td style="'+tdr+'">'+f(Math.abs(m.netVAT||0))+'</td><td style="'+td+'">'+(b?'':taxmStatus(m.netVAT))+'</td></tr>';
  let html=printHeader('Monthly Tax Position','Year '+txYear.value)+'<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Month',['Sales',1],['Output Tax',1],['Purchases',1],['Input Tax (Cred.)',1],['Net Tax',1],'Status'])+'<tbody>'+
    (t.months||[]).map(m=>row(m,tbEsc(m.monthName))).join('')+'</tbody>'+(t.totals?'<tfoot>'+row(t.totals,'Year Total',true)+'</tfoot>':'')+'</table>';
  openPrintWindow('Monthly Tax '+txYear.value,html);
}
function downloadTaxMonthlyCsv(){
  const t=txMonthly.value;const rows=[['Month','Sales','Output Tax','Purchases','Input Tax (Cred.)','Net Tax','Status']];
  for(const m of t.months||[])rows.push([m.monthName,m.totalSales||0,m.outputVAT||0,m.totalPurch||0,m.inputVAT||0,m.netVAT||0,taxmStatus(m.netVAT)]);
  if(t.totals)rows.push(['Year Total',t.totals.totalSales||0,t.totals.outputVAT||0,t.totals.totalPurch||0,t.totals.inputVAT||0,t.totals.netVAT||0,'']);
  downloadCsv('monthly-tax-'+txYear.value+'.csv',rows);
}
function printTxAccs(){
  const td=PR_TD;const tdr=PR_TDR;
  let html=printHeader('Tax Accounts','as at '+fd(txAccTo.value||new Date()))+'<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Account','Taxes',['Collected',1],['Claimed',1],['Paid / refunded',1],['Balance',1]])+'<tbody>';
  for(const r of txAccs.value)html+='<tr><td style="'+td+';font-weight:600">'+tbEsc(r.account)+'</td><td style="'+td+'">'+tbEsc((r.taxes||[]).join(', '))+'</td><td style="'+tdr+'">'+f(r.collected)+'</td><td style="'+tdr+'">'+f(r.claimed)+'</td><td style="'+tdr+'">'+(r.settled?f(r.settled):'—')+'</td>'+
    '<td style="'+tdr+';font-weight:700">'+txBalLabel(r.balance)+(Math.abs(r.balance)>0.004?' '+f(Math.abs(r.balance)):'')+(r.opening?'<div style="font-weight:400;font-size:10px;color:#888">incl. opening '+f(r.opening)+'</div>':'')+'</td></tr>';
  if(!txAccs.value.length)html+='<tr><td colspan="6" style="'+td+';text-align:center;color:#888">No tax accounts</td></tr>';
  html+='</tbody></table><div style="margin-top:8px;font-size:11px;color:#666">"You owe" = payable to government · "Refund due" = refundable to you.</div>';
  openPrintWindow('Tax Accounts',html);
}
function downloadTxAccsCsv(){
  const rows=[['Account','Taxes','Collected','Claimed','Opening','Paid / refunded','Balance','Position']];
  for(const r of txAccs.value)rows.push([r.account,(r.taxes||[]).join(', '),r.collected||0,r.claimed||0,r.opening||0,r.settled||0,r.balance||0,txBalLabel(r.balance)]);
  downloadCsv('tax-accounts-'+(txAccTo.value||today)+'.csv',rows);
}

// ── CUSTOMER / SUPPLIER STATEMENT OF ACCOUNT ────────────────────────────────
// Customer: positive balance = they owe us. Supplier: positive balance = we owe them.
const mPStmt=ref(false);
const pst=ref({kind:'customer',id:'',name:'',from:'',to:'',allTime:false,data:null,loading:false});
function pstBalLabel(b,kind){if(Math.abs(b||0)<0.005)return 'Settled';return kind==='supplier'?(b>0?'You owe':'They owe you'):(b>0?'Balance due':'In credit');}
function openPartyStmt(kind,party){
  pst.value={kind,id:party._id,name:party.name,from:ymd(new Date(d.getFullYear(),d.getMonth(),1)),to:today,allTime:false,data:null,loading:false};
  mPStmt.value=true;loadPartyStmt();
}
async function loadPartyStmt(){
  const p=pst.value;p.loading=true;
  try{
    const q=p.allTime?'':'?from='+(p.from||'')+'&to='+(p.to||'');
    p.data=await api('GET','/'+(p.kind==='supplier'?'suppliers':'customers')+'/'+p.id+'/statement'+q);
  }catch(e){alert(e.message);}
  p.loading=false;
}
const pstPeriod=()=>{const p=pst.value;return p.allTime?'All time':fd(p.from)+' – '+fd(p.to);};
const pstWarn=s=>'Totals may not match records — check payments. (Statement shows '+f(s.allTimeBalance)+'; open '+(pst.value.kind==='supplier'?'purchases':'invoices')+' total '+f(s.systemBalance)+'.)';
function printPartyStmt(){
  const p=pst.value;const s=p.data;if(!s)return;
  const td=PR_TD;const tdr=PR_TDR;const party=s.party||{};
  let html=printHeader('Statement of Account',pstPeriod())+
    '<div style="margin-bottom:12px;font-size:13px"><div style="font-weight:700">'+tbEsc(party.name)+'</div>'+
    (party.address?'<div style="white-space:pre-line;color:#444">'+tbEsc(party.address)+'</div>':'')+
    ([party.phone,party.email].filter(Boolean).length?'<div style="color:#444">'+[party.phone,party.email].filter(Boolean).map(tbEsc).join(' · ')+'</div>':'')+
    (party.tin?'<div style="color:#444">TIN: '+tbEsc(party.tin)+'</div>':'')+'</div>'+
    (s.matches?'':'<div style="border:1px solid #b42318;color:#b42318;padding:6px 10px;margin-bottom:10px;font-size:12px">'+tbEsc(pstWarn(s))+'</div>')+
    '<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Date','Ref','Description',['Debit',1],['Credit',1],['Balance',1]])+'<tbody>'+
    '<tr><td style="'+td+'"></td><td style="'+td+'"></td><td style="'+td+';font-weight:600">Opening balance</td><td style="'+td+'"></td><td style="'+td+'"></td><td style="'+tdr+';font-weight:600">'+f(s.opening)+'</td></tr>'+
    s.rows.map(r=>'<tr><td style="'+td+';white-space:nowrap">'+tbEsc(fd(r.date))+'</td><td style="'+td+'">'+tbEsc(r.ref)+'</td><td style="'+td+'">'+tbEsc(r.description)+'</td><td style="'+tdr+'">'+(r.debit?f(r.debit):'')+'</td><td style="'+tdr+'">'+(r.credit?f(r.credit):'')+'</td><td style="'+tdr+'">'+f(r.balance)+'</td></tr>').join('')+
    '</tbody><tfoot><tr style="font-weight:700"><td colspan="3" style="'+td+'">Totals · closing balance</td><td style="'+tdr+'">'+f(s.totals.debit)+'</td><td style="'+tdr+'">'+f(s.totals.credit)+'</td><td style="'+tdr+'">'+f(s.closing)+'</td></tr></tfoot></table>'+
    '<div style="margin-top:12px;font-size:15px;font-weight:700;color:#204d4a">'+(p.kind==='supplier'?(s.closing>=0?'Amount we owe':'Amount owed to us'):(s.closing>=0?'Balance due':'In credit'))+': '+f(Math.abs(s.closing))+'</div>';
  if(s.ageing&&s.ageing.current+s.ageing.d30+s.ageing.d60+s.ageing.d90>0.004)
    html+='<div style="margin-top:6px;font-size:12px;color:#444">Outstanding today — Current: '+f(s.ageing.current)+' · 30+ days: '+f(s.ageing.d30)+' · 60+ days: '+f(s.ageing.d60)+' · 90+ days: '+f(s.ageing.d90)+'</div>';
  openPrintWindow('Statement — '+(party.name||''),html);
}
function downloadPartyStmtCsv(){
  const p=pst.value;const s=p.data;if(!s)return;
  const rows=[['Date','Type','Ref','Description','Debit','Credit','Balance'],['','','','Opening balance','','',s.opening]];
  for(const r of s.rows)rows.push([ymd(new Date(r.date)),r.type,r.ref,r.description,r.debit,r.credit,r.balance]);
  rows.push(['','','','Totals · closing balance',s.totals.debit,s.totals.credit,s.closing]);
  downloadCsv('statement-'+String(s.party?.name||'party').replace(/[^\w-]+/g,'-')+'-'+(p.allTime?'all':p.from+'-to-'+p.to)+'.csv',rows);
}

// ── INVENTORY STOCK SHEET (print / CSV) ──────────────────────────────────────
const mStockSheet=ref(false);
const ssOpt=ref({category:'',brand:'',trackedOnly:true,inactive:false,sort:'cat',counted:true,notes:false,showCost:false});
const ssBusy=ref(false);
function openStockSheet(){ssOpt.value={...ssOpt.value,category:pCatFilter.value||'',brand:pBrandFilter.value||''};mStockSheet.value=true;}
// "In stock" = what is physically on the shelf (same as the Inventory Stock column)
const ssInStock=p=>p.trackStock===false?'Not tracked':(p.stock||0)+(p.allowLoose&&p.looseStock>0?' '+(p.unit||'')+' + '+p.looseStock+' '+(p.looseUnit||''):'');
async function stockSheetData(){
  const o=ssOpt.value;
  // Always the full list from the server (no limit), never the possibly-filtered Inventory page list
  let list=await api('GET','/products?category='+encodeURIComponent(o.category)+'&brand='+encodeURIComponent(o.brand)+(o.inactive?'&active=all':''));
  if(o.trackedOnly)list=list.filter(p=>p.trackStock!==false);
  const by={name:(a,b)=>a.name.localeCompare(b.name),
    brand:(a,b)=>(a.brand||'￿').localeCompare(b.brand||'￿')||a.name.localeCompare(b.name),
    cat:(a,b)=>(a.category||'General').localeCompare(b.category||'General')||a.name.localeCompare(b.name)};
  return list.sort(by[o.sort]||by.cat);
}
function ssFilterText(){const o=ssOpt.value;return 'Category: '+(o.category||'All')+' · Brand: '+(o.brand||'All')+(o.inactive?' · incl. inactive':'');}
const ssValue=p=>p.trackStock===false?0:((p.stock||0)+(p.allowLoose&&p.looseConversion>0?(p.looseStock||0)/p.looseConversion:0))*(p.costPrice||0);
async function printStockSheet(){
  ssBusy.value=true;
  try{
    const o=ssOpt.value;const list=await stockSheetData();
    const td=PR_TD;const tdr=PR_TDR;
    const cols=['#','Item','Brand','Category','Unit',['In stock',1]];
    if(o.counted)cols.push('Counted');
    if(o.notes)cols.push('Notes');
    if(o.showCost)cols.push(['Cost',1],['Value',1]);
    let html=printHeader('Inventory Stock Sheet',ssFilterText())+'<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(cols)+'<tbody>';
    let cat=null,i=0,total=0;
    for(const p of list){
      if(o.sort==='cat'&&(p.category||'General')!==cat){cat=p.category||'General';html+='<tr><td colspan="'+cols.length+'" style="padding:8px 8px 4px;font-weight:700;color:#204d4a;border-bottom:2px solid #204d4a">'+tbEsc(cat)+'</td></tr>';}
      total+=ssValue(p);
      html+='<tr><td style="'+td+';color:#888">'+(++i)+'</td><td style="'+td+'">'+tbEsc(p.name)+(p.sku||p.archivedSku?'<div style="font-size:10px;color:#888">'+tbEsc(p.sku||p.archivedSku)+'</div>':'')+'</td>'+
        '<td style="'+td+'">'+tbEsc(p.brand||'')+'</td><td style="'+td+'">'+tbEsc(p.category||'')+'</td><td style="'+td+'">'+tbEsc(p.unit||'')+'</td>'+
        '<td style="'+tdr+';font-weight:600;white-space:nowrap">'+tbEsc(ssInStock(p))+'</td>'+
        (o.counted?'<td style="padding:5px 8px;min-width:70px"><div style="border-bottom:1px solid #333;height:16px"></div></td>':'')+
        (o.notes?'<td style="padding:5px 8px;min-width:110px"><div style="border-bottom:1px solid #bbb;height:16px"></div></td>':'')+
        (o.showCost?'<td style="'+tdr+'">'+f(p.costPrice)+'</td><td style="'+tdr+'">'+(p.trackStock===false?'—':f(ssValue(p)))+'</td>':'')+'</tr>';
    }
    if(!list.length)html+='<tr><td colspan="'+cols.length+'" style="'+td+';text-align:center;color:#888">No items</td></tr>';
    html+='</tbody></table><div style="margin-top:10px;font-weight:700">'+list.length+' item'+(list.length===1?'':'s')+(o.showCost?' · Stock value '+f(total):'')+'</div>';
    openPrintWindow('Inventory Stock Sheet',html);
  }catch(e){alert(e.message);}
  ssBusy.value=false;
}
async function downloadStockSheetCsv(){
  ssBusy.value=true;
  try{
    const o=ssOpt.value;const list=await stockSheetData();
    const head=['#','Item','SKU','Brand','Category','Unit','In stock'];
    if(o.counted)head.push('Counted');
    if(o.notes)head.push('Notes');
    if(o.showCost)head.push('Cost','Value');
    const rows=[head];
    list.forEach((p,i)=>{
      const r=[String(i+1),p.name,p.sku||p.archivedSku||'',p.brand||'',p.category||'',p.unit||'',ssInStock(p)];
      if(o.counted)r.push('');
      if(o.notes)r.push('');
      if(o.showCost)r.push(p.costPrice||0,ssValue(p));
      rows.push(r);
    });
    downloadCsv('stock-sheet-'+today+'.csv',rows);
  }catch(e){alert(e.message);}
  ssBusy.value=false;
}
async function loadTrialBalance(){
  loadTbHealth();
  try{trialBalance.value=await api('GET','/ledger-accounts/reports/trial-balance'+(tbTo.value?'?to='+tbTo.value:''));}catch(e){alert('Trial balance: '+e.message);}
}
function onLedgerAccChange(){
  const acc=ledgerAccs.value.find(a=>a._id===eExp.value.ledgerAccount);
  if(acc)eExp.value.ledgerAccountName=acc.name;
}

// ── AMOUNT IN WORDS (for TAX INVOICE LK template) ───────────────────────────
function amountInWords(n){
  const num=Math.abs(Number(n)||0);
  const rupees=Math.floor(num);
  const cents=Math.round((num-rupees)*100);
  const ones=['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
  const tens=['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];
  function w(n){
    if(n<=0)return'';
    if(n<20)return ones[n]+' ';
    if(n<100)return tens[Math.floor(n/10)]+' '+(n%10?ones[n%10]+' ':'');
    if(n<1000)return ones[Math.floor(n/100)]+' Hundred '+(n%100?'and '+w(n%100):'');
    if(n<1000000)return w(Math.floor(n/1000))+'Thousand '+(n%1000?w(n%1000):'');
    return w(Math.floor(n/1000000))+'Million '+(n%1000000?w(n%1000000):'');
  }
  const rw=rupees===0?'Zero':w(rupees).trim();
  return'Rupees '+rw+' and Cents '+String(cents).padStart(2,'0')+'/100 only';
}

// ── LINE STOCK WARNING (Task 4) ───────────────────────────────────────────────
function lineStockWarning(item){
  if(!item.product||item.trackStock===false)return'';
  const p=prods.value.find(x=>x._id===item.product);
  if(!p)return'';
  const loose=p.allowLoose&&p.looseConversion>0?(p.looseStock||0):0;
  const availBase=(p.stock||0)+(loose?loose/p.looseConversion:0);
  const needBase=item.looseMode&&item.looseConversion>0?(item.qty||0)/item.looseConversion:(item.qty||0);
  if(needBase>availBase+1e-9)return`Only ${p.stock||0} ${p.unit}${loose?' + '+loose+' '+p.looseUnit:''} in stock`;
  return'';
}

// ── INVOICE LAYOUT (Task 11) ─────────────────────────────────────────────────
const invoiceLayout=ref({logoShow:true,logoAlign:'left',supplierSide:'left',customerSide:'right',sectionOrder:['parties','meta','items','totals','payment'],showTaxBreakdown:true,accentColor:'#204d4a',fontColor:'#12312e'});
async function saveInvoiceLayout(){try{await api('PUT','/settings',{invoiceLayout:invoiceLayout.value});}catch(e){mErr.value=e.message;}}
let _layoutDragIdx=null;
function layoutDragStart(idx){_layoutDragIdx=idx;}
function layoutDragOver(e){e.preventDefault();}
function layoutDrop(idx){
  if(_layoutDragIdx===null||_layoutDragIdx===idx)return;
  const arr=[...invoiceLayout.value.sectionOrder];
  const[moved]=arr.splice(_layoutDragIdx,1);
  arr.splice(idx,0,moved);
  invoiceLayout.value.sectionOrder=arr;
  _layoutDragIdx=null;
}
function layoutMoveUp(idx){
  if(idx===0)return;
  const arr=[...invoiceLayout.value.sectionOrder];
  [arr[idx-1],arr[idx]]=[arr[idx],arr[idx-1]];
  invoiceLayout.value.sectionOrder=arr;
}
function layoutMoveDown(idx){
  const arr=invoiceLayout.value.sectionOrder;
  if(idx>=arr.length-1)return;
  const copy=[...arr];
  [copy[idx+1],copy[idx]]=[copy[idx],copy[idx+1]];
  invoiceLayout.value.sectionOrder=copy;
}
const SECTION_LABELS={'parties':'Purchaser Details','meta':'Delivery / Supply Info','items':'Items Table','totals':'Totals & Tax','payment':'Payment Mode'};

// ── PRINT INVOICE ────────────────────────────────────────────────────────────
const mPrintInv=ref(false);
const printInv=ref({});
const printTpl=ref('classic');
const printColor=ref('#2563eb');
const printShowTax=ref(true);
const printShowNotes=ref(true);
const showLivePreview=ref(false);
const invPreviewStyle=computed(()=>({background:'#fff',color:'#222',fontFamily:"'DM Sans',sans-serif",padding:'24px 28px',borderRadius:'8px',minHeight:'700px',boxShadow:'0 2px 20px rgba(0,0,0,.08)'}));

// printTaxRows: derives tax breakdown from stored taxBreakdown or falls back to per-line taxLines
// for invoices created before Task 10a schema fix (which had taxBreakdown stripped by Mongoose)
const printTaxRows=computed(()=>{
  const inv=printInv.value||{};
  if(inv.taxBreakdown&&inv.taxBreakdown.length)return inv.taxBreakdown.filter(t=>!t.businessTax);
  const m={};
  (inv.items||[]).forEach(it=>(it.taxLines||[]).filter(t=>!t.businessTax).forEach(tl=>{
    m[tl.taxCode]=m[tl.taxCode]||{taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,amount:0};
    m[tl.taxCode].amount+=tl.amount||0;
  }));
  return Object.values(m);
});

function printInvoice(inv){
  printInv.value={...inv};
  showLivePreview.value=false;
  mPrintInv.value=true;
}
function doPrint(){
  const html=document.getElementById('inv-print-area').innerHTML;
  const w=window.open('','invoicePrint','width=900,height=1000');
  if(!w){alert('Please allow popups for this site to print.');return;}
  w.document.write(
    '<!doctype html><html><head><title>Invoice</title>'+
    '<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700;800&display=swap" rel="stylesheet">'+
    '<style>'+
      "body{margin:0;font-family:'DM Sans',sans-serif;background:#f5f5f5}"+
      '.bar{position:sticky;top:0;display:flex;gap:8px;justify-content:flex-end;'+
        'padding:12px;background:#fff;border-bottom:1px solid #ddd}'+
      '.bar button{padding:8px 18px;border-radius:6px;border:none;cursor:pointer;font-size:14px;font-weight:600}'+
      '.pr{background:#204d4a;color:#fff}.cl{background:#eee;color:#333}'+
      '@media print{.bar{display:none}body{background:#fff}}'+
    '</style></head><body>'+
      '<div class="bar"><button class="cl" onclick="window.close()">Close</button>'+
      '<button class="pr" onclick="window.print()">Print</button></div>'+
      '<div style="padding:20px">'+html+'</div>'+
    '</body></html>'
  );
  w.document.close();
}

// ── CATEGORIES ─────────────────────────────────────────────────────────────
const mCat=ref(false);
const eCat=ref({});
const savedCats=ref([]);
const pCatFilter=ref('');const pBrandFilter=ref('');const brandList=ref([]);
async function loadSavedCats(){try{savedCats.value=await api('GET','/categories');}catch(e){}}
async function saveCat(){
  try{
    if(eCat.value._id) await api('PUT','/categories/'+eCat.value._id,eCat.value);
    else await api('POST','/categories',eCat.value);
    mCat.value=false;eCat.value={};await loadSavedCats();
    // If product modal open, refresh
  }catch(e){alert(e.message);}
}
async function delCat(id){if(!confirm('Delete this category?'))return;try{await api('DELETE','/categories/'+id);await loadSavedCats();}catch(e){alert(e.message);}}

// ── Commitments summary (Proforma / Invoiced-Undelivered) for Inventory columns ──
const commitSummary=ref({});
async function loadCommitSummary(){try{commitSummary.value=await api('GET','/products/commitments-summary');}catch(e){}}
function proformaQty(p){return commitSummary.value[p._id]?.proforma||0;}
function undeliveredQty(p){return commitSummary.value[p._id]?.invoicedUndelivered||0;}
function onOrderQty(p){return commitSummary.value[p._id]?.onOrder||0;}
function availForSale(p){return (p.stock||0)-undeliveredQty(p);}

// ── Drill-down modal for Proforma / Invoiced-Undelivered totals ──
const mCommitDrill=ref(false);const commitDrillTitle=ref('');const commitDrillRows=ref([]);const commitDrillKind=ref('');
async function openCommitDrill(p, kind){
  commitDrillKind.value=kind;
  commitDrillTitle.value=({proforma:'Proforma commitments — ',onorder:'On order (purchases still to arrive) — '}[kind]||'Invoiced – Undelivered — ')+p.name;
  try{
    const data=await api('GET','/products/'+p._id+'/commitments');
    commitDrillRows.value=kind==='proforma'?data.proforma:kind==='onorder'?(data.onOrder||[]):data.invoiced;
    mCommitDrill.value=true;
  }catch(e){alert(e.message);}
}
function openCommitDrillDoc(row){
  mCommitDrill.value=false;
  if(row.purchaseId){api('GET','/purchases/'+row.purchaseId).then(po=>openPODetail(po)).catch(e=>alert(e.message));return;}
  api('GET','/invoices/'+row.invoiceId).then(doc=>openInvDetail(doc)).catch(e=>alert(e.message));
}

// Inventory "Stock: All / Tracked / Not tracked" filter (client-side)
const pTrackFilter=ref('');
const prodsShown=computed(()=>pTrackFilter.value?prods.value.filter(p=>(p.trackStock!==false)===(pTrackFilter.value==='yes')):prods.value);
const prodsByCategory=computed(()=>{
  const groups={};
  for(const p of prodsShown.value){
    const cat=p.category||'General';
    if(!groups[cat])groups[cat]={name:cat,items:[]};
    groups[cat].items.push(p);
  }
  return Object.values(groups).sort((a,b)=>a.name.localeCompare(b.name));
});

// ── NEW PRODUCT FROM A PURCHASE — same window as Products, opened on top of the purchase
const quickProdFor=ref('');
function openQuickProdDet(){openProd();quickProdFor.value='det';}
function openQuickProd(){openProd();quickProdFor.value='po';}

const mStockMovement=ref(false);
const stockMovementData=ref({product:null,movements:[]});
async function viewStockMovement(productId){
  try{
    stockMovementData.value=await api('GET','/products/'+productId+'/movements');
    mStockMovement.value=true;
  }catch(e){alert(e.message);}
}

const mPODetail=ref(false);const poDet=ref({});const newStage=ref({});
const poDetSrch=ref('');const poDetSrchRes=ref([]);const poDetNewLC=ref({});
const mInvDetail=ref(false);const invDet=ref({});
const mReturn=ref(false);const retInv=ref({});const retItems=ref([]);const retTotal=ref(0);const retReason=ref('');const retDate=ref(ymd(new Date()));const retRestock=ref(true);
const poFinFilt=ref('');
const psrch=ref('');const ifilt=ref('');const pofilt=ref('');const docTypeFilt=ref('invoice');
const exFrom=ref(ymd(new Date(d.getFullYear(),d.getMonth(),1)));const exTo=ref(today);
const suppHist=ref({});
const stmtAcc=ref(null);const stmtFr=ref('');const stmtTo=ref('');const stmtRows=ref([]);const stmtInfo=ref({});
const mProd=ref(false);const mStk=ref(false);const mCust=ref(false);const mSupp=ref(false);const mSuppH=ref(false);
const mCA=ref(false);const mXfer=ref(false);const mExp=ref(false);const mPay=ref(false);
const mTxRate=ref(false);const mInvType=ref(false);const mLoc=ref(false);const mUser=ref(false);
const mBAcc=ref(false);const mBTx=ref(false);const mStmt=ref(false);const mChq=ref(false);const mChqSts=ref(false);
const mInv=ref(false);const mPO=ref(false);
const eProd=ref({});const eStk=ref({});const eCust=ref({});const eSupp=ref({});
const eCA=ref({});const eXfer=ref({});const eExp=ref({});
const eTxRate=ref({});const eInvType=ref({});const eLoc=ref({});const eUser=ref({});
// One switch per sidebar item, in sidebar order (labels match the sidebar)
const PERM_GROUPS=[
  {label:'Main',keys:[['dashboard','Dashboard']]},
  {label:'Sales',keys:[['invoices','Invoices'],['proformas','Proformas'],['undelivered','Undelivered'],['customers','Customers']]},
  {label:'Purchasing',keys:[['purchases','Purchases'],['suppliers','Suppliers']]},
  {label:'Stock',keys:[['inventory','Inventory'],['categories','Categories']]},
  {label:'Accounts',keys:[['cashAccounts','Cash Accounts'],['expenses','Expenses'],['banking','Banking'],['cheques','Cheques'],['creditNotes','Credit Notes'],['ledger','Ledger'],['chartOfAccounts','Chart of Accounts'],['trialBalance','Trial Balance'],['taxAccounts','Tax Accounts'],['dailyReport','Daily Report'],['taxReport','Tax Report'],['monthlyTax','Monthly Tax']]},
  {label:'Setup',keys:[['invoiceSettings','Invoice Settings'],['locations','Locations'],['taxRates','Tax Rates'],['userManagement','Users'],['companySettings','Company']]},
  {label:'Edit, delete & undo (only for people you choose)',keys:[['editInvoices','Edit bills (items, prices, taxes)'],['deleteInvoices','Delete bills & credit notes'],['undoPayments','Undo payments & receipts (bills, customers, purchases, transfers, held money, bank matches, tax settlements)'],['canDeleteRecords','Delete entries (cash book, bank, ledger, expenses, cheques)'],['canEditPastEntries','Edit past entries (cash book, ledger)'],['editOpeningBalances','Edit opening balances (cash, bank, customers)'],['deleteMasterData','Delete customers, suppliers, products, categories & accounts']]}
];
const ROLE_DEFAULTS={
  admin:{dashboard:true,invoices:true,proformas:true,undelivered:true,customers:true,purchases:true,suppliers:true,inventory:true,categories:true,cashAccounts:true,expenses:true,banking:true,cheques:true,creditNotes:true,ledger:true,chartOfAccounts:true,trialBalance:true,dailyReport:true,taxReport:true,taxAccounts:true,monthlyTax:true,invoiceSettings:true,locations:true,taxRates:true,userManagement:true,companySettings:true,canDeleteRecords:true,canEditPastEntries:true,editOpeningBalances:true,editInvoices:true,deleteInvoices:true,undoPayments:true,deleteMasterData:true},
  manager:{dashboard:true,invoices:true,proformas:true,undelivered:true,customers:true,purchases:true,suppliers:true,inventory:true,categories:true,cashAccounts:true,expenses:true,banking:true,cheques:true,creditNotes:true,ledger:true,chartOfAccounts:true,trialBalance:true,dailyReport:true,taxReport:true,taxAccounts:true,monthlyTax:true,invoiceSettings:false,locations:false,taxRates:false,userManagement:false,companySettings:false,canDeleteRecords:false,canEditPastEntries:true,editOpeningBalances:false,editInvoices:false,deleteInvoices:false,undoPayments:false,deleteMasterData:false},
  cashier:{dashboard:true,invoices:true,proformas:true,undelivered:true,customers:true,purchases:false,suppliers:false,inventory:true,categories:true,cashAccounts:true,expenses:false,banking:false,cheques:false,creditNotes:true,ledger:false,chartOfAccounts:false,trialBalance:false,dailyReport:false,taxReport:false,taxAccounts:false,monthlyTax:false,invoiceSettings:false,locations:false,taxRates:false,userManagement:false,companySettings:false,canDeleteRecords:false,canEditPastEntries:false,editOpeningBalances:false,editInvoices:false,deleteInvoices:false,undoPayments:false,deleteMasterData:false},
  viewer:{dashboard:true,invoices:false,proformas:false,undelivered:false,customers:false,purchases:false,suppliers:false,inventory:true,categories:true,cashAccounts:false,expenses:false,banking:false,cheques:false,creditNotes:false,ledger:false,chartOfAccounts:false,trialBalance:false,dailyReport:false,taxReport:false,taxAccounts:false,monthlyTax:false,invoiceSettings:false,locations:false,taxRates:false,userManagement:false,companySettings:false,canDeleteRecords:false,canEditPastEntries:false,editOpeningBalances:false,editInvoices:false,deleteInvoices:false,undoPayments:false,deleteMasterData:false}
};
function applyRoleDefaults(){eUser.value.permissions={...(ROLE_DEFAULTS[eUser.value.role]||ROLE_DEFAULTS.cashier)};}
const eBAcc=ref({});const eBTx=ref({});const eChq=ref({});const chqStsData=ref({});
const payDoc=ref(null);const payAmt=ref(0);const payMode=ref('cash');const payCashAcc=ref('');const payBankAcc=ref('');const payChqNo=ref('');const payDate=ref(today);const payChqDate=ref('');const payChqBank=ref('');const payChqDrawer=ref('');
const iSrch=ref('');const iSrchRes=ref([]);const iSrchLoading=ref(false);const poSrch=ref('');const poSrchRes=ref([]);
const invNoPreview=ref('');
function fInv(){return{extraPays:[],delivery:'all',type:'invoice',customer:'',customerName:'Walk-in Customer',customerTin:'',customerAddress:'',customerPhone:'',placeOfSupply:'',dateOfDelivery:'',date:today,dueDate:'',taxInclusive:false,taxInvoice:false,invoiceType:'',invoiceTypeName:'',invTypeTaxConfig:[],toggledTaxes:{},items:[],subtotal:0,taxAmount:0,taxBreakdown:[],discount:0,total:0,paid:0,balance:0,paymentMode:'cash',cashAccount:'',bankAccount:'',chequeNo:'',notes:''};} 
const nInv=ref(fInv());
// Keep printInv synced with nInv whenever live preview is active
watch(nInv,(val)=>{if(showLivePreview.value)printInv.value=JSON.parse(JSON.stringify(val));},{deep:true});
function fPO(type){return{purchaseType:type||'local',supplier:'',supplierName:'',date:today,currency:'USD',exchangeRate:300,items:[],landingCosts:[],subtotalForeign:0,subtotal:0,taxAmount:0,landingCostTotal:0,total:0,paid:0,balance:0,paymentMode:'cash',updateStock:true,taxInclusive:false,notes:''};} 
const nPO=ref(fPO());
const tdate=computed(()=>new Date().toLocaleDateString('en-GB',{weekday:'long',year:'numeric',month:'long',day:'numeric'}));
const lowStock=computed(()=>prods.value.filter(p=>p.trackStock!==false&&p.stock<=p.minStock).length);
const pendChq=computed(()=>chqs.value.filter(c=>c.status==='pending'&&new Date(c.dueDate)<=new Date(Date.now()+7*86400000)).length);
const trialGrp=computed(()=>{const g={};for(const r of trial.value.rows||[]){if(!g[r.accountType])g[r.accountType]={type:r.accountType,rows:[]};g[r.accountType].rows.push(r);}return Object.values(g);});
// Every payment must say exactly which account the money moves through
function payAccountErr(mode,cashAcc,bankAcc,chequeNo,dir){
  const w=dir==='out'?'paid from':'received into';
  if((mode||'cash')==='cash'&&!cashAcc)return 'Select the cash account the money was '+w;
  if(mode==='bank'&&!bankAcc)return 'Select the bank account the money was '+w;
  if(mode==='cheque'&&!chequeNo)return 'Enter the cheque number';
  if(!['cash','bank','cheque'].includes(mode||'cash'))return 'Choose cash, bank or cheque';
  return '';
}
// Invoice subtotal before customer tax: tax-inclusive invoices store the tax-inclusive price in subtotal
const invNet=inv=>inv?(inv.taxInclusive?(inv.subtotal||0)-(inv.taxAmount||0):(inv.subtotal||0)):0;
const f=n=>Number(n||0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const fd=d=>d?new Date(d).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}):'—';
const fdL=d=>new Date(d).toLocaleDateString('en-GB',{weekday:'long',year:'numeric',month:'long',day:'numeric'});
const bp=(v,arr)=>{if(!arr?.length)return 0;const mx=Math.max(...arr.map(d=>d.total));return mx?(v/mx*100):0;};
const bs=s=>({pending:'bpend',partial:'bpart',paid:'bpaid',overdue:'bover',draft:'bdrft',received:'brcvd'}[s]||'bdrft');
const chqSC=s=>({pending:'bpend',deposited:'bpart',cleared:'bpaid',bounced:'bover',cancelled:'bdrft',endorsed:'bpart'}[s]||'bdrft');
const chqDue=c=>['pending','deposited'].includes(c.status)&&new Date(c.dueDate)<=new Date(Date.now()+3*86400000);
async function loadDash(){try{dash.value=await api('GET','/dashboard');}catch(e){}}
async function loadProds(){try{prods.value=await api('GET','/products?search='+encodeURIComponent(psrch.value||'')+'&category='+encodeURIComponent(pCatFilter.value||'')+'&brand='+encodeURIComponent(pBrandFilter.value||''));loadCommitSummary();}catch(e){}}
async function loadCats(){try{cats.value=await api('GET','/products/meta/categories');}catch(e){}}
async function loadBrands(){try{brandList.value=await api('GET','/products/meta/brands');}catch(e){}}
async function loadTxRates(){try{txRates.value=await api('GET','/tax');}catch(e){}}
async function loadAllTxRates(){try{allTxRates.value=await api('GET','/tax/all');}catch(e){}}
// Import taxes: the lines of a Customs assessment notice, named by you; optionally linked to a Tax Rate
const importTaxes=ref([]);const newImpTax=ref({code:'',name:'',taxCode:''});const impTaxErr=ref('');
async function loadImportTaxes(){try{importTaxes.value=await api('GET','/tax/import');}catch(e){importTaxes.value=[];}}
async function addImportTax(){const t=newImpTax.value;impTaxErr.value='';
  if(!String(t.code||'').trim()){impTaxErr.value='Enter the code as it is on the notice (e.g. CID)';return;}
  try{await api('POST','/tax/import',t);newImpTax.value={code:'',name:'',taxCode:''};loadImportTaxes();}catch(e){impTaxErr.value=e.message;}}
async function saveImportTax(t){impTaxErr.value='';try{await api('PUT','/tax/import/'+t._id,{code:t.code,name:t.name,taxCode:t.taxCode||''});loadImportTaxes();}catch(e){impTaxErr.value=e.message;loadImportTaxes();}}
async function delImportTax(t){if(!confirm('Remove '+t.code+' ('+t.name+') from the list? Purchases already saved keep it.'))return;
  try{await api('DELETE','/tax/import/'+t._id);loadImportTaxes();}catch(e){impTaxErr.value=e.message;}}
// Invoices list filters: invoice type ('' all, 'standard' none, or a type id), bill no / customer search,
// date range, delivery ('' all, 'delivered', 'undelivered')
const invF=ref({type:'',search:'',from:'',to:'',delivery:''});
let _invSrchTimer=null;
function invSearchInput(){clearTimeout(_invSrchTimer);_invSrchTimer=setTimeout(loadInvs,300);}
// Invoices / Proformas / Undelivered list: one page at a time (the newest first); totals cover every matching bill
const INV_PAGE=100;const invPage=ref(1);const invMore=ref(false);const invLoadingMore=ref(false);
const invTotals=ref({count:0,total:0,paid:0,balance:0,tax:0});
function invQuery(){
  const q=new URLSearchParams({status:ifilt.value||''});
  if(docTypeFilt.value==='undelivered')q.set('undelivered','true');else q.set('type',docTypeFilt.value);
  const F=invF.value;
  if(F.type)q.set('invoiceType',F.type);
  if(F.search.trim())q.set('search',F.search.trim());
  if(F.from)q.set('from',F.from);if(F.to)q.set('to',F.to);
  if(F.delivery&&docTypeFilt.value==='invoice')q.set('delivery',F.delivery);
  return q;
}
let _invSeq=0;
async function loadInvs(more){
  const seq=++_invSeq;   // a newer filter wins over a slower older answer
  try{
    const page=more===true?invPage.value+1:1;
    const q=invQuery();q.set('page',page);q.set('limit',INV_PAGE);
    if(more===true)invLoadingMore.value=true;
    let r=await api('GET','/invoices?'+q.toString());
    if(seq!==_invSeq)return;
    if(Array.isArray(r)){const t={count:r.length,total:0,paid:0,balance:0,tax:0};for(const i of r){t.total+=n(i.total);t.paid+=n(i.paid);t.balance+=n(i.balance);t.tax+=n(i.taxAmount);}r={rows:r,totals:t,more:false};}   // an older server: the whole list
    invs.value=page>1?[...invs.value,...r.rows.filter(x=>!invs.value.some(y=>y._id===x._id))]:r.rows;
    invPage.value=page;invMore.value=!!r.more;invTotals.value=r.totals;
  }catch(e){}
  invLoadingMore.value=false;
}
// Print / CSV take every matching bill, not just the pages on screen
async function allInvsForStatement(){return invMore.value?await api('GET','/invoices?'+invQuery().toString()):invs.value;}
function clearInvFilters(){invF.value={type:'',search:'',from:'',to:'',delivery:''};invPeriod.value='';ifilt.value='';loadInvs();}
// Bill date: quick periods (week starts Monday) or pick From / To
const invPeriod=ref('');
// Quick date periods, shared by the Invoices list and the Tax Report (weeks start Monday)
function periodRange(p){
  const d=new Date(),day=x=>ymd(x),add=(x,k)=>{const y=new Date(x);y.setDate(y.getDate()+k);return y;};
  const q0=Math.floor(d.getMonth()/3)*3;
  if(p==='today')return [day(d),day(d)];
  if(p==='yesterday')return [day(add(d,-1)),day(add(d,-1))];
  if(p==='week')return [day(add(d,-((d.getDay()+6)%7))),day(d)];
  if(p==='month')return [day(new Date(d.getFullYear(),d.getMonth(),1)),day(d)];
  if(p==='lastmonth')return [day(new Date(d.getFullYear(),d.getMonth()-1,1)),day(new Date(d.getFullYear(),d.getMonth(),0))];
  if(p==='quarter')return [day(new Date(d.getFullYear(),q0,1)),day(d)];
  if(p==='lastquarter')return [day(new Date(d.getFullYear(),q0-3,1)),day(new Date(d.getFullYear(),q0,0))];
  if(p==='year')return [day(new Date(d.getFullYear(),0,1)),day(d)];
  if(p==='lastyear')return [day(new Date(d.getFullYear()-1,0,1)),day(new Date(d.getFullYear()-1,11,31))];
  return ['',''];   // all dates
}
function setInvPeriod(){
  if(invPeriod.value==='custom')return;   // pick the dates
  [invF.value.from,invF.value.to]=periodRange(invPeriod.value);loadInvs();
}
// Tax Report: opens on this month; any period, or pick From / To
const txPeriod=ref('month');
function setTxPeriod(){if(txPeriod.value==='custom')return;[txFr.value,txTo.value]=periodRange(txPeriod.value);loadTaxRpt();}
const txRange=computed(()=>!txFr.value&&!txTo.value?'All dates':(txFr.value?fd(txFr.value):'the start')+' – '+(txTo.value?fd(txTo.value):'today'));
const invFiltered=computed(()=>{const F=invF.value;return !!(F.type||F.search.trim()||F.from||F.to||F.delivery||ifilt.value);});
const delivLabel=s=>({fully_delivered:'Delivered',partial:'Part delivered',not_delivered:'Not delivered'}[s]||'');
const delivClass=s=>({fully_delivered:'bpaid',partial:'bpart',not_delivered:'bover'}[s]||'bdrft');
function invFilterTitle(){
  const F=invF.value;const t=F.type==='standard'?'Standard':F.type?((invTypes.value.find(x=>x._id===F.type)||{}).name||'Type'):'All types';
  const range=F.from||F.to?(F.from?fd(F.from):'…')+' – '+(F.to?fd(F.to):'…'):'All dates';
  return {t,range};
}
// Statement of the bills listed: bill no, date, customer, total, paid, balance, delivery
async function printInvStatement(){
  const {t,range}=invFilterTitle();const T=invTotals.value;
  let list;try{list=await allInvsForStatement();}catch(e){alert(e.message);return;}
  const rows=(list||[]).map(i=>'<tr><td style="'+PR_TD+'">'+tbEsc(i.invoiceNo)+'</td><td style="'+PR_TD+'">'+tbEsc(fd(i.date))+'</td><td style="'+PR_TD+'">'+tbEsc(i.customerName||'')+'</td><td style="'+PR_TD+'">'+tbEsc(i.invoiceTypeName||'Standard')+'</td><td style="'+PR_TDR+'">'+f(i.total)+'</td><td style="'+PR_TDR+'">'+f(i.paid)+'</td><td style="'+PR_TDR+'">'+f(i.balance)+'</td><td style="'+PR_TD+'">'+tbEsc(delivLabel(i.overallDeliveryStatus))+'</td></tr>').join('');
  const foot='<tr style="font-weight:700;background:#eef3f2"><td style="'+PR_TD+'" colspan="4">Total — '+T.count+' bill'+(T.count===1?'':'s')+'</td><td style="'+PR_TDR+'">'+f(T.total)+'</td><td style="'+PR_TDR+'">'+f(T.paid)+'</td><td style="'+PR_TDR+'">'+f(T.balance)+'</td><td style="'+PR_TD+'"></td></tr>';
  openPrintWindow('Invoice Statement — '+t,printHeader('Invoice Statement — '+t,range+(invF.value.search?' · "'+invF.value.search+'"':''))+
    '<table style="width:100%;border-collapse:collapse;font-size:12px">'+prHeadRow(['Bill No','Date','Invoiced to','Type',['Total',1],['Paid',1],['Balance',1],'Delivery'])+'<tbody>'+rows+'</tbody><tfoot>'+foot+'</tfoot></table>');
}
async function downloadInvStatement(){
  const {t}=invFilterTitle();
  let list;try{list=await allInvsForStatement();}catch(e){alert(e.message);return;}
  downloadCsv('invoices-'+t.replace(/\W+/g,'-').toLowerCase()+'.csv',[['Bill No','Date','Invoiced to','Type','Total','Paid','Balance','Delivery'],
    ...(list||[]).map(i=>[i.invoiceNo,String(i.date||'').slice(0,10),i.customerName||'',i.invoiceTypeName||'Standard',csvNum(i.total),csvNum(i.paid),csvNum(i.balance),delivLabel(i.overallDeliveryStatus)])]);
}
// Daily Report: a bill under a sales line opens the bill
async function openRptInvoice(item){if(!item||!item.invoiceId)return;try{openInvDetail(await api('GET','/invoices/'+item.invoiceId));}catch(e){alert(e.message);}}
async function loadPOs(){try{let q='/purchases?purchaseType='+pofilt.value;if(poFinFilt.value==='open')q+='&isFinalized=false';if(poFinFilt.value==='finalized')q+='&isFinalized=true';pos.value=await api('GET',q);}catch(e){}}
async function loadCusts(){try{custs.value=await api('GET','/customers');}catch(e){}}
async function loadSupps(){try{supps.value=await api('GET','/suppliers');}catch(e){}}
async function loadCas(){try{cas.value=await api('GET','/cash-accounts');}catch(e){}}
// Undo a transfer between our own accounts: both balances go back
async function undoXfer(t){
  if(!confirm('Undo this transfer of '+f(t.amount)+'?\n'+(t.fromAccountName?t.fromAccountName+' → '+t.toAccountName+'\n':'')+(t.description||'')+'\n\nThe money goes back where it came from and the transfer is removed.'))return;
  try{await api('DELETE','/cash-accounts/transfers/'+t._id);loadXfers();loadCas();loadBaccs();if(cashLedgerAcc.value)loadCashLedger();}catch(e){alert(e.message);}}
async function loadXfers(){try{xfers.value=await api('GET','/cash-accounts/transfers');}catch(e){}}
async function loadExps(){try{let q='/expenses';const p=[];if(exFrom.value)p.push('from='+exFrom.value);if(exTo.value)p.push('to='+exTo.value);if(expAccFilter.value)p.push('ledgerAccount='+encodeURIComponent(expAccFilter.value));if(p.length)q+='?'+p.join('&');exps.value=await api('GET',q);}catch(e){}}
async function loadExpCats(){try{expCats.value=await api('GET','/expenses/categories');}catch(e){}}
async function loadInvTypes(){try{invTypes.value=await api('GET','/invoice-types');}catch(e){}}

// ── IRD Gazette Numbering settings (Invoice Settings page) ──
const irdSettings=ref({irdNumberingEnabled:false,irdBranchCode:'',preview:''});
const irdSettingsErr=ref('');const savingIrd=ref(false);let _irdPreviewTimer=null;
// Next numbers typed here (moving over from manual bills) are only sent when they were changed
const numStd=ref({next:'',orig:'',err:'',ok:''});const irdSerialOrig=ref('');
async function loadIrdSettings(){try{const r=await api('GET','/settings');irdSettings.value=r;
  numStd.value={next:r.standardNextNumber||1,orig:r.standardNextNumber||1,err:'',ok:''};irdSerialOrig.value=r.irdNextSerial||'';}catch(e){}}
async function saveStdNumbering(){
  const s=numStd.value;s.err='';s.ok='';
  const v=Number(s.next);if(!Number.isInteger(v)||v<1){s.err='Enter a whole number of 1 or more';return;}
  try{await api('PUT','/settings',{invoiceStartNumber:v});await loadIrdSettings();
    numStd.value.ok=numStd.value.next>v?'Saved. Invoices already go up to '+(numStd.value.next-1)+', so the next one is INV-'+String(numStd.value.next).padStart(4,'0')+'.':'Saved — the next invoice will be INV-'+String(v).padStart(4,'0')+'.';}
  catch(e){s.err=e.message;}}
function previewIrdNumber(){
  clearTimeout(_irdPreviewTimer);
  _irdPreviewTimer=setTimeout(async()=>{
    try{
      const r=await api('GET','/settings?branchCode='+encodeURIComponent(irdSettings.value.irdBranchCode||''));
      irdSettings.value.preview=r.preview;
    }catch(e){}
  },300);
}
async function saveIrdSettings(){
  savingIrd.value=true;irdSettingsErr.value='';
  try{
    const body={irdNumberingEnabled:irdSettings.value.irdNumberingEnabled,irdBranchCode:irdSettings.value.irdBranchCode,
      irdResetCycle:irdSettings.value.irdResetCycle||'never'};
    const ser=irdSettings.value.irdNextSerial;
    if(ser!==''&&ser!==undefined&&ser!==null&&String(ser)!==String(irdSerialOrig.value)){
      if(!Number.isInteger(Number(ser))||Number(ser)<1){irdSettingsErr.value='Next serial must be a whole number of 1 or more';savingIrd.value=false;return;}
      body.irdNextSerial=Number(ser);}
    const r=await api('PUT','/settings',body);
    irdSettings.value=r;
    await loadIrdSettings();loadInvTypes();   // the types' next numbers change when IRD numbering is turned on/off
  }catch(e){irdSettingsErr.value=e.message;}
  savingIrd.value=false;
}
async function loadLocs(){try{locs.value=await api('GET','/locations');}catch(e){}}
async function loadBaccs(){try{baccs.value=await api('GET','/banking/accounts');}catch(e){}}
async function loadBTxs(){try{const q=new URLSearchParams(Object.fromEntries(Object.entries(btf.value).filter(([,v])=>v)));btxs.value=await api('GET','/banking/transactions?'+q);}catch(e){}}
async function loadChqs(){try{const q=new URLSearchParams();if(chqf.value.dir)q.set('direction',chqf.value.dir);if(chqf.value.sts)q.set('status',chqf.value.sts);chqs.value=await api('GET','/cheques?'+q);}catch(e){}}
async function loadUsers(){try{users.value=await api('GET','/auth/users');}catch(e){}}
async function loadLed(){
  try{const q='from='+ledFr.value+'&to='+ledTo.value;
    if(ledV.value==='daily')ledDays.value=await api('GET','/ledger/daily?'+q);
    else if(ledV.value==='trial')trial.value=await api('GET','/ledger/trial-balance?'+q);
    else if(ledV.value==='account'){ledAccList.value=await api('GET','/ledger/accounts-list');if(ledAcc.value)await loadAccLed();}
  }catch(e){}
}
async function loadAccLed(){if(!ledAcc.value)return;try{const q='account='+encodeURIComponent(ledAcc.value)+'&from='+ledFr.value+'&to='+ledTo.value;accLedRows.value=await api('GET','/ledger/account?'+q);}catch(e){}}
async function loadTaxRpt(){try{taxRpt.value=await api('GET','/tax/report?from='+txFr.value+'&to='+txTo.value);}catch(e){}}
async function openTaxDetail(code){
  try{
    taxDetailData.value={code};mTaxDetail.value=true;
    const r=await api('GET','/tax/detail/'+code+'?from='+txFr.value+'&to='+txTo.value);
    taxDetailData.value=r;
  }catch(e){alert(e.message);}
}
async function loadTaxMonthly(){try{txMonthly.value=await api('GET','/tax/monthly?year='+txYear.value);}catch(e){}}
const expandedRptRows=ref(new Set());
function toggleRptRow(idx){
  const s=new Set(expandedRptRows.value);
  if(s.has(idx))s.delete(idx);else s.add(idx);
  expandedRptRows.value=s;
}
async function loadRpt(){if(!rptDate.value)return;expandedRptRows.value=new Set();try{rpt.value=await api('GET','/ledger/daily-cash-report?date='+rptDate.value);}catch(e){alert(e.message);}}
async function loadStmt(){try{const q='from='+stmtFr.value+'&to='+stmtTo.value;const r=await api('GET','/banking/accounts/'+stmtAcc.value._id+'/statement?'+q);stmtRows.value=r.rows||[];stmtInfo.value=r;}catch(e){alert(e.message);}}
watch(pg,async p=>{
  if(!canPage(p)){pg.value=firstPage();return;}   // switched off in Users: never show the page
  if(p==='dash')loadDash();
  if(p==='stk'){loadProds();loadCats();loadBrands();loadSavedCats();loadTxRates();loadLocs();}
  if(p==='cat'){loadSavedCats();}
  if(p==='inv'){docTypeFilt.value='invoice';loadInvs();loadCusts();loadTxRates();loadInvTypes();}
  if(p==='pro'){docTypeFilt.value='proforma';loadInvs();loadCusts();loadTxRates();}
  if(p==='undel'){docTypeFilt.value='undelivered';loadInvs();}
  if(p==='po'){loadPOs();loadSupps();loadTxRates();}
  if(p==='cust')loadCusts();
  if(p==='sup'){loadSupps();loadBrands();}
  if(p==='cash'){loadCas();loadXfers();loadBaccs();}
  if(p==='exp'){loadExps();loadHelds();loadExpCats();loadCas();loadBaccs();}
  if(p==='bank'){loadBaccs();loadBTxs();loadBrecs();}
  if(p==='chq'){loadChqs();loadBaccs();}
  if(p==='cn'){loadCns();loadCas();loadBaccs();}
  if(p==='led'){loadLed();api('GET','/ledger/accounts-list').then(r=>ledAccList.value=r).catch(()=>{});}
  if(p==='drpt')loadRpt();
  if(p==='taxr')loadTaxRpt();
  if(p==='taxm')loadTaxMonthly();
  if(p==='txrt'){loadAllTxRates();loadLedgerAccs();loadImportTaxes();loadTxRates();}
  if(p==='txacc')loadTxAccs();
  if(p==='invt'){loadInvTypes();loadIrdSettings();}
  if(p==='loc'){loadLocs();loadProds();}
  if(p==='usr')loadUsers();
  if(p==='recon'){loadBaccs();if(reconAccount.value)loadReconLines();}
  if(p==='cosettings'){mErr.value='';coSettingsOk.value='';loadCoSettings();loadLedgerAccs();}
});
watch(ledV,()=>loadLed());
function openProd(p){quickProdFor.value='';eProd.value=p?{...p,brand:p.brand||'',trackStock:p.trackStock!==false,_wasUntracked:p.trackStock===false,_origLoc:JSON.stringify(p.locationStock||[]),defaultTaxCodes:[...(p.defaultTaxCodes||[])],locationStock:JSON.parse(JSON.stringify(p.locationStock||[])),allowLoose:p.allowLoose||false,looseUnit:p.looseUnit||'',looseConversion:p.looseConversion||1,looseSellingPrice:p.looseSellingPrice||0}:{name:'',sku:'',category:'',brand:'',trackStock:true,unit:'pcs',costPrice:0,sellingPrice:0,priceInclTax:null,stock:0,looseStock:0,minStock:0,description:'',defaultTaxCodes:[],locationStock:[],allowLoose:false,looseUnit:'',looseConversion:1,looseSellingPrice:0};mErr.value='';mProd.value=true;}
function addProdLoc(){const unused=locs.value.filter(l=>!eProd.value.locationStock?.some(ls=>ls.location?.toString()===l._id.toString()));if(!unused.length){alert('All locations added');return;}const l=unused[0];if(!eProd.value.locationStock)eProd.value.locationStock=[];eProd.value.locationStock.push({location:l._id,locationName:l.name,stock:0});}
// Whole + loose stock as it will be saved (loose always below one whole unit) — mirrors Product.splitLoose
function looseSplit(stock,loose,conv){
  const r3=x=>Math.round(x*1000)/1000;let b=+stock||0,l=+loose||0;conv=+conv||0;
  if(!(conv>0))return{stock:r3(b),looseStock:r3(l)};
  const c=Math.floor((l+1e-9)/conv);b+=c;l=r3(l-c*conv);
  if(l<0){b-=1;l=r3(l+conv);}if(l>=conv){b+=1;l=r3(l-conv);}
  return{stock:r3(b)||0,looseStock:l||0};
}
// "3 bag + 5 kg" for the product form, only when the loose part spills into whole units
function prodStockPreview(e){
  if(!e.allowLoose||!(+e.looseConversion>0)||!(+e.looseStock))return '';
  const r=looseSplit(e.stock,e.looseStock,e.looseConversion);
  if(r.stock===(+e.stock||0))return '';
  return 'Saved as '+r.stock+' '+(e.unit||'')+' + '+r.looseStock+' '+(e.looseUnit||'');
}
// Untracked items (services, labour…) carry no stock settings; an edit leaves the old stock number alone.
// An edit never sends the stock it was opened with: sales since then would be undone. Stock is only sent
// when the owner typed it (switching tracking back on) or changed the per-location numbers.
function prodPayload(){
  const p={...eProd.value};const reTrack=p._wasUntracked;const locSame=JSON.stringify(p.locationStock||[])===p._origLoc;
  delete p._wasUntracked;delete p._origLoc;
  if(p.trackStock===false){Object.assign(p,{minStock:0,allowLoose:false});if(p._id){delete p.stock;delete p.looseStock;delete p.locationStock;}else{p.stock=0;p.looseStock=0;}}
  else if(!p.allowLoose&&!p._id)p.looseStock=0;
  else if(p._id){if(!reTrack){delete p.stock;delete p.looseStock;}if(locSame)delete p.locationStock;}
  return p;
}
// Margin on the product form, like with like: a price with tax against the cost with tax (the VAT claimed back
// included); a price without tax against the cost. Also the profit on one unit.
const prodMargin=computed(()=>{
  const p=eProd.value;if(!p)return null;const price=n(p.sellingPrice),cost=n(p.costPrice);
  const ci=p.costInclTax!=null&&p.costInclTax!==''?n(p.costInclTax):0;
  if(!(price>0))return null;
  const r=(p.defaultTaxCodes||[]).reduce((s,c)=>{const t=txRates.value.find(x=>x.code===c);return s+(t&&!t.businessTax?(+t.rate||0):0);},0);
  const m=(sell,base,basis,warn)=>({pct:(sell-base)/base*100,profit:sell-base,basis,warn:!!warn});
  if(p.priceInclTax===true){
    if(ci>0)return m(price,ci,'Price with tax vs cost incl. tax ('+f(ci)+')');
    if(cost>0&&r>0)return m(price/(1+r/100),cost,'Price without its '+r+'% tax ('+f(price/(1+r/100))+') vs cost — no cost incl. tax yet');
    if(cost>0)return m(price,cost,'No cost incl. tax and no tax on this item: compared with the cost without tax',true);
    return null;
  }
  if(!(cost>0))return null;
  if(p.priceInclTax===false)return m(price,cost,'Price and cost both without tax');
  return m(price,cost,'Is the price with tax or without? Choose under Selling Price',true);
});
async function saveProd(){if(!eProd.value.name){mErr.value='Name required';return;}
  if(n(eProd.value.sellingPrice)>0&&eProd.value.priceInclTax!==true&&eProd.value.priceInclTax!==false){mErr.value='Is the selling price with tax or without? Choose under Selling Price.';return;}saving.value=true;mErr.value='';try{
  if(eProd.value._id)await api('PUT','/products/'+eProd.value._id,prodPayload());
  else{const p=await api('POST','/products',prodPayload());
    // opened from a purchase: straight onto its items (Manage) or top of the search results (New Purchase)
    if(quickProdFor.value){prods.value=[...prods.value.filter(x=>x._id!==p._id),p].sort((a,b)=>a.name.localeCompare(b.name));
      if(quickProdFor.value==='det')poDetAddItem(p);else poSrchRes.value=[p,...poSrchRes.value];}}
  mProd.value=false;quickProdFor.value='';loadProds();loadBrands();}catch(e){mErr.value=e.message;}saving.value=false;}
async function delProd(id){if(!confirm('Delete this product?'))return;try{await api('DELETE','/products/'+id);loadProds();}catch(e){alert(e.message);}}
function openStk(p){const ls=(p.locationStock||[]).map(l=>({...l,orig:l.stock}));eStk.value={product:{...p},adj:0,locationStock:ls,newTotal:p.stock||0};mStk.value=true;}
async function saveLocStk(){
  saving.value=true;
  try{
    const data={locationStock:eStk.value.locationStock.map(ls=>({location:ls.location,locationName:ls.locationName,stock:ls.stock||0}))};
    data.stock=data.locationStock.reduce((s,l)=>s+(l.stock||0),0);
    await api('PUT','/products/'+eStk.value.product._id,data);
    mStk.value=false;loadProds();
  }catch(e){alert(e.message);}
  saving.value=false;
}
async function saveStkAdj(){
  if(!eStk.value.adj&&!eStk.value.looseAdj){mStk.value=false;return;}
  saving.value=true;
  try{
    const adj = n(eStk.value.adj)||0;
    const looseAdj = n(eStk.value.looseAdj)||0;
    // Adjust from the current numbers, not the ones loaded with the page (sales may have happened since)
    const prod = await api('GET','/products/'+eStk.value.product._id);
    
    // Build update payload
    const update = {};
    if(adj!==0) update.stock = (prod.stock||0) + adj;
    if(looseAdj!==0) update.looseStock = (prod.looseStock||0) + looseAdj;
    
    // Normalize: if looseStock >= looseConversion, convert to full bags
    if(prod.allowLoose && prod.looseConversion>0 && update.looseStock!==undefined){
      const newLoose = update.looseStock;
      if(newLoose >= prod.looseConversion){
        const extraBags = Math.floor(newLoose/prod.looseConversion);
        update.looseStock = newLoose % prod.looseConversion;
        update.stock = (update.stock!==undefined?update.stock:prod.stock||0) + extraBags;
      }
      if(update.looseStock < 0){
        // Negative loose - borrow from bags
        const bagsNeeded = Math.ceil(Math.abs(update.looseStock)/prod.looseConversion);
        update.stock = (update.stock!==undefined?update.stock:prod.stock||0) - bagsNeeded;
        update.looseStock = (bagsNeeded*prod.looseConversion) + update.looseStock;
      }
    }
    
    await api('PUT','/products/'+prod._id, update);
    mStk.value=false;
    loadProds();
  }catch(e){alert(e.message);}
  saving.value=false;
}
function onCustChange(){
  const c=custs.value.find(c=>c._id===nInv.value.customer);
  nInv.value.customerName=c?c.name:'Walk-in Customer';
  nInv.value.customerTin=c?.tin||'';
  nInv.value.customerAddress=c?.address||'';
  nInv.value.customerPhone=c?.phone||'';
  if(!c){nInv.value.customerAddress='';nInv.value.customerPhone='';}
}
let _srchTimer=null;
// Called from the type and date fields (it gets their change event, not the type): reads the form
async function previewInvNo(){
  if(nInv.value&&nInv.value.editId)return;   // a saved bill keeps its number
  if(!nInv.value||nInv.value.type==='proforma'){invNoPreview.value='';return;}
  const typeId=nInv.value.invoiceType;
  try{
    // The number the next invoice would get on the invoice's date — IRD, the type's own, or standard (taken for real on save)
    const r=await api('POST','/invoice-types/'+(typeId?typeId+'/':'')+'preview',{date:nInv.value.date});
    invNoPreview.value=r.preview||'';
  }catch(e){invNoPreview.value='';}
}
function addFirstProd(){
  if(iSrchRes.value.length>0){addProdToInv(iSrchRes.value[0]);iSrch.value='';iSrchRes.value=[];}
}
function srchProds(){
  clearTimeout(_srchTimer);
  if(!iSrch.value.trim()){iSrchRes.value=[];iSrchLoading.value=false;return;}
  iSrchLoading.value=true;
  _srchTimer=setTimeout(async()=>{
    if(!iSrch.value.trim()){iSrchRes.value=[];iSrchLoading.value=false;return;}
    try{
      iSrchRes.value=await api('GET','/products?search='+encodeURIComponent(iSrch.value.trim())+'&limit=12');
    }catch(e){console.error(e);}
    finally{iSrchLoading.value=false;}
  },150);
}

// ── Taxes on invoice lines ──
// Added for you only on a TAX INVOICE: the product's default taxes and the invoice type's "Always" taxes
// (marked auto, so switching back to Standard takes them off again). A Standard invoice starts with none.
// Taxes you choose yourself stay whichever it is: "+Tax" on a line, and the invoice type's on/off buttons.
function invTaxLine(code,extra){
  const tr=txRates.value.find(t=>t.code===code);if(!tr)return null;
  return{taxCode:tr.code,taxName:tr.name,rate:tr.rate,reducedBy:tr.reducedBy||[],businessTax:tr.businessTax||false,amount:0,...extra};
}
function applyInvTaxesToItem(item){
  const inv=nInv.value,cfg=inv.invTypeTaxConfig||[];
  const typeCodes=new Set(cfg.map(tc=>tc.taxCode));
  // what you added yourself (not auto, not an invoice-type tax)
  const lines=(item.taxLines||[]).filter(tl=>!tl.auto&&!typeCodes.has(tl.taxCode));
  const add=(code,extra,fallback)=>{if(lines.some(l=>l.taxCode===code))return;const l=invTaxLine(code,extra)||(fallback?{...fallback,...extra}:null);if(l)lines.push(l);};
  for(const tc of cfg){
    const fb={taxCode:tc.taxCode,taxName:tc.taxName,rate:tc.rate,reducedBy:[],businessTax:false,amount:0};
    if(tc.mode==='toggle'&&inv.toggledTaxes[tc.taxCode])add(tc.taxCode,{},fb);
    if(tc.mode==='always'&&inv.taxInvoice)add(tc.taxCode,{auto:true},fb);
  }
  if(inv.taxInvoice)for(const code of item.defaultTaxCodes||[])add(code,{auto:true});
  item.taxLines=lines;
}
function applyInvTaxes(){for(const item of nInv.value.items||[])applyInvTaxesToItem(item);calcInv();}
function toggleTaxInvoice(){nInv.value.taxInvoice=!nInv.value.taxInvoice;nInv.value.typeMadeTaxInvoice=false;applyInvTaxes();}
// Invoice type picked: its number preview, and its tax settings
function onInvTypeChange(){previewInvNo();applyInvTypeTaxConfig(nInv.value.invoiceType);}

function addProdToInv(p){
  const item={
    product:p._id,productName:p.name,sku:p.sku||'',qty:1,trackStock:p.trackStock!==false,
    unit:p.unit||'pcs',unitPrice:p.sellingPrice||0,
    defaultTaxCodes:[...(p.defaultTaxCodes||[])],
    taxLines:[],taxAmount:0,lineSubtotal:0,lineTotal:0,
    allowLoose:p.allowLoose||false,looseMode:false,
    looseUnit:p.looseUnit||'',baseUnit:p.unit||'pcs',
    looseConversion:p.looseConversion||1,
    looseSellingPrice:p.looseSellingPrice||0,
    basePricePerUnit:p.sellingPrice||0
  };
  applyInvTaxesToItem(item);
  nInv.value.items.push(item);
  iSrch.value='';iSrchRes.value=[];
  calcInv();
}
function addTaxToLine(item,code){if(!code||item.taxLines.some(tl=>tl.taxCode===code))return;const tr=txRates.value.find(t=>t.code===code);if(!tr)return;item.taxLines.push({taxCode:tr.code,taxName:tr.name,rate:tr.rate,reducedBy:tr.reducedBy||[],businessTax:tr.businessTax||false,amount:0});calcInv();}

function toggleLooseMode(item){
  item.looseMode=!item.looseMode;
  if(item.looseMode){
    // LOOSE mode: quantity means loose units (e.g. kg)
    // e.g. qty=1 means 1kg, qty=0.5 means 500g
    item.unit=item.looseUnit||'unit';
    item.unitPrice=item.looseSellingPrice||(item.looseConversion>0?(item.basePricePerUnit/item.looseConversion):item.basePricePerUnit);
  }else{
    // FULL mode: quantity means base units (e.g. bags)
    // e.g. qty=1 means 1 bag (25kg)
    item.unit=item.baseUnit||'pcs';
    item.unitPrice=item.basePricePerUnit||item.unitPrice;
  }
  calcInv();
}
function calcInv(){try{
  if(!nInv.value||!Array.isArray(nInv.value.items))return;
  // businessTax=true: calculated on net for IRD reporting, NOT added to invoice total
  // businessTax=false: normal customer tax, included in/added to total
  // INCLUSIVE: customer taxes are INSIDE the entered price (e.g. VAT in 300,000)
  //   net = price / (1 + sum_customer_rates/100)
  //   lineTotal = entered price (unchanged)
  // EXCLUSIVE: customer taxes added on top
  //   lineTotal = price + customerTaxes
  // In BOTH modes: businessTax amount is calculated on net for IRD, never touches total
  let sub=0,totCustTax=0,totBizTax=0;
  const bd={};
  for(const item of nInv.value.items){
    item.lineSubtotal=n(item.qty)*n(item.unitPrice||0);
    const custTaxes=item.taxLines.filter(tl=>!tl.businessTax);
    const bizTaxes =item.taxLines.filter(tl=> tl.businessTax);
    const normal   =custTaxes.filter(tl=>!(tl.reducedBy&&tl.reducedBy.length));
    const reduced  =custTaxes.filter(tl=>  tl.reducedBy&&tl.reducedBy.length);
    let cTax=0,bTax=0;

    if(nInv.value.taxInclusive){
      // Extract customer taxes from inside the price
      const embRate=custTaxes.reduce((s,tl)=>s+tl.rate,0);
      const net=embRate?item.lineSubtotal/(1+embRate/100):item.lineSubtotal;
      for(const tl of custTaxes){
        const a=net*(tl.rate/100);tl.amount=a;cTax+=a;
        bd[tl.taxCode]={taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,businessTax:false,amount:(bd[tl.taxCode]?.amount||0)+a};
      }
      // Business taxes on net (reducedBy removes embedded customer taxes → base = net)
      for(const tl of bizTaxes){
        const p1=custTaxes.reduce((s,t)=>s+t.amount,0);
        const sub2=(tl.reducedBy||[]).reduce((s,c)=>{const f=custTaxes.find(t=>t.taxCode===c);return s+(f?f.amount:0);},0);
        const base=Math.max(0,(net+p1)-sub2);
        const a=base*(tl.rate/100);tl.amount=a;bTax+=a;
        bd[tl.taxCode]={taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,businessTax:true,amount:(bd[tl.taxCode]?.amount||0)+a};
      }
      item.lineTotal=item.lineSubtotal; // price unchanged — customer pays what they entered
    }else{
      // Exclusive: customer taxes added on top
      for(const tl of normal){const a=n(item.lineSubtotal)*(n(tl.rate)/100);tl.amount=a;cTax+=a;bd[tl.taxCode]={taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,businessTax:false,amount:(bd[tl.taxCode]?.amount||0)+a};}
      for(const tl of reduced){
        const p1=normal.reduce((s,t)=>s+t.amount,0);
        const sub2=(tl.reducedBy||[]).reduce((s,c)=>{const f=normal.find(t=>t.taxCode===c);return s+(f?f.amount:0);},0);
        const base=Math.max(0,(item.lineSubtotal+p1)-sub2);
        const a=base*(tl.rate/100);tl.amount=a;cTax+=a;
        bd[tl.taxCode]={taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,businessTax:false,amount:(bd[tl.taxCode]?.amount||0)+a};
      }
      // Business taxes calculated on net, NOT added to lineTotal
      const allCustTaxAmt=custTaxes.reduce((s,t)=>s+t.amount,0);
      for(const tl of bizTaxes){
        const sub2=(tl.reducedBy||[]).reduce((s,c)=>{const f=custTaxes.find(t=>t.taxCode===c);return s+(f?f.amount:0);},0);
        const base=Math.max(0,(item.lineSubtotal+allCustTaxAmt)-sub2);
        const a=base*(tl.rate/100);tl.amount=a;bTax+=a;
        bd[tl.taxCode]={taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,businessTax:true,amount:(bd[tl.taxCode]?.amount||0)+a};
      }
      item.lineTotal=item.lineSubtotal+cTax;
    }
    item.taxAmount=cTax+bTax;item.customerTaxAmount=cTax;item.businessTaxAmount=bTax;
    sub+=item.lineSubtotal;totCustTax+=cTax;totBizTax+=bTax;
  }
  nInv.value.subtotal=n(sub);
  nInv.value.taxAmount=n(totCustTax);
  nInv.value.businessTaxAmount=n(totBizTax);
  nInv.value.taxBreakdown=Object.values(bd);
  nInv.value.total=nInv.value.taxInclusive
    ?nInv.value.items.reduce((s,i)=>s+(i.lineTotal||0),0)-(nInv.value.discount||0)
    :(sub+totCustTax)-(nInv.value.discount||0);
  nInv.value.balance=nInv.value.total-(nInv.value.paid||0);
}catch(e){console.error('calcInv error:',e);}}
// Edit a saved bill in the same window (PUT /invoices/:id): items, prices, taxes, discount, notes, buyer details.
// Customer, date, number and type stay; payments stay as they are (recorded / undone from the bill).
const canEditInv=i=>!!i&&((i.type==='invoice'&&perm('editInvoices')&&!(n(i.credited)>0))||(i.type==='proforma'&&!i.converted&&perm('proformas')));
async function openEditInv(inv){
  mErr.value='';
  let x;try{x=await api('GET','/invoices/'+inv._id);}catch(e){alert(e.message);return;}
  await Promise.all([loadTxRates(),loadInvTypes()]);
  const d=v=>v?ymd(new Date(v)):'';
  const items=(x.items||[]).map(it=>({_id:it._id,product:it.product&&it.product._id?it.product._id:it.product||null,productName:it.productName,sku:it.sku||'',qty:it.qty,unit:it.unit||'pcs',unitPrice:it.unitPrice,
    looseMode:!!it.looseMode,location:it.location||undefined,locationName:it.locationName||'',trackStock:it.trackStock!==false,deliveredQty:it.deliveredQty||0,
    taxLines:(it.taxLines||[]).map(tl=>({taxCode:tl.taxCode,taxName:tl.taxName,rate:tl.rate,reducedBy:tl.reducedBy||[],businessTax:!!tl.businessTax,amount:tl.amount||0})),
    taxAmount:it.taxAmount||0,lineSubtotal:it.lineSubtotal||0,lineTotal:it.lineTotal||0}));
  // each product's default taxes, as on a new bill: the TAX INVOICE / Standard button adds / takes them off
  const pids=[...new Set(items.map(it=>it.product).filter(Boolean).map(String))];
  const prodOf={};await Promise.all(pids.map(async id=>{try{prodOf[id]=await api('GET','/products/'+id);}catch(e){}}));
  for(const it of items){const p=it.product&&prodOf[String(it.product)];if(!p)continue;
    it.defaultTaxCodes=[...(p.defaultTaxCodes||[])];
    if(x.taxInvoice)for(const tl of it.taxLines)if(it.defaultTaxCodes.includes(tl.taxCode))tl.auto=true;}
  const t=invTypes.value.find(t=>t._id===(x.invoiceType&&x.invoiceType._id||x.invoiceType));
  const cfg=t&&t.taxConfig?t.taxConfig:[];const toggled={};
  for(const tc of cfg)if(tc.mode==='toggle')toggled[tc.taxCode]=items.some(it=>it.taxLines.some(tl=>tl.taxCode===tc.taxCode));
  nInv.value={...fInv(),editId:x._id,editNo:x.invoiceNo,type:x.type,customer:x.customer&&x.customer._id?x.customer._id:(x.customer||''),customerName:x.customerName,
    customerTin:x.customerTin||'',customerAddress:x.customerAddress||'',customerPhone:x.customerPhone||'',placeOfSupply:x.placeOfSupply||'',
    dateOfDelivery:d(x.dateOfDelivery),date:d(x.date),editDate:d(x.date),dueDate:d(x.dueDate),taxInclusive:!!x.taxInclusive,taxInvoice:!!x.taxInvoice,
    invoiceType:t?t._id:'',invoiceTypeName:x.invoiceTypeName||'',invTypeTaxConfig:cfg,toggledTaxes:toggled,items,discount:x.discount||0,
    paid:x.paid||0,editPaid:x.paid||0,paymentMode:'',notes:x.notes||'',editTotal:x.total||0};
  invNoPreview.value=x.invoiceNo;iSrch.value='';iSrchRes.value=[];
  // opened from the bill's window: it closes, and opens again (changed) after saving
  nInv.value.editFromDetail=mInvDetail.value;mInvDetail.value=false;
  calcInv();loadCusts();mInv.value=true;
}
// Editing a bill's date: the due date keeps the same number of days after it
function onInvDateChange(){
  const I=nInv.value;if(!I.editId){previewInvNo();return;}
  const prev=I._prevDate||I.editDate;
  if(I.date&&prev&&I.dueDate){const shift=Math.round((new Date(I.date)-new Date(prev))/864e5);
    if(shift){const dd=new Date(I.dueDate);dd.setUTCDate(dd.getUTCDate()+shift);I.dueDate=dd.toISOString().slice(0,10);}}
  I._prevDate=I.date;
}
// Cost breakdown of a purchase line: 'new' (the New Purchase form) or 'det' (the purchase window, as on screen)
const mCostBd=ref(false);const costBd=ref({});const CB_METHOD={value:'by value',qty:'by quantity',equal:'equally'};
const cbL=computed(()=>(costBd.value.lines||[])[costBd.value.sel||0]||{taxes:[],extras:[]});
async function openCostBd(src,idx){
  const po=src==='new'?nPO.value:poDet.value;
  costBd.value={sel:idx,lines:null,err:'',purchaseNo:src==='det'?po.purchaseNo:''};mCostBd.value=true;
  try{const r=await api('POST','/purchases/cost-preview',{...po,id:src==='det'?po._id:undefined});costBd.value={...costBd.value,lines:r.lines};}
  catch(e){costBd.value={...costBd.value,err:e.message};}
}
async function saveEditInv(){
  const I=nInv.value;
  if(!I.date){mErr.value='Enter the date';return;}
  for(const [k,it] of I.items.entries()){if(!String(it.productName||'').trim()){mErr.value='Line '+(k+1)+': enter the item name';return;}if(!(n(it.qty)>0)){mErr.value=(it.productName||'Line '+(k+1))+': the quantity must be more than 0';return;}}
  if(I.type==='invoice'&&n(I.total)<n(I.editPaid)-0.004){mErr.value=f(I.editPaid)+' is already paid on this bill, more than the new total '+f(I.total)+'. Undo a payment first (open the bill → Payments), then edit.';return;}
  const keep=['_id','product','productName','sku','qty','unit','unitPrice','looseMode','location','locationName','taxLines'];
  const body={items:I.items.map(it=>Object.fromEntries(keep.filter(k=>it[k]!==undefined).map(k=>[k,k==='taxLines'?it.taxLines.map(({taxCode,taxName,rate,reducedBy})=>({taxCode,taxName,rate,reducedBy})):k==='qty'||k==='unitPrice'?n(it[k]):it[k]]))),
    discount:n(I.discount),taxInclusive:!!I.taxInclusive,taxInvoice:!!I.taxInvoice,notes:I.notes||'',date:I.date,dueDate:I.dueDate||'',dateOfDelivery:I.dateOfDelivery||'',
    customerTin:I.customerTin||'',customerAddress:I.customerAddress||'',customerPhone:I.customerPhone||'',placeOfSupply:I.placeOfSupply||''};
  if(!I.customer)body.customerName=String(I.customerName||'').trim()||'Walk-in Customer';
  saving.value=true;mErr.value='';
  try{const r=await api('PUT','/invoices/'+I.editId,body);mInv.value=false;loadInvs();if(I.customer)loadCusts();
    if(I.editFromDetail){openInvDetail(r);}}
  catch(e){mErr.value=e.message;}
  saving.value=false;
}
function openNewInv(docType){nInv.value=fInv();if(docType)nInv.value.type=docType;invNoPreview.value='';previewInvNo();iSrch.value='';iSrchRes.value=[];mErr.value='';loadCusts();loadTxRates();loadInvTypes();loadCas();loadBaccs();mInv.value=true;}
// Paid in several parts (more cheques / transfers / cash): "Payment Received" is the total; the first part
// (Payment Mode above) is what is left after the extra parts
const newPayPart=mode=>({paymentMode:mode||'cheque',cashAccount:'',bankAccount:'',chequeNo:'',chequeDate:'',chequeBank:'',chequeDrawer:'',amount:''});
const invFirstPart=computed(()=>Math.round((n(nInv.value.paid)-(nInv.value.extraPays||[]).reduce((s,x)=>s+n(x.amount),0))*100)/100);
// Goods on the bill: all handed over now, all later (Undelivered), or part now (per line)
// (Part now: a line left empty is handed over in full)
function setInvDelivery(mode){nInv.value.delivery=mode;}
// ── Pay a supplier (Suppliers → Pay): their unpaid POs, oldest first; one cheque can pay several ──
const mSupPay=ref(false),sp=ref({s:{},pos:[]});
const spTotal=computed(()=>Math.round((sp.value.pos||[]).reduce((t,p)=>t+n(p.pay),0)*100)/100);
function openSupPay(s){sp.value={s,date:today,amount:'',paymentMode:'cheque',cashAccount:'',bankAccount:'',chequeNo:'',chequeDate:'',pos:[],loading:true};mErr.value='';loadCas();loadBaccs();mSupPay.value=true;
  api('GET','/suppliers/'+s._id+'/open-purchases').then(l=>{sp.value.pos=(l||[]).map(p=>({...p,pay:'',billNo:p.supplierBillNo||''}));}).catch(e=>{mErr.value=e.message;}).finally(()=>{sp.value.loading=false;});}
// typed amount → oldest POs first
function spFill(){let left=n(sp.value.amount);for(const p of sp.value.pos){const t=Math.min(Math.max(left,0),p.balance);p.pay=t>0?Math.round(t*100)/100:'';left-=t;}}
async function saveSupPay(){const x=sp.value;
  if(x.paymentMode==='cash'&&!x.cashAccount){mErr.value='Select the cash account';return;}
  if(x.paymentMode!=='cash'&&!x.bankAccount){mErr.value=x.paymentMode==='cheque'?'Choose the bank account the cheque is drawn on':'Select the bank account';return;}
  if(x.paymentMode==='cheque'&&!String(x.chequeNo||'').trim()){mErr.value='Enter the cheque number';return;}
  for(const p of x.pos)if(n(p.pay)>p.balance+0.004){mErr.value=p.purchaseNo+' owes only '+f(p.balance);return;}
  for(const p of x.pos)if(n(p.pay)>0&&!String(p.billNo||'').trim()){mErr.value='Enter the supplier\'s bill number for '+p.purchaseNo;return;}
  if(n(x.amount)>spTotal.value+0.004){mErr.value='The amount is more than the POs owe ('+f(spTotal.value)+'). Supplier advances are not handled here.';return;}
  saving.value=true;mErr.value='';
  try{await api('POST','/suppliers/'+x.s._id+'/payments',{date:x.date,paymentMode:x.paymentMode,cashAccount:x.cashAccount||undefined,bankAccount:x.bankAccount||undefined,
      chequeNo:x.chequeNo,chequeDate:x.chequeDate||undefined,allocations:x.pos.filter(p=>n(p.pay)>0).map(p=>({purchase:p._id,amount:n(p.pay),billNo:String(p.billNo||'').trim()}))});
    mSupPay.value=false;loadSupps();loadCas();loadBaccs();}catch(e){mErr.value=e.message;}
  saving.value=false;}
// ── Money in a bank to link to bills later (Banking → "+ Money to link", "To link") ──
const brecs=ref([]),brecAll=ref(false),mBrec=ref(false),brecF=ref({}),mBrecLink=ref(false),brl=ref({r:{},bills:[],res:[],q:''});
const brecOpen=computed(()=>brecs.value.filter(r=>n(r.left)>0.004));
async function loadBrecs(){try{brecs.value=await api('GET','/bank-receipts');}catch(e){brecs.value=[];}}
function openBrec(a){brecF.value={bankAccount:a._id,bankName:a.name,date:today,amount:'',from:'',reference:'',note:''};mErr.value='';mBrec.value=true;}
async function saveBrec(){const x=brecF.value;
  if(!(n(x.amount)>0)){mErr.value='Enter the amount received';return;}
  if(!String(x.from||'').trim()){mErr.value='Enter who paid it';return;}
  saving.value=true;mErr.value='';
  try{await api('POST','/bank-receipts',x);mBrec.value=false;loadBaccs();loadBrecs();btab.value='link';}catch(e){mErr.value=e.message;}
  saving.value=false;}
function openBrecLink(r){brl.value={r,mode:'bills',date:today,q:'',res:[],all:[],loading:true,bills:[],exAmount:'',exPurpose:'',exName:'',cust:'',custAmount:''};mErr.value='';loadCusts();mBrecLink.value=true;
  // every bill with something still to pay, oldest first
  api('GET','/invoices?type=invoice&status=pending,partial,overdue').then(list=>{brl.value.all=(list||[]).filter(i=>i.type==='invoice'&&n(i.balance)>0.004).sort((a,b)=>new Date(a.date)-new Date(b.date));}).catch(()=>{}).finally(()=>{brl.value.loading=false;});}
const brlBillChoices=computed(()=>(brl.value.all||[]).filter(i=>!(brl.value.bills||[]).some(b=>b.invoice===i._id)));
// ── Suggestions for linking bank money: by name first (Paid by vs the bill's / customer's name), then amount ──
const NAME_NOISE=new Set(['walk','in','walkin','customer','mr','mrs','ms','miss','dr','ltd','pvt','private','limited','co','company','the','and','plc','lanka','sri']);
const nameToks=s=>String(s||'').toLowerCase().replace(/[^a-z0-9\u0d80-\u0dff ]+/g,' ').split(/\s+/).filter(w=>w.length>1&&!NAME_NOISE.has(w));
const bigrams=s=>{const x=s.replace(/\s+/g,'');const out=[];for(let i=0;i<x.length-1;i++)out.push(x.slice(i,i+2));return out;};
// 0…1: same words in any order, one name inside the other, or close spelling (typos)
function nameScore(a,b){
  const A=nameToks(a),B=nameToks(b);if(!A.length||!B.length)return 0;
  const sa=A.join(' '),sb=B.join(' ');if(sa===sb)return 1;
  const common=A.filter(w=>B.some(v=>v===w||(w.length>3&&v.length>3&&(v.startsWith(w)||w.startsWith(v))))).length;
  const overlap=common/Math.min(A.length,B.length);
  const ga=bigrams(sa),gb=bigrams(sb);let hit=0;const pool=[...gb];for(const g of ga){const k=pool.indexOf(g);if(k>=0){hit++;pool.splice(k,1);}}
  const dice=ga.length+gb.length?2*hit/(ga.length+gb.length):0;
  return Math.max(overlap*0.95,(sa.includes(sb)||sb.includes(sa))?0.9:0,dice);
}
// bills (oldest first) whose balances add up to the amount exactly: one, or a few (small search)
function billsAddingTo(list,amt,maxN){
  const L=Math.round(amt*100),xs=list.map(b=>({b,c:Math.round(n(b.balance)*100)})).filter(x=>x.c>0&&x.c<=L).slice(0,18);
  let best=null,steps=0;
  const go=(i,sum,pick)=>{if(best||++steps>40000)return;if(sum===L){best=pick.slice();return;}if(i>=xs.length||pick.length>=maxN)return;
    if(sum+xs[i].c<=L){pick.push(xs[i].b);go(i+1,sum+xs[i].c,pick);pick.pop();}go(i+1,sum,pick);};
  go(0,0,[]);return best;
}
const brlSuggest=computed(()=>{
  const x=brl.value,r=x.r||{},L=Math.round(n(r.left)*100)/100;if(!(L>0)||!(x.all||[]).length&&!custs.value.length)return [];
  const out=[],seen=new Set(),key=bs=>bs.map(b=>b._id).sort().join(',');
  const push=(s)=>{const k=s.customer?'c:'+s.customer._id:key(s.bills);if(seen.has(k))return;seen.add(k);out.push(s);};
  const scored=(x.all||[]).map(b=>({b,s:nameScore(r.from,b.customerName)})).filter(z=>z.s>=0.6).sort((p,q)=>q.s-p.s||new Date(p.b.date)-new Date(q.b.date));
  const named=scored.map(z=>z.b);
  if(named.length){
    // 1) name and amount: bills of that name adding up exactly
    const exact=billsAddingTo(named.slice().sort((p,q)=>new Date(p.date)-new Date(q.date)),L,6);
    if(exact)push({why:'Name and amount match',bills:exact,total:L});
    // 2) name only: that name's bills, oldest first
    const nm=named[0].customerName,same=named.filter(b=>nameScore(b.customerName,nm)>=0.8).sort((p,q)=>new Date(p.date)-new Date(q.date));
    push({why:'Name matches — '+same.length+' unpaid bill'+(same.length===1?'':'s')+' of '+nm,bills:same,total:Math.round(same.reduce((t,b)=>t+n(b.balance),0)*100)/100});
  }
  // 3) a customer account with that name (opening balance / advance)
  const cm=custs.value.map(c=>({c,s:nameScore(r.from,c.name)})).filter(z=>z.s>=0.6).sort((p,q)=>q.s-p.s)[0];
  if(cm)push({why:'Customer account '+cm.c.name+' — pays their opening balance first, the rest as advance',customer:cm.c,total:L});
  // 4) amount only: one bill of exactly that amount, or a few bills of one customer that add up to it
  if(out.length<4){
    for(const b of (x.all||[]).filter(b=>Math.abs(n(b.balance)-L)<0.005).slice(0,3))push({why:'Amount matches one bill',bills:[b],total:L});
    const byName=new Map();for(const b of (x.all||[])){const k=nameToks(b.customerName).join(' ')||b._id;if(!byName.has(k))byName.set(k,[]);byName.get(k).push(b);}
    for(const [,bs] of byName){if(out.length>=5)break;if(bs.length<2)continue;const ex=billsAddingTo(bs.slice().sort((p,q)=>new Date(p.date)-new Date(q.date)),L,4);if(ex&&ex.length>1)push({why:'Amount matches '+ex.length+' bills of '+ex[0].customerName,bills:ex,total:L});}
  }
  return out.slice(0,5);
});
function useBrlSuggest(sg){
  const x=brl.value;
  if(sg.customer){x.mode='customer';x.cust=sg.customer._id;x.custAmount=Math.round(n(x.r.left)*100)/100;return;}
  x.mode='bills';x.bills=[];let left=n(x.r.left);
  for(const b of sg.bills){const a=Math.round(Math.min(n(b.balance),Math.max(left,0))*100)/100;if(!(a>0))break;
    x.bills.push({invoice:b._id,invoiceNo:b.invoiceNo,customerName:b.customerName,balance:n(b.balance),amount:a});left-=a;}
}
function addBrlInvById(id){const i=(brl.value.all||[]).find(x=>x._id===id);if(i)addBrlInv(i);}
const brlTotal=computed(()=>Math.round(((brl.value.bills||[]).reduce((t,b)=>t+n(b.amount),0)+n(brl.value.exAmount)+(brl.value.cust?n(brl.value.custAmount):0))*100)/100);
const brlCust=computed(()=>custs.value.find(c=>c._id===brl.value.cust)||null);
let _brlT=null;
function srchBrlInvs(){clearTimeout(_brlT);const q=brl.value.q.trim();if(!q){brl.value.res=[];return;}
  _brlT=setTimeout(async()=>{try{const list=await api('GET','/invoices?type=invoice&search='+encodeURIComponent(q));
    brl.value.res=(list||[]).filter(i=>i.type==='invoice'&&n(i.balance)>0.004&&!brl.value.bills.some(b=>b.invoice===i._id)).slice(0,15);}catch(e){}},200);}
function addBrlInv(i){const left=Math.max(0,n(brl.value.r.left)-brlTotal.value);
  brl.value.bills.push({invoice:i._id,invoiceNo:i.invoiceNo,customerName:i.customerName,balance:n(i.balance),amount:Math.round(Math.min(n(i.balance),left)*100)/100});
  brl.value.res=brl.value.res.filter(x=>x._id!==i._id);}
async function saveBrecLink(){const x=brl.value;
  if(brlTotal.value>n(x.r.left)+0.004){mErr.value='Only '+f(x.r.left)+' is left to link';return;}
  for(const b of x.bills)if(n(b.amount)>b.balance+0.004){mErr.value=b.invoiceNo+' owes only '+f(b.balance);return;}
  if(n(x.exAmount)>0&&!String(x.exPurpose||'').trim()){mErr.value='Enter what the customer expense is for';return;}
  const body={date:x.date,bills:x.bills.filter(b=>n(b.amount)>0).map(b=>({invoice:b.invoice,amount:n(b.amount)}))};
  if(n(x.exAmount)>0)body.expense={amount:n(x.exAmount),purpose:x.exPurpose,customerName:x.exName};
  if(x.cust&&n(x.custAmount)>0)body.customer={customer:x.cust,amount:n(x.custAmount)};
  saving.value=true;mErr.value='';
  try{await api('POST','/bank-receipts/'+x.r._id+'/links',body);mBrecLink.value=false;loadBrecs();if(body.customer)loadCusts();}catch(e){mErr.value=e.message;}
  saving.value=false;}
async function delBrecLink(r,l){if(!confirm('Undo this link of '+f(l.amount)+'? '+(l.kind==='invoice'?l.invoiceNo+' will owe it again.':l.kind==='customer'?'It comes off '+l.customerName+'\'s opening balance / advance.':'The customer expense money goes.')))return;
  try{await api('DELETE','/bank-receipts/'+r._id+'/links/'+l._id);loadBrecs();}catch(e){alert(e.message);}}
async function delBrec(r){if(!confirm('Delete '+r.receiptNo+' ('+f(r.amount)+' from '+r.from+')? It comes off '+r.bankName+'.'))return;
  try{await api('DELETE','/bank-receipts/'+r._id);loadBrecs();loadBaccs();}catch(e){alert(e.message);}}
// ── Customer money held for expenses (Expenses page): the extra paid on a bill, paid out later ──
const helds=ref([]),heldAll=ref(false),mHeldPay=ref(false),heldPay=ref({h:{}});
async function loadHelds(){try{helds.value=await api('GET','/held-money');}catch(e){helds.value=[];}}
function openHeldPay(h){heldPay.value={h,date:today,amount:n(h.remaining),paymentMode:'cash',cashAccount:(cas.value[0]||{})._id||'',bankAccount:'',chequeNo:'',chequeDate:'',paidTo:'',note:''};mErr.value='';mHeldPay.value=true;}
async function saveHeldPay(){
  const x=heldPay.value;
  if(!(n(x.amount)>0)){mErr.value='Enter the amount';return;}
  if(n(x.amount)>n(x.h.remaining)+0.004){mErr.value='Only '+f(x.h.remaining)+' is still held';return;}
  const pe=payAccountErr(x.paymentMode,x.cashAccount,x.bankAccount,x.chequeNo,'out');if(pe){mErr.value=pe;return;}
  const {h,...body}=x;saving.value=true;mErr.value='';
  try{await api('POST','/held-money/'+h._id+'/payouts',body);mHeldPay.value=false;loadHelds();loadCas();loadBaccs();}catch(e){mErr.value=e.message;}
  saving.value=false;
}
async function delHeldPay(h,p){if(!confirm('Undo this pay-out of '+f(p.amount)+'? The money is held again.'))return;
  try{await api('DELETE','/held-money/'+h._id+'/payouts/'+p._id);loadHelds();loadCas();loadBaccs();}catch(e){alert(e.message);}}
// Paid more than the bill on a new invoice: the extra is kept as the customer's advance or held for another
// expense of theirs (utils/heldMoney.js). It comes out of the cash / transfer parts, never a cheque.
const mOverpay=ref(false),overpay=ref({use:'held',purpose:'',amount:0}),overpayErr=ref('');
const invOverpaid=computed(()=>Math.max(0,Math.round((n(nInv.value.paid)-n(nInv.value.total))*100)/100));
// One "Paid more than the bill" popup for every place that takes a payment on a bill (New Invoice, Pay on an
// existing bill): the caller gives the figures and what to do once the choice is made (then)
function askOverpay(ctx){overpay.value={use:ctx.customer?'advance':'held',purpose:'',...ctx};overpayErr.value='';mOverpay.value=true;}
function confirmOverpay(){
  const o=overpay.value;overpayErr.value='';
  if(o.use==='advance'&&!o.customer){overpayErr.value='Only for a customer with an account';return;}
  if(o.use==='held'&&!String(o.purpose||'').trim()){overpayErr.value='Enter what it is for (transport, labour…)';return;}
  mOverpay.value=false;o.then({use:o.use,purpose:String(o.purpose||'').trim()});
}
async function saveInv(ov){if(!nInv.value.items.length){mErr.value='Add at least one item';return;}
  if(nInv.value.editId)return saveEditInv();
  if(ov&&ov.type)ov=null;   // called from a click (the event), not from the popup
  const extras=nInv.value.type==='invoice'?(nInv.value.extraPays||[]):[];
  if(extras.length){
    if(!(invFirstPart.value>0)){mErr.value='Enter the amount of payment 1';return;}
    for(const [i,x] of extras.entries()){if(!(n(x.amount)>0)){mErr.value='Enter the amount of payment '+(i+2);return;}const pe=payAccountErr(x.paymentMode,x.cashAccount,x.bankAccount,x.chequeNo,'in');if(pe){mErr.value='Payment '+(i+2)+': '+pe;return;}}
  }
  if(nInv.value.type!=='proforma'&&+nInv.value.paid>0){const pe=payAccountErr(nInv.value.paymentMode,nInv.value.cashAccount,nInv.value.bankAccount,nInv.value.chequeNo,'in');if(pe){mErr.value=(extras.length?'Payment 1: ':'')+pe;return;}}
  if(nInv.value.type==='invoice'&&invOverpaid.value>0&&!ov){
    // the extra must come out of cash / transfer parts (a cheque can't be split)
    const all=[{paymentMode:nInv.value.paymentMode,amount:extras.length?invFirstPart.value:n(nInv.value.paid)},...extras];
    const splittable=all.filter(x=>x.paymentMode==='cash'||x.paymentMode==='bank').reduce((t,x)=>t+n(x.amount),0);
    if(splittable<invOverpaid.value-0.004){mErr.value='The extra '+f(invOverpaid.value)+' has to come from the cash or transfer part of the payment: a cheque can\'t be split between the bill and something else.';return;}
    askOverpay({bill:n(nInv.value.total),received:n(nInv.value.paid),amount:invOverpaid.value,customer:nInv.value.customer,customerName:nInv.value.customerName,saveLabel:'Save Invoice',then:ov=>saveInv(ov)});return;
  }
  const body={...nInv.value,items:nInv.value.items.map(it=>{const x={...it};delete x.deliverNowQty;delete x.defaultTaxCodes;
    // the server takes deliveredQty as what is handed over now (left out = all of it, as before)
    if(nInv.value.type==='invoice'&&nInv.value.delivery==='none')x.deliveredQty=0;
    if(nInv.value.type==='invoice'&&nInv.value.delivery==='some'){const v=it.deliverNowQty;x.deliveredQty=v===undefined||v===null||v===''?n(it.qty):Math.min(Math.max(n(v),0),n(it.qty));}
    return x;})};
  delete body.delivery;delete body.extraPays;
  if(!body.customer)body.customerName=String(body.customerName||'').trim()||'Walk-in Customer';   // a typed name, bill only
  if(extras.length){
    const I=nInv.value,r2x=v=>Math.round(n(v)*100)/100,part=x=>({paymentMode:x.paymentMode,cashAccount:x.paymentMode==='cash'?x.cashAccount:undefined,bankAccount:x.paymentMode==='bank'?x.bankAccount:undefined,
      chequeNo:x.paymentMode==='cheque'?x.chequeNo:undefined,chequeDate:x.paymentMode==='cheque'?(x.chequeDate||undefined):undefined,chequeBank:x.paymentMode==='cheque'?x.chequeBank:undefined,chequeDrawer:x.paymentMode==='cheque'?x.chequeDrawer:undefined});
    body.payments=[{...part(I),amount:invFirstPart.value},...extras.map(x=>({...part(x),amount:r2x(x.amount)}))];
  }
  if(ov)body.overpay=ov;
  saving.value=true;mErr.value='';try{const r=await api('POST','/invoices',body);mInv.value=false;loadInvs();if(r&&r.warning)alert(r.warning);}catch(e){mErr.value=e.message;}saving.value=false;}
async function delInv(id){if(!confirm('Delete invoice?'))return;try{await api('DELETE','/invoices/'+id);loadInvs();}catch(e){alert(e.message);}}
async function srchProdsPO(){if(!poSrch.value.trim()){poSrchRes.value=[];return;}try{poSrchRes.value=suppBrandsFirst(await api('GET','/products?search='+encodeURIComponent(poSrch.value)+'&limit=12'),nPO.value.supplier).slice(0,8);}catch(e){}}
// Purchase lines of a product that is sold loose (Inventory: units per full unit) can be bought Full or Loose
const poLooseFields=p=>({allowLoose:!!(p.allowLoose&&p.looseConversion>0),looseMode:false,looseConversion:n(p.looseConversion)||0,looseUnit:p.looseUnit||'',baseUnit:p.unit||'pcs'});
// Full ⇄ Loose: the same amount, in the other unit (10 bags ⇄ 250 kg); cost per unit follows
function togglePoLoose(item,recalc){
  const c=n(item.looseConversion);if(!(c>0))return;
  if((item.receivedQty||0)>0){alert('Goods have been received on this line, so its unit can\'t change.');return;}
  const toLoose=!item.looseMode;const k=toLoose?c:1/c;
  item.looseMode=toLoose;item.unit=toLoose?(item.looseUnit||'kg'):(item.baseUnit||'pcs');
  item.qty=Math.round(n(item.qty)*k*1000)/1000;item.unitCost=Math.round(n(item.unitCost)/k*10000)/10000;item.unitCostForeign=Math.round(n(item.unitCostForeign)/k*10000)/10000;
  recalc();
}
// "= 10 bags + 10 kg" for a loose line
function poLooseHint(item){const c=n(item.looseConversion);if(!item.looseMode||!(c>0))return '';const q=n(item.qty),full=Math.floor(q/c+1e-9),rest=Math.round((q-full*c)*1000)/1000;
  return '= '+full+' '+(item.baseUnit||'')+(rest?' + '+rest+' '+(item.looseUnit||''):'');}
function addProdToPO(p){const isImp=nPO.value.purchaseType==='import';nPO.value.items.push({product:p._id,productName:p.name,sku:p.sku||'',qty:1,unit:p.unit||'pcs',unitCostForeign:isImp?0:p.costPrice,unitCost:p.costPrice,taxLines:[],taxAmount:0,lineSubtotal:0,lineTotal:0,landingCostShare:0,finalUnitCost:0,...poLooseFields(p)});poSrch.value='';poSrchRes.value=[];calcPO();}
function addTaxToPOLine(item,code){if(!code||item.taxLines.some(tl=>tl.taxCode===code))return;const tr=txRates.value.find(t=>t.code===code);if(!tr)return;item.taxLines.push({taxCode:tr.code,taxName:tr.name,rate:tr.rate,amount:0});calcPO();}
function calcPO(){
  if(!nPO.value||!nPO.value.items)return;const isImp=nPO.value.purchaseType==='import';const er=isImp?(nPO.value.exchangeRate||1):1;let subF=0,subL=0,totTax=0,lcTot=0;for(const item of nPO.value.items){if(isImp)item.unitCost=(item.unitCostForeign||0)*er;item.lineSubtotal=n(item.qty)*n(item.unitCost);subF+=(item.qty||0)*(item.unitCostForeign||0);let it=0;const incl=!!nPO.value.taxInclusive&&item.taxLines?.length;const net=incl?n(item.lineSubtotal)/(1+item.taxLines.reduce((s,tl)=>s+n(tl.rate),0)/100):n(item.lineSubtotal);if(item.taxLines?.length){item.taxLines=item.taxLines.map(tl=>{const a=net*(n(tl.rate)/100);it+=a;return{...tl,amount:a};});}item.taxAmount=it;item.lineTotal=incl?item.lineSubtotal:item.lineSubtotal+it;totTax+=it;subL+=net;}for(const lc of nPO.value.landingCosts){
    if(!lcDirect(lc))lcTot+=n(lc.amount);
  }poSpreadPreview(nPO.value.items,nPO.value.landingCosts);nPO.value.subtotalForeign=subF;nPO.value.subtotal=subL;nPO.value.taxAmount=totTax;nPO.value.landingCostTotal=lcTot;nPO.value.total=subL+totTax+lcTot;nPO.value.balance=nPO.value.total-(nPO.value.paid||0);}
// Preview of how extra costs land in unit cost (server: distributeLanding)
function poSpreadPreview(items,lcs){
  const sh=items.map(()=>0);
  for(const lc of (lcs||[])){
    const amt=lc.kind?n(lc.landedAmount):n(lc.amount);if(!amt||!items.length)continue;
    let w=lc.method==='qty'?items.map(i=>n(i.qty)):lc.method==='equal'?items.map(()=>1):items.map(i=>n(i.lineTotal));
    let tw=w.reduce((s,x)=>s+x,0);if(!tw){w=items.map(()=>1);tw=items.length;}
    w.forEach((x,k)=>{sh[k]+=amt*x/tw;});
  }
  items.forEach((item,k)=>{item.landingCostShare=sh[k];item.finalUnitCost=(item.unitCost||0)+(item.qty?sh[k]/item.qty:0);});
}
// Import lines: the line total in the foreign currency; typing it works out the unit cost (total ÷ qty)
const lineTotF=item=>Math.round(n(item.qty)*n(item.unitCostForeign)*100)/100;
function setLineTotF(item,val,recalc){
  const v=n(val),q=n(item.qty);
  if(!(q>0)){alert('Enter the quantity first');return;}
  item.unitCostForeign=Math.round(v/q*1e6)/1e6;   // e.g. 200 L for 200 → 1.00 a litre
  recalc();
}
// Exchange rate: a new import starts with the rate used last time (per currency); each order keeps its own
const fxKey=cur=>'lastFxRate:'+String(cur||'USD').toUpperCase();
function lastFxRate(cur){
  try{const v=Number(localStorage.getItem(fxKey(cur)));if(v>0)return v;}catch(e){}
  const last=(pos.value||[]).filter(p=>p.purchaseType==='import'&&String(p.currency||'USD').toUpperCase()===String(cur||'USD').toUpperCase()&&n(p.exchangeRate)>1)
    .sort((a,b)=>new Date(b.createdAt||b.date)-new Date(a.createdAt||a.date))[0];
  return last?n(last.exchangeRate):0;
}
function rememberFxRate(cur,rate){if(n(rate)>0){try{localStorage.setItem(fxKey(cur),String(n(rate)));}catch(e){}}}
function openNewPO(type){nPO.value=fPO(type);if(type==='import'){const r=lastFxRate(nPO.value.currency);if(r)nPO.value.exchangeRate=r;}
  poSrch.value='';poSrchRes.value=[];mErr.value='';loadSupps();loadTxRates();loadCas();loadBaccs();mPO.value=true;}
async function savePO(){if(!nPO.value.items.length){mErr.value='Add at least one item';return;}
  if(nPO.value.purchaseType==='import')rememberFxRate(nPO.value.currency,nPO.value.exchangeRate);
  if(+nPO.value.paid>0&&!String(nPO.value.supplierBillNo||'').trim()){mErr.value='Enter the supplier\'s bill number (required when you pay)';return;}if(+nPO.value.paid>0){const pe=payAccountErr(nPO.value.paymentMode,nPO.value.cashAccount,nPO.value.bankAccount,nPO.value.chequeNo,'out');if(pe){mErr.value=pe;return;}}saving.value=true;mErr.value='';try{await api('POST','/purchases',nPO.value);mPO.value=false;loadPOs();}catch(e){mErr.value=e.message;}saving.value=false;}
// Opening balance: + they owe us, − we owe them (an advance / credit). Dated when it was brought forward.
function openCust(c){
  eCust.value=c?{...c,openingBalance:n(c.openingBalance),openingBalanceDate:c.openingBalanceDate?ymd(new Date(c.openingBalanceDate)):(c.createdAt?ymd(new Date(c.createdAt)):today)}
    :{name:'',phone:'',email:'',tin:'',address:'',openingBalance:0,openingBalanceDate:today};
  mErr.value='';mCust.value=true;}
async function saveCust(){
  const c=eCust.value;
  if(!String(c.name||'').trim()){mErr.value='Name is required';return;}
  if(n(c.openingBalance)&&!c.openingBalanceDate){mErr.value='Enter the date of the opening balance';return;}
  const body={...c,openingBalance:Math.round(n(c.openingBalance)*100)/100};
  delete body.balance;delete body.openingDue;delete body.openingPayments;
  saving.value=true;mErr.value='';
  try{if(c._id)await api('PUT','/customers/'+c._id,body);else await api('POST','/customers',body);mCust.value=false;loadCusts();}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
// ── Customer payments (Customers → Payment) ───────────────────────────────────
// Receive: type what they paid; it is spread over their unpaid bills oldest first (untick or change any
// line). Anything over the bills ticked is kept as advance credit, or given back as change.
// Paid by "Advance credit" pays bills from advance they already have.
// The extra can also be held to pay charges for them (transport, labour…); the Held tab pays it out.
// Refund: pay back credit they have (a return on a paid bill, a negative opening balance, advance, or held money).
const mPm=ref(false);const pmC=ref(null);const pmTab=ref('receive');const pmLoading=ref(false);
const pmItems=ref({owed:[],credits:[],openingDue:0});const pmRows=ref([]);const pmRefRows=ref([]);const pmHist=ref({receipts:[],openingPayments:[]});
const pmF=ref({});const pmRf=ref({});const pmHo=ref({});const pmAuto=ref(true);const pmAmtTyped=ref(false);
const r2=x=>Math.round(n(x)*100)/100;
// One cash account / bank account → picked for you
function pmDefaultAcc(mode){const l=mode==='bank'?baccs.value:cas.value;return l.length===1?l[0]._id:'';}
function pmMoney(m){return{paymentMode:m.paymentMode,cashAccount:m.paymentMode==='cash'?m.cashAccount:undefined,bankAccount:m.paymentMode==='bank'?m.bankAccount:undefined,
  ...(m.paymentMode==='cheque'?{chequeNo:m.chequeNo,chequeDate:m.chequeDate||undefined,chequeBank:m.chequeBank,chequeDrawer:m.chequeDrawer}:{})};}
function pmSetMode(obj,mode){
  const was=obj.paymentMode;obj.paymentMode=mode;
  if(mode==='cash'&&!obj.cashAccount)obj.cashAccount=pmDefaultAcc('cash');if(mode==='bank'&&!obj.bankAccount)obj.bankAccount=pmDefaultAcc('bank');
  // Paying from advance: use as much of it as the bills take, filled oldest first
  // a cheque can't give change or be held for charges: the extra stays as advance
  if(obj===pmF.value&&mode==='cheque')obj.leftover='advance';
  if(obj===pmF.value&&mode==='advance'){obj.amount=r2(Math.min(n(pmItems.value.advance),pmTotalOwed.value));pmAmtTyped.value=true;pmAuto.value=true;pmAllocate();}
  else if(obj===pmF.value&&was==='advance'){obj.amount='';pmAmtTyped.value=false;pmClear();pmAuto.value=true;}}
async function openPayment(c,tab){
  pmC.value=c;pmTab.value=tab||'receive';mErr.value='';mPm.value=true;
  await Promise.all([loadCas(),loadBaccs()]);
  pmF.value={extra:[],amount:'',date:today,paymentMode:'cash',cashAccount:pmDefaultAcc('cash'),bankAccount:pmDefaultAcc('bank'),reference:'',note:'',leftover:'advance',
    change:{paymentMode:'cash',cashAccount:pmDefaultAcc('cash'),bankAccount:pmDefaultAcc('bank')}};
  pmRf.value={date:today,paymentMode:'cash',cashAccount:pmDefaultAcc('cash'),bankAccount:pmDefaultAcc('bank'),reference:'',note:''};
  pmHo.value={amount:'',date:today,paymentMode:'cash',cashAccount:pmDefaultAcc('cash'),bankAccount:pmDefaultAcc('bank'),paidTo:'',heldFor:'',reference:''};
  pmAuto.value=true;pmAmtTyped.value=false;
  await loadPm();
  if(!tab&&!pmRows.value.length&&n(pmItems.value.held)>0.004)pmTab.value='held';
  else if(!tab&&!pmRows.value.length&&pmRefRows.value.length&&!n(pmItems.value.advance))pmTab.value='refund';}
async function loadPm(){
  if(!pmC.value)return;pmLoading.value=true;
  try{
    const [it,h]=await Promise.all([api('GET','/customers/'+pmC.value._id+'/open-items'),api('GET','/customers/'+pmC.value._id+'/receipts')]);
    pmItems.value=it;pmHist.value=h;
    const rows=[];
    if(n(it.openingDue)>0.004)rows.push({key:'opening',opening:true,label:'Opening balance',date:it.openingDate,open:r2(it.openingDue),on:false,pay:''});
    for(const i of it.owed)rows.push({key:i._id,invoice:i._id,label:i.invoiceNo,date:i.date,total:i.total,open:r2(i.balance),on:false,pay:''});
    pmRows.value=rows;
    const ref=[];
    if(n(it.openingDue)<-0.004)ref.push({key:'opening',opening:true,label:'Opening credit',date:it.openingDate,open:r2(-it.openingDue),on:true,pay:r2(-it.openingDue)});
    for(const i of it.credits)ref.push({key:i._id,invoice:i._id,label:i.invoiceNo,date:i.date,total:i.total,open:r2(-i.balance),on:true,pay:r2(-i.balance)});
    if(n(it.advance)>0.004)ref.push({key:'advance',advance:true,label:'Advance credit',open:r2(it.advance),on:true,pay:r2(it.advance)});
    // Held money isn't ticked for refund by default: it is normally paid out for the charge (Held tab)
    if(n(it.held)>0.004)ref.push({key:'held',held:true,label:'Held for other charges',open:r2(it.held),on:false,pay:''});
    // Pay-out form: the whole held amount, for what the latest receipt held it for
    const lastHeld=(h.receipts||[]).find(x=>n(x.held)>0);
    pmHo.value={...pmHo.value,amount:n(it.held)>0.004?r2(it.held):'',heldFor:pmHo.value.heldFor||(lastHeld?lastHeld.heldFor:'')};
    pmRefRows.value=ref;
    if(pmF.value.paymentMode==='advance'&&!(n(it.advance)>0.004))pmSetMode(pmF.value,'cash');
    if(pmAmtTyped.value)pmAllocate();
  }catch(e){mErr.value=e.message;}
  pmLoading.value=false;}
// Spread the amount over the bills, oldest first
function pmAllocate(){let left=r2(pmF.value.amount);for(const r of pmRows.value){const x=Math.min(r.open,Math.max(0,left));r.pay=x>0?r2(x):'';r.on=x>0;left=r2(left-x);}}
function pmAmountInput(){
  if(pmF.value.paymentMode==='advance'&&n(pmF.value.amount)>n(pmItems.value.advance))pmF.value.amount=r2(pmItems.value.advance);
  pmAmtTyped.value=String(pmF.value.amount)!=='';if(pmAuto.value)pmAllocate();}
function pmAutoOn(){pmAuto.value=true;pmAllocate();}
// Tick a bill: pay it in full, or what is left of the amount typed
function pmToggle(r){
  pmAuto.value=false;r.on=!r.on;
  if(!r.on){r.pay='';}
  else{const others=pmRows.value.filter(x=>x!==r&&x.on).reduce((s,x)=>s+n(x.pay),0);
    const left=pmAmtTyped.value?r2(n(pmF.value.amount)-others):r.open;r.pay=r2(Math.min(r.open,Math.max(left,0))||r.open);}
  if(!pmAmtTyped.value)pmF.value.amount=pmApplied.value||'';}
function pmPayInput(r){pmAuto.value=false;if(n(r.pay)>r.open)r.pay=r.open;r.on=n(r.pay)>0;if(!pmAmtTyped.value)pmF.value.amount=pmApplied.value||'';}
function pmPayAll(){pmAuto.value=false;for(const r of pmRows.value){r.on=true;r.pay=r.open;}if(!pmAmtTyped.value||n(pmF.value.amount)<pmApplied.value){pmF.value.amount=pmApplied.value;pmAmtTyped.value=true;}}
function pmClear(){pmAuto.value=false;for(const r of pmRows.value){r.on=false;r.pay='';}}
const pmApplied=computed(()=>r2(pmRows.value.filter(r=>r.on).reduce((s,r)=>s+n(r.pay),0)));
const pmTotalOwed=computed(()=>r2(pmRows.value.reduce((s,r)=>s+r.open,0)));
const pmChange=computed(()=>r2(n(pmF.value.amount)-pmApplied.value));
const pmRefTotal=computed(()=>r2(pmRefRows.value.filter(r=>r.on).reduce((s,r)=>s+n(r.pay),0)));
function pmAccErr(m,what){if(m.paymentMode==='cheque'&&!String(m.chequeNo||'').trim())return 'Enter the cheque number';if(m.paymentMode==='cash'&&!m.cashAccount)return 'Select the cash account for '+what;if(m.paymentMode==='bank'&&!m.bankAccount)return 'Select the bank account for '+what;return '';}
// Several parts at once: "Amount received" is the total; the first part (Paid by) is what's left after the others
const pmFirstPart=computed(()=>Math.round((n(pmF.value.amount)-((pmF.value&&pmF.value.extra)||[]).reduce((s,x)=>s+n(x.amount),0))*100)/100);
// every part a cheque: the extra can only be kept as advance
const pmAllCheque=computed(()=>pmF.value.paymentMode==='cheque'&&((pmF.value.extra)||[]).every(x=>x.paymentMode==='cheque'));
async function savePmReceive(){
  const p=pmF.value;mErr.value='';const adv=p.paymentMode==='advance';
  if(!(n(p.amount)>0)){mErr.value=adv?'Enter how much advance to use':'Enter the amount received';return;}
  if(adv&&!pmApplied.value){mErr.value='Tick the bills to pay from the advance';return;}
  if(pmChange.value<-0.004){mErr.value='The bills ticked ('+f(pmApplied.value)+') are more than the amount '+(adv?'of advance used':'received')+' ('+f(p.amount)+')';return;}
  const extras=adv?[]:(p.extra||[]);
  let er=adv?'':pmAccErr(p,'the payment');if(er){mErr.value=(extras.length?'Payment 1: ':'')+er;return;}
  if(extras.length){
    if(!(pmFirstPart.value>0)){mErr.value='Enter the amount of payment 1';return;}
    for(const [i,x] of extras.entries()){if(!(n(x.amount)>0)){mErr.value='Enter the amount of payment '+(i+2);return;}er=pmAccErr(x,'payment '+(i+2));if(er){mErr.value='Payment '+(i+2)+': '+er;return;}}
  }
  const extra=!adv&&pmChange.value>0.004;
  if(extra&&p.leftover==='change'){er=pmAccErr(p.change,'the change');if(er){mErr.value=er;return;}}
  if(extra&&p.leftover==='held'&&!String(p.heldFor||'').trim()){mErr.value='Say what the extra is for (e.g. transport, labour)';return;}
  const body={kind:'payment',amount:r2(adv?pmApplied.value:p.amount),date:p.date,...(adv?{paymentMode:'advance'}:pmMoney(p)),reference:p.reference,note:p.note,
    allocations:pmRows.value.filter(r=>r.on&&n(r.pay)>0).map(r=>r.opening?{opening:true,amount:r2(r.pay)}:{invoice:r.invoice,amount:r2(r.pay)}),
    leftover:extra?p.leftover:undefined,change:extra&&p.leftover==='change'?pmMoney(p.change):undefined,heldFor:extra&&p.leftover==='held'?p.heldFor:undefined};
  if(extras.length){body.tenders=[{...pmMoney(p),amount:pmFirstPart.value},...extras.map(x=>({...pmMoney(x),amount:r2(x.amount)}))];}
  saving.value=true;
  try{const rc=await api('POST','/customers/'+pmC.value._id+'/receipts',body);
    pmF.value={...pmF.value,extra:[],amount:'',reference:'',note:'',chequeNo:'',chequeDate:'',chequeBank:'',chequeDrawer:''};pmAmtTyped.value=false;pmAuto.value=true;
    await loadPm();loadCusts();loadCas();loadBaccs();
    alert(rc.receiptNo+' saved — '+f(rc.amount)+(rc.receipts?' received in '+rc.receipts.length+' parts'+(rc.cheques&&rc.cheques.length?' (cheque'+(rc.cheques.length>1?'s':'')+' #'+rc.cheques.join(', #')+' now in hand on the Cheques page)':''):rc.paymentMode==='advance'?' paid from advance':rc.paymentMode==='cheque'?' received by cheque #'+rc.chequeNo+' (now in hand on the Cheques page)':' received')+(n(rc.change&&rc.change.amount)?', change given back '+f(rc.change.amount):'')+(n(rc.advance)?', '+f(rc.advance)+' kept as advance':'')+(n(rc.held)?', '+f(rc.held)+' held for '+rc.heldFor:''));
    pmF.value.paymentMode==='advance'&&pmSetMode(pmF.value,'cash');
    if(n(rc.held))pmTab.value='held';
    else if(!pmRows.value.length&&!n(pmItems.value.advance))pmTab.value='history';}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
function pmRefToggle(r){r.on=!r.on;r.pay=r.on?r.open:'';}
function pmRefInput(r){if(n(r.pay)>r.open)r.pay=r.open;r.on=n(r.pay)>0;}
async function savePmRefund(){
  const p=pmRf.value;mErr.value='';
  if(!(pmRefTotal.value>0)){mErr.value='Enter how much to refund';return;}
  const er=pmAccErr(p,'the refund');if(er){mErr.value=er;return;}
  const body={kind:'refund',date:p.date,...pmMoney(p),reference:p.reference,note:p.note,
    allocations:pmRefRows.value.filter(r=>r.on&&n(r.pay)>0).map(r=>r.opening?{opening:true,amount:r2(r.pay)}:r.advance?{advance:true,amount:r2(r.pay)}:r.held?{held:true,amount:r2(r.pay)}:{invoice:r.invoice,amount:r2(r.pay)})};
  saving.value=true;
  try{const rc=await api('POST','/customers/'+pmC.value._id+'/receipts',body);
    pmRf.value={...pmRf.value,reference:'',note:''};await loadPm();loadCusts();loadCas();loadBaccs();
    alert(rc.receiptNo+' saved — '+f(rc.amount)+' refunded');if(!pmRefRows.value.length)pmTab.value='history';}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
// Pay out money held for their charges (transport, labour…)
async function savePmPayout(){
  const p=pmHo.value;mErr.value='';const held=n(pmItems.value.held);
  if(!(n(p.amount)>0)){mErr.value='Enter the amount paid out';return;}
  if(n(p.amount)>held+0.004){mErr.value='Only '+f(held)+' is held for this customer';return;}
  const er=pmAccErr(p,'the payment');if(er){mErr.value=er;return;}
  saving.value=true;
  try{const rc=await api('POST','/customers/'+pmC.value._id+'/receipts',{kind:'payout',amount:r2(p.amount),date:p.date,...pmMoney(p),paidTo:p.paidTo,heldFor:p.heldFor,reference:p.reference});
    pmHo.value={...pmHo.value,paidTo:'',reference:''};await loadPm();loadCusts();loadCas();loadBaccs();
    alert(rc.receiptNo+' saved — '+f(rc.amount)+' paid'+(rc.paidTo?' to '+rc.paidTo:'')+' for '+rc.heldFor);}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
async function undoPmReceipt(rc){
  if(!confirm('Undo '+rc.receiptNo+' ('+f(rc.amount)+')? '+(rc.kind==='payout'?'The money goes back to being held and back into '+rc.accountName+'.':'The bills go back to unpaid and the money comes back out of '+rc.accountName+'.')))return;
  saving.value=true;mErr.value='';
  try{await api('DELETE','/customers/'+pmC.value._id+'/receipts/'+rc._id);await loadPm();loadCusts();loadCas();loadBaccs();}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
// Opening-balance payments recorded before receipts existed
async function delOpPay(pay){
  const c=pmC.value;if(!c||!confirm('Delete this payment of '+f(pay.amount)+'? The money comes back out of '+(pay.accountName||'the account')+'.'))return;
  saving.value=true;mErr.value='';
  try{await api('DELETE','/customers/'+c._id+'/opening-payments/'+pay._id);await loadPm();loadCusts();loadCas();loadBaccs();}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
function openSupp(s){eSupp.value=s?{...s,brands:[...(s.brands||[])]}:{name:'',phone:'',email:'',address:'',brands:[]};suppBrandIn.value='';mSupp.value=true;}
async function saveSupp(){addSuppBrand();saving.value=true;try{if(eSupp.value._id)await api('PUT','/suppliers/'+eSupp.value._id,eSupp.value);else await api('POST','/suppliers',eSupp.value);mSupp.value=false;loadSupps();loadBrands();}catch(e){alert(e.message);}saving.value=false;}
// Brands a supplier sells: picked from existing brands or typed new (same name ignoring case = same brand)
const suppBrandIn=ref('');const suppBrandFilter=ref('');
function addSuppBrand(){
  const typed=suppBrandIn.value.trim();suppBrandIn.value='';if(!typed)return;
  const name=brandList.value.find(b=>b.toLowerCase()===typed.toLowerCase())||typed;
  const list=eSupp.value.brands||(eSupp.value.brands=[]);
  if(!list.some(b=>b.toLowerCase()===name.toLowerCase()))list.push(name);
}
const suppsShown=computed(()=>{const b=suppBrandFilter.value.toLowerCase();return b?supps.value.filter(s=>(s.brands||[]).some(x=>x.toLowerCase()===b)):supps.value;});
// Purchase item search: the chosen supplier's brands first (search order kept otherwise)
function suppBrandsFirst(list,supplierId){
  const own=new Set(((supps.value.find(s=>s._id===String(supplierId?._id||supplierId||''))||{}).brands||[]).map(b=>b.toLowerCase()));
  if(!own.size)return list;
  const mine=p=>own.has((p.brand||'').toLowerCase());
  return [...list.filter(mine),...list.filter(p=>!mine(p))];
}
async function viewSuppHist(s){try{suppHist.value=await api('GET','/suppliers/'+s._id);mSuppH.value=true;}catch(e){alert(e.message);}}
function openCA(a){eCA.value=a?{...a}:{name:'',description:'',openingBalance:0};mCA.value=true;}
async function saveCA(){if(!eCA.value.name){alert('Name required');return;}saving.value=true;try{if(eCA.value._id)await api('PUT','/cash-accounts/'+eCA.value._id,eCA.value);else await api('POST','/cash-accounts',eCA.value);mCA.value=false;loadCas();}catch(e){alert(e.message);}saving.value=false;}
function openXfer(){eXfer.value={fromType:'cash',fromId:'',toType:'cash',toId:'',amount:0,date:today,description:'',reference:''};mErr.value='';loadCas();loadBaccs();mXfer.value=true;}
async function saveXfer(){if(!eXfer.value.fromId||!eXfer.value.toId){mErr.value='Select both accounts';return;}if(!eXfer.value.amount){mErr.value='Amount required';return;}saving.value=true;mErr.value='';try{await api('POST','/cash-accounts/transfer',eXfer.value);mXfer.value=false;loadCas();loadXfers();loadBaccs();}catch(e){mErr.value=e.message;}saving.value=false;}
function openExp(){eExp.value={date:today,category:'',description:'',amount:0,paymentMethod:'cash',cashAccount:'',bankAccount:'',chequeNo:'',vendor:'',reference:'',notes:''};mErr.value='';loadCas();loadBaccs();loadExpCats();mExp.value=true;}
async function saveExp(){
  if(!eExp.value.ledgerAccount&&!eExp.value.ledgerAccountName){mErr.value='Please select an expense account';return;}
  if(!eExp.value.description){mErr.value='Description required';return;}
  if(!eExp.value.amount||eExp.value.amount<=0){mErr.value='Amount must be greater than 0';return;}
  if(['cash','bank','cheque'].includes(eExp.value.paymentMethod)){const pe=payAccountErr(eExp.value.paymentMethod,eExp.value.cashAccount,eExp.value.bankAccount,eExp.value.chequeNo,'out');if(pe){mErr.value=pe;return;}}
  saving.value=true;mErr.value='';
  try{
    const d={...eExp.value};
    // Resolve ledger account name from selected ID
    if(d.ledgerAccount&&!d.ledgerAccountName){
      const acc=ledgerAccs.value.find(a=>a._id===d.ledgerAccount);
      if(acc)d.ledgerAccountName=acc.name;
    }
    if(!d.ledgerAccountName&&d.category)d.ledgerAccountName=d.category;
    if(!d.ledgerAccountName)d.ledgerAccountName='General Expenses';
    if(!d.cashAccount)delete d.cashAccount;
    if(!d.bankAccount)delete d.bankAccount;
    if(!d.ledgerAccount)delete d.ledgerAccount;
    await api('POST','/expenses',d);
    mExp.value=false;loadExps();loadCas();loadBaccs();
  }catch(e){mErr.value=e.message;}
  saving.value=false;
}
async function delExp(x){const id=x&&x._id||x;const viaOut=x&&x.source==='journal';
  if(!confirm(viaOut?'Delete this expense? It was paid with − Out: the entry goes and '+(x.accountName||'the account')+' gets the money back.':'Delete expense?'))return;
  try{await api('DELETE',viaOut?'/expenses/entry/'+id:'/expenses/'+id);loadExps();loadCas();loadBaccs();}catch(e){alert(e.message);}}
// Invoice Pay in several parts: Amount is the total; part 1 (Payment Mode) is what's left after the others
const payExtra=ref([]);
const payFirstPart=computed(()=>Math.round((n(payAmt.value)-payExtra.value.reduce((s,x)=>s+n(x.amount),0))*100)/100);
const payBillNo=ref('');
function openPay(doc,type){payBillNo.value=doc&&doc.supplierBillNo||'';payExtra.value=[];payDoc.value=doc;payAmt.value=doc.balance;payMode.value='cash';payCashAcc.value='';payBankAcc.value='';payChqNo.value='';payDate.value=today;payChqDate.value='';payChqBank.value='';payChqDrawer.value='';loadCas();loadBaccs();mPay.value=true;}
async function savePay(ov){if(!(+payAmt.value>0)){alert('Enter the amount');return;}
  if(ov&&ov.type)ov=null;   // called from a click (the event), not from the popup
  // An existing bill paid more than it owes: the same "Paid more than the bill" choice as on a new invoice
  if(payDoc.value&&payDoc.value.invoiceNo&&!ov){
    const owed=Math.max(0,Math.round(n(payDoc.value.balance)*100)/100),extra=Math.round((n(payAmt.value)-owed)*100)/100;
    if(extra>0.004){
      const all=[{paymentMode:payMode.value,amount:payExtra.value.length?payFirstPart.value:n(payAmt.value)},...payExtra.value];
      const splittable=all.filter(x=>x.paymentMode==='cash'||x.paymentMode==='bank').reduce((t,x)=>t+n(x.amount),0);
      if(splittable<extra-0.004){alert('The extra '+f(extra)+' has to come from the cash or transfer part of the payment: a cheque can\'t be split between the bill and something else.');return;}
      const cu=payDoc.value.customer;
      askOverpay({billLabel:(+payDoc.value.paid>0.001?'Bill balance':'Bill'),bill:owed,received:n(payAmt.value),amount:extra,customer:cu&&(cu._id||cu),customerName:payDoc.value.customerName,
        saveLabel:'Save Payment',then:o=>savePay(o)});
      return;
    }
  }
  if(payDoc.value&&payDoc.value.invoiceNo&&payExtra.value.length){
    if(!(payFirstPart.value>0)){alert('Enter the amount of payment 1');return;}
    const pe1=payAccountErr(payMode.value,payCashAcc.value,payBankAcc.value,payChqNo.value,'in');if(pe1){alert('Payment 1: '+pe1);return;}
    for(const [i,x] of payExtra.value.entries()){if(!(n(x.amount)>0)){alert('Enter the amount of payment '+(i+2));return;}const pe=payAccountErr(x.paymentMode,x.cashAccount,x.bankAccount,x.chequeNo,'in');if(pe){alert('Payment '+(i+2)+': '+pe);return;}}
    const r2x=v=>Math.round(n(v)*100)/100,part=x=>({paymentMode:x.paymentMode,cashAccount:x.paymentMode==='cash'?x.cashAccount:undefined,bankAccount:x.paymentMode==='bank'?x.bankAccount:undefined,
      chequeNo:x.paymentMode==='cheque'?x.chequeNo:undefined,chequeDate:x.paymentMode==='cheque'?(x.chequeDate||undefined):undefined,chequeBank:x.paymentMode==='cheque'?x.chequeBank:undefined,chequeDrawer:x.paymentMode==='cheque'?x.chequeDrawer:undefined});
    const payments=[{...part({paymentMode:payMode.value,cashAccount:payCashAcc.value,bankAccount:payBankAcc.value,chequeNo:payChqNo.value,chequeDate:payChqDate.value,chequeBank:payChqBank.value,chequeDrawer:payChqDrawer.value}),amount:payFirstPart.value},
      ...payExtra.value.map(x=>({...part(x),amount:r2x(x.amount)}))];
    saving.value=true;
    try{await api('PATCH','/invoices/'+payDoc.value._id+'/payment',{payments,date:payDate.value,overpay:ov||undefined});mPay.value=false;loadInvs();}catch(e){alert(e.message);}
    saving.value=false;return;
  }const pe=payAccountErr(payMode.value,payCashAcc.value,payBankAcc.value,payChqNo.value,payDoc.value?.invoiceNo?'in':'out');if(pe){alert(pe);return;}
  if(!payDoc.value?.invoiceNo&&payMode.value==='cheque'&&!payBankAcc.value){alert('Choose the bank account the cheque is drawn on');return;}
  if(!payDoc.value?.invoiceNo&&!String(payBillNo.value||'').trim()){alert('Enter the supplier\'s bill number this payment is for');return;}saving.value=true;try{const ep=payDoc.value.invoiceNo?'/invoices/'+payDoc.value._id+'/payment':'/purchases/'+payDoc.value._id+'/payment';await api('PATCH',ep,{amount:payAmt.value,paymentMode:payMode.value,cashAccount:payCashAcc.value||undefined,bankAccount:payBankAcc.value||undefined,chequeNo:payChqNo.value||undefined,chequeDate:payChqDate.value||undefined,chequeBank:payChqBank.value||undefined,chequeDrawer:payChqDrawer.value||undefined,date:payDate.value,billNo:payDoc.value.invoiceNo?undefined:String(payBillNo.value||'').trim(),overpay:payDoc.value.invoiceNo&&ov?ov:undefined});mPay.value=false;if(payDoc.value.invoiceNo)loadInvs();else loadPOs();}catch(e){alert(e.message);}saving.value=false;}
// Bank accounts carry the bank's own figures: current balance (negative = overdrawn), overdraft approved,
// total holds, unrealized cheques; available = current + overdraft approved − holds − unrealized cheques.
function openBAcc(a){
  eBAcc.value=a?{...a,overdraftLimit:n(a.overdraftLimit),holds:n(a.holds)}
    :{name:'',bank:'',branch:'',accountNumber:'',type:'current',openingBalance:0,overdraftLimit:0,holds:0};
  mErr.value='';mBAcc.value=true;}
// Live check in the form: what StoreOS will show as available (compare with the bank's app)
const bAccPreview=computed(()=>{
  const a=eBAcc.value||{};const cur=a._id?n(a.currentBalance):n(a.openingBalance);
  const od=n(a.overdraftLimit),unc=a._id?n(a.unclearedCheques):0;
  return{cur,od,unc,used:cur<0?-cur:0,avail:Math.round((cur+od-n(a.holds)-unc)*100)/100};});
async function saveBAcc(){
  const a=eBAcc.value;
  if(!String(a.name||'').trim()){mErr.value='Name required';return;}
  if(n(a.overdraftLimit)<0){mErr.value='Overdraft approved can\'t be negative';return;}
  if(n(a.holds)<0){mErr.value='Total holds can\'t be negative';return;}
  const r=x=>Math.round(n(x)*100)/100;
  const body={name:a.name,bank:a.bank,branch:a.branch,accountNumber:a.accountNumber,type:a.type,currency:a.currency,notes:a.notes,
    openingBalance:r(a.openingBalance),overdraftLimit:r(a.overdraftLimit),holds:r(a.holds)};
  Object.keys(body).forEach(k=>body[k]===undefined&&delete body[k]);
  saving.value=true;mErr.value='';
  try{if(a._id)await api('PUT','/banking/accounts/'+a._id,body);else await api('POST','/banking/accounts',body);mBAcc.value=false;loadBaccs();}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
async function delBAcc(a){
  if(!confirm('Delete bank account "'+a.name+'"?\n\nAn account that was never used is removed completely. One with transactions is closed instead (its history stays in the books) — its balance must be 0.00 first.'))return;
  try{const r=await api('DELETE','/banking/accounts/'+a._id);alert(r.message||'Done');loadBaccs();}
  catch(e){alert(e.message);}}
function openBTx(){eBTx.value={type:'deposit',account:'',toAccount:'',counter:'',amount:0,date:today,description:'',chequeNo:'',reference:'',cleared:true};mErr.value='';loadCas();if(!ledgerAccs.value.length)loadLedgerAccs();mBTx.value=true;}
async function saveBTx(){const t=eBTx.value;if(!t.account||!(+t.amount>0)){mErr.value='Bank account and amount required';return;}if(t.type==='transfer'&&!t.toAccount){mErr.value='Select the account to transfer to';return;}if(t.type!=='transfer'&&!t.counter){mErr.value=t.type==='deposit'?'Choose where the money came from':'Choose where the money went';return;}if(!t.description){mErr.value='Description required';return;}
  const body={...t};delete body.counter;if(t.type!=='transfer'){const[kind,val]=t.counter.split(':');if(kind==='cash')body.cashAccount=val;else body.contraAccount=t.counter.slice(7);}
  saving.value=true;mErr.value='';try{await api('POST','/banking/transactions',body);loadCas();mBTx.value=false;loadBaccs();loadBTxs();}catch(e){mErr.value=e.message;}saving.value=false;}
// Bank card: money in / out for other reasons (a loan paid in, owner's money, bank charges…) — same window as cash
function openBankInOut(a,type){openCashEntry(a,type==='deposit'?'in':'out','bank');}
// Cash account: money in / out for other reasons (an expense paid, income…) against a Chart of Accounts account
const mCashEntry=ref(false);const eCashEnt=ref({});
function openCashEntry(a,direction,kind){eCashEnt.value={kind:kind||'cash',acc:a,direction,amount:'',date:today,ledgerAccount:'',description:'',reference:''};mErr.value='';loadLedgerAccs();mCashEntry.value=true;}
async function saveCashEntry2(){
  const e=eCashEnt.value;mErr.value='';
  if(!(n(e.amount)>0)){mErr.value='Enter the amount';return;}
  if(!e.ledgerAccount){mErr.value=e.direction==='in'?'Choose what the money is from':'Choose what the money was for';return;}
  if(!String(e.description||'').trim()){mErr.value='Enter a description';return;}
  saving.value=true;
  try{await api('POST',(e.kind==='bank'?'/banking/accounts/':'/cash-accounts/')+e.acc._id+'/entry',{direction:e.direction,amount:Math.round(n(e.amount)*100)/100,date:e.date,ledgerAccount:e.ledgerAccount,description:e.description,reference:e.reference});
    mCashEntry.value=false;
    if(e.kind==='bank'){loadBaccs();if(mStmt.value&&stmtAcc.value&&stmtAcc.value._id===e.acc._id)loadStmt();}
    else{loadCas();if(cashLedgerAcc.value&&cashLedgerAcc.value._id===e.acc._id)loadCashLedger();}}
  catch(er){mErr.value=er.message;}
  saving.value=false;}
// Delete a money in / out entry from the bank statement (both sides; the bank balance is put back)
async function delBankEntry(row){
  if(!confirm('Delete this entry ('+f(row.debit||row.credit)+')? The bank balance goes back.'))return;
  try{await api('DELETE','/banking/entries/'+row._id);loadStmt();loadBaccs();}catch(e){alert(e.message);}}
async function delBTx(id){if(!confirm('Delete? Balance will be reversed.'))return;try{await api('DELETE','/banking/transactions/'+id);loadBaccs();loadBTxs();}catch(e){alert(e.message);}}
const stmtOpen=ref({});   // bank statement: grouped transfers opened
async function viewStmt(a){stmtAcc.value=a;stmtRows.value=[];stmtInfo.value={};stmtOpen.value={};mStmt.value=true;await loadStmt();}
function openChq(c){eChq.value=c?{...c,date:c.date?new Date(c.date).toISOString().slice(0,10):today,dueDate:c.dueDate?new Date(c.dueDate).toISOString().slice(0,10):''}:{chequeNo:'',direction:'received',amount:0,party:'',partyId:'',drawer:'',bank:'',branch:'',date:today,dueDate:'',reference:'',contraAccount:''};mErr.value='';loadCusts();loadSupps();if(!ledgerAccs.value.length)loadLedgerAccs();mChq.value=true;}
function pickChqParty(){const list=eChq.value.direction==='received'?custs.value:supps.value;const p=list.find(x=>x._id===eChq.value.partyId);if(p)eChq.value.party=p.name;}
// Endorse a received cheque (third-party cheque passed on as payment)
const mChqEnd=ref(false);const eEnd=ref({});const endPOs=ref([]);
function openEndorse(c){eEnd.value={cheque:c,toType:'supplier',supplierId:'',purchaseId:'',expenseAccount:'',payee:'',date:today,note:''};endPOs.value=[];mErr.value='';loadSupps();if(!ledgerAccs.value.length)loadLedgerAccs();mChqEnd.value=true;}
async function loadEndPOs(){eEnd.value.purchaseId='';endPOs.value=[];if(!eEnd.value.supplierId)return;try{endPOs.value=(await api('GET','/purchases?supplier='+eEnd.value.supplierId)).filter(p=>p.balance>0.009);}catch(e){}}
async function saveEndorse(){const e=eEnd.value;saving.value=true;mErr.value='';try{await api('POST','/cheques/'+e.cheque._id+'/endorse',{toType:e.toType,supplierId:e.supplierId||undefined,purchaseId:e.purchaseId||undefined,expenseAccount:e.expenseAccount||undefined,payee:e.payee,date:e.date,note:e.note});mChqEnd.value=false;loadChqs();}catch(x){mErr.value=x.message;}saving.value=false;}
async function reverseEndorse(c,mode){const msg=mode==='undo'?'Undo the endorsement of cheque #'+c.chequeNo+'? It goes back to "in hand".':'Mark endorsed cheque #'+c.chequeNo+' as bounced? '+(c.endorsement?.payee||'The payee')+' will be owed again and '+c.party+' will owe you again.';if(!confirm(msg))return;try{await api('POST','/cheques/'+c._id+'/endorsement/reverse',{mode});loadChqs();}catch(e){alert(e.message);}}
async function saveChq(){if(!eChq.value.chequeNo||!eChq.value.dueDate){mErr.value='Cheque number and due date required';return;}
  // "Opening balance" in What is it for: a cheque from before StoreOS (other side Opening Balance Equity)
  if(!eChq.value._id&&eChq.value.contraAccount==='__opening'){eChq.value={...eChq.value,opening:true,contraAccount:''};}
  saving.value=true;mErr.value='';try{if(eChq.value._id)await api('PUT','/cheques/'+eChq.value._id,eChq.value);else await api('POST','/cheques',eChq.value);mChq.value=false;loadChqs();}catch(e){mErr.value=e.message;}saving.value=false;}
function qChqSts(chq,sts,ev){if(!sts)return;ev.target.value='';if(sts==='endorse'){openEndorse(chq);return;}if(sts==='end-undo'||sts==='end-bounced'){reverseEndorse(chq,sts==='end-undo'?'undo':'bounced');return;}const ymdOf=d=>d?ymd(new Date(d)):today;
  // every change asks for its date (it may be recorded days later): deposit, clearing, bounce / return / cancel
  chqStsData.value={cheque:chq,status:sts,accountId:chq.account||'',depositedDate:sts==='depdate'?ymdOf(chq.depositedDate):today,clearedDate:today,date:today};mChqSts.value=true;}
async function saveChqSts(){saving.value=true;const{cheque,status,accountId,depositedDate,clearedDate,date}=chqStsData.value;
  try{if(status==='depdate')await api('PATCH','/cheques/'+cheque._id+'/deposit-date',{date:depositedDate});
    else await api('PATCH','/cheques/'+cheque._id+'/status',{status,accountId,depositedDate,clearedDate,date});
    mChqSts.value=false;loadChqs();loadBaccs();}catch(e){alert(e.message);}saving.value=false;}
async function delChq(id){if(!confirm('Delete cheque?'))return;try{await api('DELETE','/cheques/'+id);loadChqs();}catch(e){alert(e.message);}}
function openTxRate(t){eTxRate.value=t?{...t,reducedBy:[...(t.reducedBy||[])],businessTax:t.businessTax||false}:{code:'',name:'',rate:0,type:'both',appliesTo:'all',creditable:false,reducedBy:[],businessTax:false,description:'',account:'',costAccount:''};mErr.value='';loadAllTxRates();loadLedgerAccs();mTxRate.value=true;}
async function saveTxRate(){if(!eTxRate.value.code||!eTxRate.value.name){mErr.value='Code and name required';return;}saving.value=true;mErr.value='';try{if(eTxRate.value._id)await api('PUT','/tax/'+eTxRate.value._id,eTxRate.value);else{eTxRate.value.code=eTxRate.value.code.toUpperCase().trim();await api('POST','/tax',eTxRate.value);}mTxRate.value=false;loadAllTxRates();loadTxRates();}catch(e){mErr.value=e.message;}saving.value=false;}
async function disableTxRate(id){if(!confirm('Disable this tax rate?'))return;try{await api('DELETE','/tax/'+id);loadAllTxRates();loadTxRates();}catch(e){alert(e.message);}}
// Tax Rates: the accounts a tax posts to. "+ Create new account…" opens a small modal.
const mNewAcc=ref(false);const eNewAcc=ref({});const newAccErr=ref('');
function txAccPick(field){
  if(eTxRate.value[field]!=='__new')return;
  eTxRate.value[field]='';const t=eTxRate.value;
  const liab=field==='account'&&(t.creditable===true||t.type==='output'||t.type==='both');
  eNewAcc.value={field,name:'',type:liab?'liability':'expense'};newAccErr.value='';mNewAcc.value=true;
}
async function saveNewAcc(){
  const a=eNewAcc.value;if(!a.name.trim()){newAccErr.value='Enter a name';return;}
  try{await api('POST','/ledger-accounts',{name:a.name.trim(),type:a.type});await loadLedgerAccs();eTxRate.value[a.field]=a.name.trim();mNewAcc.value=false;}
  catch(e){newAccErr.value=e.message;}
}
// ── TAX ACCOUNTS: what you owe / are owed per tax account, pay or receive a refund ──
const txAccs=ref([]);const txAccTo=ref(today);const txSettles=ref([]);const mTxPay=ref(false);const eTxPay=ref({});
async function loadTxAccs(){
  try{const r=await Promise.all([api('GET','/tax/accounts'+(txAccTo.value?'?to='+txAccTo.value:'')),api('GET','/tax/settlements')]);txAccs.value=r[0];txSettles.value=r[1];}
  catch(e){alert(e.message);}
}
const txBalLabel=b=>b>0.004?'You owe':b<-0.004?'Refund due':'Settled';
async function openTxPay(r){
  try{
    const now=(await api('GET','/tax/accounts')).find(x=>x.account===r.account)||r;   // pay against today's balance
    eTxPay.value={account:r.account,balance:now.balance,date:today,amount:Math.round(Math.abs(now.balance)*100)/100,paymentMode:'bank',cashAccount:'',bankAccount:'',reference:'',note:''};
    mErr.value='';loadCas();loadBaccs();mTxPay.value=true;
  }catch(e){alert(e.message);}
}
async function saveTxPay(){
  const p=eTxPay.value;saving.value=true;mErr.value='';
  try{await api('POST','/tax/settle',{...p,amount:n(p.amount)});mTxPay.value=false;loadTxAccs();}catch(e){mErr.value=e.message;}
  saving.value=false;
}
async function undoTxSettle(s){
  if(!confirm('Undo this '+(s.direction==='paid'?'payment':'refund')+' of '+f(s.amount)+'?'))return;
  try{await api('DELETE','/tax/settle/'+s._id);loadTxAccs();}catch(e){alert(e.message);}
}
function txAccStatement(r){openTbAccount({account:r.account,type:r.type,opening:-r.opening},txAccTo.value);}
function openInvType(t){eInvType.value=t?{...t,yearStart:t.yearStart||'january',nextNumber:t.nextNumber||1}:{name:'',prefix:'',resetCycle:'daily',yearStart:'january',padLength:4,notes:'',useIrdNumbering:true,nextNumber:1};mErr.value='';loadIrdSettings();mInvType.value=true;}
// Number the next invoice of this type gets, as it will look today
// IRD Gazette numbering takes over for a type that uses it (when it is on): then its next number is the IRD one
// IRD preview with the next serial typed in Invoice Settings (before it is saved)
// Built here from what is on screen (branch, next serial), so it follows edits before Save
const irdPreviewShown=computed(()=>{const st=irdSettings.value;const br=String(st.irdBranchCode||'').toUpperCase().replace(/\s+/g,'');if(!br)return '';
  let ser=Number(st.irdNextSerial);if(!(Number.isInteger(ser)&&ser>0)){const m=/_(\d+)$/.exec(st.preview||'');ser=m?Number(m[1]):1;}
  const d=new Date();const mmm=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][d.getMonth()];
  return String(d.getFullYear()).slice(-2)+mmm+'_'+br+'_'+String(ser).padStart(5,'0');});
const invTypeUsesIrd=computed(()=>!!(irdSettings.value.irdNumberingEnabled&&irdSettings.value.irdBranchCode&&eInvType.value&&eInvType.value.useIrdNumbering!==false));
const invTypePreview=computed(()=>{const t=eInvType.value||{};
  if(invTypeUsesIrd.value)return irdPreviewShown.value;
  const nx=Number(t.nextNumber);return (t.prefix||'PREFIX')+'-'+todayStr+'-'+String(Number.isInteger(nx)&&nx>0?nx:1).padStart(+t.padLength||4,'0');});
const cycleLabel=t=>t.resetCycle==='yearly'?(t.yearStart==='april'?'yearly (1 Apr – 31 Mar)':'yearly (1 Jan – 31 Dec)'):t.resetCycle;
async function saveInvType(){if(!eInvType.value.name||!eInvType.value.prefix){mErr.value='Name and prefix required';return;}
  // With IRD numbering the next number is the shared IRD serial (saved to Invoice Settings), not the type's own
  const ird=invTypeUsesIrd.value;const ser=irdSettings.value.irdNextSerial;
  const serChanged=ird&&ser!==''&&ser!==null&&ser!==undefined&&String(ser)!==String(irdSerialOrig.value);
  if(serChanged&&(!Number.isInteger(Number(ser))||Number(ser)<1)){mErr.value='Next IRD serial must be a whole number of 1 or more';return;}
  const nx=Number(eInvType.value.nextNumber);
  if(!ird&&(!Number.isInteger(nx)||nx<1)){mErr.value='Next number must be a whole number of 1 or more';return;}
  const body={...eInvType.value};delete body.nextPreview;delete body.numberScheme;delete body.lastCounter;delete body.periodKey;delete body.lastResetDate;
  if(ird||!Number.isInteger(nx)||nx<1)delete body.nextNumber;else body.nextNumber=nx;
  saving.value=true;mErr.value='';
  try{
    if(serChanged)await api('PUT','/settings',{irdNextSerial:Number(ser)});
    if(eInvType.value._id)await api('PUT','/invoice-types/'+eInvType.value._id,body);else await api('POST','/invoice-types',body);
    mInvType.value=false;loadInvTypes();loadIrdSettings();}
  catch(e){mErr.value=e.message;}
  saving.value=false;}
async function delInvType(id){if(!confirm('Delete?'))return;try{await api('DELETE','/invoice-types/'+id);loadInvTypes();}catch(e){alert(e.message);}}
function openLoc(l){eLoc.value=l?{...l}:{name:'',code:'',description:''};mLoc.value=true;}
async function saveLoc(){if(!eLoc.value.name){alert('Name required');return;}saving.value=true;try{if(eLoc.value._id)await api('PUT','/locations/'+eLoc.value._id,eLoc.value);else await api('POST','/locations',eLoc.value);mLoc.value=false;loadLocs();}catch(e){alert(e.message);}saving.value=false;}
function openUser(u){
  if(u){
    eUser.value={...u,newPwd:'',permissions:{...(u.effectivePermissions||{...(ROLE_DEFAULTS[u.role]||ROLE_DEFAULTS.cashier),...(u.permissions||{})})}};
  }else{
    eUser.value={name:'',username:'',role:'cashier',newPwd:'',permissions:{...ROLE_DEFAULTS.cashier}};
  }
  mErr.value='';mUser.value=true;
}
async function saveUser(){if(!eUser.value.name){mErr.value='Name required';return;}if(!eUser.value._id&&!eUser.value.newPwd){mErr.value='Password required for new users';return;}saving.value=true;mErr.value='';try{if(!eUser.value.username||!eUser.value.username.trim()){throw new Error('Username required');}
    const body={...eUser.value,username:eUser.value.username.trim().toLowerCase()};delete body.effectivePermissions;
    if(body._id)await api('PUT','/auth/users/'+body._id,{...body,newPassword:body.newPwd||undefined});else await api('POST','/auth/users',{...body,password:body.newPwd});
    mUser.value=false;loadUsers();if(body._id===me.value?._id)refreshMe();}catch(e){mErr.value=e.message;}saving.value=false;}
async function disableUser(id){if(!confirm('Disable this user? They can no longer sign in, but everything they did stays.'))return;try{await api('PUT','/auth/users/'+id,{active:false});loadUsers();}catch(e){alert(e.message);}}
async function enableUser(id){try{await api('PUT','/auth/users/'+id,{active:true});loadUsers();}catch(e){alert(e.message);}}
async function deleteUser(u){
  if(!confirm('Delete user "'+u.name+'" ('+u.username+') permanently? This can\'t be undone. To only stop them signing in, use Disable.'))return;
  try{await api('DELETE','/auth/users/'+u._id);loadUsers();}catch(e){alert(e.message);}
}

// ── CASH ACCOUNT LEDGER ────────────────────────────────────────────────────
async function viewCashLedger(a){cashLedgerAcc.value=a;cashLedFr.value='';cashLedTo.value='';await loadCashLedger();}
async function loadCashLedger(){
  if(!cashLedgerAcc.value)return;
  try{
    let q='';
    if(cashLedFr.value)q+='from='+cashLedFr.value;
    if(cashLedTo.value)q+=(q?'&':'')+'to='+cashLedTo.value;
    const r=await api('GET','/cash-accounts/'+(cashLedgerAcc.value?._id||cashLedgerAcc.value)+'/ledger'+(q?'?'+q:''));
    cashLedRows.value=r.rows||[];
  }catch(e){alert(e.message);}
}

// ── INVOICE TYPE TAX CONFIG ────────────────────────────────────────────────
function addTaxToInvType(code){
  if(!code)return;
  const t=txRates.value.find(t=>t.code===code);
  if(!t)return;
  if(!eInvType.value.taxConfig)eInvType.value.taxConfig=[];
  eInvType.value.taxConfig.push({taxCode:t.code,taxName:t.name,rate:t.rate,creditable:t.creditable||false,mode:'always'});
}

// When invoice type is selected, load its tax config onto the invoice
function applyInvTypeTaxConfig(typeId){
  const t=invTypes.value.find(t=>t._id===typeId);
  if(!t||!(t.taxConfig&&t.taxConfig.length)){
    // the old type's taxes come off the lines (applyInvTaxes still knows them), then forget them
    const had=nInv.value.invTypeTaxConfig||[];
    if(had.length&&nInv.value.items.length){const codes=new Set(had.map(tc=>tc.taxCode));for(const it of nInv.value.items)it.taxLines=(it.taxLines||[]).filter(tl=>!codes.has(tl.taxCode));}
    nInv.value.invTypeTaxConfig=[];
    nInv.value.toggledTaxes={};
    // a Tax Invoice that only came from the old type goes back to Standard
    if(nInv.value.typeMadeTaxInvoice){nInv.value.taxInvoice=false;nInv.value.typeMadeTaxInvoice=false;}
    applyInvTaxes();
    return;
  }
  // taxes of a type picked before come off first
  const prev=new Set((nInv.value.invTypeTaxConfig||[]).map(tc=>tc.taxCode));
  if(prev.size)for(const it of nInv.value.items)it.taxLines=(it.taxLines||[]).filter(tl=>!prev.has(tl.taxCode)||(t.taxConfig||[]).some(tc=>tc.taxCode===tl.taxCode));
  nInv.value.invTypeTaxConfig=t.taxConfig;
  // Default: toggle-mode taxes start OFF
  const toggled={};
  for(const tc of t.taxConfig){
    if(tc.mode==='toggle')toggled[tc.taxCode]=false;
  }
  nInv.value.toggledTaxes=toggled;
  // A type with "Always" taxes makes the bill a Tax Invoice, so its taxes go on the lines
  // (the Standard button still takes them off). A type with none puts back a Tax Invoice it made.
  if(t.taxConfig.some(tc=>tc.mode==='always')){if(!nInv.value.taxInvoice){nInv.value.taxInvoice=true;nInv.value.typeMadeTaxInvoice=true;}}
  else if(nInv.value.typeMadeTaxInvoice){nInv.value.taxInvoice=false;nInv.value.typeMadeTaxInvoice=false;}
  // Apply to any existing items (e.g. if user added items first then changed type)
  applyInvTypeTaxesToItems();
}

function toggleInvTypeTax(code){
  nInv.value.toggledTaxes[code]=!nInv.value.toggledTaxes[code];
  applyInvTaxes();
}
// (kept for older callers)
function applyInvTypeTaxesToItems(){applyInvTaxes();}


// ── INVOICE DETAIL ─────────────────────────────────────────────────────────
function openInvDetail(inv){invDet.value={...inv};mInvDetail.value=true;loadInvPays();loadBillCns();}
// The bill's payments: invoice ones can be undone here; others say where they are undone
const invPays=ref([]);
async function loadInvPays(){invPays.value=[];if(!invDet.value||invDet.value.type!=='invoice')return;
  try{invPays.value=await api('GET','/invoices/'+invDet.value._id+'/payments');}catch(e){}}
async function undoInvPay(p){
  const also=(p.also||[]).length?'\n\nPaid on top of the bill with it, and removed too (the money comes back out of '+p.how+'):\n• '+p.also.join('\n• '):'';
  if(!confirm('Undo this payment of '+f(p.amount)+' ('+p.how+')?\n\n'+(p.how.startsWith('cheque')?'The cheque is removed from Cheques':'The money comes back out of '+p.how)+', and '+invDet.value.invoiceNo+' owes it again.'+also))return;
  try{invDet.value=await api('DELETE','/invoices/'+invDet.value._id+'/payments/'+p.id);loadInvPays();loadInvs();loadCas();loadBaccs();if((p.also||[]).length&&typeof loadHelds==='function')loadHelds();}catch(e){alert(e.message);}}

// ── DOCUMENT FLOW: Proforma → Invoice conversion ──────────────────
const converting=ref(false);
async function convertToInvoice(doc){
  if(!confirm(`Convert ${doc.invoiceNo} into a final Invoice? This cannot be undone.`))return;
  converting.value=true;
  try{
    const newInv=await api('POST','/invoices/'+doc._id+'/convert',{});
    mInvDetail.value=false;
    loadInvs();
    // Show the newly created invoice right away
    setTimeout(()=>openInvDetail(newInv),150);
  }catch(e){alert(e.message);}
  converting.value=false;
}

// ── DELIVERY: record partial/full delivery against an invoice's line items ─
const mDelivery=ref(false);const delivering=ref(false);const delItems=ref([]);const delDoc=ref({});
function openDeliveryModal(inv){
  delDoc.value=inv;
  delItems.value=(inv.items||[]).map(it=>{
    const pending=it.pendingQty!==undefined?it.pendingQty:(it.qty-(it.deliveredQty||0));
    return {_id:it._id,productName:it.productName,qty:it.qty,deliveredQty:it.deliveredQty||0,pendingQty:pending,deliverNow:pending};
  }).filter(it=>it.pendingQty>0);
  mDelivery.value=true;
}
async function saveDelivery(){
  delivering.value=true;
  try{
    const deliveries=delItems.value.filter(it=>it.deliverNow>0).map(it=>({itemId:it._id,qty:Number(it.deliverNow)}));
    if(!deliveries.length){alert('Enter a quantity to deliver for at least one item.');delivering.value=false;return;}
    const updated=await api('POST','/invoices/'+delDoc.value._id+'/deliver',{deliveries});
    mDelivery.value=false;
    loadInvs();
    // the bill opens with its delivery notes, the new one first in line to print
    invDet.value=updated;mInvDetail.value=true;loadInvPays();
  }catch(e){alert(e.message);}
  delivering.value=false;
}

// ── DELIVERY NOTES: one per delivery (all lines handed over at the same time), printed customer + office copy ──
// A bill's deliveries are its lines' delivery records, grouped by when they happened; numbered DN-<bill>-1, -2…
function deliveryNotes(inv){
  const items=inv&&inv.items||[];const keys=new Map();
  for(const it of items)for(const d of it.deliveries||[]){const k=new Date(d.date).toISOString();if(!keys.has(k))keys.set(k,new Date(d.date));}
  const order=[...keys.keys()].sort();
  return order.map((k,ix)=>{
    const lines=items.map(it=>{const ds=it.deliveries||[];
      const now=ds.filter(d=>new Date(d.date).toISOString()===k).reduce((t,d)=>t+n(d.qty),0);
      const before=ds.filter(d=>new Date(d.date).toISOString()<k).reduce((t,d)=>t+n(d.qty),0);
      return {name:it.productName,sku:it.sku||'',unit:it.unit||'',qty:n(it.qty),before,now,left:Math.max(0,n(it.qty)-before-now)};});
    return {key:k,date:keys.get(k),no:'DN-'+inv.invoiceNo+'-'+(ix+1),lines:lines.filter(l=>l.now>0||l.left>0||l.before>0),
      itemsNow:lines.filter(l=>l.now>0).length,last:ix===order.length-1};});
}
function printDeliveryNote(inv,dn){
  if(!dn){const all=deliveryNotes(inv);dn=all[all.length-1];}
  if(!dn){alert('Nothing has been delivered on this bill yet.');return;}
  const c=coSettings.value||{};const e=tbEsc;const q=v=>String(Math.round(n(v)*1000)/1000);
  const td='padding:6px 8px;border:1px solid #999;',tdr=td+'text-align:right;';
  const rows=dn.lines.map((l,i)=>'<tr'+(l.now>0?'':' style="color:#888"')+'><td style="'+td+'">'+(i+1)+'</td><td style="'+td+'">'+e(l.name)+(l.sku?'<div style="font-size:10px;color:#777">'+e(l.sku)+'</div>':'')+'</td><td style="'+td+'">'+e(l.unit)+'</td>'+
    '<td style="'+tdr+'">'+q(l.qty)+'</td><td style="'+tdr+'">'+q(l.before)+'</td><td style="'+tdr+'font-weight:700;font-size:14px">'+q(l.now)+'</td><td style="'+tdr+'">'+q(l.left)+'</td></tr>').join('');
  const pending=dn.lines.some(l=>l.left>0);
  const logo=c.logoData&&/^data:image\//.test(c.logoData)?'<img src="'+e(c.logoData)+'" style="max-height:50px;max-width:170px;float:right">':'';
  const copy=label=>'<div style="min-height:270mm;display:flex;flex-direction:column;font-size:12px;color:#111">'+logo+
    '<div style="font-size:18px;font-weight:700">'+e(c.companyName||'')+'</div><div style="color:#444">'+[c.address,c.phone,c.email].filter(Boolean).map(e).join(' · ')+'</div>'+
    '<div style="clear:both;display:flex;justify-content:space-between;align-items:flex-end;margin:14px 0 10px;border-bottom:2px solid #204d4a;padding-bottom:6px">'+
      '<div style="font-size:22px;font-weight:700;color:#204d4a;letter-spacing:1px">DELIVERY NOTE</div><div style="font-weight:700;border:1px solid #204d4a;padding:3px 10px;border-radius:4px">'+e(label)+'</div></div>'+
    '<table style="width:100%;margin-bottom:12px;font-size:12px"><tr><td style="vertical-align:top;width:55%"><div style="color:#666;font-size:10px;text-transform:uppercase">Deliver to</div>'+
      '<div style="font-weight:700;font-size:14px">'+e(inv.customerName||'Walk-in Customer')+'</div>'+[inv.customerAddress,inv.customerPhone].filter(Boolean).map(x=>'<div>'+e(x)+'</div>').join('')+(inv.placeOfSupply?'<div>Place: '+e(inv.placeOfSupply)+'</div>':'')+'</td>'+
      '<td style="vertical-align:top;text-align:right"><div><span style="color:#666">Delivery note:</span> <strong>'+e(dn.no)+'</strong></div><div><span style="color:#666">Date:</span> '+e(fd(dn.date))+'</div>'+
      '<div><span style="color:#666">Bill no:</span> '+e(inv.invoiceNo)+'</div><div><span style="color:#666">Bill date:</span> '+e(fd(inv.date))+'</div></td></tr></table>'+
    '<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:#eef3f2">'+['#','Item','Unit',['Ordered',1],['Delivered before',1],['Delivered now',1],['Still to deliver',1]].map(h=>Array.isArray(h)?'<th style="'+tdr+'">'+h[0]+'</th>':'<th style="'+td+'text-align:left">'+h+'</th>').join('')+'</tr></thead><tbody>'+rows+'</tbody></table>'+
    (pending?'<div style="margin-top:8px;color:#a15c00">Items still to deliver will follow on a later delivery note.</div>':'<div style="margin-top:8px;color:#1b6b3a">This completes the delivery of this bill.</div>')+
    '<div style="flex:1"></div><div style="display:flex;gap:30px;margin-top:40px">'+['Delivered by','Vehicle no.','Received by (name & signature)'].map(s=>'<div style="flex:1;border-top:1px solid #333;padding-top:4px;font-size:11px;color:#444">'+s+'</div>').join('')+'</div>'+
    '<div style="font-size:10px;color:#777;margin-top:10px">Received the above goods in good order and condition.</div></div>';
  openPrintWindow('Delivery Note '+dn.no,copy('CUSTOMER COPY')+'<div style="page-break-before:always"></div>'+copy('OFFICE COPY'));
}
// Purchases list: paid / partial / unpaid from what is paid; Completed = goods received and nothing owed
const poPayState=p=>n(p.total)>0&&n(p.total)-n(p.paid)<=0.009?'paid':n(p.paid)>0?'partial':'unpaid';
const poDone=p=>!!p.goodsReceived&&poPayState(p)==='paid';
// Prices that include tax, saved before the tax was split out of them: their tax shows 0 — work it out again
const poNeedsTaxRecalc=po=>!!po&&!!po.taxInclusive&&!(n(po.taxAmount)>0)&&(po.items||[]).some(i=>(i.taxLines||[]).length);
async function recalcPoTaxes(){
  if(!confirm('Work out the taxes on this purchase again?\n\nThe prices include tax, so the tax is split out of them. The total, payments and the supplier\'s balance stay the same.'))return;
  saving.value=true;
  try{poDet.value=await api('PATCH','/purchases/'+poDet.value._id+'/recalc-taxes');loadPOs();}catch(e){alert(e.message);}
  saving.value=false;}
// A tax on this purchase claimable or not (fixing a mistake in Tax Rates afterwards)
async function setPoTaxClaim(t){
  const to=!t.claimable;
  if(!confirm((to?'Make '+t.taxCode+' claimable on this purchase?\n\nIt moves to the tax account and comes out of the cost of the goods.':
    'Make '+t.taxCode+' NOT claimable on this purchase?\n\nIt goes into the cost of the goods.')+' The purchase\'s entries are posted again; payments stay as they are.'))return;
  saving.value=true;
  try{poDet.value=await api('PATCH','/purchases/'+poDet.value._id+'/tax-claim',{taxCode:t.taxCode,claimable:to});loadPOs();}catch(e){alert(e.message);}
  saving.value=false;}
// ── PO DETAIL: Payment Stages + Goods Received ────────────────────────────
async function finalizePO(){
  if(!confirm('Lock the items and extra costs on this purchase? Payments and goods received can still be added.'))return;
  try{
    const updated=await api('PATCH','/purchases/'+poDet.value._id+'/finalize');
    poDet.value={...updated};loadPOs();
  }catch(e){alert(e.message);}
}
async function savePONotes(){
  try{await api('PUT','/purchases/'+poDet.value._id,{notes:poDet.value.notes});}catch(e){alert('Notes not saved: '+e.message);}
}
// ── PO DETAIL EDITING ───────────────────────────────────────────────────────
async function poDetSrchProds(){
  if(!poDetSrch.value.trim()){poDetSrchRes.value=[];return;}
  try{if(!supps.value.length)await loadSupps();poDetSrchRes.value=suppBrandsFirst(await api('GET','/products?search='+encodeURIComponent(poDetSrch.value)+'&limit=12'),poDet.value.supplier).slice(0,8);}catch(e){}
}
function poDetAddItem(p){
  const isImp=poDet.value.purchaseType==='import';
  poDet.value.items.push({product:p._id,productName:p.name,sku:p.sku||'',qty:1,unit:p.unit||'pcs',
    unitCostForeign:isImp?0:p.costPrice,unitCost:p.costPrice,
    taxLines:[],taxAmount:0,lineSubtotal:0,lineTotal:0,landingCostShare:0,finalUnitCost:0,...poLooseFields(p)});
  poDetSrch.value='';poDetSrchRes.value=[];calcPoDet();
}
function poDetAddManualItem(){
  poDet.value.items.push({product:null,productName:'',sku:'',qty:1,unit:'pcs',
    unitCostForeign:0,unitCost:0,taxLines:[],taxAmount:0,lineSubtotal:0,lineTotal:0});
  calcPoDet();
}
function poDetRemoveItem(i){poDet.value.items.splice(i,1);calcPoDet();}
function poDetAddLC(){
  poDet.value.landingCosts.push({description:'',currency:'LKR',amountForeign:0,amount:0,taxLines:[],taxAmount:0,totalAmount:0,isImportTax:false});
  calcPoDet();
}
function poDetRemoveLC(i){poDet.value.landingCosts.splice(i,1);calcPoDet();}
function calcPoDet(){try{
  const isImp=poDet.value.purchaseType==='import';
  const er=isImp?(poDet.value.exchangeRate||1):1;
  let subF=0,subL=0,totTax=0,lcNet=0,lcTax=0;
  for(const item of poDet.value.items){
    if(isImp)item.unitCost=(item.unitCostForeign||0)*er;
    item.lineSubtotal=n(item.qty)*n(item.unitCost);
    subF+=(item.qty||0)*(item.unitCostForeign||0);
    let it=0;
    // prices that include tax: the tax is split out of the price (as the server does)
    const incl=!!poDet.value.taxInclusive&&item.taxLines?.length;const net=incl?n(item.lineSubtotal)/(1+item.taxLines.reduce((s,tl)=>s+n(tl.rate),0)/100):n(item.lineSubtotal);
    if(item.taxLines?.length){item.taxLines=item.taxLines.map(tl=>{const a=net*(n(tl.rate)/100);it+=a;return{...tl,amount:a};});}
    item.taxAmount=it;item.lineTotal=incl?item.lineSubtotal:item.lineSubtotal+it;totTax+=it;subL+=net;
  }
  for(const lc of poDet.value.landingCosts){
    if(!lc.kind&&lc.currency&&lc.currency!=='LKR'&&lc.amountForeign)lc.amount=lc.amountForeign*er;
    if(!lcDirect(lc))lcNet+=n(lc.amount);
  }
  poDet.value.subtotalForeign=subF;poDet.value.subtotal=subL;poDet.value.taxAmount=totTax;
  poDet.value.landingCostTotal=lcNet;poDet.value.landingTaxTotal=lcTax;
  poDet.value.total=subL+totTax+lcNet+lcTax;
  poDet.value.balance=poDet.value.total-(poDet.value.paid||0);
}catch(e){console.error('calcPoDet error:',e);}}
async function savePoDetItems(){
  if(poDet.value.isFinalized)return;
  if(poDet.value.purchaseType==='import')rememberFxRate(poDet.value.currency,poDet.value.exchangeRate);
  try{
    const updated=await api('PUT','/purchases/'+poDet.value._id,{
      items:poDet.value.items,
      landingCosts:poDet.value.landingCosts,
      taxInclusive:!!poDet.value.taxInclusive,
      ...(poDet.value.purchaseType==='import'?{exchangeRate:n(poDet.value.exchangeRate),currency:poDet.value.currency||'USD'}:{}),
      subtotal:poDet.value.subtotal,
      taxAmount:poDet.value.taxAmount,
      landingCostTotal:poDet.value.landingCostTotal,
      landingTaxTotal:poDet.value.landingTaxTotal||0,
      total:poDet.value.total,
    });
    poDet.value={...updated};
    loadPOs();
    alert('Items saved ✓');
  }catch(e){alert(e.message);}
}
const calcPodet=calcPoDet;

function poDetAddTaxToItem(item,code){
  if(!item.taxLines)item.taxLines=[];
  if(!code||item.taxLines.some(tl=>tl.taxCode===code))return;
  const tr=txRates.value.find(t=>t.code===code);
  if(!tr)return;
  item.taxLines.push({taxCode:tr.code,taxName:tr.name,rate:tr.rate,amount:0});
  calcPodet();
}
function openPODetail(po){
  poDet.value={...po,taxInclusive:!!po.taxInclusive,currency:po.currency||'USD',items:(po.items||[]).map(i=>({...i,taxLines:[...(i.taxLines||[])]}))};poPayOpen.value=false;loadTxRates();
  const today2=ymd(new Date());
  newStage.value={kind:'new',linkMode:'bank',taxCode:'',taxAmount:'',taxClaim:true,amount:0,date:today2,paymentMode:'bank',description:'',reference:'',cashAccount:'',bankAccount:'',billNo:po.supplierBillNo||''};poLinkable.value=[];
  loadCas();loadBaccs();
  mPODetail.value=true;
}
// ── Payments made before StoreOS, and payments already recorded, on a PO ──
const poLinkable=ref([]),poLinkLoading=ref(false);
async function loadPoLinkable(){poLinkLoading.value=true;poLinkable.value=[];
  try{poLinkable.value=await api('GET','/purchases/'+poDet.value._id+'/linkable?mode='+newStage.value.linkMode);}catch(e){alert(e.message);}
  poLinkLoading.value=false;}
async function savePrevPay(){const x=newStage.value;
  if(!(n(x.amount)>0)){alert('Enter the amount');return;}
  if(!x.date){alert('Enter the date it was paid');return;}
  if(!String(x.billNo||'').trim()){alert('Enter the supplier\'s bill number');return;}
  if(x.taxCode&&!(n(x.taxAmount)>0)){alert('Enter the tax amount (or choose No tax)');return;}
  saving.value=true;
  try{const u=await api('POST','/purchases/'+poDet.value._id+'/previous-payment',{date:x.date,amount:n(x.amount),billNo:String(x.billNo).trim(),description:x.description,
      taxCode:x.taxCode,taxAmount:x.taxCode?n(x.taxAmount):0,taxClaim:!!x.taxClaim});
    poDet.value={...u};poPayOpen.value=false;newStage.value={...newStage.value,amount:0,taxCode:'',taxAmount:'',description:''};loadPOs();}catch(e){alert(e.message);}
  saving.value=false;}
async function linkPoPay(x){
  if(!String(newStage.value.billNo||'').trim()){alert('Enter the supplier\'s bill number first');return;}
  if(!confirm('Link '+f(x.amount)+' ('+x.description+') to '+poDet.value.purchaseNo+'?\n\nNo money moves again; it now pays this order.'))return;
  saving.value=true;
  try{const u=await api('POST','/purchases/'+poDet.value._id+'/link-payment',{refType:x.refType,refId:x.refId,billNo:String(newStage.value.billNo).trim()});
    poDet.value={...u};poPayOpen.value=false;loadPOs();}catch(e){alert(e.message);}
  saving.value=false;}
async function savePayStage(){
  if(!newStage.value.amount||newStage.value.amount<=0){alert('Enter amount');return;}
  {const pe=payAccountErr(newStage.value.paymentMode,newStage.value.cashAccount,newStage.value.bankAccount,newStage.value.reference,'out');if(pe){alert(pe==='Enter the cheque number'?'Enter the cheque number in Reference':pe);return;}}
  if(newStage.value.paymentMode==='cheque'&&!newStage.value.bankAccount){alert('Choose the bank account the cheque is drawn on');return;}
  if(!String(newStage.value.billNo||'').trim()){alert('Enter the supplier\'s bill number this payment is for');return;}
  saving.value=true;
  try{
    const d={...newStage.value};
    if(!d.cashAccount)delete d.cashAccount;
    if(!d.bankAccount)delete d.bankAccount;
    const updated=await api('POST','/purchases/'+poDet.value._id+'/payment-stage',d);
    poDet.value={...updated};
    // Reset form but keep settings
    newStage.value={...newStage.value,amount:0,description:'',reference:'',billNo:updated.supplierBillNo||newStage.value.billNo};
    poPayOpen.value=false;loadPOs();
  }catch(e){alert(e.message);}
  saving.value=false;
}
async function delPayStage(stageId){
  const st=(poDet.value.paymentStages||[]).find(x=>x._id===stageId)||{};
  if(!confirm(st.linked?'Undo this link? The payment goes back to how it was recorded before (nothing is deleted, no money moves).'
    :st.previous?'Remove this previous payment? The order owes it again.':'Remove this payment?'))return;
  try{
    const updated=await api('DELETE','/purchases/'+poDet.value._id+'/payment-stage/'+stageId);
    poDet.value={...updated};
    loadPOs();
  }catch(e){alert(e.message);}
}
async function toggleGoodsReceived(){
  const newVal=!poDet.value.goodsReceived;
  const label=newVal?'Mark goods as RECEIVED?':'Mark goods as NOT yet received?';
  if(!confirm(label))return;
  try{
    const updated=await api('PATCH','/purchases/'+poDet.value._id+'/goods-received',{received:newVal,date:ymd(new Date())});
    poDet.value={...updated};
    loadPOs();
  }catch(e){alert(e.message);}
}


// ── PURCHASE IN STEPS: progress, goods received, extra costs, timeline ─────
const poPayOpen=ref(false);
const poOrderedQty=computed(()=>(poDet.value.items||[]).reduce((s,i)=>s+n(i.qty),0));
const poReceivedQty=computed(()=>(poDet.value.items||[]).reduce((s,i)=>s+n(i.receivedQty),0));
const poPaidPct=computed(()=>{const t=n(poDet.value.total);return t>0?Math.min(100,Math.round(n(poDet.value.paid)/t*100)):0;});
const mReceive=ref(false);const recvLines=ref([]);const recvDate=ref(today);const recvNote=ref('');
const recvBillNo=ref('');
function openReceive(){
  recvLines.value=(poDet.value.items||[]).map((it,i)=>({lineIndex:i,productName:it.productName,unit:it.unit||'',ordered:n(it.qty),received:n(it.receivedQty),now:Math.max(0,n(it.qty)-n(it.receivedQty))}));
  recvDate.value=today;recvNote.value='';recvBillNo.value=poDet.value.supplierBillNo||'';mErr.value='';mReceive.value=true;
}
async function saveReceive(){
  const lines=recvLines.value.filter(l=>n(l.now)>0).map(l=>({lineIndex:l.lineIndex,qty:n(l.now)}));
  if(!lines.length){mErr.value='Enter a quantity for at least one item';return;}
  const over=recvLines.value.find(l=>n(l.now)>l.ordered-l.received+1e-9);
  if(over){mErr.value=over.productName+': only '+(over.ordered-over.received)+' still to receive';return;}
  if(!String(recvBillNo.value||'').trim()){mErr.value='Enter the supplier\'s bill number the goods came with';return;}
  saving.value=true;mErr.value='';
  try{poDet.value=await api('POST','/purchases/'+poDet.value._id+'/receipts',{date:recvDate.value,note:recvNote.value,billNo:String(recvBillNo.value).trim(),lines});
    if(!String(newStage.value.billNo||'').trim())newStage.value.billNo=poDet.value.supplierBillNo||'';mReceive.value=false;loadPOs();if(prods.value.length)loadProds();}
  catch(e){mErr.value=e.message;}
  saving.value=false;
}
async function delReceipt(rc){
  if(!confirm('Undo this goods-received entry? The stock it added will be taken back out.'))return;
  try{poDet.value=await api('DELETE','/purchases/'+poDet.value._id+'/receipts/'+rc._id);loadPOs();if(prods.value.length)loadProds();}
  catch(e){alert(e.message);}
}
const mExtraCost=ref(false);const eCost=ref({});
// Taxes you can put on a purchase / extra cost: input or both, for purchases, imports or all
const purchaseTaxes=computed(()=>txRates.value.filter(t=>['input','both'].includes(t.type)&&['purchases','imports','all'].includes(t.appliesTo)));
// Same sums the server does (routes/purchases.js extraCostRow); the server's figures win on save.
// A notice line linked to a tax: claimable or not comes from Tax Rates (the server decides the same way)
const ecLineClaim=p=>{const t=txRates.value.find(x=>x.code===p.taxCode);return!!(t&&t.creditable);};
function lcPreview(c){
  const r2=x=>Math.round(x*100)/100;
  if(c.kind==='tax'&&c.mode==='notice'){
    const ls=(c.parts||[]).filter(p=>n(p.amount)>0);
    const base=r2(ls.filter(p=>!p.taxCode).reduce((s,p)=>s+n(p.amount),0)),tax=r2(ls.filter(p=>p.taxCode).reduce((s,p)=>s+n(p.amount),0));
    const claimTax=r2(ls.filter(p=>p.taxCode&&ecLineClaim(p)).reduce((s,p)=>s+n(p.amount),0));
    return{base,tax,total:r2(base+tax),landed:r2(base+tax-claimTax),claimTax};
  }
  const ent=n(c.entered);
  const mode=c.kind==='tax'?'tax':(c.taxMode||'none');const rate=n(c.taxRate);
  let base=ent,tax=0;
  if(mode==='included'){tax=r2(ent*rate/(100+rate));base=r2(ent-tax);}
  else if(mode==='added'){tax=r2(ent*rate/100);}
  else if(mode==='tax'){base=0;tax=ent;}
  const claim=tax?!!c.claimable:false;const add=c.kind==='tax'&&claim?false:c.addToCost!==false;
  return{base,tax,total:r2(base+tax),landed:add?r2(base+(claim?0:tax)):0};
}
const ecPrev=computed(()=>lcPreview(eCost.value));
const ecRate=computed(()=>{const p=mExtraCost.value&&eCost.value.target==='new'?nPO.value:poDet.value;return p&&p.purchaseType==='import'?(n(p.exchangeRate)||1):1;});
const ecCurrency=computed(()=>{const p=eCost.value.target==='new'?nPO.value:poDet.value;return p&&p.purchaseType==='import'?(p.currency||'USD'):'';});
function openExtraCost(target){
  eCost.value={target:target||'det',kind:'',description:'',entered:'',currency:'LKR',amountForeign:'',date:target==='new'?(nPO.value.date||today):today,taxMode:'none',taxCode:'',taxRate:'',claimable:true,addToCost:true,
    costAccount:coSettings.value.defaultLandingCostAccount||'Landing Costs',method:'value',payMode:'owe',cashAccount:'',bankAccount:''};
  mErr.value='';loadTxRates();loadCas();loadBaccs();loadImportTaxes();if(!ledgerAccs.value.length)loadLedgerAccs();mExtraCost.value=true;
}
// "A tax I paid" from a Customs assessment notice: one line per import tax in your list (Setup → Tax Rates)
function ecNoticeMode(){const c=eCost.value;c.mode='notice';c.notice=c.notice||{customsRef:'',assessmentRef:'',declarant:''};
  if(!(c.parts||[]).length)c.parts=importTaxes.value.map(t=>({code:t.code,name:t.name,taxCode:t.taxCode||'',amount:''}));}
function ecAddLine(code){const c=eCost.value;const t=importTaxes.value.find(x=>x.code===code);if(!t)return;c.parts.push({code:t.code,name:t.name,taxCode:t.taxCode||'',amount:''});}
function ecPickKind(k){const c=eCost.value;c.kind=k;c.taxMode='none';c.taxCode='';c.addToCost=true;if(k==='tax'&&!c.description)c.description='';
  c.mode='';if(k==='tax'&&importTaxes.value.length)ecNoticeMode();}
function ecPickTax(){const c=eCost.value;const t=txRates.value.find(x=>x.code===c.taxCode);if(!t)return;c.taxRate=t.rate;c.claimable=!!t.creditable;if(c.kind==='tax')c.addToCost=!t.creditable;if(!c.description&&c.kind==='tax')c.description=t.name;}
function ecSetForeign(){const c=eCost.value;if(c.currency!=='LKR')c.entered=Math.round(n(c.amountForeign)*ecRate.value*100)/100;}
async function saveExtraCost(){
  const c=eCost.value;
  if(!c.kind){mErr.value='Choose: a cost, or a tax you paid';return;}
  if(c.kind==='tax'&&c.mode==='notice')return saveNoticeCost();
  if(!c.description){mErr.value=c.kind==='tax'?'Say what the tax is (e.g. Customs duty)':'Say what the cost is for';return;}
  if(!(n(c.entered)>0)){mErr.value='Amount must be more than 0';return;}
  if((c.kind==='tax'||c.taxMode!=='none')&&!c.taxCode){mErr.value='Choose the tax';return;}
  if(c.payMode==='cash'&&!c.cashAccount){mErr.value='Select the cash account it was paid from';return;}
  if(c.payMode==='bank'&&!c.bankAccount){mErr.value='Select the bank account it was paid from';return;}
  const pv=lcPreview(c);
  const row={description:c.description,kind:c.kind,taxMode:c.kind==='tax'?'none':c.taxMode,entered:n(c.entered),currency:c.currency||'LKR',amountForeign:c.currency!=='LKR'?n(c.amountForeign):0,
    date:c.date,taxCode:(c.kind==='tax'||c.taxMode!=='none')?c.taxCode:'',taxRate:c.taxMode==='none'?undefined:n(c.taxRate),
    claimable:pv.tax?!!c.claimable:false,addToCost:c.kind==='tax'&&pv.tax&&c.claimable?false:c.addToCost!==false,costAccount:c.kind==='cost'?c.costAccount:'',method:c.method||'value',
    amount:pv.total,baseAmount:pv.base,taxAmount:pv.tax,landedAmount:pv.landed,
    payMode:c.payMode||'owe',cashAccount:c.payMode==='cash'?c.cashAccount:undefined,bankAccount:c.payMode==='bank'?c.bankAccount:undefined,
    moneyAccountName:c.payMode==='cash'?(cas.value.find(a=>a._id===c.cashAccount)||{}).name:c.payMode==='bank'?(baccs.value.find(a=>a._id===c.bankAccount)||{}).name:''};
  if(c.target==='new'){nPO.value.landingCosts.push(row);calcPO();mExtraCost.value=false;return;}
  saving.value=true;mErr.value='';
  try{
    const landingCosts=[...(poDet.value.landingCosts||[]),row];
    poDet.value=await api('PUT','/purchases/'+poDet.value._id,{landingCosts});mExtraCost.value=false;loadPOs();
  }catch(e){mErr.value=e.message;}
  saving.value=false;
}
async function saveNoticeCost(){
  const c=eCost.value;const ls=(c.parts||[]).filter(p=>n(p.amount)!==0);
  if(!ls.length){mErr.value='Enter the amount of at least one line from the notice';return;}
  for(const p of ls){if(n(p.amount)<0){mErr.value=p.name+' can\'t be below 0';return;}}
  if(c.payMode==='cash'&&!c.cashAccount){mErr.value='Select the cash account it was paid from';return;}
  if(c.payMode==='bank'&&!c.bankAccount){mErr.value='Select the bank account it was paid from';return;}
  const pv=lcPreview(c),nt=c.notice||{};
  const row={kind:'tax',description:String(c.description||'').trim()||('Customs assessment'+(nt.assessmentRef||nt.customsRef?' '+(nt.assessmentRef||nt.customsRef):'')),
    parts:ls.map(p=>({code:p.code,name:p.name,taxCode:p.taxCode||'',amount:Math.round(n(p.amount)*100)/100})),notice:{customsRef:nt.customsRef||'',assessmentRef:nt.assessmentRef||'',declarant:nt.declarant||''},
    taxMode:'none',entered:pv.total,currency:'LKR',date:c.date,method:c.method||'value',costAccount:pv.base?(coSettings.value.defaultLandingCostAccount||'Landing Costs'):'',
    amount:pv.total,baseAmount:pv.base,taxAmount:pv.tax,landedAmount:pv.landed,claimable:pv.tax>0&&pv.claimTax===pv.tax,addToCost:true,
    payMode:c.payMode||'owe',cashAccount:c.payMode==='cash'?c.cashAccount:undefined,bankAccount:c.payMode==='bank'?c.bankAccount:undefined,
    moneyAccountName:c.payMode==='cash'?(cas.value.find(a=>a._id===c.cashAccount)||{}).name:c.payMode==='bank'?(baccs.value.find(a=>a._id===c.bankAccount)||{}).name:''};
  if(c.target==='new'){nPO.value.landingCosts.push(row);calcPO();mExtraCost.value=false;return;}
  saving.value=true;mErr.value='';
  try{poDet.value=await api('PUT','/purchases/'+poDet.value._id,{landingCosts:[...(poDet.value.landingCosts||[]),row]});mExtraCost.value=false;loadPOs();}
  catch(e){mErr.value=e.message;}
  saving.value=false;
}
// A notice's lines in one line: "CID 344,093.00 · … · VAT 889,248.00 (to VAT, claimable)"
const lcParts=lc=>(lc.parts||[]).map(p=>(p.code||p.name)+' '+f(p.amount)+(p.taxCode?' (to '+p.taxCode+(p.claimable?', claimable':', not claimable')+')':'')).join(' · ');
// Paid straight from cash / bank: not part of what you owe the supplier
const lcDirect=lc=>!!lc.kind&&['cash','bank'].includes(lc.payMode);
// "Freight — 11,800.00 (VAT 1,800.00, claimable)"
function lcLabel(lc){
  if(!lc.kind)return lc.description+' — '+f(lc.amount);
  const paid=lcDirect(lc)?' · paid from '+(lc.moneyAccountName||lc.payMode):'';
  if(lc.kind==='tax'&&(lc.parts||[]).length)return lc.description+' — '+f(lc.amount)+' ('+[n(lc.amount)-n(lc.landedAmount)>0.004?f(n(lc.amount)-n(lc.landedAmount))+' claimable':'',n(lc.landedAmount)?f(lc.landedAmount)+' into the goods\' cost':''].filter(Boolean).join(', ')+')'+paid;
  if(lc.kind==='tax')return lc.description+' — '+f(lc.amount)+' ('+(lc.claimable?'claimable':(lc.addToCost?'not claimable, part of cost':'not claimable'))+')'+paid;
  return lc.description+' — '+f(lc.amount)+(lc.taxAmount?' ('+lc.taxCode+' '+f(lc.taxAmount)+', '+(lc.claimable?'claimable':'not claimable')+')':'')+paid;
}
async function delExtraCost(idx){
  const lc=(poDet.value.landingCosts||[])[idx];
  if(!lc||!confirm('Remove extra cost "'+lc.description+'" ('+f(lc.amount)+')?'+(lcDirect(lc)?' '+f(lc.amount)+' goes back into '+(lc.moneyAccountName||lc.payMode)+'.':'')))return;
  try{poDet.value=await api('PUT','/purchases/'+poDet.value._id,{landingCosts:poDet.value.landingCosts.filter((_,i)=>i!==idx)});loadPOs();}
  catch(e){alert(e.message);}
}
const poTimeline=computed(()=>{
  const po=poDet.value;const ev=[];
  const modeName={bank:'bank',cash:'cash',cheque:'cheque',endorsed:'endorsed cheque'};
  for(const st of (po.paymentStages||[]))
    ev.push({key:'p'+st._id,date:st.date,icon:st.previous?'🕘':st.linked?'🔗':'💰',text:(st.previous?'Paid before StoreOS — ':st.linked?'Linked payment — ':'Payment — ')+f(st.amount)+(st.previous?'':' — '+(modeName[st.paymentMode]||st.paymentMode))+(st.previous&&st.taxAmount?' · '+st.taxCode+' '+f(st.taxAmount)+(st.taxClaim?' (this month\'s tax statement)':' (not claimed here)'):''),
      sub:[st.billNo?'Supplier bill '+st.billNo:'',st.description,st.reference?'#'+st.reference:''].filter(Boolean).join(' · '),undo:perm('undoPayments')?()=>delPayStage(st._id):null,undoLabel:'Undo'});
  for(const rc of (po.receipts||[])){
    const qty=(rc.lines||[]).reduce((s,l)=>s+n(l.qty),0);
    ev.push({key:'r'+rc._id,date:rc.date,icon:'📦',text:'Goods received — '+qty+' items',
      sub:[rc.billNo?'Supplier bill '+rc.billNo:'',(rc.lines||[]).map(l=>((po.items||[])[l.lineIndex]?.productName||'line '+(l.lineIndex+1))+' '+l.qty).join(', '),rc.note].filter(Boolean).join(' · '),
      undo:perm('undoPayments')?()=>delReceipt(rc):null,undoLabel:'Undo'});
  }
  (po.landingCosts||[]).forEach((lc,i)=>ev.push({key:'c'+i,date:lc.date||po.date,icon:lc.kind==='tax'?'🧾':'🚚',text:(lc.kind==='tax'?'Tax paid — ':'Extra cost — ')+lcLabel(lc),
    sub:(lc.parts||[]).length?[lc.notice&&lc.notice.customsRef?'Customs ref '+lc.notice.customsRef:'',lc.notice&&lc.notice.declarant?'Agent '+lc.notice.declarant:'',lcParts(lc)].filter(Boolean).join(' · '):'',
    undo:po.isFinalized?null:()=>delExtraCost(i),undoLabel:'Remove'}));
  return ev.sort((a,b)=>new Date(b.date)-new Date(a.date));
});

// ── INVOICE RETURNS ─────────────────────────────────────────────────────────
function openReturn(inv){
  retInv.value={...inv};
  retItems.value=(inv.items||[]).map(item=>{
    const remaining = item.returnableQty!==undefined ? item.returnableQty : (item.qty-(item.returnedQty||0));
    return {
      ...item,
      invoicedQty: item.qty,   // original invoiced qty — shown in the "Invoiced" column
      origQty: remaining,      // remaining returnable qty — used for the max/ratio math below
      returnQty: remaining,    // default to returning everything still returnable
    };
  }).filter(item=>item.origQty>0); // hide lines that have already been fully returned
  retReason.value='';
  retDate.value=ymd(new Date());
  retRestock.value=true;
  mErr.value='';
  calcReturnTotal();
  mReturn.value=true;
}
function calcReturnTotal(){
  retTotal.value=retItems.value.reduce((s,item)=>{
    if(!item.returnQty||item.returnQty<=0)return s;
    const ratio=item.returnQty/item.invoicedQty;
    return s+(item.lineTotal||0)*ratio;
  },0);
}
async function saveReturn(){
  const itemsToReturn=retItems.value.filter(i=>i.returnQty>0).map(i=>({
    productName:i.productName, itemId:i._id, qty:i.returnQty
  }));
  if(!itemsToReturn.length){mErr.value='Select at least one item to return';return;}
  saving.value=true;mErr.value='';
  try{
    await api('POST','/invoices/'+retInv.value._id+'/return',{
      items:itemsToReturn, reason:retReason.value, date:retDate.value, restockItems:retRestock.value
    });
    mReturn.value=false;
    loadInvs();
    alert('Return processed. Credit note created — see Accounts → Credit Notes'+(perm('creditNotes')?' to refund it if the bill was paid.':'.'));
  }catch(e){mErr.value=e.message;}
  saving.value=false;
}

// ── CREDIT NOTES (Accounts → Credit Notes) ──────────────────────────────────
// Every return with its bill and customer, and how its money went back: taken off what was still owed on the
// bill, or refunded — cash, bank transfer, our cheque, kept as their credit, or used on another of their bills
const cns=ref([]);const cnTot=ref({});const cnF=ref({search:'',status:'',from:'',to:''});
async function loadCns(){try{const q=new URLSearchParams();for(const[k,v]of Object.entries(cnF.value))if(v)q.set(k,v);
  const r=await api('GET','/credit-notes?'+q.toString());cns.value=r.creditNotes||[];cnTot.value=r.totals||{};}catch(e){alert(e.message);}}
let _cnT=null;function cnSearch(){clearTimeout(_cnT);_cnT=setTimeout(loadCns,300);}
const CN_STS={due:['Refund due','bover'],refunded:['Refunded','bpaid'],offbill:['Taken off the bill','bpart']};
const cnSts=c=>CN_STS[c&&c.status]||['—',''];
const mCn=ref(false);const cnDet=ref(null);
async function openCn(c){try{cnDet.value=await api('GET','/credit-notes/'+(c&&c._id||c));mCn.value=true;}catch(e){alert(e.message);}}
// the bill's credit notes, in the bill's detail window
const billCns=ref([]);
async function loadBillCns(){billCns.value=[];const d=invDet.value;if(!d||d.type!=='invoice'||!(Number(d.credited)>0)||!perm('creditNotes'))return;
  try{billCns.value=(await api('GET','/credit-notes?bill='+d._id)).creditNotes||[];}catch(e){}}
async function openCnFromBill(c){mInvDetail.value=false;await openCn(c);}
async function openCnBill(){const d=cnDet.value;if(!d||!d.creditNoteFor)return;
  try{const b=await api('GET','/invoices/'+d.creditNoteFor);mCn.value=false;openInvDetail(b);}catch(e){alert(e.message);}}
const CN_HOW={cash:'Cash',bank:'Bank transfer',cheque:'Our cheque',credit:'Keep as their credit',bill:'Use on another bill'};
const mCnRef=ref(false);const cnRef=ref({});const cnRefErr=ref('');
function openCnRefund(){const d=cnDet.value;if(!d)return;
  cnRef.value={amount:d.due,date:today,paymentMode:'cash',cashAccount:(cas.value[0]||{})._id||'',bankAccount:(baccs.value[0]||{})._id||'',
    chequeNo:'',chequeDate:today,invoice:((d.openBills||[])[0]||{})._id||'',reference:'',note:''};
  cnRefErr.value='';loadCas();loadBaccs();mCnRef.value=true;}
const cnRefTarget=computed(()=>((cnDet.value&&cnDet.value.openBills)||[]).find(b=>b._id===cnRef.value.invoice)||null);
async function saveCnRefund(){const r=cnRef.value,d=cnDet.value;cnRefErr.value='';
  if(!(Number(r.amount)>0)){cnRefErr.value='Enter the amount to refund';return;}
  if(Number(r.amount)>d.due+0.004){cnRefErr.value='Only '+f(d.due)+' is due to refund';return;}
  if(r.paymentMode==='cash'&&!r.cashAccount){cnRefErr.value='Select the cash account';return;}
  if(['bank','cheque'].includes(r.paymentMode)&&!r.bankAccount){cnRefErr.value='Select the bank account';return;}
  if(r.paymentMode==='cheque'&&!String(r.chequeNo).trim()){cnRefErr.value='Enter the cheque number';return;}
  if(r.paymentMode==='bill'&&!r.invoice){cnRefErr.value='Pick the bill to use it on';return;}
  saving.value=true;
  try{await api('POST','/credit-notes/'+d._id+'/refunds',{...r,amount:Number(r.amount)});mCnRef.value=false;
    await openCn(d._id);loadCns();loadCas();loadBaccs();}
  catch(e){cnRefErr.value=e.message;}saving.value=false;}
async function undoCnRefund(rf){const d=cnDet.value;
  const back=rf.paymentMode==='credit'?'It comes off '+(rf.customerName||'their')+'\'s credit':rf.paymentMode==='bill'?(rf.appliedTo&&rf.appliedTo.invoiceNo||'The other bill')+' owes it again'
    :rf.paymentMode==='cheque'?'Cheque #'+rf.chequeNo+' is removed from Cheques':'The money goes back into '+rf.accountName;
  if(!confirm('Undo refund '+rf.receiptNo+' of '+f(rf.amount)+'?\n\n'+back+', and the credit is back on '+d.creditNoteForNo+' to refund again.'))return;
  try{await api('DELETE','/credit-notes/'+d._id+'/refunds/'+rf._id);await openCn(d._id);loadCns();loadCas();loadBaccs();}catch(e){alert(e.message);}}
async function delCn(){const d=cnDet.value;
  if(!confirm('Delete credit note '+d.invoiceNo+'?\n\nThe return is undone: '+f(d.total)+' goes back onto '+d.creditNoteForNo+(d.restocked?', and the returned stock comes off the shelf again':'')+'.'))return;
  try{await api('DELETE','/invoices/'+d._id);mCn.value=false;loadCns();}catch(e){alert(e.message);}}
function printCn(){if(!cnDet.value)return;mCn.value=false;printInvoice({...cnDet.value,taxInvoice:false});}
// Print titles: a credit note prints as one, with the bill it is for
const printTitle=(p,tax)=>p&&p.type==='credit_note'?'CREDIT NOTE':tax;

// ── RECONCILIATION ────────────────────────────────────────────────────────
const reconAccount=ref('');
const reconLines=ref([]);
const reconTab=ref('unreconciled');
const reconSuggestions=ref([]);
const reconBatchSuggestion=ref(null);
const reconSuggLoading=ref(false);
const reconLoading=ref(false);
const reconImporting=ref(false);
const reconSummary=ref({bookBalance:0,statementBalance:null,difference:null,statusCounts:{}});
const csvText=ref('');
const csvPreview=ref([]);
const csvMap=ref({dateCol:1,descCol:3,debitCol:6,creditCol:7,balanceCol:8});
const mReconImport=ref(false);
const mReconMatch=ref(false);
const mReconSplit=ref(false);
const mReconBankOnly=ref(false);
const reconActiveLine=ref(null);
const splitParts=ref([{kind:'invoice',refId:'',label:'',amount:0},{kind:'reimbursement',label:'Transport',amount:0,extraType:'reimbursement',extraLabel:'Transport'}]);
const splitInvSearch=ref('');
const splitInvResults=ref([]);
const bankOnlyKind=ref('expense');
const bankOnlyLabel=ref('Bank Charges');
const reconDifference=computed(()=>reconSummary.value.difference!=null?reconSummary.value.difference:0);
const splitTotal=computed(()=>splitParts.value.reduce((s,p)=>s+n(p.amount),0));
const splitBalanced=computed(()=>Math.abs(splitTotal.value-Math.abs((reconActiveLine.value?.amount)||0))<=0.02);

async function loadReconSummary(){if(!reconAccount.value)return;try{reconSummary.value=await api('GET','/reconciliation/summary?account='+reconAccount.value);}catch(e){}}
async function loadReconLines(){
  if(!reconAccount.value)return;
  reconLoading.value=true;
  try{reconLines.value=await api('GET','/reconciliation/lines?account='+reconAccount.value+'&status='+reconTab.value);await loadReconSummary();}catch(e){alert(e.message);}
  reconLoading.value=false;
}
async function importCsv(previewOnly){
  if(!reconAccount.value){alert('Select a bank account first');return;}
  if(!csvText.value.trim()){alert('Paste the CSV text first');return;}
  reconImporting.value=true;
  try{
    const r=await api('POST','/reconciliation/import',{bankAccountId:reconAccount.value,csvText:csvText.value,previewOnly:!!previewOnly});
    if(previewOnly){csvPreview.value=r.preview||[];}
    else{alert('Imported: '+r.imported+' rows. Duplicates skipped: '+r.skipped);csvText.value='';csvPreview.value=[];mReconImport.value=false;loadReconLines();}
  }catch(e){alert(e.message);}
  reconImporting.value=false;
}
async function openMatch(line){
  reconActiveLine.value=line;reconSuggestions.value=[];reconBatchSuggestion.value=null;
  reconSuggLoading.value=true;mReconMatch.value=true;
  try{const r=await api('GET','/reconciliation/'+line._id+'/suggestions');reconSuggestions.value=r.suggestions||[];reconBatchSuggestion.value=r.batchSuggestion||null;}catch(e){alert(e.message);}
  reconSuggLoading.value=false;
}
async function confirmMatch(matches,note){
  if(!reconActiveLine.value)return;
  saving.value=true;mErr.value='';
  try{
    await api('POST','/reconciliation/'+reconActiveLine.value._id+'/reconcile',{matches,note:note||''});
    mReconMatch.value=false;mReconSplit.value=false;mReconBankOnly.value=false;
    reconActiveLine.value=null;loadReconLines();
  }catch(e){mErr.value=e.message;}
  saving.value=false;
}
function acceptSuggestion(sugg){
  confirmMatch([{kind:sugg.kind,refId:sugg.refId,label:sugg.label,amount:sugg.amount}],'');
}
function acceptBatch(batch){
  const matches=batch.invoices.map(inv=>({kind:'invoice',refId:inv._id,label:inv.invoiceNo,amount:inv.paid}));
  confirmMatch(matches,'');
}
function splitLine(line){
  reconActiveLine.value=line;
  splitParts.value=[{kind:'invoice',refId:'',label:'',amount:0},{kind:'reimbursement',label:'Transport',amount:0,extraType:'reimbursement',extraLabel:'Transport'}];
  splitInvSearch.value='';splitInvResults.value=[];mErr.value='';mReconSplit.value=true;
}
async function srchSplitInv(){
  if(splitInvSearch.value.length<1)return;
  try{splitInvResults.value=await api('GET','/reconciliation/search-invoices?q='+encodeURIComponent(splitInvSearch.value));}catch(e){}
}
function pickSplitInv(inv){splitParts.value[0]={kind:'invoice',refId:inv._id,label:inv.invoiceNo,amount:inv.paid};splitInvSearch.value=inv.invoiceNo+' — '+inv.customerName;splitInvResults.value=[];}
async function saveSplit(){
  if(!splitBalanced.value){mErr.value='Parts must total '+f(Math.abs(reconActiveLine.value?.amount||0));return;}
  const matches=splitParts.value.map(p=>({kind:p.extraType||p.kind,refId:p.refId||undefined,label:p.label||p.extraLabel||'',amount:n(p.amount)}));
  await confirmMatch(matches,'');
}
function bookBankOnly(line){
  reconActiveLine.value=line;
  bankOnlyKind.value=line.direction==='debit'?'expense':'income';
  bankOnlyLabel.value=line.direction==='debit'?'Bank Charges':'Interest Income';
  mErr.value='';mReconBankOnly.value=true;
}
async function saveBookBankOnly(){
  if(!reconActiveLine.value)return;
  await confirmMatch([{kind:bankOnlyKind.value,label:bankOnlyLabel.value,amount:Math.abs(reconActiveLine.value.amount)}],'');
}
async function ignoreLine(line){
  if(!confirm('Ignore this line?'))return;
  try{await api('POST','/reconciliation/'+line._id+'/ignore',{note:'Ignored'});loadReconLines();}catch(e){alert(e.message);}
}
async function undoReconcile(line){
  if(!confirm('Undo reconciliation? Ledger entries created by this match will be reversed.'))return;
  try{await api('POST','/reconciliation/'+line._id+'/undo',{});loadReconLines();}catch(e){alert(e.message);}
}

function openReconForAccount(acc){
  reconAccount.value=acc._id;
  pg.value='recon';
  loadReconLines();
  loadReconSummary();
}

onMounted(()=>{if(tok.value){refreshMe().then(()=>{if(perm('dashboard'))loadDash();});loadTxRates();loadCas();loadInvTypes();loadLocs();loadSavedCats();loadCats();loadBrands();loadCoSettings();}});
// Held money left behind by an undone payment / deleted bill: take it back out of the till / bank
async function removeLeftoverHeld(h){
  if(!confirm('Remove '+h.heldNo+' ('+f(h.amount)+' held for '+h.purpose+', from '+h.invoiceNo+')?\n\nThe payment it came with is no longer on the bill, so this money is taken back out of '+h.received.map(r=>r.accountName).join(' and ')+'.'))return;
  try{await api('DELETE','/held-money/'+h._id);loadHelds();loadCas();loadBaccs();}catch(e){alert(e.message);}}
// ── Payments in several parts: each row has its own amount; the total received is their sum ──
// The saved data is unchanged (a total + the extra parts; part 1 = total - extras). Row 1's box edits
// part 1; editing / adding / removing another part moves the total by the same amount, so row 1 stays put.
function payRows(getTotal,setTotal,getExtras,onChange){
  const sumX=a=>(a||[]).reduce((t,x)=>t+n(x.amount),0);
  const first=computed({get:()=>Math.round((n(getTotal())-sumX(getExtras()))*100)/100,
    set:v=>{setTotal(v===''&&!sumX(getExtras())?'':Math.round((n(v)+sumX(getExtras()))*100)/100);onChange&&onChange();}});
  watch(()=>{const a=getExtras();return [a,sumX(a)];},(nv,ov)=>{
    const [a,sv]=nv,[oa,os]=ov||[];
    if(a!==oa&&os>0.004)return;          // a fresh window: the parts were cleared, not edited
    if(Math.abs(sv-(os||0))<0.0001)return;
    setTotal(Math.round((n(getTotal())+sv-(os||0))*100)/100);onChange&&onChange();});
  return first;
}
const invPay1=payRows(()=>nInv.value.paid,v=>{nInv.value.paid=v;},()=>nInv.value.extraPays,()=>calcInv());
const payPay1=payRows(()=>payAmt.value,v=>{payAmt.value=v;},()=>payExtra.value);
const pmPay1=payRows(()=>pmF.value.amount,v=>{pmF.value.amount=v;},()=>pmF.value&&pmF.value.extra,()=>pmAmountInput());
// A new row starts with what is still owed (if anything)
function addInvPayPart(){if(!nInv.value.extraPays)nInv.value.extraPays=[];const x=newPayPart('cheque');const left=Math.round((n(nInv.value.total)-n(nInv.value.paid))*100)/100;if(left>0.004)x.amount=left;nInv.value.extraPays.push(x);}
function addPayPart(){const x=newPayPart('cheque');const left=Math.round((n(payDoc.value&&payDoc.value.balance)-n(payAmt.value))*100)/100;if(left>0.004)x.amount=left;payExtra.value.push(x);}
function addPmPart(){if(!pmF.value.extra)pmF.value.extra=[];const x=newPayPart('cheque');const left=Math.round((pmRows.value.reduce((t,r)=>t+n(r.open),0)-n(pmF.value.amount))*100)/100;if(left>0.004&&pmRows.value.length)x.amount=left;pmF.value.extra.push(x);}

return{prodMargin,mCostBd,costBd,cbL,CB_METHOD,openCostBd,onInvDateChange,tok,removeLeftoverHeld,invPay1,payPay1,pmPay1,addPayPart,quickProdFor,me,lf,lerr,lding,spwd,pw,pwErr,pwOk,can,login,logout,changePw,
pg,saving,mErr,dash,prods,invs,invMore,invLoadingMore,pos,custs,supps,cats,txRates,allTxRates,taxRpt,users,invTypes,locs,
cas,xfers,exps,exSumm,expCats,baccs,btxs,btab,btf,chqs,chqf,
ledDays,trial,trialGrp,ledV,ledFr,ledTo,ledAccList,ledAcc,accLedRows,
txFr,txTo,txPeriod,setTxPeriod,txRange,txYear,txYears,curYear,curMonth,txMonthly,rpt,rptDate,rptTab,
psrch,ifilt,pofilt,docTypeFilt,exFrom,exTo,suppHist,stmtAcc,stmtFr,stmtTo,stmtRows,stmtInfo,
payDoc,payAmt,payMode,payCashAcc,payBankAcc,payChqNo,payDate,payExtra,payFirstPart,
iSrch,iSrchRes,iSrchLoading,poSrch,poSrchRes,invNoPreview,nInv,nPO,
mProd,mStk,mCust,mSupp,mSuppH,mCA,mXfer,mExp,mPay,mTxRate,mInvType,mLoc,mUser,mBAcc,mBTx,mStmt,mChq,mChqSts,mInv,mPO,
eProd,eStk,eCust,eSupp,eCA,eXfer,eExp,eTxRate,eInvType,eLoc,eUser,eBAcc,eBTx,eChq,chqStsData,PERM_GROUPS,applyRoleDefaults,
tdate,todayStr,lowStock,pendChq,f,invNet,fd,fdL,bp,bs,chqSC,chqDue,
openProd,addProdLoc,saveProd,delProd,openStk,saveStkAdj,saveLocStk,
previewInvNo,onInvTypeChange,openQuickProdDet,lineTotF,setLineTotF,togglePoLoose,poLooseHint,poLinkable,poLinkLoading,loadPoLinkable,savePrevPay,linkPoPay,poPayState,poDone,setPoTaxClaim,poNeedsTaxRecalc,recalcPoTaxes,recvBillNo,payBillNo,mSupPay,sp,spTotal,openSupPay,spFill,saveSupPay,invPays,undoInvPay,deliveryNotes,printDeliveryNote,undoXfer,invPeriod,setInvPeriod,stmtOpen,brecs,brecAll,mBrec,brecF,mBrecLink,brl,brecOpen,loadBrecs,openBrec,saveBrec,openBrecLink,brlTotal,brlCust,brlBillChoices,brlSuggest,useBrlSuggest,addBrlInvById,srchBrlInvs,addBrlInv,saveBrecLink,delBrecLink,delBrec,helds,heldAll,mHeldPay,heldPay,loadHelds,openHeldPay,saveHeldPay,delHeldPay,mOverpay,overpay,overpayErr,invOverpaid,confirmOverpay,askOverpay,toggleTaxInvoice,setInvDelivery,addInvPayPart,invFirstPart,invF,invSearchInput,clearInvFilters,invFiltered,invTotals,delivLabel,delivClass,printInvStatement,downloadInvStatement,openRptInvoice,onCustChange,srchProds,addFirstProd,addProdToInv,addTaxToLine,calcInv,openNewInv,saveInv,delInv,
srchProdsPO,addProdToPO,addTaxToPOLine,calcPO,openNewPO,savePO,
openCust,saveCust,mPm,pmC,pmTab,pmLoading,pmItems,pmRows,pmRefRows,pmHist,pmF,pmRf,pmHo,savePmPayout,addPmPart,pmFirstPart,pmAllCheque,newPayPart,pmAuto,pmAmtTyped,openPayment,pmSetMode,pmAmountInput,pmAutoOn,pmToggle,pmPayInput,pmPayAll,pmClear,pmApplied,pmTotalOwed,pmChange,pmRefTotal,savePmReceive,pmRefToggle,pmRefInput,savePmRefund,undoPmReceipt,delOpPay,openSupp,saveSupp,viewSuppHist,
suppBrandIn,suppBrandFilter,addSuppBrand,suppsShown,openCA,saveCA,openXfer,saveXfer,openExp,saveExp,delExp,openPay,savePay,
openBAcc,saveBAcc,delBAcc,openBankInOut,delBankEntry,mCashEntry,eCashEnt,openCashEntry,saveCashEntry2,bAccPreview,openBTx,saveBTx,delBTx,viewStmt,loadStmt,loadBTxs,mStockMovement,stockMovementData,viewStockMovement,mPODetail,poDet,newStage,openPODetail,savePayStage,delPayStage,toggleGoodsReceived,finalizePO,savePONotes,poPayOpen,poOrderedQty,poReceivedQty,poPaidPct,mReceive,recvLines,recvDate,recvNote,openReceive,saveReceive,delReceipt,mExtraCost,eCost,openExtraCost,saveExtraCost,delExtraCost,poTimeline,poFinFilt,poDetSrch,poDetSrchRes,poDetSrchProds,poDetAddItem,poDetAddManualItem,poDetRemoveItem,poDetAddLC,poDetRemoveLC,calcPodet:calcPoDet,savePoDetItems,poDetAddTaxToItem,mInvDetail,invDet,openInvDetail,converting,convertToInvoice,mDelivery,delivering,delItems,delDoc,openDeliveryModal,saveDelivery,mReturn,retInv,retItems,retTotal,retReason,retDate,retRestock,openReturn,calcReturnTotal,saveReturn,
openChq,saveChq,qChqSts,saveChqSts,delChq,loadProds,loadPOs,loadChqs,n,pickChqParty,mChqEnd,eEnd,endPOs,openEndorse,loadEndPOs,saveEndorse,reverseEndorse,payChqDate,payChqBank,payChqDrawer,
openTxRate,saveTxRate,disableTxRate,purchaseTaxes,lcDirect,ecPrev,ecRate,ecCurrency,ecPickKind,ecPickTax,ecSetForeign,lcLabel,mNewAcc,eNewAcc,newAccErr,txAccPick,saveNewAcc,
txAccs,txAccTo,txSettles,mTxPay,eTxPay,loadTxAccs,txBalLabel,openTxPay,saveTxPay,undoTxSettle,txAccStatement,openInvType,saveInvType,delInvType,mTaxDetail,taxDetailData,openTaxDetail,
cns,cnTot,cnF,loadCns,cnSearch,cnSts,mCn,cnDet,openCn,billCns,openCnFromBill,openCnBill,CN_HOW,mCnRef,cnRef,cnRefErr,openCnRefund,cnRefTarget,saveCnRefund,undoCnRefund,delCn,printCn,printTitle,
openLoc,saveLoc,openEditInv,saveEditInv,canEditInv,importTaxes,newImpTax,impTaxErr,loadImportTaxes,addImportTax,saveImportTax,delImportTax,ecNoticeMode,ecAddLine,ecLineClaim,lcParts,openUser,saveUser,disableUser,enableUser,deleteUser,perm,canPage,viewCashLedger,loadCashLedger,cashLedgerAcc,cashLedRows,cashLedFr,cashLedTo,selectedCashRow,mEditCashEntry,eCashEntry,editCashEntry,saveCashEntry,delCashEntry,addTaxToInvType,applyInvTypeTaxConfig,toggleInvTypeTax,
loadLed,loadAccLed,loadTaxRpt,loadTaxMonthly,loadRpt,expandedRptRows,toggleRptRow,loadInvs,loadExps,prodStockPreview,mCat,eCat,savedCats,pCatFilter,pBrandFilter,brandList,loadBrands,pTrackFilter,prodsShown,mStockSheet,ssOpt,ssBusy,openStockSheet,printStockSheet,downloadStockSheetCsv,mPStmt,pst,pstBalLabel,openPartyStmt,loadPartyStmt,pstWarn,printPartyStmt,downloadPartyStmtCsv,printTbDrill,downloadTbDrillCsv,printDailyReport,printTaxReport,downloadTaxReportCsv,printTaxMonthly,downloadTaxMonthlyCsv,printTxAccs,downloadTxAccsCsv,saveCat,delCat,prodsByCategory,openQuickProd,toggleLooseMode,
commitSummary,loadCommitSummary,proformaQty,undeliveredQty,onOrderQty,availForSale,mCommitDrill,commitDrillTitle,commitDrillRows,commitDrillKind,openCommitDrill,openCommitDrillDoc,
irdSettings,irdSettingsErr,savingIrd,loadIrdSettings,previewIrdNumber,saveIrdSettings,numStd,saveStdNumbering,invTypePreview,invTypeUsesIrd,irdPreviewShown,cycleLabel,
  isDark,toggleTheme,mCoSettings,coSettings,coSettingsOk,saveCoSettings,loadCoSettings,onLogoUpload,openReconForAccount,
  amountInWords,lineStockWarning,
  invoiceLayout,saveInvoiceLayout,layoutDragStart,layoutDragOver,layoutDrop,layoutMoveUp,layoutMoveDown,SECTION_LABELS,
  mPrintInv,printInv,printTpl,printColor,printShowTax,printShowNotes,printTaxRows,showLivePreview,invPreviewStyle,printInvoice,doPrint,
  tbTo,tbHealth,tbHealthOpen,mTbDrill,tbDrill,loadTbHealth,openLedgerSource,openTbAccount,tbCanOpen,tbDrCr,printTrialBalance,downloadTbCsv,ledgerAccs,mLedgerAcc,eLedgerAcc,mJournalEntry,eJournalEntry,openJournalEntry,saveJournalEntry,mQuickJournal,eQuickJournal,qjAccountGroups,openQuickJournal,onQJTypeChange,onQJDebitChange,onQJCreditChange,saveQuickJournal,mLedgerAccDetail,ledgerAccDetail,editLedgerEntry,delLedgerEntry,ledgerAccsByType,loadLedgerAccs,openLedgerAcc,saveLedgerAcc,delLedgerAcc,viewLedgerAcc,trialBalance,loadTrialBalance,expAccFilter,onLedgerAccChange,
  reconAccount,reconLines,reconTab,reconSuggestions,reconBatchSuggestion,reconSuggLoading,reconLoading,reconImporting,reconSummary,reconDifference,csvText,csvPreview,csvMap,mReconImport,mReconMatch,mReconSplit,mReconBankOnly,reconActiveLine,splitParts,splitInvSearch,splitInvResults,bankOnlyKind,bankOnlyLabel,splitTotal,splitBalanced,
  loadReconLines,loadReconSummary,importCsv,openMatch,confirmMatch,acceptSuggestion,acceptBatch,splitLine,srchSplitInv,pickSplitInv,saveSplit,bookBankOnly,saveBookBankOnly,ignoreLine,undoReconcile};
}});
// A screen that throws while drawing leaves Vue's page half-drawn or blank (a dark, black page).
// Log it, and offer a reload: full screen if the app went blank, otherwise a banner at the top.
// (Vue reports drawing errors as "render function", or as error code runtime-1 in its production build.)
app.config.errorHandler=(err,inst,info)=>{
  console.error('[StoreOS]',info,err);
  const drawing=/render|runtime-1$/.test(String(info||''));
  setTimeout(()=>{
    const root=document.getElementById('app');
    const blank=!root||!root.innerText.trim();
    if(!blank&&!drawing)return;
    const old=document.getElementById('sos-crash');
    if(old&&(!blank||old.dataset.full))return;
    if(old)old.remove();
    const box=document.createElement('div');box.id='sos-crash';
    const msg='<b>Something went wrong on this screen.</b> <span style="color:#8b949e">Reload to continue — anything not saved here will need to be entered again.</span>';
    if(blank){
      box.dataset.full='1';
      box.style.cssText='position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#0d1117;color:#e6edf3;font:14px system-ui,sans-serif;z-index:99999';
      box.innerHTML='<div style="text-align:center;max-width:380px;padding:20px;line-height:1.6">'+msg+'<div style="margin-top:16px"><button data-r style="padding:8px 18px;border-radius:6px;border:0;background:#f5a623;color:#111;font-weight:600;cursor:pointer">Reload</button></div></div>';
    }else{
      box.style.cssText='position:fixed;top:12px;left:50%;transform:translateX(-50%);max-width:calc(100% - 32px);display:flex;gap:12px;align-items:center;padding:10px 14px;border-radius:8px;background:#2d1b1b;border:1px solid #f85149;color:#e6edf3;font:13px system-ui,sans-serif;z-index:99999;box-shadow:0 6px 24px rgba(0,0,0,.5)';
      box.innerHTML='<div>'+msg+'</div><button data-r style="padding:6px 14px;border-radius:6px;border:0;background:#f5a623;color:#111;font-weight:600;cursor:pointer;white-space:nowrap">Reload</button><button data-x title="Dismiss" style="background:none;border:0;color:#8b949e;font-size:18px;cursor:pointer">×</button>';
      box.querySelector('[data-x]').onclick=()=>box.remove();
    }
    box.querySelector('[data-r]').onclick=()=>location.reload();
    document.body.appendChild(box);
  },0);
};
// One "paid from / received into" picker for every journal window (cash, bank, cheque or credit)
app.component('money-side',{
  props:{e:Object,cas:Array,baccs:Array,label:String,placeholder:String,creditLabel:String},
  methods:{f:n=>Number(n||0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})},
  template:`<div class="fr">
    <div class="fl"><label>{{label}}</label>
      <select v-model="e.paymentMethod" class="fc">
        <option value="">{{placeholder}}</option>
        <option value="cash">Cash</option>
        <option value="bank">Bank</option>
        <option value="cheque">Cheque</option>
        <option value="credit">{{creditLabel}}</option>
      </select>
    </div>
    <div class="fl" v-if="e.paymentMethod==='cash'"><label>Cash Account</label>
      <select v-model="e.cashAccount" class="fc">
        <option value="">— Select —</option>
        <option v-for="c in cas" :key="c._id" :value="c._id">{{c.name}} ({{f(c.currentBalance)}})</option>
      </select>
    </div>
    <div class="fl" v-if="e.paymentMethod==='bank'"><label>Bank Account</label>
      <select v-model="e.bankAccount" class="fc">
        <option value="">— Select —</option>
        <option v-for="b in baccs" :key="b._id" :value="b._id">{{b.name}} ({{f(b.currentBalance)}})</option>
      </select>
    </div>
    <div class="fl" v-if="e.paymentMethod==='cheque'"><label>Cheque No.</label>
      <input v-model="e.chequeNo" class="fc" placeholder="e.g. 001234"/>
    </div>
  </div>`
});
app.mount('#app');
});


// Global error handler for unhandled promise rejections
window.addEventListener('unhandledrejection', e => {
  console.error('[StoreOS] Unhandled error:', e.reason);
});
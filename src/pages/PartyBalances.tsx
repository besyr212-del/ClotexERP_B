import {useCallback,useEffect,useMemo,useState} from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDate } from '../lib/dateFormat';
import {useSearchParams} from 'react-router-dom';
import * as XLSX from 'xlsx';
import {Link} from 'react-router-dom';
import {AlertTriangle,FileSpreadsheet,Loader2,MessageCircle,Printer,RefreshCw,Send,Settings2,X,ClipboardList,FileText} from 'lucide-react';
import {downloadPrintPdf} from '../lib/api/documentPdfApi';
import {fetchMe,type AuthUser} from '../lib/api/authApi';
import {canViewModule} from '../lib/permissionNav';
import {BRAND} from '../branding';
import {buildExcelAoa,buildGroups,CHEQUE_FILTER_OPTIONS,cellText,columnsFor,filtersText,nf,sideWord,summaryCards,visibleColumns,type ColDef,type ReportMode} from '../lib/partyBalancesReportModel';
import {renderPartyBalancesReportHtml} from '../lib/printing/renderPartyBalancesReport';
import {DateInput} from '../components/common/DateInput';
import { listSalesReps, type SalesRepCandidate } from '../lib/api/customersApi';
import {addPartyNote,getPartyBalances,listPartyCheques,listPartyNotes,savePartyProfile,type BalanceKind,type PartyBalanceRow,type PartyBalancesResult,type PartyChequeRow,type PartyNote} from '../lib/api/partyBalancesApi';
import {fetchChatPeers,type ChatPeer} from '../lib/api/chatApi';
import {getCustomerStatementByCurrency,getSupplierStatementByCurrency} from '../lib/api/partyStatementsApi';
import {sendTelegramDocument} from '../lib/api/telegramApi';

const T={
  customers:{title:'أرصدة العملاء',sub:'الرصيد الحقيقي المطابق لكشف الحساب، لكل عملة على حدة. العميل: مدين = عليه، دائن = له.',owes:'عليه',owed:'له',total1:'إجمالي المدين (على العملاء)',total2:'إجمالي الدائن (للعملاء)',statement:'/customers/statement?customerId=',sales:'مبيعات 12 شهراً',party:'العميل',pay:'آخر دفعة منه',promise:'موعد التحصيل',promised:'المبلغ الموعود بتحصيله'},
  suppliers:{title:'أرصدة الموردين',sub:'الرصيد الحقيقي المطابق لكشف الحساب، لكل عملة على حدة. المورد: دائن = علينا له، مدين = لنا عنده.',owes:'علينا له',owed:'لنا عنده',total1:'إجمالي المستحق للموردين',total2:'إجمالي المدفوع زيادة (لنا)',statement:'/suppliers/statement?supplierId=',sales:'مشتريات 12 شهراً',party:'المورد',pay:'آخر دفعة له',promise:'موعد السداد',promised:'المبلغ الموعود بسداده'},
} as const;

export function PartyBalancesPage({kind}:{kind:BalanceKind}){
  const L=T[kind];
  const [data,setData]=useState<PartyBalancesResult|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  const [urlParams]=useSearchParams();
  const [me,setMe]=useState<AuthUser|null>(null);
  useEffect(()=>{void fetchMe().then(setMe).catch(()=>setMe(null));},[]);
  // الروابط القادمة من اللوحة/التنبيهات تطبّق البحث والفلاتر تلقائياً (?search= &currency= &alerts=1 &all=1)
  const [search,setSearch]=useState(urlParams.get('search')??''),[currency,setCurrency]=useState(urlParams.get('currency')??''),[onlyBal,setOnlyBal]=useState(urlParams.get('all')!=='1'),[onlyAlerts,setOnlyAlerts]=useState(urlParams.get('alerts')==='1');
  const [repId,setRepId]=useState(''),[reps,setReps]=useState<SalesRepCandidate[]>([]);
  useEffect(()=>{if(kind==='customers')void listSalesReps().then(setReps).catch(()=>setReps([]));},[kind]);
  const sortKey=`partyBalancesSort:${kind}`;
  const saved=useMemo(()=>{try{return JSON.parse(localStorage.getItem(sortKey)??'{}') as {sort?:string;dir?:string};}catch{return {};}},[sortKey]);
  const [sort,setSort]=useState<'name'|'balance'|'lastPayment'|'lastOperation'>(['name','balance','lastPayment','lastOperation'].includes(saved.sort??'')?saved.sort as 'balance':'balance'),[dir,setDir]=useState<'asc'|'desc'>(saved.dir==='asc'?'asc':'desc');
  useEffect(()=>{try{localStorage.setItem(sortKey,JSON.stringify({sort,dir}));}catch{/* ignore */}},[sortKey,sort,dir]);
  const [follow,setFollow]=useState<PartyBalanceRow|null>(null),[share,setShare]=useState<PartyBalanceRow|null>(null);

  // إعدادات العرض والطباعة تُحفظ لكل مستخدم (على هذا الجهاز): الوضع، الأعمدة، اتجاه الطباعة.
  const prefKey=me?`partyBalancesPrefs:${me.id}:${kind}`:null;
  const [mode,setMode]=useState<ReportMode>('compact'),[colsSel,setColsSel]=useState<string[]|null>(null),[orientation,setOrientation]=useState<'portrait'|'landscape'>('portrait'),[showSettings,setShowSettings]=useState(false);
  useEffect(()=>{if(!prefKey)return;try{const p=JSON.parse(localStorage.getItem(prefKey)??'{}') as {mode?:ReportMode;cols?:string[]|null;orientation?:'portrait'|'landscape'};if(p.mode==='detailed'||p.mode==='compact')setMode(p.mode);if(Array.isArray(p.cols))setColsSel(p.cols);if(p.orientation==='landscape'||p.orientation==='portrait')setOrientation(p.orientation);}catch{/* ignore */}},[prefKey]);
  const savePrefs=(next:{mode?:ReportMode;cols?:string[]|null;orientation?:'portrait'|'landscape'})=>{
    const m=next.mode??mode,c=next.cols===undefined?colsSel:next.cols,o=next.orientation??orientation;
    setMode(m);setColsSel(c);setOrientation(o);
    if(prefKey)try{localStorage.setItem(prefKey,JSON.stringify({mode:m,cols:c,orientation:o}));}catch{/* ignore */}
  };

  const [scope,setScope]=useState('all');
  const scopeOpt=CHEQUE_FILTER_OPTIONS.find(o=>o.value===scope)!;
  const load=useCallback(async()=>{
    setLoading(true);setError('');
    try{setData(await getPartyBalances(kind,{search:search.trim()||undefined,currency:currency||undefined,onlyWithBalance:onlyBal,onlyAlerts,sort,dir,salesRepId:kind==='customers'&&repId?repId:undefined,side:kind==='customers'?scopeOpt.side:undefined,cheque:kind==='customers'?scopeOpt.cheque:undefined}));}
    catch(e){setError(e instanceof Error?e.message:'تعذر تحميل الأرصدة');}
    finally{setLoading(false);}
  },[kind,search,currency,onlyBal,onlyAlerts,sort,dir,repId,scopeOpt]);
  useEffect(()=>{const h=setTimeout(()=>void load(),250);return ()=>clearTimeout(h);},[load]);
  useLiveRefresh(['customers', 'suppliers', 'accounts', 'treasury', 'sales', 'purchases'], load);

  const [chqRow,setChqRow]=useState<PartyBalanceRow|null>(null);
  const rows=data?.rows??[];
  const currencies=useMemo(()=>[...new Set(rows.flatMap(r=>r.currencies.map(c=>c.currency)))].sort(),[rows]);
  const allCols=useMemo(()=>columnsFor(kind),[kind]);
  const cols=useMemo(()=>visibleColumns(kind,mode,colsSel),[kind,mode,colsSel]);
  const groups=useMemo(()=>buildGroups(kind,rows,cols,{currency:currency||undefined,sort,dir}),[kind,rows,cols,currency,sort,dir]);
  const summary=useMemo(()=>(data?.summary??[]).filter(s=>!currency||s.currency===currency),[data,currency]);
  const filterText=filtersText([['العملة',currency||undefined],['النطاق',kind==='customers'&&scope!=='all'?scopeOpt.label:undefined],['البحث',search.trim()||undefined],['من عليه رصيد فقط',onlyBal?'نعم':undefined],['التنبيهات فقط',onlyAlerts?'نعم':undefined],['المندوب',repId?(repId==='none'?'بلا مندوب':reps.find(r=>r.id===repId)?.full_name):undefined]]);
  const company=me?.companyName??'';
  const dateTxt=fmtDate(new Date());
  const printHtml=(browserPrint:boolean)=>renderPartyBalancesReportHtml({kind,mode,orientation,title:L.title,company,date:dateTxt,filters:filterText,logoSrc:BRAND.logoInline,cols,groups,summary,browserPrint});

  const exportExcel=()=>{
    const aoa=buildExcelAoa(kind,groups,cols,summary,{title:L.title,company,date:dateTxt,filters:filterText,mode});
    const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(aoa),L.title.slice(0,30));
    XLSX.writeFile(wb,`${kind}-balances-${new Date().toISOString().slice(0,10)}.xlsx`);
  };
  const print=()=>{
    const w=window.open('','_blank','width=1100,height=800');if(!w)return;
    w.document.write(printHtml(true));w.document.close();w.focus();setTimeout(()=>w.print(),400);
  };
  const exportPdf=async()=>{
    try{await downloadPrintPdf(printHtml(false),`${kind}-balances-${new Date().toISOString().slice(0,10)}`);}
    catch(e){setError(e instanceof Error?e.message:'تعذر تصدير PDF');}
  };

  const toneCls=(c:ColDef,side:string)=>c.tone==='pending'?'text-orange-700 font-bold':c.tone==='danger'?'text-red-700 font-bold':(c.type==='bal'||c.type==='signed')?(side==='OWES_US'?'text-rose-700 font-bold':side==='WE_OWE'?'text-emerald-700 font-bold':'text-slate-400'):'';
  const isNum=(c:ColDef)=>c.type==='num'||c.type==='bal'||c.type==='signed';
  const chequeCols=new Set(['pending','endorsed','overdue','returned']);
  const cardCls=(t:string)=>t==='pending'?'border-orange-300 bg-orange-50 text-orange-800':t==='danger'?'border-red-300 bg-red-50 text-red-800':t==='net'?'border-indigo-300 bg-indigo-50 text-indigo-900':t==='debit'?'border-sky-200 bg-white text-sky-900':t==='credit'?'border-emerald-200 bg-white text-emerald-800':'bg-white text-slate-900';

  return <div className="space-y-4" dir="rtl">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-black text-slate-950">{L.title}</h1><p className="text-sm text-slate-500">{L.sub}</p></div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={()=>void load()} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold"><RefreshCw className={`h-4 w-4 ${loading?'animate-spin':''}`}/>تحديث</button>
        <button type="button" data-testid="pb-settings" onClick={()=>setShowSettings(v=>!v)} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold"><Settings2 className="h-4 w-4"/>العرض والطباعة</button>
        <button type="button" onClick={exportExcel} disabled={!groups.length} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold disabled:opacity-40"><FileSpreadsheet className="h-4 w-4"/>Excel</button>
        <button type="button" onClick={print} disabled={!groups.length} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold disabled:opacity-40"><Printer className="h-4 w-4"/>طباعة</button>
        <button type="button" onClick={()=>void exportPdf()} disabled={!groups.length} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold disabled:opacity-40"><FileText className="h-4 w-4"/>PDF</button>
      </div>
    </div>

    {showSettings&&<div data-testid="pb-settings-panel" className="space-y-3 rounded-xl border bg-white p-3 text-sm">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2 font-bold">وضع العرض والطباعة:
          <label className="flex items-center gap-1 font-normal"><input type="radio" name="pbmode" checked={mode==='compact'} onChange={()=>{savePrefs({mode:'compact',cols:null,orientation:'portrait'});}}/>مختصر (افتراضي)</label>
          <label className="flex items-center gap-1 font-normal"><input type="radio" name="pbmode" checked={mode==='detailed'} onChange={()=>{savePrefs({mode:'detailed',cols:null,orientation:'landscape'});}}/>تفصيلي</label></div>
        <label className="flex items-center gap-2 font-bold">اتجاه الطباعة/PDF:
          <select value={orientation} onChange={e=>savePrefs({orientation:e.target.value as 'portrait'|'landscape'})} className="rounded border p-1 font-normal"><option value="portrait">عمودي</option><option value="landscape">أفقي</option></select></label>
      </div>
      <div><div className="mb-1 font-bold">الأعمدة (تنطبق على الشاشة والطباعة وPDF وExcel):</div>
        <div className="flex flex-wrap gap-x-4 gap-y-1">{allCols.filter(c=>c.key!=='serial'&&c.key!=='name').map(c=>{const on=cols.some(x=>x.key===c.key);return <label key={c.key} className="flex items-center gap-1"><input type="checkbox" checked={on} onChange={()=>{const cur=cols.map(x=>x.key);const next=on?cur.filter(k=>k!==c.key):[...cur,c.key];savePrefs({cols:next});}}/>{c.label}</label>;})}</div>
        <button type="button" className="mt-2 text-xs text-indigo-700 underline" onClick={()=>savePrefs({cols:null})}>إعادة الأعمدة الافتراضية للوضع</button>
        <p className="mt-1 text-[11px] text-slate-500">تُحفظ الإعدادات لحسابك على هذا الجهاز.</p></div>
    </div>}

    <div className="flex flex-wrap items-center gap-2">
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder={`بحث بالاسم أو الكود أو الهاتف…`} className="min-w-[220px] flex-1 rounded-lg border p-2 text-sm"/>
      <select value={currency} onChange={e=>setCurrency(e.target.value)} className="rounded-lg border p-2 text-sm" aria-label="العملة"><option value="">كل العملات</option>{currencies.map(c=><option key={c} value={c}>{c}</option>)}</select>
      <select value={`${sort}:${dir}`} onChange={e=>{const [a,b]=e.target.value.split(':');setSort(a as typeof sort);setDir(b as typeof dir);}} className="rounded-lg border p-2 text-sm" aria-label="فرز"><option value="balance:desc">ترتيب: من الأكبر رصيداً إلى الأصغر</option><option value="balance:asc">ترتيب: من الأصغر رصيداً إلى الأكبر</option><option value="name:asc">ترتيب: الاسم (أ ← ي)</option><option value="lastPayment:desc">ترتيب: أحدث دفعة</option><option value="lastPayment:asc">ترتيب: أقدم دفعة</option><option value="lastOperation:desc">ترتيب: أحدث عملية</option></select>
      {kind==='customers'&&<select value={repId} onChange={e=>setRepId(e.target.value)} className="rounded-lg border p-2 text-sm" aria-label="مندوب المبيعات"><option value="">كل المندوبين</option><option value="none">بلا مندوب</option>{reps.map(r=><option key={r.id} value={r.id}>{r.full_name}</option>)}</select>}
      {kind==='customers'&&<select data-testid="pb-scope" value={scope} onChange={e=>setScope(e.target.value)} className="rounded-lg border p-2 text-sm" aria-label="نطاق العرض">{CHEQUE_FILTER_OPTIONS.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>}
      <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={onlyBal} onChange={e=>setOnlyBal(e.target.checked)}/>من عليه رصيد فقط</label>
      <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={onlyAlerts} onChange={e=>setOnlyAlerts(e.target.checked)}/>التنبيهات فقط</label>
    </div>

    {error&&<p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{error}</p>}
    {data&&<p className="flex items-start gap-2 rounded-lg bg-sky-50 p-2.5 text-xs text-sky-900"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0"/>{data.note}</p>}

    {loading&&!data?<div className="p-8 text-center text-slate-500"><Loader2 className="inline h-5 w-5 animate-spin"/></div>:
    !groups.length?<p className="rounded-xl border bg-white p-8 text-center text-slate-400">لا توجد نتائج.</p>:
    groups.map(g=>{
      const s=summary.find(x=>x.currency===g.currency);
      const netWord=Math.abs(g.net)<0.005?'':g.net>0?'مدين':'دائن';
      return <section key={g.currency} data-testid={`pb-group-${g.currency}`} className="space-y-3">
        <h2 className="text-lg font-black">العملة: <span dir="ltr" className="font-mono">{g.currency}</span></h2>
        {s&&<div data-testid="pb-cards" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">{summaryCards(kind,s).map(c=><div key={c.key} data-testid={`pb-card-${c.key}`} className={`rounded-xl border p-3 shadow-sm ${cardCls(c.tone)}`}><div className="text-xs font-bold opacity-80">{c.label}</div><div className="mt-1 font-mono text-lg font-black" dir="ltr" style={{textAlign:'right'}}>{c.value}</div>{c.hint&&<div className="text-[10px] opacity-70">{c.hint}</div>}</div>)}</div>}
        <div className="overflow-x-auto rounded-xl border bg-white">
          <table className="w-full min-w-[700px] text-right text-sm">
            <thead className="bg-slate-50 text-xs font-bold text-slate-500"><tr>{cols.map(c=><th key={c.key} className="p-2">{c.label}</th>)}<th className="p-2">تنبيه</th><th className="p-2"/></tr></thead>
            {g.sections.map(sec=><tbody key={sec.side} data-testid={`pb-sec-${sec.side}`}>
              <tr><td colSpan={cols.length+2} className={`p-2 text-center text-base font-black tracking-wide ${sec.side==='OWES_US'?'bg-blue-100 text-blue-900':sec.side==='WE_OWE'?'bg-emerald-100 text-emerald-800':'bg-slate-200 text-slate-700'}`}>{sec.band}</td></tr>
              {sec.items.map((e,idx)=><tr key={`${e.r.id}|${e.c.currency}`} className="border-t align-top hover:bg-slate-50">
                {cols.map(c=>{
                  const txt=cellText(c,e,idx+1);
                  const zero=c.tone&&c.tone!=='debit'&&isNum(c)&&txt==='0.00';
                  const clickable=kind==='customers'&&chequeCols.has(c.key)&&!zero;
                  return <td key={c.key} className={`p-2 ${isNum(c)?'whitespace-nowrap font-mono text-xs':''} ${c.key==='name'?'font-bold':''} ${zero?'text-slate-400':toneCls(c,e.c.side)}`} dir={isNum(c)?'ltr':undefined} style={isNum(c)?{textAlign:'right'}:undefined}>
                    {clickable?<button type="button" data-testid={`pb-cheques-${c.key}`} onClick={()=>setChqRow(e.r)} className="underline decoration-dotted">{txt}</button>:c.key==='name'?<><div>{txt}</div></>:txt}
                  </td>;})}
                <td className="p-2"><div className="flex flex-col gap-1 text-[11px] font-bold">{e.r.alerts.promiseOverdue&&<span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-900">تجاوز موعد {kind==='customers'?'التحصيل':'السداد'}</span>}{e.c.limitExceeded&&<span className="rounded bg-rose-100 px-1.5 py-0.5 text-rose-800">تجاوز حد الائتمان</span>}</div></td>
                <td className="p-2"><div className="flex flex-wrap gap-1">
                  <Link to={`${L.statement}${e.r.id}`} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-bold"><FileText className="h-3.5 w-3.5"/>كشف</Link>
                  <button type="button" onClick={()=>setFollow(e.r)} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-bold"><ClipboardList className="h-3.5 w-3.5"/>متابعة</button>
                  <button type="button" onClick={()=>setShare(e.r)} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-bold"><Send className="h-3.5 w-3.5"/>مشاركة</button>
                </div></td>
              </tr>)}
              <tr className="border-t-2 border-slate-400 bg-slate-100 font-black" data-testid={`pb-total-${sec.side}`}>
                {cols.map((c,idx)=>{
                  if(idx===0)return <td key={c.key} colSpan={Math.min(2,cols.length)} className="p-2">{sec.subtotalLabel}</td>;
                  if(idx===1&&cols.length>1)return null;
                  const t=sec.totals[c.key];
                  const txt=t===undefined?'':c.type==='bal'?`${nf(t)} ${sideWord(sec.side)}`:c.type==='signed'?`${nf(Math.abs(t))} ${t>0?'مدين':t<0?'دائن':''}`:nf(t);
                  return <td key={c.key} className={`whitespace-nowrap p-2 font-mono text-xs ${t===undefined?'':toneCls(c,sec.side)}`} dir="ltr" style={{textAlign:'right'}}>{txt}</td>;
                })}
                <td colSpan={2}/>
              </tr>
            </tbody>)}
          </table>
        </div>
        <div data-testid="pb-net" className="flex items-center justify-between rounded-xl border-2 border-slate-800 bg-white px-4 py-3 text-lg font-black"><span>صافي الرصيد النهائي ({g.currency})</span><span className="font-mono" dir="ltr">{nf(Math.abs(g.net))} {netWord}</span></div>
      </section>;})}

    {chqRow&&<PartyChecksModal row={chqRow} me={me} onClose={()=>setChqRow(null)}/>}
    {follow&&<FollowUp kind={kind} row={follow} L={L} onClose={()=>setFollow(null)} onSaved={()=>{setFollow(null);void load();}}/>}
    {share&&<ShareModal kind={kind} row={share} onClose={()=>setShare(null)}/>}
  </div>;
}

/* ───── تفاصيل شيكات العميل: بحوزتنا / مودعة / مظهّرة / مرتجعة مع روابط الشيك والسندات وكشف الحساب (حسب الصلاحيات) ───── */
const BUCKET:Record<string,{label:string;cls:string}>={IN_HAND:{label:'بحوزتنا',cls:'bg-orange-100 text-orange-800'},DEPOSITED:{label:'مودع بالبنك',cls:'bg-orange-100 text-orange-800'},ENDORSED:{label:'مظهّر للمورد',cls:'bg-orange-100 text-orange-800'},RETURNED:{label:'مرتجع',cls:'bg-red-100 text-red-800'}};
function PartyChecksModal({row,me,onClose}:{row:PartyBalanceRow;me:AuthUser|null;onClose:()=>void}){
  const [list,setList]=useState<PartyChequeRow[]|null>(null),[err,setErr]=useState('');
  useEffect(()=>{void listPartyCheques(row.id).then(setList).catch(e=>{setErr(e instanceof Error?e.message:'تعذر تحميل الشيكات');setList([]);});},[row]);
  const canChk=canViewModule(me,'treasury.checks'),canVou=canViewModule(me,'treasury.vouchers');
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3" role="dialog" aria-modal="true" data-testid="pb-cheques-modal"><div className="max-h-[90vh] w-full max-w-5xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl" dir="rtl">
    <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-black">شيكات {row.name}</h3><button type="button" onClick={onClose} aria-label="إغلاق"><X className="h-5 w-5"/></button></div>
    {err&&<p role="alert" className="mb-2 rounded bg-rose-50 p-2 text-sm text-rose-700">{err}</p>}
    {list===null?<Loader2 className="h-5 w-5 animate-spin"/>:!list.length?<p className="text-sm text-slate-500">لا توجد شيكات غير محصلة أو مرتجعة.</p>:
    <div className="overflow-x-auto"><table className="w-full min-w-[760px] text-right text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="p-2">رقم الشيك</th><th className="p-2">البنك</th><th className="p-2">القيمة</th><th className="p-2">الاستحقاق</th><th className="p-2">الحالة</th><th className="p-2">سند القبض</th><th className="p-2">سند الدفع / المظهّر له</th><th className="p-2">الانتقال</th></tr></thead>
    <tbody>{list.map(c=>{const b=BUCKET[c.bucket];return <tr key={c.checkId} className="border-t">
      <td className="p-2 font-mono" dir="ltr">{c.checkNo}</td><td className="p-2">{c.bankName}</td>
      <td className={`p-2 font-mono ${c.bucket==='RETURNED'?'text-red-700':'text-orange-700'} font-bold`} dir="ltr" style={{textAlign:'right'}}>{nf(c.amount)} {c.currency}</td>
      <td className={`p-2 whitespace-nowrap ${c.overdue?'font-bold text-red-700':''}`}>{c.dueDate}{c.overdue?' — متأخر':c.dueToday?' — مستحق اليوم':''}</td>
      <td className="p-2"><span className={`rounded px-1.5 py-0.5 text-xs font-bold ${b.cls}`}>{b.label}</span></td>
      <td className="p-2">{c.receiptVoucherId?(canVou?<Link to={`/bonds/records/${c.receiptVoucherId}`} className="font-bold text-indigo-700 hover:underline">{c.receiptVoucherNo}</Link>:<span>{c.receiptVoucherNo}</span>):'—'}</td>
      <td className="p-2 text-xs">{c.paymentVoucherId?(canVou?<Link to={`/bonds/records/${c.paymentVoucherId}`} className="font-bold text-indigo-700 hover:underline">{c.paymentVoucherNo}</Link>:<span>{c.paymentVoucherNo}</span>):'—'}{c.endorsedTo?<div className="text-slate-500">{c.endorsedTo}</div>:null}</td>
      <td className="p-2">{canChk?<Link to={`/treasury/checks-vault?check=${c.checkId}`} className="rounded border px-2 py-1 text-xs font-bold">فتح الشيك</Link>:<span className="text-xs text-slate-400">—</span>}</td>
    </tr>;})}</tbody></table></div>}
    <div className="mt-3 flex justify-end"><Link to={`/customers/statement?customerId=${row.id}`} className="inline-flex items-center gap-1 rounded border px-3 py-1.5 text-sm font-bold"><FileText className="h-4 w-4"/>كشف حساب العميل</Link></div>
  </div></div>;
}

/* ───── متابعة التحصيل: مسؤول، حد ائتمان اختياري، موعد، مبلغ موعود، ملاحظات ───── */
function FollowUp({kind,row,L,onClose,onSaved}:{kind:BalanceKind;row:PartyBalanceRow;L:typeof T[BalanceKind];onClose:()=>void;onSaved:()=>void}){
  const p=row.profile;
  const [peers,setPeers]=useState<ChatPeer[]>([]),[notes,setNotes]=useState<PartyNote[]>([]),[note,setNote]=useState(''),[busy,setBusy]=useState(false),[err,setErr]=useState('');
  const [owner,setOwner]=useState(p?.ownerUserId??''),[limit,setLimit]=useState(p?.creditLimit!=null?String(p.creditLimit):''),[limitCcy,setLimitCcy]=useState(p?.creditLimitCurrency??row.currencies[0]?.currency??'USD');
  const [date,setDate]=useState(p?.expectedCollectionDate??''),[promised,setPromised]=useState(p?.promisedAmount!=null?String(p.promisedAmount):''),[promCcy,setPromCcy]=useState(p?.promisedCurrency??row.currencies[0]?.currency??'USD');
  useEffect(()=>{void fetchChatPeers().then(r=>setPeers(r.data.peers.filter(x=>x.kind==='user'))).catch(()=>setPeers([]));void listPartyNotes(kind,row.id).then(setNotes).catch(()=>setNotes([]));},[kind,row.id]);
  const save=async()=>{
    setBusy(true);setErr('');
    try{
      await savePartyProfile(kind,row.id,{ownerUserId:owner||null,creditLimit:limit.trim()?Number(limit):null,creditLimitCurrency:limit.trim()?limitCcy:null,expectedCollectionDate:date||null,promisedAmount:promised.trim()?Number(promised):null,promisedCurrency:promised.trim()?promCcy:null});
      onSaved();
    }catch(e){setErr(e instanceof Error?e.message:'تعذر الحفظ');}finally{setBusy(false);}
  };
  const addNote=async()=>{if(!note.trim())return;setBusy(true);try{await addPartyNote(kind,row.id,note.trim());setNote('');setNotes(await listPartyNotes(kind,row.id));}catch(e){setErr(e instanceof Error?e.message:'تعذر إضافة الملاحظة');}finally{setBusy(false);}};
  const ccys=row.currencies.map(c=>c.currency);const opts=[...new Set([...ccys,'USD','EGP','TRY','SYP'])];
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3" role="dialog" aria-modal="true"><div className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl" dir="rtl">
    <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-black">متابعة: {row.name}</h3><button type="button" onClick={onClose} aria-label="إغلاق"><X className="h-5 w-5"/></button></div>
    {err&&<p role="alert" className="mb-2 rounded bg-rose-50 p-2 text-sm text-rose-700">{err}</p>}
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1 text-sm font-bold sm:col-span-2">مسؤول المتابعة<select value={owner} onChange={e=>setOwner(e.target.value)} className="w-full rounded border p-2 font-normal"><option value="">— بلا مسؤول —</option>{peers.map(x=><option key={x.key} value={x.key}>{x.name}</option>)}</select></label>
      {kind==='customers'&&<div className="space-y-1 text-sm font-bold sm:col-span-2">حد الائتمان (اختياري)<div className="flex gap-2"><input type="number" min="0" value={limit} onChange={e=>setLimit(e.target.value)} placeholder="بلا حد" className="min-w-0 flex-1 rounded border p-2 font-mono font-normal" dir="ltr"/><select value={limitCcy} onChange={e=>setLimitCcy(e.target.value)} className="rounded border p-2 font-normal">{opts.map(c=><option key={c}>{c}</option>)}</select></div></div>}
      <label className="space-y-1 text-sm font-bold">{L.promise}<DateInput value={date} onChange={e=>setDate(e.target.value)} className="w-full rounded border p-2 font-normal"/></label>
      <div className="space-y-1 text-sm font-bold">{L.promised}<div className="flex gap-2"><input type="number" min="0" value={promised} onChange={e=>setPromised(e.target.value)} className="min-w-0 flex-1 rounded border p-2 font-mono font-normal" dir="ltr"/><select value={promCcy} onChange={e=>setPromCcy(e.target.value)} className="rounded border p-2 font-normal">{opts.map(c=><option key={c}>{c}</option>)}</select></div></div>
    </div>
    <button type="button" disabled={busy} onClick={()=>void save()} className="mt-4 rounded-lg bg-indigo-600 px-5 py-2 text-sm font-bold text-white disabled:opacity-50">{busy?'جارٍ الحفظ…':'حفظ المتابعة'}</button>
    <h4 className="mb-2 mt-5 font-black">ملاحظات المتابعة</h4>
    <div className="flex gap-2"><input value={note} onChange={e=>setNote(e.target.value)} placeholder="أضف ملاحظة (اتصال، وعد، سبب تأخير…)" className="min-w-0 flex-1 rounded border p-2 text-sm"/><button type="button" disabled={busy||!note.trim()} onClick={()=>void addNote()} className="rounded border px-3 py-2 text-sm font-bold disabled:opacity-40">إضافة</button></div>
    <ul className="mt-3 space-y-2 text-sm">{notes.map(n=><li key={n.id} className="rounded-lg bg-slate-50 p-2"><div className="whitespace-pre-wrap">{n.note}</div><div className="mt-1 text-xs text-slate-400">{n.author??'—'} · {new Date(n.created_at).toLocaleString('en-GB',{dateStyle:'short',timeStyle:'short'})}</div></li>)}{!notes.length&&<li className="text-slate-400">لا ملاحظات بعد.</li>}</ul>
  </div></div>;
}

/* ───── مشاركة كشف الحساب: معاينة نصية قابلة للتعديل ثم واتساب أو تيليغرام ───── */
function ShareModal({kind,row,onClose}:{kind:BalanceKind;row:PartyBalanceRow;onClose:()=>void}){
  const [text,setText]=useState('جارٍ تجهيز الكشف…'),[busy,setBusy]=useState(false),[msg,setMsg]=useState('');
  useEffect(()=>{
    let active=true;
    void (kind==='customers'?getCustomerStatementByCurrency(row.id,{}):getSupplierStatementByCurrency(row.id,{})).then(r0=>{
      if(!active)return;
      const res=r0.data;
      const lines:string[]=[`كشف حساب — ${row.name}`,fmtDate(new Date()),''];
      for(const e of res.byCurrency){
        lines.push(`العملة ${e.currency}`);
        for(const r of e.rows.slice(-8))lines.push(`${r.date} · ${r.typeLabel} ${r.documentNo} · ${r.debit?`مدين ${nf(r.debit)}`:''}${r.credit?`دائن ${nf(r.credit)}`:''} · الرصيد ${nf(r.balance)}`);
        const c=row.currencies.find(x=>x.currency===e.currency);
        lines.push(`الرصيد الحالي: ${nf(e.totals.closingBalance)} ${e.currency}`);
        if(c&&kind==='customers'&&c.pendingCheques>0)lines.push(`شيكات قيد التحصيل: ${nf(c.pendingCheques)} — إجمالي التعرض المالي: ${nf(c.expectedBalance)} ${e.currency}`);
        lines.push('');
      }
      setText(lines.join('\n'));
    }).catch(()=>{if(active)setText(`كشف حساب — ${row.name}\n`+row.currencies.map(c=>`الرصيد ${nf(c.balance)} ${c.currency}`).join('\n'));});
    return ()=>{active=false;};
  },[kind,row]);
  const phone=(row.phone??'').replace(/[^\d]/g,'');
  const whatsapp=()=>window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`,'_blank','noopener,noreferrer');
  const telegram=async()=>{
    setBusy(true);setMsg('');
    try{await sendTelegramDocument({documentType:'STATEMENT',partyType:kind==='customers'?'customer':'supplier',partyId:row.id,message:text,eventType:'BALANCE_SHARE'});setMsg('أُرسل عبر تيليغرام');}
    catch(e){setMsg(e instanceof Error?e.message:'تعذر الإرسال عبر تيليغرام');}finally{setBusy(false);}
  };
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3" role="dialog" aria-modal="true"><div className="w-full max-w-xl rounded-2xl bg-white p-5 shadow-2xl" dir="rtl">
    <div className="mb-2 flex items-center justify-between"><h3 className="text-lg font-black">مشاركة كشف الحساب — معاينة</h3><button type="button" onClick={onClose} aria-label="إغلاق"><X className="h-5 w-5"/></button></div>
    <p className="mb-2 text-xs text-slate-500">راجع النص وعدّله إن شئت قبل الإرسال. لا يُرسل شيء حتى تضغط أحد الزرين.</p>
    <textarea value={text} onChange={e=>setText(e.target.value)} rows={14} className="w-full rounded-lg border p-2 font-mono text-xs" dir="auto"/>
    {msg&&<p role="status" className="mt-2 text-sm font-bold text-indigo-700">{msg}</p>}
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" onClick={whatsapp} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white"><MessageCircle className="h-4 w-4"/>واتساب{phone?'':' (بلا رقم: اختر المحادثة)'}</button>
      <button type="button" disabled={busy||!row.telegramEnabled} onClick={()=>void telegram()} title={row.telegramEnabled?'':'تيليغرام غير مفعّل لهذا الطرف'} className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40"><Send className="h-4 w-4"/>تيليغرام</button>
      <button type="button" onClick={onClose} className="rounded-lg border px-4 py-2 text-sm">إغلاق</button>
    </div>
  </div></div>;
}

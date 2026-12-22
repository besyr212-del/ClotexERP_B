import {useCallback,useEffect,useMemo,useState} from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDate } from '../lib/dateFormat';
import {useSearchParams} from 'react-router-dom';
import * as XLSX from 'xlsx';
import {Link} from 'react-router-dom';
import {AlertTriangle,FileSpreadsheet,Loader2,MessageCircle,Printer,RefreshCw,Send,X,ClipboardList,FileText} from 'lucide-react';
import {exportPdfFromHtmlString} from '../lib/pdfExport';
import {DateInput} from '../components/common/DateInput';
import { listSalesReps, type SalesRepCandidate } from '../lib/api/customersApi';
import {addPartyNote,getPartyBalances,listPartyNotes,savePartyProfile,type BalanceKind,type CurrencyBalance,type PartyBalanceRow,type PartyBalancesResult,type PartyNote} from '../lib/api/partyBalancesApi';
import {fetchChatPeers,type ChatPeer} from '../lib/api/chatApi';
import {getCustomerStatementByCurrency,getSupplierStatementByCurrency} from '../lib/api/partyStatementsApi';
import {sendTelegramDocument} from '../lib/api/telegramApi';
import {listChecks,type CheckDto} from '../lib/api/checksApi';

const nf=(n:number)=>n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const T={
  customers:{title:'أرصدة العملاء',sub:'الرصيد الحقيقي المطابق لكشف الحساب، لكل عملة على حدة. العميل: مدين = عليه، دائن = له.',owes:'عليه',owed:'له',total1:'إجمالي المدين (على العملاء)',total2:'إجمالي الدائن (للعملاء)',statement:'/customers/statement?customerId=',sales:'مبيعات 12 شهراً',party:'العميل',pay:'آخر دفعة منه',promise:'موعد التحصيل',promised:'المبلغ الموعود بتحصيله'},
  suppliers:{title:'أرصدة الموردين',sub:'الرصيد الحقيقي المطابق لكشف الحساب، لكل عملة على حدة. المورد: دائن = علينا له، مدين = لنا عنده.',owes:'علينا له',owed:'لنا عنده',total1:'إجمالي المستحق للموردين',total2:'إجمالي المدفوع زيادة (لنا)',statement:'/suppliers/statement?supplierId=',sales:'مشتريات 12 شهراً',party:'المورد',pay:'آخر دفعة له',promise:'موعد السداد',promised:'المبلغ الموعود بسداده'},
} as const;

function Stack({row,pick,cls=''}:{row:PartyBalanceRow;pick:(c:CurrencyBalance)=>React.ReactNode;cls?:string}){
  if(!row.currencies.length)return <span className="text-slate-300">—</span>;
  return <div className="flex flex-col gap-0.5" dir="ltr">{row.currencies.map(c=><span key={c.currency} className={`font-mono text-xs ${cls}`}>{pick(c)}</span>)}</div>;
}

export function PartyBalancesPage({kind}:{kind:BalanceKind}){
  const L=T[kind];
  const [data,setData]=useState<PartyBalancesResult|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  const [urlParams]=useSearchParams();
  // الروابط القادمة من اللوحة/التنبيهات تطبّق البحث والفلاتر تلقائياً (?search= &currency= &alerts=1 &all=1)
  const [search,setSearch]=useState(urlParams.get('search')??''),[currency,setCurrency]=useState(urlParams.get('currency')??''),[onlyBal,setOnlyBal]=useState(urlParams.get('all')!=='1'),[onlyAlerts,setOnlyAlerts]=useState(urlParams.get('alerts')==='1');
  const [repId,setRepId]=useState(''),[reps,setReps]=useState<SalesRepCandidate[]>([]);
  useEffect(()=>{if(kind==='customers')void listSalesReps().then(setReps).catch(()=>setReps([]));},[kind]);
  const sortKey=`partyBalancesSort:${kind}`;
  const saved=useMemo(()=>{try{return JSON.parse(localStorage.getItem(sortKey)??'{}') as {sort?:string;dir?:string};}catch{return {};}},[sortKey]);
  const [sort,setSort]=useState<'name'|'balance'|'lastPayment'|'lastOperation'>(['name','balance','lastPayment','lastOperation'].includes(saved.sort??'')?saved.sort as 'balance':'balance'),[dir,setDir]=useState<'asc'|'desc'>(saved.dir==='asc'?'asc':'desc');
  useEffect(()=>{try{localStorage.setItem(sortKey,JSON.stringify({sort,dir}));}catch{/* ignore */}},[sortKey,sort,dir]);
  const [follow,setFollow]=useState<PartyBalanceRow|null>(null),[share,setShare]=useState<PartyBalanceRow|null>(null);

  const load=useCallback(async()=>{
    setLoading(true);setError('');
    try{setData(await getPartyBalances(kind,{search:search.trim()||undefined,currency:currency||undefined,onlyWithBalance:onlyBal,onlyAlerts,sort,dir,salesRepId:kind==='customers'&&repId?repId:undefined}));}
    catch(e){setError(e instanceof Error?e.message:'تعذر تحميل الأرصدة');}
    finally{setLoading(false);}
  },[kind,search,currency,onlyBal,onlyAlerts,sort,dir,repId]);
  useEffect(()=>{const h=setTimeout(()=>void load(),250);return ()=>clearTimeout(h);},[load]);
  useLiveRefresh(['customers', 'suppliers', 'accounts', 'treasury', 'sales', 'purchases'], load);

  const currencies=useMemo(()=>[...new Set((data?.rows??[]).flatMap(r=>r.currencies.map(c=>c.currency)))].sort(),[data]);
  const [chqFilter,setChqFilter]=useState<''|'unc'|'overdue'|'returned'>(''),[chqRow,setChqRow]=useState<PartyBalanceRow|null>(null);
  const rows=useMemo(()=>{const all=data?.rows??[];if(kind!=='customers'||!chqFilter)return all;return all.filter(r=>r.currencies.some(c=>chqFilter==='unc'?c.pendingCheques>0:chqFilter==='overdue'?c.overdueCheques>0:c.returnedCheques>0));},[data,kind,chqFilter]);
  const sideLabel=(c:CurrencyBalance)=>c.side==='ZERO'?'':c.side==='OWES_US'?(kind==='customers'?L.owes:L.owed):(kind==='customers'?L.owed:L.owes);

  // ترتيب التصدير/الطباعة: كل عملة مستقلة، المدينون ثم الدائنون ثم الأصفار، والفرز ضمن كل مجموعة (لا خلط عملات)
  const groups=useMemo(()=>{
    const byCcy=new Map<string,Array<{r:PartyBalanceRow;c:CurrencyBalance}>>();
    for(const r of rows)for(const c of r.currencies){if(currency&&c.currency!==currency)continue;const a=byCcy.get(c.currency)??[];a.push({r,c});byCcy.set(c.currency,a);}
    const k=dir==='asc'?1:-1;
    const cmp=(x:{r:PartyBalanceRow;c:CurrencyBalance},y:{r:PartyBalanceRow;c:CurrencyBalance})=>sort==='name'?x.r.name.localeCompare(y.r.name,'ar')*k:sort==='lastPayment'?String(x.c.lastPaymentDate??'').localeCompare(String(y.c.lastPaymentDate??''))*k:sort==='lastOperation'?String(x.c.lastOperationDate??'').localeCompare(String(y.c.lastOperationDate??''))*k:(Math.abs(x.c.balance)-Math.abs(y.c.balance))*k;
    return [...byCcy.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([ccy,items])=>({ccy,sections:((kind==='suppliers'?['WE_OWE','OWES_US','ZERO']:['OWES_US','WE_OWE','ZERO']) as Array<'OWES_US'|'WE_OWE'|'ZERO'>).map(side=>({side,items:items.filter(i=>i.c.side===side).sort(cmp)})).filter(sec=>sec.items.length>0)}));
  },[rows,currency,sort,dir]);
  // بطاقة 1 = الدين الرئيسي: العملاء «مدين على العملاء» (owedToUs)، الموردون «المستحق للموردين علينا» (weOwe). كانت معكوسة للموردين بالعرض فقط.
  type Tot=NonNullable<typeof data>['totals'][number];
  const t1=(t:Tot)=>kind==='suppliers'?t.weOwe:t.owedToUs, t2=(t:Tot)=>kind==='suppliers'?t.owedToUs:t.weOwe;
  const sideTitle=(side:string)=>side==='OWES_US'?(kind==='customers'?'أرصدة مدينة (على العملاء)':'أرصدة مدينة (لنا عند المورد)'):side==='WE_OWE'?(kind==='customers'?'أرصدة دائنة (للعميل عندنا)':'أرصدة دائنة (علينا للمورد)'):'أرصدة صفرية';
  const sumAbs=(items:Array<{c:CurrencyBalance}>)=>Math.round(items.reduce((a,i)=>a+Math.abs(i.c.balance),0)*100)/100;
  const exportExcel=()=>{
    const aoa:unknown[][]=[[L.party,'الكود','الهاتف','العملة','الرصيد','الجهة','شيكات غير محصّلة','متأخرة','مرتجعة','إجمالي مدين','إجمالي دائن','إجمالي التعرض','0-30','31-60','61-90','+90','غير مخصص',L.sales,'آخر عملية','آخر دفعة','حد الائتمان','المسؤول',L.promise,L.promised]];
    const line=(r:PartyBalanceRow,c:CurrencyBalance)=>[r.name,r.code??'',r.phone??'',c.currency,c.balance,sideLabel(c),c.pendingCheques,c.overdueCheques,c.returnedCheques,c.totalDebit,c.totalCredit,c.expectedBalance,c.aging.d0_30,c.aging.d31_60,c.aging.d61_90,c.aging.d90plus,c.aging.unallocated,c.sales12m,c.lastOperationDate??'',c.lastPaymentDate??'',c.creditLimit??'',r.profile?.ownerName??'',r.profile?.expectedCollectionDate??'',r.profile?.promisedAmount??''];
    for(const g of groups){
      for(const sec of g.sections){
        aoa.push([]);aoa.push([`${g.ccy} — ${sideTitle(sec.side)}`]);
        for(const i of sec.items)aoa.push(line(i.r,i.c));
        aoa.push(['إجمالي '+sideTitle(sec.side),'','',g.ccy,sumAbs(sec.items)]);
      }
    }
    aoa.push([]);aoa.push(['الإجماليات النهائية لكل عملة']);
    for(const t of data?.totals??[]){if(currency&&t.currency!==currency)continue;aoa.push([L.total1,'','',t.currency,Math.round(t1(t)*100)/100]);aoa.push([L.total2,'','',t.currency,Math.round(t2(t)*100)/100]);}
    const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(aoa),L.title.slice(0,30));
    XLSX.writeFile(wb,`${kind}-balances-${new Date().toISOString().slice(0,10)}.xlsx`);
  };
  const buildHtml=()=>{
        const esc=(v:unknown)=>String(v??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]!));
    const cols=16;
    const body=groups.map(g=>g.sections.map(sec=>`<tr><td colspan="${cols}" style="background:#eee;font-weight:bold">${esc(g.ccy)} — ${esc(sideTitle(sec.side))}</td></tr>`+sec.items.map(({r,c})=>`<tr><td>${esc(r.name)}</td><td>${esc(r.code)}</td><td dir="ltr">${esc(c.currency)}</td><td dir="ltr">${nf(c.balance)}</td><td>${esc(sideLabel(c))}</td><td dir="ltr">${nf(c.totalDebit)}</td><td dir="ltr">${nf(c.totalCredit)}</td><td dir="ltr">${nf(c.pendingCheques)}</td><td dir="ltr">${nf(c.overdueCheques)}</td><td dir="ltr">${nf(c.returnedCheques)}</td><td dir="ltr">${nf(c.expectedBalance)}</td><td dir="ltr">${nf(c.aging.d0_30)}</td><td dir="ltr">${nf(c.aging.d31_60)}</td><td dir="ltr">${nf(c.aging.d61_90)}</td><td dir="ltr">${nf(c.aging.d90plus)}</td><td>${esc(c.lastPaymentDate??'')}</td></tr>`).join('')+`<tr><td colspan="3"><b>إجمالي ${esc(sideTitle(sec.side))}</b></td><td dir="ltr"><b>${nf(sumAbs(sec.items))}</b></td><td colspan="${cols-4}"></td></tr>`).join('')).join('');
    const tot=(data?.totals??[]).map(t=>`<p dir="ltr"><b>${esc(t.currency)}</b> — ${esc(L.total1)}: ${nf(t1(t))} · ${esc(L.total2)}: ${nf(t2(t))}</p>`).join('');
    return `<div dir="rtl"><style>body{font:12px Tahoma,Arial}table{width:100%;border-collapse:collapse}th,td{border:1px solid #888;padding:4px;text-align:right}@page{size:A4 landscape;margin:10mm}</style><h2>${esc(L.title)} — ${fmtDate(new Date())}</h2><table><thead><tr><th>${esc(L.party)}</th><th>الكود</th><th>العملة</th><th>الرصيد</th><th>الجهة</th><th>إجمالي مدين</th><th>إجمالي دائن</th><th>شيكات غير محصّلة</th><th>متأخرة</th><th>مرتجعة</th><th>إجمالي التعرض</th><th>0-30</th><th>31-60</th><th>61-90</th><th>+90</th><th>آخر دفعة</th></tr></thead><tbody>${body}</tbody></table><h3>الإجماليات النهائية</h3>${tot}<p>${esc(data?.note??'')}</p></div>`;
  };
  const print=()=>{
    const w=window.open('','_blank','width=1100,height=800');if(!w)return;
    w.document.write(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>${L.title}</title></head><body>${buildHtml()}</body></html>`);
    w.document.close();w.focus();setTimeout(()=>w.print(),300);
  };
  const exportPdf=async()=>{
    try{await exportPdfFromHtmlString(buildHtml(),`${kind}-balances`,{orientation:'landscape',containerWidth:'1100px'});}
    catch(e){setError(e instanceof Error?e.message:'تعذر تصدير PDF');}
  };


  return <div className="space-y-4" dir="rtl">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-black text-slate-950">{L.title}</h1><p className="text-sm text-slate-500">{L.sub}</p></div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={()=>void load()} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold"><RefreshCw className={`h-4 w-4 ${loading?'animate-spin':''}`}/>تحديث</button>
        <button type="button" onClick={exportExcel} disabled={!rows.length} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold disabled:opacity-40"><FileSpreadsheet className="h-4 w-4"/>Excel</button>
        <button type="button" onClick={print} disabled={!rows.length} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold disabled:opacity-40"><Printer className="h-4 w-4"/>طباعة</button>
        <button type="button" onClick={()=>void exportPdf()} disabled={!rows.length} className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3 py-2 text-sm font-bold disabled:opacity-40"><FileText className="h-4 w-4"/>PDF</button>
      </div>
    </div>

    <div className="flex flex-wrap items-center gap-2">
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder={`بحث بالاسم أو الكود أو الهاتف…`} className="min-w-[220px] flex-1 rounded-lg border p-2 text-sm"/>
      <select value={currency} onChange={e=>setCurrency(e.target.value)} className="rounded-lg border p-2 text-sm" aria-label="العملة"><option value="">كل العملات</option>{currencies.map(c=><option key={c} value={c}>{c}</option>)}</select>
      <select value={`${sort}:${dir}`} onChange={e=>{const [a,b]=e.target.value.split(':');setSort(a as typeof sort);setDir(b as typeof dir);}} className="rounded-lg border p-2 text-sm" aria-label="فرز"><option value="balance:desc">ترتيب: من الأكبر رصيداً إلى الأصغر</option><option value="balance:asc">ترتيب: من الأصغر رصيداً إلى الأكبر</option><option value="name:asc">ترتيب: الاسم أبجدياً (أ ← ي)</option><option value="name:desc">ترتيب: الاسم أبجدياً (ي ← أ)</option><option value="lastPayment:desc">ترتيب: آخر دفعة (الأحدث)</option><option value="lastOperation:desc">ترتيب: آخر عملية (الأحدث)</option></select>
      {kind==='customers'&&<select value={repId} onChange={e=>setRepId(e.target.value)} className="rounded-lg border p-2 text-sm" aria-label="مندوب المبيعات"><option value="">كل المندوبين</option><option value="none">بلا مندوب</option>{reps.map(r=><option key={r.id} value={r.id}>{r.full_name}</option>)}</select>}
      {kind==='customers'&&<select value={chqFilter} onChange={e=>setChqFilter(e.target.value as typeof chqFilter)} className="rounded-lg border p-2 text-sm" aria-label="فلتر الشيكات"><option value="">كل العملاء</option><option value="unc">لديهم شيكات غير محصّلة</option><option value="overdue">شيكات حان موعدها/متأخرة</option><option value="returned">لديهم شيكات مرتجعة</option></select>}
      <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={onlyBal} onChange={e=>setOnlyBal(e.target.checked)}/>من عليه رصيد فقط</label>
      <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={onlyAlerts} onChange={e=>setOnlyAlerts(e.target.checked)}/>التنبيهات فقط</label>
    </div>

    {error&&<p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{error}</p>}

    {data&&<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{data.totals.map(t=><div key={t.currency} className="rounded-xl border bg-white p-3 shadow-sm">
      <div className="mb-1 flex items-center justify-between"><b className="font-mono" dir="ltr">{t.currency}</b><span className="text-xs text-slate-500">{t.parties} {L.party}</span></div>
      <div className="flex justify-between text-sm"><span className="text-slate-600">{L.total1}</span><b className="font-mono text-rose-700" dir="ltr">{nf(t1(t))}</b></div>
      <div className="flex justify-between text-sm"><span className="text-slate-600">{L.total2}</span><b className="font-mono text-emerald-700" dir="ltr">{nf(t2(t))}</b></div>
      {kind==='customers'&&t.pendingCheques>0&&<div className="flex justify-between text-xs text-amber-800"><span>شيكات قيد التحصيل</span><b className="font-mono" dir="ltr">{nf(t.pendingCheques)}</b></div>}
    </div>)}{!data.totals.length&&<p className="text-sm text-slate-500">لا أرصدة مطابقة.</p>}</div>}

    {data&&<p className="flex items-start gap-2 rounded-lg bg-sky-50 p-2.5 text-xs text-sky-900"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0"/>{data.note}</p>}

    {loading&&!data?<div className="p-8 text-center text-slate-500"><Loader2 className="inline h-5 w-5 animate-spin"/></div>:
    <div className="overflow-x-auto rounded-xl border bg-white"><table className="w-full min-w-[1200px] text-right text-sm"><thead className="bg-slate-50 text-xs font-bold text-slate-500"><tr>
      <th className="p-2">{L.party}</th><th className="p-2">الرصيد</th>{kind==='customers'&&<><th className="p-2">إجمالي مدين</th><th className="p-2">إجمالي دائن</th><th className="p-2">شيكات غير محصّلة</th><th className="p-2">متأخرة</th><th className="p-2">مرتجعة</th><th className="p-2">إجمالي التعرض</th></>}
      <th className="p-2">0-30</th><th className="p-2">31-60</th><th className="p-2">61-90</th><th className="p-2">+90</th><th className="p-2">غير مخصص</th><th className="p-2">{L.sales}</th>
      <th className="p-2">آخر عملية</th><th className="p-2">{L.pay}</th><th className="p-2">المسؤول</th><th className="p-2">{L.promise}</th><th className="p-2">تنبيه</th><th className="p-2"/></tr></thead><tbody>
      {rows.map(r=><tr key={r.id} className="border-t align-top hover:bg-slate-50">
        <td className="p-2"><div className="font-bold">{r.name}</div><div className="font-mono text-xs text-slate-400" dir="ltr">{r.code}</div></td>
        <td className="p-2"><div className="flex flex-col gap-0.5" dir="ltr">{r.currencies.map(c=><span key={c.currency} className={`font-mono text-xs font-bold ${c.side==='OWES_US'?(kind==='customers'?'text-rose-700':'text-rose-700'):c.side==='WE_OWE'?'text-emerald-700':'text-slate-400'}`}>{nf(c.balance)} {c.currency} <span className="font-sans font-normal text-slate-500">{sideLabel(c)}</span></span>)}</div></td>
        {kind==='customers'&&<><td className="p-2"><Stack row={r} pick={c=>nf(c.totalDebit)}/></td><td className="p-2"><Stack row={r} pick={c=>nf(c.totalCredit)}/></td><td className="p-2">{r.currencies.some(c=>c.pendingCheques>0)?<button type="button" onClick={()=>setChqRow(r)} className="text-right underline decoration-dotted" title="عرض تفاصيل الشيكات"><Stack row={r} pick={c=>c.pendingCheques>0?nf(c.pendingCheques):'—'} cls="text-amber-800"/></button>:<span className="text-slate-300">—</span>}</td><td className="p-2"><Stack row={r} pick={c=>c.overdueCheques>0?nf(c.overdueCheques):'—'} cls="text-rose-700"/></td><td className="p-2"><Stack row={r} pick={c=>c.returnedCheques>0?nf(c.returnedCheques):'—'} cls="text-rose-700"/></td><td className="p-2"><Stack row={r} pick={c=>nf(c.expectedBalance)}/></td></>}
        <td className="p-2"><Stack row={r} pick={c=>nf(c.aging.d0_30)}/></td><td className="p-2"><Stack row={r} pick={c=>nf(c.aging.d31_60)}/></td>
        <td className="p-2"><Stack row={r} pick={c=>nf(c.aging.d61_90)}/></td><td className="p-2"><Stack row={r} pick={c=>nf(c.aging.d90plus)} cls="text-rose-700"/></td>
        <td className="p-2"><Stack row={r} pick={c=>nf(c.aging.unallocated)} cls="text-slate-500"/></td>
        <td className="p-2"><Stack row={r} pick={c=>c.sales12m>0?`${nf(c.sales12m)}`:'—'}/></td>
        <td className="p-2 whitespace-nowrap text-xs">{r.lastOperationDate?fmtDate(r.lastOperationDate):'—'}</td><td className="p-2 whitespace-nowrap text-xs">{r.lastPaymentDate??'—'}</td>
        <td className="p-2 text-xs">{r.profile?.ownerName??'—'}</td>
        <td className="p-2 text-xs"><div>{r.profile?.expectedCollectionDate?fmtDate(r.profile?.expectedCollectionDate):'—'}</div>{r.profile?.promisedAmount!=null&&<div className="font-mono text-slate-500" dir="ltr">{nf(r.profile.promisedAmount)} {r.profile.promisedCurrency}</div>}</td>
        <td className="p-2"><div className="flex flex-col gap-1 text-[11px] font-bold">{r.alerts.promiseOverdue&&<span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-900">تجاوز موعد {kind==='customers'?'التحصيل':'السداد'}</span>}{r.alerts.limitExceeded&&<span className="rounded bg-rose-100 px-1.5 py-0.5 text-rose-800">تجاوز حد الائتمان</span>}</div></td>
        <td className="p-2"><div className="flex flex-wrap gap-1">
          <Link to={`${L.statement}${r.id}`} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-bold"><FileText className="h-3.5 w-3.5"/>كشف</Link>
          <button type="button" onClick={()=>setFollow(r)} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-bold"><ClipboardList className="h-3.5 w-3.5"/>متابعة</button>
          <button type="button" onClick={()=>setShare(r)} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-bold"><Send className="h-3.5 w-3.5"/>مشاركة</button>
        </div></td>
      </tr>)}
      {!rows.length&&!loading&&<tr><td colSpan={21} className="p-8 text-center text-slate-400">لا توجد نتائج.</td></tr>}
    </tbody></table></div>}

    {chqRow&&<PartyChecksModal row={chqRow} onClose={()=>setChqRow(null)}/>}
    {follow&&<FollowUp kind={kind} row={follow} L={L} onClose={()=>setFollow(null)} onSaved={()=>{setFollow(null);void load();}}/>}
    {share&&<ShareModal kind={kind} row={share} onClose={()=>setShare(null)}/>}
  </div>;
}

/* ───── تفاصيل شيكات العميل غير المحصّلة (بحوزتنا/مودَع/مظهّر) والمرتجعة ───── */
const CHQ_STATUS:Record<string,string>={RECEIVED:'بحوزتنا',DEPOSITED:'مودع — قيد التحصيل',PAID_OUT:'مظهّر لطرف',CLEARED:'محصّل',RETURNED:'مرتجع'};
function PartyChecksModal({row,onClose}:{row:PartyBalanceRow;onClose:()=>void}){
  const [list,setList]=useState<CheckDto[]|null>(null);
  useEffect(()=>{void listChecks({search:row.name,pageSize:200}).then(r=>setList(r.rows.filter(c=>c.party_id===row.id&&c.status!=='CLEARED'))).catch(()=>setList([]));},[row]);
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3" role="dialog" aria-modal="true"><div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl" dir="rtl">
    <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-black">شيكات {row.name}</h3><button type="button" onClick={onClose} aria-label="إغلاق"><X className="h-5 w-5"/></button></div>
    {list===null?<Loader2 className="h-5 w-5 animate-spin"/>:!list.length?<p className="text-sm text-slate-500">لا شيكات غير محصّلة.</p>:
    <table className="w-full text-right text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="p-2">رقم الشيك</th><th className="p-2">البنك</th><th className="p-2">القيمة</th><th className="p-2">الاستحقاق</th><th className="p-2">الحالة</th><th className="p-2">سند</th></tr></thead>
    <tbody>{list.map(c=><tr key={c.id} className="border-t"><td className="p-2 font-mono" dir="ltr">{c.check_no}</td><td className="p-2">{c.bank_name}</td><td className="p-2 font-mono" dir="ltr">{nf(Number(c.amount))} {c.currency_code}</td><td className="p-2">{c.due_date.slice(0,10)}</td><td className="p-2">{CHQ_STATUS[c.status]??c.status}{c.endorsed_to_name?` ← ${c.endorsed_to_name}`:''}</td><td className="p-2">{c.voucher_id?<Link to={`/bonds/records/${c.voucher_id}`} className="text-indigo-700 underline">{c.voucher_no}</Link>:'—'}</td></tr>)}</tbody></table>}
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

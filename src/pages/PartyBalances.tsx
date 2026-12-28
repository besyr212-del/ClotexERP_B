import {useCallback,useEffect, useId,useMemo,useRef,useState} from 'react';
import { useTranslation } from 'react-i18next';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDate } from '../lib/dateFormat';
import {useSearchParams,Link} from 'react-router-dom';
import * as XLSX from 'xlsx';
import {
  ChevronDown,
  ChevronUp,
  ClipboardList,
  FileSpreadsheet,
  FileText,
  History,
  LayoutGrid,
  Loader2,
  MessageCircle,
  Printer,
  Receipt,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  SlidersHorizontal,
  Table2,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import {downloadPrintPdf} from '../lib/api/documentPdfApi';
import {fetchMe,type AuthUser} from '../lib/api/authApi';
import {canAccessRoute,canViewModule} from '../lib/permissionNav';
import {BRAND} from '../branding';
import {buildExcelAoa,buildGroups,CHEQUE_FILTER_OPTIONS,cellText,columnsFor,filtersText,nf,sideWord,signWord,summaryCards,visibleColumns,type ColDef,type ReportMode} from '../lib/partyBalancesReportModel';
import {renderPartyBalancesReportHtml} from '../lib/printing/renderPartyBalancesReport';
import {DateInput} from '../components/common/DateInput';
import { listSalesReps, type SalesRepCandidate } from '../lib/api/customersApi';
import {addPartyNote,getPartyBalances,listPartyCheques,listPartyNotes,savePartyProfile,type BalanceKind,type ChequeFilter,type PartyBalanceRow,type PartyBalancesResult,type PartyChequeRow,type PartyNote,type SideFilter} from '../lib/api/partyBalancesApi';
import {fetchChatPeers,type ChatPeer} from '../lib/api/chatApi';
import {StatementShareModal} from '../components/statements/StatementShareModal';
import {useUserUiPref} from '../lib/useUserUiPref';
import {PartyScreenHeader} from '../components/parties/PartyScreenHeader';
import {PartyKpiCard} from '../components/parties/PartyKpiCard';
import {ActiveFilterBar,type ActiveFilterChip} from '../components/parties/ActiveFilterBar';
import {SearchableFilterSelect,type SearchableFilterOption} from '../components/parties/SearchableFilterSelect';
import {RowActionsMenu,type RowActionItem} from '../components/parties/RowActionsMenu';
import {ColumnCustomizerPopover} from '../components/parties/ColumnCustomizerPopover';
import {BranchChequesModal,type ChequeKpiBucket} from '../components/parties/BranchChequesModal';
import { todayYmd } from '../lib/businessDate';

const ROUTES={
  customers:{statement:'/customers/statement?customerId=',log:'/customers/log?partyId='},
  suppliers:{statement:'/suppliers/statement?supplierId=',log:'/suppliers/log?partyId='},
} as const;

export function PartyBalancesPage({kind}:{kind:BalanceKind}){
  const {t,i18n}=useTranslation('partyBalances');
  const isAr=!i18n.language.startsWith('tr');
  /** الأرقام تُكتب من اليسار دائماً وتُحاذى مع بداية السطر بلغة الشاشة. */
  const numAlign={textAlign:isAr?'right':'left'} as const;
  const L=ROUTES[kind];
  const radioId = useId();
  const [data,setData]=useState<PartyBalancesResult|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  const [urlParams]=useSearchParams();
  const [me,setMe]=useState<AuthUser|null>(null);
  useEffect(()=>{void fetchMe().then(setMe).catch(()=>setMe(null));},[]);

  // الروابط القادمة من اللوحة/التنبيهات تطبّق البحث والفلاتر تلقائياً (?search= &currency= &alerts=1 &all=1)
  const [search,setSearch]=useState(urlParams.get('search')??''),[currency,setCurrency]=useState(urlParams.get('currency')??''),[onlyBal,setOnlyBal]=useState(urlParams.get('all')!=='1'),[onlyAlerts,setOnlyAlerts]=useState(urlParams.get('alerts')==='1');
  const [repId,setRepId]=useState(''),[reps,setReps]=useState<SalesRepCandidate[]>([]);
  const [selectedPartyId,setSelectedPartyId]=useState('');
  const partyCacheRef=useRef<Map<string,SearchableFilterOption>>(new Map());
  useEffect(()=>{if(kind==='customers')void listSalesReps().then(setReps).catch(()=>setReps([]));},[kind]);

  const sortKey=`partyBalancesSort:${kind}`;
  const saved=useMemo(()=>{try{return JSON.parse(localStorage.getItem(sortKey)??'{}') as {sort?:string;dir?:string};}catch{return {};}},[sortKey]);
  const [sort,setSort]=useState<'name'|'balance'|'lastPayment'|'lastOperation'>(['name','balance','lastPayment','lastOperation'].includes(saved.sort??'')?saved.sort as 'balance':'balance'),[dir,setDir]=useState<'asc'|'desc'>(saved.dir==='asc'?'asc':'desc');
  useEffect(()=>{try{localStorage.setItem(sortKey,JSON.stringify({sort,dir}));}catch{/* ignore */}},[sortKey,sort,dir]);
  const [follow,setFollow]=useState<PartyBalanceRow|null>(null),[share,setShare]=useState<PartyBalanceRow|null>(null);

  // إعدادات العرض والطباعة تُحفظ لكل مستخدم: الوضع، الأعمدة، اتجاه الطباعة، وحالات الطي/التبديل.
  const prefKey=me?`partyBalancesPrefs:${me.id}:${kind}`:null;
  const [mode,setMode]=useState<ReportMode>('compact'),[colsSel,setColsSel]=useState<string[]|null>(null),[orientation,setOrientation]=useState<'portrait'|'landscape'>('portrait'),[showSettings,setShowSettings]=useState(false);
  useEffect(()=>{if(!prefKey)return;try{const p=JSON.parse(localStorage.getItem(prefKey)??'{}') as {mode?:ReportMode;cols?:string[]|null;orientation?:'portrait'|'landscape'};if(p.mode==='detailed'||p.mode==='compact')setMode(p.mode);if(Array.isArray(p.cols))setColsSel(p.cols);if(p.orientation==='landscape'||p.orientation==='portrait')setOrientation(p.orientation);}catch{/* ignore */}},[prefKey]);
  const savePrefs=(next:{mode?:ReportMode;cols?:string[]|null;orientation?:'portrait'|'landscape'})=>{
    const m=next.mode??mode,c=next.cols===undefined?colsSel:next.cols,o=next.orientation??orientation;
    setMode(m);setColsSel(c);setOrientation(o);
    if(prefKey)try{localStorage.setItem(prefKey,JSON.stringify({mode:m,cols:c,orientation:o}));}catch{/* ignore */}
  };

  // تفضيلات الفلاتر المتقدمة (مغلقة افتراضياً)، طي مؤشرات الشيكات، ونمط البطاقات/الجدول للجوال
  const [advOpen,setAdvOpen]=useUserUiPref<boolean>(me?.id,`balancesAdvOpen:${kind}`,false);
  const [chequesOpen,setChequesOpen]=useUserUiPref<boolean>(me?.id,`balancesChequesOpen:${kind}`,true);
  const [viewMode,setViewMode]=useUserUiPref<'auto'|'cards'|'table'>(me?.id,`balancesView:${kind}`,'auto');
  const [isMobileViewport,setIsMobileViewport]=useState(()=>typeof window!=='undefined'?window.innerWidth<768:false);
  useEffect(()=>{
    const onResize=()=>setIsMobileViewport(window.innerWidth<768);
    window.addEventListener('resize',onResize);
    return ()=>window.removeEventListener('resize',onResize);
  },[]);
  const effectiveView=viewMode==='auto'?(isMobileViewport?'cards':'table'):viewMode;

  const [scope,setScope]=useState('all');
  const [sideFilter,setSideFilter]=useState<SideFilter|''>('');
  const [chequeModalBucket,setChequeModalBucket]=useState<ChequeKpiBucket|null>(null);
  const scopeOpt=CHEQUE_FILTER_OPTIONS.find(o=>o.value===scope)??CHEQUE_FILTER_OPTIONS[0];
  const effectiveSide:SideFilter|undefined=sideFilter||(kind==='customers'?scopeOpt.side:undefined);
  const effectiveCheque:ChequeFilter|undefined=kind==='customers'?scopeOpt.cheque:undefined;

  const load=useCallback(async()=>{
    setLoading(true);setError('');
    try{
      const res=await getPartyBalances(kind,{
        search:search.trim()||undefined,
        currency:currency||undefined,
        onlyWithBalance:onlyBal,
        onlyAlerts,
        sort,
        dir,
        salesRepId:kind==='customers'&&repId?repId:undefined,
        side:effectiveSide,
        cheque:effectiveCheque,
      });
      setData(res);
      for(const r of res.rows){
        partyCacheRef.current.set(r.id,{
          value:r.id,
          label:r.name,
          sublabel:r.code||r.phone||null,
          keywords:[r.code,r.phone],
        });
      }
    }
    catch(e){setError(e instanceof Error?e.message:t('loadFailed'));}
    finally{setLoading(false);}
  },[kind,search,currency,onlyBal,onlyAlerts,sort,dir,repId,effectiveSide,effectiveCheque]);
  useEffect(()=>{const h=setTimeout(()=>void load(),250);return ()=>clearTimeout(h);},[load]);
  useLiveRefresh(['customers', 'suppliers', 'accounts', 'treasury', 'sales', 'purchases'], load);

  const [chqRow,setChqRow]=useState<PartyBalanceRow|null>(null);
  const allRows=data?.rows??[];
  const rows=useMemo(
    ()=>selectedPartyId?allRows.filter(r=>r.id===selectedPartyId):allRows,
    [allRows,selectedPartyId],
  );
  const partyOptions=useMemo(()=>{
    const map=new Map(partyCacheRef.current);
    for(const r of allRows){
      map.set(r.id,{value:r.id,label:r.name,sublabel:r.code||r.phone||null,keywords:[r.code,r.phone]});
    }
    return [...map.values()].sort((a,b)=>a.label.localeCompare(b.label,isAr?'ar':'tr'));
  },[allRows,isAr]);
  const repOptions=useMemo<SearchableFilterOption[]>(()=>[
    {value:'none',label:t('noRep')},
    ...reps.map(r=>({value:r.id,label:r.full_name,sublabel:null})),
  ],[reps,t]);

  const currencies=useMemo(()=>[...new Set(rows.flatMap(r=>r.currencies.map(c=>c.currency)))].sort(),[rows]);
  const allCols=useMemo(()=>columnsFor(kind,t),[kind,t]);
  const cols=useMemo(()=>visibleColumns(kind,mode,colsSel,t),[kind,mode,colsSel,t]);
  const groups=useMemo(()=>buildGroups(kind,rows,cols,{currency:currency||undefined,sort,dir},t),[kind,rows,cols,currency,sort,dir,t]);
  const summary=useMemo(()=>(data?.summary??[]).filter(s=>!currency||s.currency===currency),[data,currency]);
  const scopeLabel=kind==='customers'?(scope!=='all'?t(`scope.${scope}`):undefined):(sideFilter?t(`supplierSide.${sideFilter}`):undefined);
  const filterText=filtersText([[t('filter.currency'),currency||undefined],[t('filter.scope'),scopeLabel],[t('filter.search'),search.trim()||undefined],[t('filter.nonZero'),onlyBal?t('yes'):undefined],[t('filter.alertsOnly'),onlyAlerts?t('yes'):undefined],[t('filter.rep'),repId?(repId==='none'?t('noRep'):reps.find(r=>r.id===repId)?.full_name):undefined]],t);
  const title=t(`${kind}.title`);
  const company=me?.companyName??'';
  const dateTxt=fmtDate(new Date());
  const printHtml=(browserPrint:boolean)=>renderPartyBalancesReportHtml({kind,mode,orientation,title,company,date:dateTxt,filters:filterText,logoSrc:BRAND.logoInline,cols,groups,summary,browserPrint,lang:isAr?'ar':'tr',t});

  const exportExcel=()=>{
    const aoa=buildExcelAoa(kind,groups,cols,summary,{title,company,date:dateTxt,filters:filterText,mode},t);
    const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(aoa),title.slice(0,30));
    XLSX.writeFile(wb,`${kind}-balances-${todayYmd()}.xlsx`);
  };
  const print=()=>{
    const w=window.open('','_blank','width=1100,height=800');if(!w)return;
    w.document.write(printHtml(true));w.document.close();w.focus();setTimeout(()=>w.print(),400);
  };
  const exportPdf=async()=>{
    try{await downloadPrintPdf(printHtml(false),`${kind}-balances-${todayYmd()}`);}
    catch(e){setError(e instanceof Error?e.message:t('pdfFailed'));}
  };

  const statementRoute=kind==='customers'?'/customers/statement':'/suppliers/statement';
  const auditRoute=kind==='customers'?'/customers/log':'/suppliers/log';
  const canStatement=canAccessRoute(me,statementRoute);
  const canAuditLog=canViewModule(me,kind==='customers'?'customers.audit_log':'suppliers.audit_log');

  const clearAllFilters=()=>{
    setSearch('');
    setSelectedPartyId('');
    setCurrency('');
    setRepId('');
    setScope('all');
    setSideFilter('');
    setOnlyBal(true);
    setOnlyAlerts(false);
    setSort('balance');
    setDir('desc');
  };

  const activeChips=useMemo<ActiveFilterChip[]>(()=>{
    const chips:ActiveFilterChip[]=[];
    if(search.trim())chips.push({key:'search',label:t('filter.search'),value:search.trim(),onClear:()=>setSearch('')});
    if(selectedPartyId){
      const p=partyOptions.find(o=>o.value===selectedPartyId);
      chips.push({key:'party',label:t(`${kind}.party`),value:p?.label??selectedPartyId,onClear:()=>setSelectedPartyId('')});
    }
    if(kind==='customers'&&repId){
      const rp=repOptions.find(o=>o.value===repId);
      chips.push({key:'rep',label:t('filter.rep'),value:rp?.label??repId,onClear:()=>setRepId('')});
    }
    if(currency)chips.push({key:'currency',label:t('filter.currency'),value:currency,onClear:()=>setCurrency('')});
    if(sideFilter){
      const lbl=kind==='customers'?(sideFilter==='debtors'?t('customerSide.debtors'):t('customerSide.creditors')):t(`supplierSide.${sideFilter}`);
      chips.push({key:'side',label:t('filter.side'),value:lbl,onClear:()=>{setSideFilter('');if(scope==='debtors'||scope==='creditors')setScope('all');}});
    }
    if(kind==='customers'&&scope!=='all'&&scope!=='debtors'&&scope!=='creditors'){
      chips.push({key:'scope',label:t('filter.cheques'),value:t(`scope.${scope}`),onClear:()=>setScope('all')});
    }
    if(!onlyBal)chips.push({key:'allBal',label:t('filter.balances'),value:t('filter.includeZero'),onClear:()=>setOnlyBal(true)});
    if(onlyAlerts)chips.push({key:'alerts',label:t('filter.alerts'),value:t('filter.withAlerts'),onClear:()=>setOnlyAlerts(false)});
    return chips;
  },[search,selectedPartyId,partyOptions,t,kind,repId,repOptions,currency,sideFilter,scope,onlyBal,onlyAlerts]);

  const advancedActiveCount=[
    sideFilter||(kind==='customers'&&scope!=='all'),
    !onlyBal,
    onlyAlerts,
    sort!=='balance'||dir!=='desc',
    mode!=='compact',
  ].filter(Boolean).length;

  const toneCls=(c:ColDef,side:string)=>c.tone==='pending'?'text-amber-700 font-bold':c.tone==='danger'?'text-rose-700 font-bold':(c.type==='bal'||c.type==='signed')?(side==='OWES_US'?'text-rose-700 font-bold':side==='WE_OWE'?'text-emerald-700 font-bold':'text-slate-400'):'';
  const isNum=(c:ColDef)=>c.type==='num'||c.type==='bal'||c.type==='signed';
  const chequeCols=new Set(['pending','endorsed','overdue','returned']);
  const CHEQUE_CARD_KEYS=new Set(['pending','endorsed','overdue','returned']);
  const CHEQUE_BUCKET_BY_KEY:Record<string,ChequeKpiBucket>={pending:'any',endorsed:'endorsed',overdue:'overdue',returned:'returned'};

  const buildRowActions=(r:PartyBalanceRow,c:PartyBalanceRow['currencies'][number]):RowActionItem[]=>{
    const items:RowActionItem[]=[];
    if(canStatement){
      items.push({key:'statement',label:t('action.statement'),icon:<FileText className="h-3.5 w-3.5"/>,to:`${L.statement}${r.id}`,tone:'purple'});
    }
    if(canAuditLog){
      items.push({key:'audit',label:t('action.log'),icon:<History className="h-3.5 w-3.5"/>,to:`${L.log}${r.id}`,tone:'default'});
    }
    if(kind==='customers'&&(c.pendingCheques>0||c.returnedCheques>0)){
      items.push({key:'cheques',label:t('action.cheques'),icon:<Receipt className="h-3.5 w-3.5"/>,onClick:()=>setChqRow(r),tone:'default'});
    }
    items.push({key:'followup',label:t('action.followup'),icon:<ClipboardList className="h-3.5 w-3.5"/>,onClick:()=>setFollow(r),tone:'default'});
    items.push({key:'share',label:t('action.share'),icon:<Send className="h-3.5 w-3.5"/>,onClick:()=>setShare(r),tone:'primary'});
    return items;
  };

  return <div className="space-y-4 pb-24">
    <PartyScreenHeader
      title={title}
      subtitle={t(`${kind}.sub`)}
      badges={<span className="inline-flex items-center gap-1 rounded-full border border-[#54349A]/25 bg-[#F1EDFA] px-2.5 py-0.5 text-xs font-bold text-[#54349A]"><Users className="h-3 w-3"/>{t(`${kind}.count`,{count:rows.length})}</span>}
      infoTitle={t('info.title')}
      infoButtonTestId="pb-info-btn"
      infoBody={<div className="space-y-2">
        {data?.note&&<p className="rounded-lg bg-[#F1EDFA] p-2 font-medium text-[#54349A]">{t('info.note')}</p>}
        <p>• {t('info.perCurrency')}</p>
        <p>• <span className="font-bold text-rose-700">{t('info.debitRed')}</span>{isAr?' و':', '}<span className="font-bold text-emerald-700">{t('info.creditGreen')}</span>{isAr?' و':', '}<span className="font-bold text-[#54349A]">{t('info.netPurple')}</span>.</p>
        {kind==='customers'&&<p>• {t('info.cheques')}</p>}
      </div>}
      actions={<>
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="group" aria-label={t('view.mode')}>
          <button type="button" data-testid="pb-view-cards" onClick={()=>setViewMode('cards')} className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-bold transition ${effectiveView==='cards'?'bg-[#54349A] text-white shadow-xs':'text-slate-600 hover:text-slate-900'}`}><LayoutGrid className="h-3.5 w-3.5"/><span className="hidden sm:inline">{t('view.cards')}</span></button>
          <button type="button" data-testid="pb-view-table" onClick={()=>setViewMode('table')} className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-bold transition ${effectiveView==='table'?'bg-[#54349A] text-white shadow-xs':'text-slate-600 hover:text-slate-900'}`}><Table2 className="h-3.5 w-3.5"/><span className="hidden sm:inline">{t('view.table')}</span></button>
        </div>
        <ColumnCustomizerPopover
          columns={allCols.map(c=>({key:c.key,label:c.label,locked:c.key==='serial'||c.key==='name'}))}
          visibleKeys={cols.map(c=>c.key)}
          onChange={next=>savePrefs({cols:next})}
          onReset={()=>savePrefs({cols:null})}
          testId="pb-columns-btn"
        />
        <button type="button" data-testid="pb-settings" onClick={()=>setShowSettings(v=>!v)} className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 min-h-9 py-1.5 text-[13px] font-bold transition ${showSettings?'border-[#54349A] bg-[#F1EDFA] text-[#54349A]':'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}><Settings2 className="h-3.5 w-3.5 text-[#54349A]"/><span className="hidden sm:inline">{t('printSettings')}</span></button>
        <button type="button" onClick={exportExcel} disabled={!groups.length} className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 min-h-9 py-1.5 text-[13px] font-bold text-emerald-800 hover:bg-emerald-100 disabled:opacity-40"><FileSpreadsheet className="h-3.5 w-3.5"/>Excel</button>
        <button type="button" onClick={print} disabled={!groups.length} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 min-h-9 py-1.5 text-[13px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40"><Printer className="h-3.5 w-3.5"/>{t('print')}</button>
        <button type="button" onClick={()=>void exportPdf()} disabled={!groups.length} className="inline-flex items-center gap-1.5 rounded-lg border border-[#54349A]/30 bg-[#F1EDFA] px-2.5 min-h-9 py-1.5 text-[13px] font-bold text-[#54349A] hover:bg-[#E6DEF6] disabled:opacity-40"><FileText className="h-3.5 w-3.5"/>PDF</button>
        <button type="button" onClick={()=>void load()} className="inline-flex items-center gap-1.5 rounded-lg bg-[#54349A] px-2.5 min-h-9 py-1.5 text-[13px] font-bold text-white hover:bg-[#45297F]"><RefreshCw className={`h-3.5 w-3.5 ${loading?'animate-spin':''}`}/><span className="hidden sm:inline">{t('refresh')}</span></button>
      </>}
    />

    {showSettings&&<div data-testid="pb-settings-panel" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-3.5 text-xs shadow-sm">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2 font-bold text-slate-800">{t('settings.mode')}
          <label className="flex items-center gap-1 font-normal"><input type="radio" name={`${radioId}-pbmode`} checked={mode==='compact'} onChange={()=>{savePrefs({mode:'compact',cols:null,orientation:'portrait'});}} className="accent-[#54349A]"/>{t('settings.compact')}</label>
          <label className="flex items-center gap-1 font-normal"><input type="radio" name={`${radioId}-pbmode`} checked={mode==='detailed'} onChange={()=>{savePrefs({mode:'detailed',cols:null,orientation:'landscape'});}} className="accent-[#54349A]"/>{t('settings.detailed')}</label></div>
        <label className="flex items-center gap-2 font-bold text-slate-800">{t('settings.orientation')}
          <select value={orientation} onChange={e=>savePrefs({orientation:e.target.value as 'portrait'|'landscape'})} className="rounded-lg border border-slate-200 px-2 py-1 font-normal"><option value="portrait">{t('settings.portrait')}</option><option value="landscape">{t('settings.landscape')}</option></select></label>
      </div>
      <div><div className="mb-1.5 font-bold text-slate-700">{t('settings.columns')}</div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">{allCols.filter(c=>c.key!=='serial'&&c.key!=='name').map(c=>{const on=cols.some(x=>x.key===c.key);return <label key={c.key} className="flex items-center gap-1.5"><input type="checkbox" checked={on} onChange={()=>{const cur=cols.map(x=>x.key);const next=on?cur.filter(k=>k!==c.key):[...cur,c.key];savePrefs({cols:next});}} className="accent-[#54349A]"/>{c.label}</label>;})}</div>
        <button type="button" className="mt-2 text-xs font-bold text-[#54349A] underline" onClick={()=>savePrefs({cols:null})}>{t('settings.resetColumns')}</button>
        <p className="mt-1 text-xs text-slate-400">{t('settings.saved')}</p></div>
    </div>}

    {/* البحث والفلاتر الأساسية + قسم الفلاتر المتقدمة القابل للطي */}
    <div className="space-y-2.5 rounded-2xl border border-slate-200/90 bg-white p-3 shadow-sm">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-12">
        <div className="lg:col-span-3">
          <input value={search} onChange={e=>setSearch(e.target.value)} data-testid="pb-search" placeholder={t('searchPlaceholder')} className="w-full rounded-lg border border-slate-200 px-3 min-h-9 py-1.5 text-[13px] outline-none focus:border-[#54349A] focus:ring-2 focus:ring-[#54349A]/20"/>
        </div>
        <div className="lg:col-span-3">
          <SearchableFilterSelect
            testId="pb-party-select"
            value={selectedPartyId}
            onChange={setSelectedPartyId}
            options={partyOptions}
            placeholder={t(`${kind}.select`)}
            allLabel={t(`all.${kind}`)}
          />
        </div>
        {kind==='customers'&&<div className="lg:col-span-2">
          <SearchableFilterSelect
            testId="pb-rep-select"
            value={repId}
            onChange={setRepId}
            options={repOptions}
            placeholder={t('repPlaceholder')}
            allLabel={t('allReps')}
          />
        </div>}
        <div className={kind==='customers'?'lg:col-span-2':'lg:col-span-3'}>
          <select value={currency} onChange={e=>setCurrency(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-2.5 min-h-9 py-1.5 text-[13px] font-medium text-slate-700 outline-none focus:border-[#54349A]" aria-label={t('filter.currency')}><option value="">{t('allCurrencies')}</option>{currencies.map(c=><option key={c} value={c}>{c}</option>)}</select>
        </div>
        <div className={`flex flex-wrap items-center justify-end gap-1.5 ${kind==='customers'?'lg:col-span-2':'lg:col-span-3'}`}>
          <button
            type="button"
            data-testid="pb-adv-toggle"
            aria-expanded={advOpen}
            onClick={()=>setAdvOpen(v=>!v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 min-h-9 py-1.5 text-[13px] font-bold transition ${advOpen||advancedActiveCount>0?'border-[#54349A]/40 bg-[#F1EDFA] text-[#54349A]':'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5"/>
            <span>{t('advanced')}</span>
            {advancedActiveCount>0&&<span className="rounded-full bg-[#54349A] px-1.5 py-0.5 text-xs font-black text-white">{advancedActiveCount}</span>}
            {advOpen?<ChevronUp className="h-3.5 w-3.5"/>:<ChevronDown className="h-3.5 w-3.5"/>}
          </button>
          {(activeChips.length>0||sort!=='balance'||dir!=='desc')&&<button type="button" data-testid="pb-reset-filters" onClick={clearAllFilters} className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 min-h-9 py-1.5 text-[13px] font-bold text-rose-700 hover:bg-rose-100"><RotateCcw className="h-3.5 w-3.5"/>{t('reset',{count:activeChips.length})}</button>}
        </div>
      </div>

      {advOpen&&<div data-testid="pb-adv-panel" className="grid grid-cols-1 gap-2 border-t border-slate-100 pt-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {kind==='customers'?(
          <select data-testid="pb-scope" value={scope} onChange={e=>{const v=e.target.value;setScope(v);if(v==='debtors'||v==='creditors')setSideFilter(v);else if(sideFilter)setSideFilter('');}} className="rounded-lg border border-slate-200 bg-white px-2.5 min-h-9 py-1.5 text-[13px] font-medium" aria-label={t('scopeLabel')}>{CHEQUE_FILTER_OPTIONS.map(o=><option key={o.value} value={o.value}>{t(`scope.${o.value}`)}</option>)}</select>
        ):(
          <select data-testid="pb-scope" value={sideFilter} onChange={e=>setSideFilter(e.target.value as SideFilter|'')} className="rounded-lg border border-slate-200 bg-white px-2.5 min-h-9 py-1.5 text-[13px] font-medium" aria-label={t('scopeLabel')}>
            <option value="">{t('all.suppliers')}</option>
            <option value="creditors">{t('supplierSide.creditors')}</option>
            <option value="debtors">{t('supplierSide.debtors')}</option>
          </select>
        )}
        <select value={`${sort}:${dir}`} onChange={e=>{const [a,b]=e.target.value.split(':');setSort(a as typeof sort);setDir(b as typeof dir);}} className="rounded-lg border border-slate-200 bg-white px-2.5 min-h-9 py-1.5 text-[13px] font-medium" aria-label={t('sort.label')}><option value="balance:desc">{t('sort.balanceDesc')}</option><option value="balance:asc">{t('sort.balanceAsc')}</option><option value="name:asc">{t('sort.name')}</option><option value="lastPayment:desc">{t('sort.lastPaymentDesc')}</option><option value="lastPayment:asc">{t('sort.lastPaymentAsc')}</option><option value="lastOperation:desc">{t('sort.lastOperation')}</option></select>
        <div className="flex flex-wrap items-center gap-3 px-1 text-xs font-medium text-slate-700 lg:col-span-2">
          <label className="flex cursor-pointer items-center gap-1.5"><input type="checkbox" checked={onlyBal} onChange={e=>setOnlyBal(e.target.checked)} className="accent-[#54349A]"/>{t('filter.nonZero')}</label>
          <label className="flex cursor-pointer items-center gap-1.5"><input type="checkbox" checked={onlyAlerts} onChange={e=>setOnlyAlerts(e.target.checked)} className="accent-[#54349A]"/>{t('filter.alertsOnly')}</label>
        </div>
      </div>}
    </div>

    <ActiveFilterBar chips={activeChips} onClearAll={clearAllFilters}/>

    {error&&<p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm font-bold text-rose-700">{error}</p>}

    {loading&&!data?<div className="p-8 text-center text-slate-500"><Loader2 className="inline h-5 w-5 animate-spin text-[#54349A]"/></div>:
    !groups.length?<p className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-slate-400">{t('empty')}</p>:
    groups.map(g=>{
      const s=summary.find(x=>x.currency===g.currency);
      const netWord=signWord(g.net,t);
      const allCards=s?summaryCards(kind,s,t):[];
      const mainCards=allCards.filter(c=>!CHEQUE_CARD_KEYS.has(c.key)&&c.key!=='potential');
      const potentialCard=allCards.find(c=>c.key==='potential');
      const chequeCards=allCards.filter(c=>CHEQUE_CARD_KEYS.has(c.key));
      const rowCount=g.sections.reduce((acc,sec)=>acc+sec.items.length,0);
      return <section key={g.currency} data-testid={`pb-group-${g.currency}`} className="space-y-3 rounded-2xl border border-slate-200/80 bg-white/70 p-3 shadow-xs sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 pb-2">
          <div className="flex items-center gap-2">
            <span className="rounded-lg bg-[#54349A] px-2.5 py-0.5 text-xs font-black text-white" dir="ltr">{g.currency}</span>
            <h2 className="text-base font-black text-slate-900">{t('group.title',{currency:g.currency})}</h2>
            <span className="text-xs font-semibold text-slate-500">{t('group.accounts',{count:rowCount})}</span>
          </div>
          <span className="text-xs font-bold text-[#54349A]">{t('group.net')} <span className="tabular-nums" dir="ltr">{nf(Math.abs(g.net))}</span> {netWord}</span>
        </div>

        {s&&<>
          <div data-testid="pb-cards" className={`grid grid-cols-2 gap-2 ${kind==='customers'?'sm:grid-cols-3 lg:grid-cols-5':'lg:grid-cols-4'}`}>
            {mainCards.map(c=>{
              const mappedSide:SideFilter|''=c.key==='parties'?'':kind==='customers'?(c.key==='debtors'?'debtors':'creditors'):(c.key==='debtors'?'creditors':'debtors');
              const clickable=c.key==='parties'||c.key==='debtors'||c.key==='creditors';
              const isActive=c.key==='parties'?sideFilter==='':(clickable&&sideFilter===mappedSide);
              return <PartyKpiCard
                key={c.key}
                testId={`pb-card-${c.key}`}
                label={c.label}
                value={c.value}
                hint={c.hint}
                tone={c.tone as 'neutral'|'debit'|'credit'|'net'}
                active={c.key!=='parties'&&isActive}
                compact
                onClick={clickable?()=>{
                  if(c.key==='parties'){setSideFilter('');if(scope==='debtors'||scope==='creditors')setScope('all');}
                  else{
                    const next=sideFilter===mappedSide?'':mappedSide;
                    setSideFilter(next);
                    if(kind==='customers'&&(scope==='debtors'||scope==='creditors'||next==='debtors'||next==='creditors'))setScope(next||'all');
                  }
                }:undefined}
              />;
            })}
            {kind==='customers'&&potentialCard&&<PartyKpiCard
              testId="pb-card-potential"
              label={potentialCard.label}
              value={potentialCard.value}
              hint={potentialCard.hint}
              tone="net"
              compact
              icon={<Wallet className="h-3.5 w-3.5"/>}
            />}
          </div>

          {kind==='customers'&&chequeCards.length>0&&<div className="rounded-xl border border-[#54349A]/20 bg-[#F8F8FA] p-2.5">
            <button
              type="button"
              data-testid="pb-cheques-section-toggle"
              aria-expanded={chequesOpen}
              onClick={()=>setChequesOpen(v=>!v)}
              className="flex w-full flex-wrap items-center justify-between gap-2 text-start text-xs font-black text-[#54349A]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Receipt className="h-4 w-4"/>
                {t('cheques.section')}
                {!chequesOpen&&<span className="rounded-full bg-white px-2 py-0.5 text-xs font-bold text-amber-800 border border-amber-200">{t('cheques.uncollected')} {nf(s.pendingCheques)} {g.currency}</span>}
              </span>
              <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-500">
                {t(chequesOpen?'cheques.hide':'cheques.show')}
                {chequesOpen?<ChevronUp className="h-3.5 w-3.5"/>:<ChevronDown className="h-3.5 w-3.5"/>}
              </span>
            </button>
            {chequesOpen&&<div className="mt-2 grid grid-cols-2 gap-2 lg:grid-cols-4">
              {chequeCards.map(c=>{
                const bucket=CHEQUE_BUCKET_BY_KEY[c.key];
                const tone=c.key==='pending'?'pending':c.key==='endorsed'?'purple':'danger';
                return <PartyKpiCard
                  key={c.key}
                  testId={`pb-card-${c.key}`}
                  label={c.label}
                  value={c.value}
                  hint={c.hint}
                  tone={tone}
                  compact
                  onClick={bucket?()=>setChequeModalBucket(bucket):undefined}
                />;
              })}
            </div>}
          </div>}
        </>}

        {effectiveView==='table'?(
          <div className="max-h-[70vh] overflow-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full min-w-[700px] border-collapse text-start text-xs sm:text-sm">
              <thead className="sticky top-0 z-10 bg-[#54349A] text-xs font-bold text-white shadow-xs"><tr><th className="w-12 px-2 py-2.5 text-center">{t('actions')}</th>{cols.map(c=><th key={c.key} className="text-start whitespace-nowrap px-2.5 py-2.5">{c.label}</th>)}<th className="text-start whitespace-nowrap px-2.5 py-2.5">{t('alert')}</th></tr></thead>
              {g.sections.map(sec=><tbody key={sec.side} data-testid={`pb-sec-${sec.side}`} className="divide-y divide-slate-100">
                <tr><td colSpan={cols.length+2} className={`px-3 py-1.5 text-center text-xs font-black tracking-wide ${sec.side==='OWES_US'?'bg-rose-50/90 text-rose-900':sec.side==='WE_OWE'?'bg-emerald-50/90 text-emerald-900':'bg-[#F1EDFA] text-[#54349A]'}`}>{sec.band}</td></tr>
                {sec.items.map((e,idx)=><tr key={`${e.r.id}|${e.c.currency}`} className="align-middle transition hover:bg-[#F1EDFA]/50">
                  <td className="px-2 py-2 text-center"><RowActionsMenu compact buttonTestId={`pb-row-menu-${e.r.id}`} items={buildRowActions(e.r,e.c)}/></td>
                  {cols.map(c=>{
                    const txt=cellText(c,e,idx+1,t);
                    const zero=c.tone&&c.tone!=='debit'&&isNum(c)&&txt==='0.00';
                    const clickable=kind==='customers'&&chequeCols.has(c.key)&&!zero;
                    return <td key={c.key} className={`px-2.5 py-2 ${isNum(c)?'whitespace-nowrap text-xs tabular-nums':''} ${c.key==='name'?'font-bold text-slate-900':''} ${zero?'text-slate-400':toneCls(c,e.c.side)}`} dir={isNum(c)?'ltr':undefined} style={isNum(c)?numAlign:undefined}>
                      {clickable?<button type="button" data-testid={`pb-cheques-${c.key}`} onClick={()=>setChqRow(e.r)} className="underline decoration-dotted hover:text-[#54349A]">{txt}</button>:c.key==='name'?(canStatement?<Link to={`${L.statement}${e.r.id}`} className="text-[#54349A] hover:underline">{txt}</Link>:<span>{txt}</span>):txt}
                    </td>;})}
                  <td className="px-2.5 py-2"><div className="flex flex-wrap gap-1 text-xs font-bold">{e.r.alerts.promiseOverdue&&<span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900">{t(`${kind}.promiseOverdue`)}</span>}{e.c.limitExceeded&&<span className="rounded-full bg-rose-100 px-2 py-0.5 text-rose-800">{t('limitExceeded')}</span>}</div></td>
                </tr>)}
                <tr className="border-t border-slate-200 bg-slate-50 font-black text-slate-900" data-testid={`pb-total-${sec.side}`}>
                  <td/>
                  {cols.map((c,idx)=>{
                    if(idx===0)return <td key={c.key} colSpan={Math.min(2,cols.length)} className="px-2.5 py-2">{sec.subtotalLabel}</td>;
                    if(idx===1&&cols.length>1)return null;
                    const total=sec.totals[c.key];
                    const txt=total===undefined?'':c.type==='bal'?`${nf(total)} ${sideWord(sec.side,t)}`:c.type==='signed'?`${nf(Math.abs(total))} ${signWord(total,t)}`:nf(total);
                    return <td key={c.key} className={`whitespace-nowrap px-2.5 py-2 text-xs tabular-nums ${total===undefined?'':toneCls(c,sec.side)}`} dir="ltr" style={numAlign}>{txt}</td>;
                  })}
                  <td/>
                </tr>
              </tbody>)}
            </table>
          </div>
        ):(
          <div className="space-y-3" data-testid="pb-mobile-cards">
            {g.sections.map(sec=><div key={sec.side} data-testid={`pb-sec-${sec.side}`} className="space-y-2">
              <div className={`rounded-lg px-3 py-1.5 text-center text-xs font-black ${sec.side==='OWES_US'?'bg-rose-50 text-rose-900 border border-rose-200':sec.side==='WE_OWE'?'bg-emerald-50 text-emerald-900 border border-emerald-200':'bg-[#F1EDFA] text-[#54349A] border border-[#54349A]/20'}`}>{sec.band} ({sec.items.length})</div>
              {sec.items.map(e=><div key={`${e.r.id}|${e.c.currency}`} data-testid={`pb-mcard-${e.r.id}`} className="rounded-xl border border-slate-200 bg-white p-3 shadow-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canStatement?<Link to={`${L.statement}${e.r.id}`} className="truncate text-sm font-black text-[#54349A] hover:underline">{e.r.name}</Link>:<span className="truncate text-sm font-black text-slate-900">{e.r.name}</span>}
                      {e.r.code&&<span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">{e.r.code}</span>}
                    </div>
                    {e.r.profile?.ownerName&&<div className="mt-0.5 text-xs text-slate-500">{t('owner',{name:e.r.profile.ownerName})}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${e.c.side==='OWES_US'?'bg-rose-100 text-rose-800':e.c.side==='WE_OWE'?'bg-emerald-100 text-emerald-800':'bg-slate-100 text-slate-600'}`}>{sideWord(e.c.side,t)||t('band.ZERO')}</span>
                    <RowActionsMenu compact buttonTestId={`pb-row-menu-${e.r.id}`} items={buildRowActions(e.r,e.c)}/>
                  </div>
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2 rounded-lg bg-slate-50/90 p-2 text-xs">
                  <div>
                    <div className="text-xs font-bold text-slate-500">{t('col.balance')}</div>
                    <div className={`text-sm font-black tabular-nums ${e.c.side==='OWES_US'?'text-rose-700':e.c.side==='WE_OWE'?'text-emerald-700':'text-slate-600'}`} dir="ltr" style={numAlign}>{nf(e.c.balance)} {g.currency}</div>
                  </div>
                  {kind==='customers'?(
                    <div>
                      <div className="text-xs font-bold text-slate-500">{t('col.exposure')}</div>
                      <div className="text-sm font-black text-[#54349A] tabular-nums" dir="ltr" style={numAlign}>{nf(e.c.expectedBalance)} {g.currency}</div>
                    </div>
                  ):(
                    <div>
                      <div className="text-xs font-bold text-slate-500">{t(`${kind}.pay`)}</div>
                      <div className="text-xs font-bold text-slate-700 tabular-nums" dir="ltr" style={numAlign}>{e.c.lastPaymentAmount?`${nf(e.c.lastPaymentAmount)}`:'—'}</div>
                    </div>
                  )}
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <span>{t(`${kind}.pay`)}: <strong className="text-slate-800">{e.c.lastPaymentDate?fmtDate(e.c.lastPaymentDate):'—'}</strong>{e.c.lastPaymentAmount?` (${nf(e.c.lastPaymentAmount)})`:''}</span>
                  {kind==='customers'&&e.c.pendingCheques>0&&(
                    <button type="button" onClick={()=>setChqRow(e.r)} className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 font-bold text-amber-800">
                      {t('col.pending')}: <span>{nf(e.c.pendingCheques)}</span>
                    </button>
                  )}
                </div>
                {(e.r.alerts.promiseOverdue||e.c.limitExceeded)&&<div className="mt-2 flex flex-wrap gap-1 text-xs font-bold">{e.r.alerts.promiseOverdue&&<span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900">{t(`${kind}.promiseOverdue`)}</span>}{e.c.limitExceeded&&<span className="rounded-full bg-rose-100 px-2 py-0.5 text-rose-800">{t('limitExceeded')}</span>}</div>}
              </div>)}
            </div>)}
          </div>
        )}

        <div data-testid="pb-net" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#54349A]/30 bg-[#F1EDFA] px-4 py-2.5 text-base font-black text-[#54349A]"><span>{t('netFinal')} ({g.currency})</span><span className="tabular-nums" dir="ltr">{nf(Math.abs(g.net))} {netWord}</span></div>
      </section>;})}

    <BranchChequesModal
      open={Boolean(chequeModalBucket)}
      bucket={chequeModalBucket}
      filters={{
        search:search.trim()||undefined,
        currency:currency||undefined,
        side:effectiveSide,
        onlyWithBalance:onlyBal,
        onlyAlerts,
        salesRepId:kind==='customers'&&repId?repId:undefined,
      }}
      me={me}
      onClose={()=>setChequeModalBucket(null)}
      onFilterTableByCheque={bucket=>{
        const map:Record<ChequeKpiBucket,string>={any:'pending',endorsed:'endorsed',overdue:'overdue',returned:'returned'};
        const val=map[bucket];
        if(val)setScope(val);
      }}
    />
    {chqRow&&<PartyChecksModal row={chqRow} me={me} onClose={()=>setChqRow(null)}/>}
    {follow&&<FollowUp kind={kind} row={follow} onClose={()=>setFollow(null)} onSaved={()=>{setFollow(null);void load();}}/>}
    {share&&<StatementShareModal kind={kind==='customers'?'customer':'supplier'} partyId={share.id} partyCode={share.code} partyName={share.name} partyPhone={share.phone} telegramEnabled={share.telegramEnabled} onClose={()=>setShare(null)}/>}
  </div>;
}

/* ───── تفاصيل شيكات العميل: بحوزتنا / مودعة / مظهّرة / مرتجعة مع روابط الشيك والسندات وكشف الحساب (حسب الصلاحيات) ───── */
const BUCKET_CLS:Record<string,string>={IN_HAND:'bg-orange-100 text-orange-800',DEPOSITED:'bg-orange-100 text-orange-800',ENDORSED:'bg-orange-100 text-orange-800',RETURNED:'bg-red-100 text-red-800'};
function PartyChecksModal({row,me,onClose}:{row:PartyBalanceRow;me:AuthUser|null;onClose:()=>void}){
  const {t,i18n}=useTranslation('partyBalances');
  const numAlign={textAlign:i18n.language.startsWith('tr')?'left':'right'} as const;
  const [list,setList]=useState<PartyChequeRow[]|null>(null),[err,setErr]=useState('');
  useEffect(()=>{void listPartyCheques(row.id).then(setList).catch(e=>{setErr(e instanceof Error?e.message:t('partyCheques.loadFailed'));setList([]);});},[row]);
  const canChk=canViewModule(me,'treasury.checks'),canVou=canViewModule(me,'treasury.vouchers');
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3" role="dialog" aria-modal="true" data-testid="pb-cheques-modal"><div className="max-h-[90vh] w-full max-w-5xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl">
    <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-black">{t('partyCheques.title',{name:row.name})}</h3><button type="button" onClick={onClose} aria-label={t('close')}><X className="h-5 w-5"/></button></div>
    {err&&<p role="alert" className="mb-2 rounded bg-rose-50 p-2 text-sm text-rose-700">{err}</p>}
    {list===null?<Loader2 className="h-5 w-5 animate-spin"/>:!list.length?<p className="text-sm text-slate-500">{t('partyCheques.empty')}</p>:
    <div className="overflow-x-auto"><table className="w-full min-w-[760px] text-start text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="text-start p-2">{t('partyCheques.no')}</th><th className="text-start p-2">{t('partyCheques.bank')}</th><th className="text-start p-2">{t('partyCheques.amount')}</th><th className="text-start p-2">{t('partyCheques.due')}</th><th className="text-start p-2">{t('partyCheques.status')}</th><th className="text-start p-2">{t('partyCheques.receipt')}</th><th className="text-start p-2">{t('partyCheques.payment')}</th><th className="text-start p-2">{t('partyCheques.go')}</th></tr></thead>
    <tbody>{list.map(c=><tr key={c.checkId} className="border-t">
      <td className="p-2" dir="ltr">{c.checkNo}</td><td className="p-2">{c.bankName}</td>
      <td className={`p-2 ${c.bucket==='RETURNED'?'text-red-700':'text-orange-700'} font-bold`} dir="ltr" style={numAlign}>{nf(c.amount)} {c.currency}</td>
      <td className={`p-2 whitespace-nowrap ${c.overdue?'font-bold text-red-700':''}`}>{c.dueDate}{c.overdue?` — ${t('partyCheques.overdue')}`:c.dueToday?` — ${t('partyCheques.today')}`:''}</td>
      <td className="p-2"><span className={`rounded px-1.5 py-0.5 text-xs font-bold ${BUCKET_CLS[c.bucket]??''}`}>{t(`bucket.${c.bucket}`)}</span></td>
      <td className="p-2">{c.receiptVoucherId?(canVou?<Link to={`/bonds/records/${c.receiptVoucherId}`} className="font-bold text-[#54349A] hover:underline">{c.receiptVoucherNo}</Link>:<span>{c.receiptVoucherNo}</span>):'—'}</td>
      <td className="p-2 text-xs">{c.paymentVoucherId?(canVou?<Link to={`/bonds/records/${c.paymentVoucherId}`} className="font-bold text-[#54349A] hover:underline">{c.paymentVoucherNo}</Link>:<span>{c.paymentVoucherNo}</span>):'—'}{c.endorsedTo?<div className="text-slate-500">{c.endorsedTo}</div>:null}</td>
      <td className="p-2">{canChk?<Link to={`/treasury/checks-vault?check=${c.checkId}`} className="rounded-[9px] border border-[#D6D3E0] px-2 py-1 text-xs font-bold">{t('partyCheques.open')}</Link>:<span className="text-xs text-slate-400">—</span>}</td>
    </tr>)}</tbody></table></div>}
    <div className="mt-3 flex justify-end"><Link to={`/customers/statement?customerId=${row.id}`} className="inline-flex items-center gap-1 rounded-[9px] border border-[#D6D3E0] px-3 py-1.5 text-sm font-bold"><FileText className="h-4 w-4"/>{t('partyCheques.statement')}</Link></div>
  </div></div>;
}

/* ───── متابعة التحصيل: مسؤول، حد ائتمان اختياري، موعد، مبلغ موعود، ملاحظات ───── */
function FollowUp({kind,row,onClose,onSaved}:{kind:BalanceKind;row:PartyBalanceRow;onClose:()=>void;onSaved:()=>void}){
  const {t}=useTranslation('partyBalances');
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
    }catch(e){setErr(e instanceof Error?e.message:t('follow.saveFailed'));}finally{setBusy(false);}
  };
  const addNote=async()=>{if(!note.trim())return;setBusy(true);try{await addPartyNote(kind,row.id,note.trim());setNote('');setNotes(await listPartyNotes(kind,row.id));}catch(e){setErr(e instanceof Error?e.message:t('follow.noteFailed'));}finally{setBusy(false);}};
  const ccys=row.currencies.map(c=>c.currency);const opts=[...new Set([...ccys,'USD','EGP','TRY','SYP'])];
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3" role="dialog" aria-modal="true"><div className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl">
    <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-black">{t('follow.title',{name:row.name})}</h3><button type="button" onClick={onClose} aria-label={t('close')}><X className="h-5 w-5"/></button></div>
    {err&&<p role="alert" className="mb-2 rounded bg-rose-50 p-2 text-sm text-rose-700">{err}</p>}
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1 text-sm font-bold sm:col-span-2">{t('follow.owner')}<select value={owner} onChange={e=>setOwner(e.target.value)} className="w-full rounded-[9px] border border-[#D6D3E0] bg-white p-2 font-normal"><option value="">{t('follow.noOwner')}</option>{peers.map(x=><option key={x.key} value={x.key}>{x.name}</option>)}</select></label>
      {kind==='customers'&&<div className="space-y-1 text-sm font-bold sm:col-span-2">{t('follow.limit')}<div className="flex gap-2"><input type="number" min="0" value={limit} onChange={e=>setLimit(e.target.value)} placeholder={t('follow.noLimit')} className="min-w-0 flex-1 rounded-[9px] border border-[#D6D3E0] bg-white p-2 font-normal" dir="ltr"/><select value={limitCcy} onChange={e=>setLimitCcy(e.target.value)} className="rounded-[9px] border border-[#D6D3E0] bg-white p-2 font-normal">{opts.map(c=><option key={c}>{c}</option>)}</select></div></div>}
      <label className="space-y-1 text-sm font-bold">{t(`${kind}.promise`)}<DateInput value={date} onChange={e=>setDate(e.target.value)} className="w-full rounded-[9px] border border-[#D6D3E0] bg-white p-2 font-normal"/></label>
      <div className="space-y-1 text-sm font-bold">{t(`${kind}.promised`)}<div className="flex gap-2"><input type="number" min="0" value={promised} onChange={e=>setPromised(e.target.value)} className="min-w-0 flex-1 rounded-[9px] border border-[#D6D3E0] bg-white p-2 font-normal" dir="ltr"/><select value={promCcy} onChange={e=>setPromCcy(e.target.value)} className="rounded-[9px] border border-[#D6D3E0] bg-white p-2 font-normal">{opts.map(c=><option key={c}>{c}</option>)}</select></div></div>
    </div>
    <button type="button" disabled={busy} onClick={()=>void save()} className="mt-4 rounded-lg bg-[#54349A] px-5 py-2 text-sm font-bold text-white disabled:opacity-50">{busy?t('follow.saving'):t('follow.save')}</button>
    <h4 className="mb-2 mt-5 font-black">{t('follow.notes')}</h4>
    <div className="flex gap-2"><input value={note} onChange={e=>setNote(e.target.value)} placeholder={t('follow.notePlaceholder')} className="min-w-0 flex-1 rounded-[9px] border border-[#D6D3E0] bg-white p-2 text-sm"/><button type="button" disabled={busy||!note.trim()} onClick={()=>void addNote()} className="rounded-[9px] border border-[#D6D3E0] px-3 py-2 text-sm font-bold disabled:opacity-40">{t('follow.add')}</button></div>
    <ul className="mt-3 space-y-2 text-sm">{notes.map(n=><li key={n.id} className="rounded-lg bg-slate-50 p-2"><div className="whitespace-pre-wrap">{n.note}</div><div className="mt-1 text-xs text-slate-400">{n.author??'—'} · {new Date(n.created_at).toLocaleString('en-GB',{dateStyle:'short',timeStyle:'short'})}</div></li>)}{!notes.length&&<li className="text-slate-400">{t('follow.noNotes')}</li>}</ul>
  </div></div>;
}

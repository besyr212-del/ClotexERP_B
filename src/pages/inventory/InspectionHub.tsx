import { useCallback, useEffect, useRef, useState } from 'react';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import { ClipboardCheck } from 'lucide-react';
import { DateInput } from '../../components/common/DateInput';
import { usePromptDialog } from '../../components/common/PromptDialog';
import { OperationHistoryModal } from '../../components/common/OperationHistoryModal';
import { StickerPrintButton } from '../../components/inspection/StickerPrintButton';
import { useToast } from '../../components/NonBlockingToast';
import { usePermissions } from '../../hooks/usePermissions';
import { bulkLookupRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import * as A from '../../lib/api/stockCutInspectionApi';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { useDateSort } from '../../lib/useDateSort';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { renderInspectionReceiptHtml, renderInspectionSendHtml } from '../../lib/printing/renderStockInspectionDocs';
import { useScreenState } from '../../lib/navState';
import { todayYmd } from '../../lib/businessDate';

const today = () => todayYmd();
const num = (s: string) => (s.trim() === '' ? undefined : Number(s));
const msg = (e: unknown) => (e instanceof Error ? e.message : 'تعذّر تنفيذ العملية');
const STATUS_AR: Record<string, string> = { SENT: 'مُرسل', IN_PROGRESS: 'قيد الفحص', CLOSED: 'مغلق', VOID: 'ملغى', DRAFT: 'مسودة', SUBMITTED: 'مرفوع للاعتماد', RETURNED: 'معاد للتصحيح', APPROVED: 'معتمد', RECEIVED: 'مستلم', INSPECTED: 'مفحوص', IN_RECEIPT: 'ضمن إيصال', CANCELLED: 'ملغى' };
type Tab = 'send' | 'work' | 'approve' | 'disposal' | 'reports' | 'settings';
type Ask = (label: string, def?: string, multi?: boolean) => Promise<string | null>;
const card = 'rounded-xl border bg-white p-4 shadow-sm';
const btn = 'rounded-lg bg-indigo-700 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40';
const btn2 = 'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40';
const inp = 'rounded-lg border px-3 py-2 text-sm';
const stBadge = (s: string) => <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold">{STATUS_AR[s] ?? s}</span>;

export default function InspectionHub() {
  const { has } = usePermissions();
  const tabs: Array<[Tab, string, boolean]> = [
    ['send', 'إرسال للفحص', has('inspection.send.view')], ['work', 'شاشة الفاحص', has('inspection.work.view')],
    ['approve', 'اعتماد الجاهز', has('inspection.approve.view')], ['disposal', 'قرارات المعيب', has('inspection.disposal.view')],
    ['reports', 'التقارير والتتبع', has('inspection.reports.view')], ['settings', 'أنواع العيوب', has('inspection.settings.view')],
  ];
  const visible = tabs.filter((t) => t[2]);
  const [tab, setTab] = useScreenState<Tab | null>('tab', null);
  const cur = tab ?? visible[0]?.[0] ?? null;
  const { ask, dialog } = usePromptDialog();
  const [enums, setEnums] = useState<A.InspEnums | null>(null);
  useEffect(() => { void A.inspEnums().then(setEnums).catch(() => undefined); }, []);
  return (
    <div className="space-y-4 p-4" dir="rtl">
      <h1 className="flex items-center gap-2 text-xl font-black text-slate-900"><ClipboardCheck className="h-6 w-6" />الفحص والجودة</h1>
      <div className="flex flex-wrap gap-2">
        {visible.map(([k, l]) => <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-lg px-4 py-2 text-sm font-bold ${cur === k ? 'bg-indigo-700 text-white' : 'border bg-white text-slate-700'}`}>{l}</button>)}
      </div>
      {!cur && <div className={card}>لا تملك صلاحية على أي قسم.</div>}
      {cur === 'send' && <SendTab ask={ask} enums={enums} />}
      {cur === 'work' && <WorkTab ask={ask} enums={enums} />}
      {cur === 'approve' && <ApproveTab ask={ask} />}
      {cur === 'disposal' && <DisposalTab ask={ask} enums={enums} />}
      {cur === 'reports' && <ReportsTab />}
      {cur === 'settings' && <SettingsTab />}
      {dialog}
    </div>
  );
}

/* ───── إرسال للفحص ───── */
function SendTab({ ask, enums }: { ask: Ask; enums: A.InspEnums | null }) {
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [scan, setScan] = useState(''); const scanRef = useRef<HTMLInputElement>(null);
  const [rolls, setRolls] = useState<FabricRollDto[]>([]);
  const [date, setDate] = useState(today()); const [reason, setReason] = useState(''); const [notes, setNotes] = useState('');
  const [key, setKey] = useState(A.newRequestKey); const [busy, setBusy] = useState(false);
  const [list, setList] = useState<A.InspDispatchRow[]>([]); const [search, setSearch] = useState('');
  const [open, setOpen] = useState<A.InspDispatch | null>(null); const [hist, setHist] = useState<A.InspDispatchRow | null>(null);
  const [dateSort, setDateSort] = useDateSort('inspection-send');
  const load = useCallback(() => { void A.listInspDispatches(search, '', dateSort).then(setList).catch(() => undefined); }, [search, dateSort]);
  useEffect(load, [load]);
  const add = async (raw: string) => {
    const codes = [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))]; if (!codes.length) return;
    try {
      const found = await bulkLookupRolls(codes);
      const miss = codes.filter((c) => !found.some((f) => f.barcode.toUpperCase() === c.toUpperCase()));
      if (miss.length) showToast({ type: 'warning', message: `باركود غير موجود: ${miss.join('، ')}` });
      setRolls((cur) => { const n = [...cur]; for (const f of found) { if (n.some((x) => x.id === f.id)) continue; if (f.status !== 'AVAILABLE') { showToast({ type: 'warning', message: `${f.barcode}: حالته ${f.status} — لا يُرسل للفحص` }); continue; } n.push(f); } return n; });
    } catch (e) { showToast({ type: 'error', message: msg(e) }); }
    setScan(''); scanRef.current?.focus();
  };
  const send = async () => {
    setBusy(true);
    try {
      const r = await A.sendToInspection({ rolls: rolls.map((x) => x.id), movementDate: date, reason: reason || undefined, notes: notes || undefined, requestKey: key });
      showToast({ type: 'success', message: `تم إنشاء إرسالية الفحص ${r.dispatchNo}` });
      setRolls([]); setReason(''); setNotes(''); setKey(A.newRequestKey()); load();
      setOpen(await A.getInspDispatch(r.id));
    } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); }
  };
  const show = async (id: string) => { try { setOpen(await A.getInspDispatch(id)); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const voidIt = async (r: A.InspDispatchRow) => {
    const why = await ask(`سبب إلغاء إرسالية الفحص ${r.dispatch_no}:`); if (!why) return;
    try { await A.voidInspDispatch(r.id, why); showToast({ type: 'success', message: 'أُلغيت الإرسالية' }); load(); setOpen(null); } catch (e) { showToast({ type: 'error', message: msg(e) }); }
  };
  const print = (d: A.InspDispatch) => { openDocumentPrintWindow(renderInspectionSendHtml(d, enums?.sources ?? {}), `إرسالية فحص ${d.dispatch_no}`); void A.logInspDispatchPrint(d.id).catch(() => undefined); };
  return (
    <div className="space-y-4">
      {has('inspection.send.create') && <div className={`${card} space-y-3`}>
        <div className="font-bold">إرسال أتواب إلى الفحص (من أي مصدر: مشتريات، إدخال، مرتجع، خارجي، مخزون قائم)</div>
        <input ref={scanRef} value={scan} onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void add(scan); } }} placeholder="امسح الباركود أو الصق عدة باركودات ثم Enter" className={`${inp} w-full`} />
        {rolls.length > 0 && <table className="w-full text-xs"><thead><tr className="text-slate-500"><th className="text-right">الباركود</th><th>الصنف</th><th>اللون</th><th>الطول</th><th /></tr></thead><tbody>
          {rolls.map((r) => <tr key={r.id} className="border-t"><td className="py-1 font-mono">{r.barcode}</td><td>{r.item_name}</td><td>{r.color_name_ar}</td><td>{r.length_m}</td><td><button type="button" className="text-red-600" onClick={() => setRolls(rolls.filter((x) => x.id !== r.id))}>إزالة</button></td></tr>)}
        </tbody></table>}
        <div className="grid gap-2 md:grid-cols-3">
          <label className="text-xs font-bold">تاريخ الحركة<DateInput value={date} max={today()} onChange={(e) => setDate(e.target.value)} className={`${inp} mt-1 w-full`} /></label>
          <label className="text-xs font-bold">السبب<input value={reason} onChange={(e) => setReason(e.target.value)} className={`${inp} mt-1 w-full`} /></label>
          <label className="text-xs font-bold">ملاحظات<input value={notes} onChange={(e) => setNotes(e.target.value)} className={`${inp} mt-1 w-full`} /></label>
        </div>
        <button type="button" className={btn} disabled={busy || !rolls.length} onClick={() => void send()}>{busy ? '…' : `إرسال ${rolls.length} توب للفحص`}</button>
      </div>}
      <div className={card}>
        <div className="mb-3 flex flex-wrap items-center gap-3"><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث برقم الإرسالية أو الباركود" className={`${inp} w-72`} /><DateSortToggle value={dateSort} onChange={setDateSort} /></div>
        <table className="w-full text-xs"><thead><tr className="text-slate-500"><th className="text-right">الرقم</th><th>التاريخ</th><th>الحالة</th><th>أتواب</th><th>بانتظار الاستلام</th><th>قيد الفحص</th><th>بانتظار الإعادة</th><th>أُعيد</th><th /></tr></thead><tbody>
          {list.map((r) => <tr key={r.id} className="border-t text-center"><td className="py-1 text-right font-mono">{r.dispatch_no}</td><td>{String(r.movement_date).slice(0, 10)}</td><td>{stBadge(r.status)}</td><td>{r.rolls}</td><td>{r.awaiting_receive}</td><td>{r.in_inspection}</td><td>{r.awaiting_return}</td><td>{r.returned}</td>
            <td className="space-x-1 space-x-reverse"><button type="button" className={btn2} onClick={() => void show(r.id)}>تفاصيل</button><button type="button" className={btn2} onClick={() => setHist(r)}>السجل</button>{r.status === 'SENT' && has('inspection.send.delete') && <button type="button" className={btn2} onClick={() => void voidIt(r)}>إلغاء</button>}</td></tr>)}
          {!list.length && <tr><td colSpan={9} className="py-4 text-center text-slate-400">لا توجد إرساليات</td></tr>}
        </tbody></table>
      </div>
      {open && <div className={`${card} space-y-2`}>
        <div className="flex items-center justify-between"><b>{open.dispatch_no}</b><div className="space-x-2 space-x-reverse"><button type="button" className={btn2} onClick={() => print(open)}>طباعة الإرسالية</button><StickerPrintButton rollIds={open.lines.map((l) => l.roll_id)} /><button type="button" className={btn2} onClick={() => setOpen(null)}>إغلاق</button></div></div>
        <div className="text-xs text-slate-600">{open.totals.rolls} توب — {open.totals.lengthSentM} م — السبب: {open.reason ?? '—'}</div>
        <table className="w-full text-xs"><tbody>{open.lines.map((l) => <tr key={l.id} className="border-t"><td className="py-1 font-mono">{l.barcode}</td><td>{l.item_name}</td><td>{l.color_name}</td><td>{l.length_sent_m} م</td><td>{stBadge(l.line_status)}</td></tr>)}</tbody></table>
      </div>}
      {hist && <OperationHistoryModal title={`سجل ${hist.dispatch_no}`} load={() => A.inspDispatchHistory(hist.id)} onClose={() => setHist(null)} />}
    </div>
  );
}

/* ───── شاشة الفاحص ───── */
interface Form { result: string; lengthAfter: string; goodPieces: string; defectLen: string; weightAfter: string; defectTypeId: string; responsible: string; fate: string; notes: string }
const emptyForm = (): Form => ({ result: 'OK', lengthAfter: '', goodPieces: '', defectLen: '', weightAfter: '', defectTypeId: '', responsible: 'UNSPECIFIED', fate: 'PENDING_DECISION', notes: '' });
function WorkTab({ ask, enums }: { ask: Ask; enums: A.InspEnums | null }) {
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [list, setList] = useState<A.InspDispatchRow[]>([]); const [search, setSearch] = useState('');
  const [d, setD] = useState<A.InspDispatch | null>(null);
  const [types, setTypes] = useState<A.DefectType[]>([]);
  const [forms, setForms] = useState<Record<string, Form>>({});
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [scan, setScan] = useState('');
  const [receipts, setReceipts] = useState<A.InspReceiptRow[]>([]);
  const [rc, setRc] = useState<A.InspReceipt | null>(null); const [hist, setHist] = useState<A.InspReceiptRow | null>(null);
  const [dateSort, setDateSort] = useDateSort('inspection-work');
  const loadList = useCallback(() => { void A.listInspDispatches(search, '', dateSort).then(setList).catch(() => undefined); void A.listInspReceipts('', dateSort).then(setReceipts).catch(() => undefined); }, [search, dateSort]);
  useEffect(loadList, [loadList]);
  useEffect(() => { void A.defectTypes().then(setTypes).catch(() => undefined); }, []);
  const openD = async (id: string) => { try { setD(await A.getInspDispatch(id)); setSel(new Set()); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const reload = async () => { if (d) await openD(d.id); loadList(); };
  const F = (id: string) => forms[id] ?? emptyForm();
  const setF = (id: string, p: Partial<Form>) => setForms((c) => ({ ...c, [id]: { ...F(id), ...p } }));
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); showToast({ type: 'success', message: ok }); await reload(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const record = (l: A.InspLine) => {
    const f = F(l.id);
    const body: A.ResultInput = { resultCode: f.result, lengthAfterM: num(f.lengthAfter), goodPieces: f.goodPieces.trim() ? f.goodPieces.split(/[,\s،+]+/).map(Number).filter((x) => x > 0) : undefined, defectLengthM: num(f.defectLen), weightAfterKg: num(f.weightAfter), defectTypeId: f.defectTypeId || null, responsible: f.responsible, defectFate: f.fate, notes: f.notes || undefined };
    void run(async () => { const r = await A.recordInspResult(l.id, body); showToast({ type: 'info', message: `سليم ${r.goodM} م — معيب ${r.defectM} م (${r.defectPct}%)${r.newBarcodes.length ? ` — باركودات جديدة: ${r.newBarcodes.join('، ')}` : ''}` }); }, 'سُجلت النتيجة');
  };
  const reset = async (l: A.InspLine) => { const why = await ask(`سبب التراجع عن نتيجة ${l.barcode}:`); if (why) void run(() => A.resetInspResult(l.id, why), 'تم التراجع عن النتيجة'); };
  const mkReceipt = () => {
    if (!d) return;
    void run(async () => { const r = await A.createInspReceipt({ dispatchId: d.id, lineIds: [...sel], requestKey: A.newRequestKey() }); setRc(await A.getInspReceipt(r.id)); }, 'أُنشئت مسودة إيصال الاستلام من الفحص');
  };
  const openRc = async (id: string) => { try { setRc(await A.getInspReceipt(id)); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const submit = async (r: A.InspReceipt) => { await run(() => A.submitInspReceipt(r.id), 'رُفع للاعتماد'); await openRc(r.id); };
  const printRc = (r: A.InspReceipt) => { openDocumentPrintWindow(renderInspectionReceiptHtml(r, enums?.results ?? {}), `استلام من الفحص ${r.receipt_no}`); void A.logInspReceiptPrint(r.id).catch(() => undefined); };
  return (
    <div className="space-y-4">
      <div className={card}>
        <div className="mb-3 flex flex-wrap items-center gap-3"><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث برقم الإرسالية أو الباركود" className={`${inp} w-72`} /><DateSortToggle value={dateSort} onChange={setDateSort} /></div>
        <table className="w-full text-xs"><tbody>{list.filter((r) => r.status !== 'VOID').map((r) => <tr key={r.id} className="border-t text-center"><td className="py-1 text-right font-mono">{r.dispatch_no}</td><td>{String(r.movement_date).slice(0, 10)}</td><td>{stBadge(r.status)}</td><td>{r.rolls} توب</td><td>بانتظار الاستلام {r.awaiting_receive}</td><td>قيد الفحص {r.in_inspection}</td><td><button type="button" className={btn2} onClick={() => void openD(r.id)}>فتح</button></td></tr>)}</tbody></table>
      </div>
      {d && <div className={`${card} space-y-3`}>
        <div className="flex flex-wrap items-center gap-2"><b>{d.dispatch_no}</b>
          {has('inspection.work.create') && <><button type="button" className={btn} onClick={() => void run(() => A.receiveInsp(d.id, { all: true }), 'استُلمت كل الأتواب')}>استلام الكل</button>
            <BarcodeScanButton mode="batch" onDetect={async (code) => { try { await A.receiveInsp(d.id, { barcodes: [code] }); showToast({ type: 'success', message: 'تم استلام الباركود ' + code }); await reload(); return { ok: true }; } catch (e) { const m = msg(e); showToast({ type: 'error', message: m }); return { ok: false, message: m }; } }} className="inline-flex items-center rounded border border-slate-300 bg-white p-1.5 text-slate-700" />
            <input value={scan} onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { const c = scan.split(/[\s,;]+/).filter(Boolean); setScan(''); void run(() => A.receiveInsp(d.id, { barcodes: c }), 'تم استلام الباركودات'); } }} placeholder="استلام بالمسح" className={`${inp} w-48`} /></>}
          <StickerPrintButton rollIds={[...new Set(d.lines.flatMap((l) => [l.roll_id, ...l.pieces.map((p) => p.roll_id)]))]} label="طباعة كل الستيكرات" />
        </div>
        {d.lines.map((l) => {
          const f = F(l.id); const canRec = l.line_status === 'RECEIVED';
          return <div key={l.id} className="rounded-lg border p-3 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              {l.line_status === 'INSPECTED' && <input type="checkbox" checked={sel.has(l.id)} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(l.id); else n.delete(l.id); setSel(n); }} />}
              <span className="font-mono font-bold">{l.barcode}</span><span>{l.item_name} {l.color_name}</span><span>{l.length_sent_m} م</span>{stBadge(l.line_status)}
              {l.result_code && <span>النتيجة: {enums?.results[l.result_code] ?? l.result_code} — معيب {l.defect_length_m ?? 0} م ({l.defect_pct ?? 0}%)</span>}
              {l.line_status === 'INSPECTED' && has('inspection.work.edit') && <button type="button" className={btn2} onClick={() => void reset(l)}>تراجع</button>}
            </div>
            {l.pieces.length > 1 && <div className="mt-1 text-slate-600">القطع: {l.pieces.map((p) => `${p.barcode} (${p.length_m} م ${p.kind === 'GOOD' ? 'سليم' : 'معيب'})`).join(' — ')}</div>}
            {canRec && has('inspection.work.create') && <div className="mt-2 grid gap-2 md:grid-cols-4">
              <label>النتيجة<select value={f.result} onChange={(e) => setF(l.id, { result: e.target.value })} className={`${inp} w-full`}>{Object.entries(enums?.results ?? {}).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
              <label>الطول بعد الفحص<input value={f.lengthAfter} onChange={(e) => setF(l.id, { lengthAfter: e.target.value })} className={`${inp} w-full`} /></label>
              <label>أطوال القطع السليمة (مثال 40,53)<input value={f.goodPieces} onChange={(e) => setF(l.id, { goodPieces: e.target.value })} className={`${inp} w-full`} /></label>
              <label>طول المعيب<input value={f.defectLen} onChange={(e) => setF(l.id, { defectLen: e.target.value })} className={`${inp} w-full`} /></label>
              <label>الوزن بعد الفحص<input value={f.weightAfter} onChange={(e) => setF(l.id, { weightAfter: e.target.value })} className={`${inp} w-full`} /></label>
              {f.result !== 'OK' && <>
                <label>نوع العيب<select value={f.defectTypeId} onChange={(e) => setF(l.id, { defectTypeId: e.target.value })} className={`${inp} w-full`}><option value="">—</option>{types.map((t) => <option key={t.id} value={t.id}>{t.name_ar}</option>)}</select></label>
                <label>الجهة المسؤولة<select value={f.responsible} onChange={(e) => setF(l.id, { responsible: e.target.value })} className={`${inp} w-full`}>{Object.entries(enums?.responsible ?? {}).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
                <label>مصير الجزء المعيب<select value={f.fate} onChange={(e) => setF(l.id, { fate: e.target.value })} className={`${inp} w-full`}>{Object.entries(enums?.fates ?? {}).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label></>}
              <label className="md:col-span-3">ملاحظات<input value={f.notes} onChange={(e) => setF(l.id, { notes: e.target.value })} className={`${inp} w-full`} /></label>
              <button type="button" className={`${btn} self-end`} onClick={() => record(l)}>حفظ النتيجة</button>
            </div>}
          </div>;
        })}
        {has('inspection.work.create') && <button type="button" className={btn} disabled={!sel.size} onClick={mkReceipt}>إنشاء مسودة استلام من الفحص ({sel.size})</button>}
      </div>}
      <div className={card}>
        <b className="text-sm">إيصالات الاستلام من الفحص</b>
        <table className="mt-2 w-full text-xs"><tbody>{receipts.map((r) => <tr key={r.id} className="border-t text-center"><td className="py-1 text-right font-mono">{r.receipt_no}</td><td>{r.dispatch_no}</td><td>{stBadge(r.status)}</td><td>{r.rolls} توب</td><td className="text-red-600">{r.return_reason ?? ''}</td><td className="space-x-1 space-x-reverse"><button type="button" className={btn2} onClick={() => void openRc(r.id)}>فتح</button><button type="button" className={btn2} onClick={() => setHist(r)}>السجل</button></td></tr>)}</tbody></table>
      </div>
      {rc && <div className={`${card} space-y-2`}>
        <div className="flex flex-wrap items-center gap-2"><b>{rc.receipt_no}</b>{stBadge(rc.status)}<span className="text-xs">سليم {rc.totals.lengthGoodM} م — معيب {rc.totals.defectM} م — فرق {rc.totals.varianceM} م</span>
          <button type="button" className={btn2} onClick={() => printRc(rc)}>طباعة</button>
          <StickerPrintButton rollIds={[...new Set(rc.lines.flatMap((l) => l.pieces.map((p) => p.roll_id)))]} onPrinted={() => A.logInspReceiptPrint(rc.id)} />
          {(rc.status === 'DRAFT' || rc.status === 'RETURNED') && has('inspection.work.create') && <button type="button" className={btn} onClick={() => void submit(rc)}>رفع للاعتماد</button>}
          <button type="button" className={btn2} onClick={() => setRc(null)}>إغلاق</button></div>
        {rc.return_reason && <div className="text-xs text-red-600">سبب الإعادة: {rc.return_reason}</div>}
        <table className="w-full text-xs"><tbody>{rc.lines.map((l) => <tr key={l.id} className="border-t"><td className="py-1 font-mono">{l.barcode}</td><td>{enums?.results[l.result_code ?? ''] ?? l.result_code}</td><td>{l.length_sent_m} → {l.length_after_m} م</td><td>معيب {l.defect_length_m ?? 0}</td></tr>)}</tbody></table>
      </div>}
      {hist && <OperationHistoryModal title={`سجل ${hist.receipt_no}`} load={() => A.inspReceiptHistory(hist.id)} onClose={() => setHist(null)} />}
    </div>
  );
}

/* ───── اعتماد مدير الجاهز ───── */
function ApproveTab({ ask }: { ask: Ask }) {
  const { showToast } = useToast();
  const [list, setList] = useState<A.InspReceiptRow[]>([]); const [rc, setRc] = useState<A.InspReceipt | null>(null);
  const [scan, setScan] = useState(''); const [verified, setVerified] = useState<string[]>([]);
  const [dateSort, setDateSort] = useDateSort('inspection-approve');
  const load = useCallback(() => { void A.listApprovalReceipts('SUBMITTED', dateSort).then(setList).catch(() => undefined); }, [dateSort]);
  useEffect(load, [load]);
  const open = async (id: string) => { try { const r = await A.getInspReceipt(id); setRc(r); setVerified(r.lines.filter((l) => l.verified_at).map((l) => l.barcode)); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const verify = async () => {
    if (!rc) return; const c = scan.split(/[\s,;]+/).filter(Boolean); setScan('');
    try { const r = await A.verifyInspReceipt(rc.id, c); setVerified((v) => [...new Set([...v, ...r.verified])]); if (r.unknown.length) showToast({ type: 'warning', message: `ليست ضمن الإيصال: ${r.unknown.join('، ')}` }); } catch (e) { showToast({ type: 'error', message: msg(e) }); }
  };
  const back = async () => { if (!rc) return; const why = await ask('سبب الإعادة للتصحيح (مطلوب):'); if (!why) return; try { await A.returnInspReceipt(rc.id, why); showToast({ type: 'success', message: 'أُعيد للفاحص' }); setRc(null); load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const approve = async (skip: boolean) => {
    if (!rc) return;
    try { const r = await A.approveInspReceipt(rc.id, { skipVerification: skip }); showToast({ type: 'success', message: `اعتُمد: ${r.releasedGood} سليم أُفرج عنه، ${r.releasedOther} آخر، ${r.held} محجوز للقرار` }); setRc(null); load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); }
  };
  return (
    <div className="space-y-4">
      <div className={card}><div className="flex flex-wrap items-center justify-between gap-2"><b className="text-sm">إيصالات بانتظار الاعتماد</b><DateSortToggle value={dateSort} onChange={setDateSort} /></div>
        <table className="mt-2 w-full text-xs"><tbody>{list.map((r) => <tr key={r.id} className="border-t text-center"><td className="py-1 text-right font-mono">{r.receipt_no}</td><td>{r.dispatch_no}</td><td>{r.rolls} توب</td><td><button type="button" className={btn2} onClick={() => void open(r.id)}>مراجعة</button></td></tr>)}{!list.length && <tr><td className="py-3 text-center text-slate-400">لا يوجد</td></tr>}</tbody></table></div>
      {rc && <div className={`${card} space-y-3`}>
        <div className="flex flex-wrap items-center gap-2"><b>{rc.receipt_no}</b><span className="text-xs">سليم {rc.totals.lengthGoodM} م / معيب {rc.totals.defectM} م</span>
          <input value={scan} onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void verify(); }} placeholder="امسح باركودات الأتواب المستلمة فعلياً" className={`${inp} w-72`} /></div>
        <table className="w-full text-xs"><tbody>{rc.lines.flatMap((l) => l.pieces.map((p) => <tr key={p.id} className="border-t"><td className="py-1 font-mono">{p.barcode}</td><td>{p.kind === 'GOOD' ? 'سليم' : 'معيب'}</td><td>{p.length_m} م</td><td>{verified.includes(l.barcode) || verified.includes(p.barcode) ? '✓ مطابق' : 'لم يُمسح'}</td></tr>))}</tbody></table>
        <div className="flex gap-2"><button type="button" className={btn} onClick={() => void approve(false)}>اعتماد</button><button type="button" className={btn2} onClick={() => void back()}>إعادة للتصحيح</button><button type="button" className={btn2} onClick={() => void approve(true)}>اعتماد دون مسح كامل</button></div>
      </div>}
    </div>
  );
}

/* ───── قرارات المعيب ───── */
function DisposalTab({ ask, enums }: { ask: Ask; enums: A.InspEnums | null }) {
  const { showToast } = useToast(); const { has } = usePermissions();
  const [list, setList] = useState<A.PendingPiece[]>([]);
  const [deciding, setDeciding] = useState<A.PendingPiece | null>(null);
  const [selectedFate, setSelectedFate] = useState('SECOND_GRADE');
  const [decideReason, setDecideReason] = useState('');
  const load = useCallback(() => { void A.pendingDefectPieces().then(setList).catch(() => undefined); }, []);
  useEffect(load, [load]);
  const openDecide = (p: A.PendingPiece) => {
    setDeciding(p);
    setSelectedFate(p.fate || 'SECOND_GRADE');
    setDecideReason('');
  };
  const submitDecide = async () => {
    if (!deciding || !decideReason.trim()) return;
    try {
      await A.decidePiece(deciding.id, selectedFate, decideReason.trim());
      showToast({ type: 'success', message: 'سُجّل القرار' });
      setDeciding(null);
      load();
    } catch (e) { showToast({ type: 'error', message: msg(e) }); }
  };
  const scrap = async (p: A.PendingPiece) => { const why = await ask(`سبب اعتماد إتلاف ${p.barcode}:`); if (!why) return; try { await A.approveScrap(p.id, why); showToast({ type: 'success', message: 'اعتُمد الإتلاف' }); load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  return <div className={card}><table className="w-full text-xs"><thead><tr className="text-slate-500"><th className="text-right">الباركود</th><th>الصنف</th><th>الطول</th><th>المصير الحالي</th><th>العيب</th><th>المسؤول</th><th>الإرسالية</th><th /></tr></thead><tbody>
    {list.map((p) => <tr key={p.id} className="border-t text-center"><td className="py-1 text-right font-mono">{p.barcode}</td><td>{p.item_name} {p.color_name}</td><td>{p.length_m}</td><td>{p.fate_label}</td><td>{p.defect_type}</td><td>{p.responsible_name}</td><td>{p.dispatch_no}</td>
      <td className="space-x-1 space-x-reverse">{has('inspection.disposal.edit') && <button type="button" className={btn2} onClick={() => openDecide(p)}>قرار</button>}{p.fate === 'SCRAP_PENDING' && has('inspection.disposal.approve') && <button type="button" className={btn2} onClick={() => void scrap(p)}>اعتماد الإتلاف</button>}</td></tr>)}
    {!list.length && <tr><td colSpan={8} className="py-4 text-center text-slate-400">لا توجد أجزاء معيبة بانتظار قرار</td></tr>}</tbody></table>
    {deciding && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
        <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-4 shadow-xl">
          <div className="text-sm font-bold text-slate-800">تحديد مصير الجزء المعيب: <span className="font-mono">{deciding.barcode}</span></div>
          <label className="block text-xs font-bold text-slate-700">
            المصير
            <select className={`${inp} mt-1 w-full`} value={selectedFate} onChange={(e) => setSelectedFate(e.target.value)}>
              {Object.entries(enums?.fates ?? {
                REMNANT: 'بواقي / فضلة',
                SECOND_GRADE: 'درجة ثانية',
                SCRAP_PENDING: 'تالف بانتظار الإتلاف',
                REWORK: 'إعادة معالجة',
                PENDING_DECISION: 'بانتظار قرار الإدارة',
              }).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label className="block text-xs font-bold text-slate-700">
            سبب القرار
            <input className={`${inp} mt-1 w-full`} value={decideReason} onChange={(e) => setDecideReason(e.target.value)} placeholder="اكتب سبب القرار (3 أحرف على الأقل)" />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className={btn2} onClick={() => setDeciding(null)}>إلغاء</button>
            <button type="button" className={btn} disabled={decideReason.trim().length < 3} onClick={() => void submitDecide()}>حفظ القرار</button>
          </div>
        </div>
      </div>
    )}
  </div>;
}

const REPORT_TOTAL_LABELS: Record<string, string> = {
  rolls_sent: 'عدد الأتواب المرسلة',
  meters_sent: 'الأمتار المرسلة',
  kg_sent: 'الوزن المرسل (كغ)',
  rolls_inspected: 'الأتواب المفحوصة',
  rolls_not_returned: 'أتواب لم تُرجع بعد',
  good_meters: 'الأمتار السليمة',
  defect_meters: 'الأمتار المعيبة',
  variance_meters: 'الفرق (م)',
  second_grade_meters: 'أمتار درجة ثانية',
  rework_meters: 'أمتار إعادة معالجة',
  defective_pending_decision: 'معيب بانتظار القرار',
  defect_pct: 'نسبة العيب (%)',
  receipts_pending_approval: 'إيصالات بانتظار الاعتماد',
};

/* ───── تقارير وتتبع ───── */
function ReportsTab() {
  const { showToast } = useToast();
  const [q, setQ] = useState({ from: '', to: '' }); const [rep, setRep] = useState<A.InspReport | null>(null);
  const [code, setCode] = useState(''); const [tr, setTr] = useState<Awaited<ReturnType<typeof A.trackRollApi>> | null>(null);
  const run = useCallback(async () => { try { setRep(await A.inspReport(q)); } catch (e) { showToast({ type: 'error', message: msg(e) }); } }, [q, showToast]);
  useEffect(() => { void run(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const track = async () => { try { setTr(await A.trackRollApi(code.trim())); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const grp = (t: string, rows: Array<{ name: string; rolls: number; meters: number }>) => <div><b className="text-xs">{t}</b><table className="mt-1 w-full text-xs"><tbody>{rows.map((r) => <tr key={r.name} className="border-t"><td className="py-1">{r.name}</td><td>{r.rolls} توب</td><td>{r.meters} م</td></tr>)}</tbody></table></div>;
  return (
    <div className="space-y-4">
      <div className={`${card} space-y-3`}>
        <div className="flex flex-wrap items-end gap-2"><label className="text-xs font-bold">من<DateInput value={q.from} onChange={(e) => setQ({ ...q, from: e.target.value })} className={`${inp} mt-1`} /></label><label className="text-xs font-bold">إلى<DateInput value={q.to} onChange={(e) => setQ({ ...q, to: e.target.value })} className={`${inp} mt-1`} /></label><button type="button" className={btn} onClick={() => void run()}>عرض</button></div>
        {rep && <><div className="flex flex-wrap gap-3 text-xs">{Object.entries(rep.totals).map(([k, v]) => <span key={k} className="rounded bg-slate-100 px-2 py-1">{REPORT_TOTAL_LABELS[k] ?? k}: <b>{v}</b></span>)}</div>
          <div className="grid gap-4 md:grid-cols-3">{grp('حسب نوع العيب', rep.byDefect)}{grp('حسب الجهة المسؤولة', rep.byResponsible)}{grp('حسب المصدر', rep.bySource)}</div></>}
      </div>
      <div className={`${card} space-y-2`}>
        <b className="text-sm">تتبع توب بالباركود</b>
        <div className="flex gap-2"><input value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void track(); }} className={`${inp} w-64`} placeholder="الباركود" /><button type="button" className={btn} onClick={() => void track()}>تتبع</button></div>
        {tr && <div className="text-xs"><div className="font-bold">{tr.roll.barcode} — {tr.roll.item_name} {tr.roll.color_name} — {tr.roll.len} م — {tr.stateLabel}</div>
          <div className="mt-1">فحوصات: {tr.inspections.map((i) => `${i.dispatch_no}${i.receipt_no ? ` / ${i.receipt_no}` : ''} (${STATUS_AR[i.line_status] ?? i.line_status})`).join('، ') || '—'}</div>
          <div>قص مخزني: {tr.stockCuts.map((s) => s.dispatch_no).join('، ') || '—'}</div>
          <table className="mt-2 w-full"><tbody>{tr.movements.map((m, i) => <tr key={i} className="border-t"><td className="py-1">{String(m.created_at).slice(0, 16).replace('T', ' ')}</td><td>{m.movement_type}</td><td>{m.delta}</td><td>{m.reference_no}</td></tr>)}</tbody></table></div>}
      </div>
    </div>
  );
}

/* ───── أنواع العيوب ───── */
function SettingsTab() {
  const { showToast } = useToast(); const { has } = usePermissions();
  const [list, setList] = useState<A.DefectType[]>([]); const [name, setName] = useState('');
  const load = useCallback(() => { void A.allDefectTypes().then(setList).catch(() => undefined); }, []);
  useEffect(load, [load]);
  const add = async () => { try { await A.saveDefectType({ nameAr: name }); setName(''); load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  const toggle = async (t: A.DefectType) => { try { await A.saveDefectType({ id: t.id, nameAr: t.name_ar, isActive: !t.is_active, sortOrder: t.sort_order }); load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  return <div className={`${card} space-y-3`}>
    {has('inspection.settings.create') && <div className="flex gap-2"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="نوع عيب جديد" className={`${inp} w-64`} /><button type="button" className={btn} disabled={!name.trim()} onClick={() => void add()}>إضافة</button></div>}
    <table className="w-full text-xs"><tbody>{list.map((t) => <tr key={t.id} className="border-t"><td className="py-1">{t.name_ar}</td><td>{t.is_active ? 'فعّال' : 'موقوف'}</td><td>{has('inspection.settings.edit') && <button type="button" className={btn2} onClick={() => void toggle(t)}>{t.is_active ? 'إيقاف' : 'تفعيل'}</button>}</td></tr>)}</tbody></table>
  </div>;
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import { Scissors } from 'lucide-react';
import { DateInput } from '../../components/common/DateInput';
import { usePromptDialog } from '../../components/common/PromptDialog';
import { OperationHistoryModal } from '../../components/common/OperationHistoryModal';
import { StickerPrintButton } from '../../components/inspection/StickerPrintButton';
import { useToast } from '../../components/NonBlockingToast';
import { usePermissions } from '../../hooks/usePermissions';
import { bulkLookupRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { createStockCut, editStockCut, getStockCut, listStockCuts, logStockCutPrint, newRequestKey, stockCutHistory, voidStockCut, type StockCutDoc, type StockCutRow } from '../../lib/api/stockCutInspectionApi';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { renderStockCutHtml } from '../../lib/printing/renderStockInspectionDocs';
import { todayYmd } from '../../lib/businessDate';

const today = () => todayYmd();
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const parsePieces = (s: string) => s.split(/[,\s،+]+/).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);

/** القص المخزني (دون بيع): تقسيم أتواب إلى قطع مستقلة بنفس شاشة وطريقة القص الجماعي. لا عميل ولا فاتورة. */
export default function StockCut() {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const { has } = usePermissions();
  const canVoid = has('inventory.stock_cut.delete'), canEditDate = has('inventory.stock_cut.approve');
  const scanRef = useRef<HTMLInputElement>(null);
  const [scan, setScan] = useState('');
  const [rows, setRows] = useState<Array<{ roll: FabricRollDto; pieces: string }>>([]);
  const [uniform, setUniform] = useState('');
  const [movementDate, setMovementDate] = useState(today());
  const [reason, setReason] = useState(''); const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [done, setDone] = useState<StockCutDoc | null>(null);
  const [list, setList] = useState<StockCutRow[]>([]); const [search, setSearch] = useState('');
  const [history, setHistory] = useState<StockCutRow | null>(null);
  const [open, setOpen] = useState<StockCutDoc | null>(null);

  const load = useCallback(() => { void listStockCuts(search).then(setList).catch(() => undefined); }, [search]);
  useEffect(load, [load]);

  const rowsRef = useRef(rows); rowsRef.current = rows;
  const addBarcodes = async (raw: string): Promise<{ ok: boolean; message?: string; meters?: number }> => {
    const codes = [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
    if (!codes.length) return { ok: false, message: 'باركود فارغ' };
    let verdict: { ok: boolean; message?: string; meters?: number } = { ok: true };
    try {
      const found = await bulkLookupRolls(codes);
      const missing = codes.filter((c) => !found.some((f) => f.barcode.toUpperCase() === c.toUpperCase()));
      if (missing.length) { showToast({ type: 'warning', message: `باركود غير موجود: ${missing.join('، ')}` }); verdict = { ok: false, message: 'غير موجود' }; }
      for (const f of found) {
        if (rowsRef.current.some((x) => x.roll.id === f.id)) verdict = { ok: false, message: 'مضاف مسبقاً' };
        else if (f.status !== 'AVAILABLE') verdict = { ok: false, message: `حالته ${f.status} — لا يُقصّ` };
        else verdict = { ok: verdict.ok, message: verdict.message, meters: Number(f.length_m) || 0 };
      }
      setRows((cur) => {
        const next = [...cur];
        for (const f of found) {
          if (next.some((x) => x.roll.id === f.id)) { showToast({ type: 'warning', message: `${f.barcode} مضاف مسبقاً` }); continue; }
          if (f.status !== 'AVAILABLE') { showToast({ type: 'warning', message: `${f.barcode}: حالته ${f.status} — لا يُقصّ` }); continue; }
          next.push({ roll: f, pieces: '' });
        }
        return next;
      });
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر البحث' }); verdict = { ok: false, message: 'تعذّر البحث' }; }
    setScan(''); scanRef.current?.focus();
    return verdict;
  };

  const plan = useMemo(() => rows.map(({ roll, pieces }) => {
    const byKg = roll.entry_basis === 'WEIGHT';
    const u = byKg ? 'كغ' : 'م';
    const L = Number(byKg ? (Number((roll as { actual_weight_kg?: number | string | null }).actual_weight_kg) || roll.length_m) : roll.length_m);
    const p = parsePieces(pieces); const sum = r3(p.reduce((a, b) => a + b, 0));
    const rest = r3(L - sum);
    const out = rest > 0.0005 ? [...p, rest] : p;
    const error = !p.length ? (byKg ? 'أدخل وزن القطعة الأولى (كغ)' : 'أدخل طول القطعة الأولى') : sum > L + 0.0005 ? `مجموع القطع أكبر من الرصيد (${L} ${u})` : out.length < 2 ? 'يجب أن تنتج قطعتين على الأقل' : '';
    return { L, out, error, byKg, u };
  }), [rows]);
  const valid = rows.length > 0 && plan.every((x) => !x.error);
  const totBefore = r3(plan.reduce((a, x) => a + x.L, 0)), totAfter = r3(plan.reduce((a, x) => a + x.out.reduce((s, y) => s + y, 0), 0));

  const execute = async () => {
    if (!valid) return;
    setSaving(true);
    try {
      const res = await createStockCut({ movementDate, reason: reason.trim() || undefined, notes: notes.trim() || undefined, requestKey,
        cuts: rows.map((x) => ({ rollId: x.roll.id, pieces: parsePieces(x.pieces) })) });
      setDone(await getStockCut(res.dispatchId));
      setRows([]); setUniform(''); setReason(''); setNotes(''); setRequestKey(newRequestKey()); load();
      showToast({ type: 'success', message: `تم القص المخزني ${res.dispatchNo}${res.duplicate ? ' (سبق تنفيذه)' : ''}` });
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'فشل القص (لم يُحفظ شيء)' }); } finally { setSaving(false); }
  };

  const printDoc = (d: StockCutDoc) => openDocumentPrintWindow(renderStockCutHtml(d), `إرسالية قص ${d.dispatch_no}`);
  const show = async (r: StockCutRow) => setOpen(await getStockCut(r.id));
  const doVoid = async (r: StockCutRow) => {
    const why = await ask(`سبب إلغاء القص المخزني ${r.dispatch_no} (يُعاد الرصيد الأصلي فقط إن لم تتغير القطع):`); if (!why) return;
    try { await voidStockCut(r.id, why); showToast({ type: 'success', message: 'أُلغي القص وعاد الرصيد الأصلي' }); load(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الإلغاء' }); }
  };
  const doEdit = async (r: StockCutRow) => {
    const date = canEditDate ? await ask('تاريخ الحركة (YYYY-MM-DD) — اتركه كما هو لتعديل السبب فقط:', r.movement_date, false) : null;
    const rs = await ask('سبب القص:', r.reason ?? ''); if (rs === null) return;
    const why = await ask('سبب التعديل (مطلوب):'); if (!why) return;
    try { await editStockCut(r.id, { ...(date && date !== r.movement_date ? { movementDate: date } : {}), reason: rs, changeReason: why }); showToast({ type: 'success', message: 'تم التعديل' }); load(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر التعديل' }); }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4" dir="rtl">
      <div className="flex items-center gap-2"><Scissors className="h-5 w-5 text-indigo-700" /><h1 className="text-xl font-black">القص المخزني (دون بيع)</h1></div>
      <p className="text-xs text-slate-500">تقسيم التوب إلى توبين أو أكثر داخل المخزون: يحتفظ الأصل بباركوده لأول قطعة، وللأجزاء الباقية باركودات جديدة. لا فاتورة ولا عميل ولا حركة مالية. الأتواب المحجوزة أو تحت الفحص لا تُقصّ.</p>

      <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex-1 min-w-[260px] text-xs font-bold text-slate-600">مسح/إدخال باركودات الأتواب (عدة باركودات بمسافة أو سطر)
            <BarcodeScanButton mode="batch" onDetect={(code) => addBarcodes(code)} className="mt-1 inline-flex items-center rounded-lg border border-slate-300 bg-white p-2 text-slate-700" />
            <input ref={scanRef} value={scan} onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addBarcodes(scan); } }} placeholder="امسح الباركود ثم Enter" className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" />
          </label>
          <button type="button" onClick={() => void addBarcodes(scan)} className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-bold text-white">إضافة</button>
          <label className="text-xs font-bold text-slate-600">كمية قص موحّدة (م / كغ)
            <input value={uniform} onChange={(e) => setUniform(e.target.value)} type="number" min="0" step="0.01" className="mt-1 block w-28 rounded-lg border px-2 py-2 text-sm" />
          </label>
          <button type="button" disabled={!(Number(uniform) > 0) || !rows.length} onClick={() => setRows((cur) => cur.map((x) => ({ ...x, pieces: uniform })))} className="rounded-lg border border-indigo-300 px-3 py-2 text-sm font-bold text-indigo-700 disabled:opacity-40">تطبيق على الكل</button>
        </div>

        {rows.length > 0 && (
          <div className="overflow-x-auto"><table className="w-full text-xs">
            <thead><tr className="bg-slate-50 text-right"><th className="p-2">الباركود</th><th>الخامة / اللون</th><th>اللوط</th><th>الرصيد الأصلي</th><th>أطوال/أوزان القطع (المتبقي يُحسب تلقائياً)</th><th>النتيجة</th><th /></tr></thead>
            <tbody>{rows.map((x, i) => (
              <tr key={x.roll.id} className="border-t align-top">
                <td className="p-2 font-mono font-bold">{x.roll.barcode}</td>
                <td>{x.roll.item_name} {x.roll.color_name_ar ? `— ${x.roll.color_name_ar} ${x.roll.color_code ?? ''}` : ''}</td>
                <td>{x.roll.lot_no ?? '—'}</td>
                <td className="font-mono">{plan[i].L} {plan[i].u}</td>
                <td><input value={x.pieces} onChange={(e) => setRows((cur) => cur.map((y, j) => (j === i ? { ...y, pieces: e.target.value } : y)))} placeholder={plan[i].byKg ? 'وزن القص (كغ) مثال: 5' : 'مثال: 50'} className="w-44 rounded border p-1.5" /></td>
                <td className={plan[i].error ? 'font-bold text-rose-700' : 'font-mono'}>{plan[i].error || `${plan[i].out.join(' + ')} ${plan[i].u}`}</td>
                <td><button type="button" onClick={() => setRows((cur) => cur.filter((_, j) => j !== i))} className="text-rose-600">إزالة</button></td>
              </tr>))}
            </tbody>
            <tfoot><tr className="border-t bg-slate-50 font-bold"><td className="p-2" colSpan={3}>الإجمالي: {rows.length} توب ← {plan.reduce((a, x) => a + x.out.length, 0)} توب</td><td className="font-mono">{totBefore}</td><td colSpan={3} className="font-mono">بعد القص: {totAfter} {totBefore === totAfter ? '(مطابق)' : ''}</td></tr></tfoot>
          </table></div>
        )}

        <div className="grid gap-3 md:grid-cols-3">
          <label className="text-xs font-bold text-slate-600">تاريخ الحركة<DateInput value={movementDate} max={today()} onChange={(e) => setMovementDate(e.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" /></label>
          <label className="text-xs font-bold text-slate-600">سبب القص<input value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" /></label>
          <label className="text-xs font-bold text-slate-600">ملاحظات<input value={notes} onChange={(e) => setNotes(e.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" /></label>
        </div>
        <button type="button" disabled={!valid || saving} onClick={() => void execute()} className="rounded-lg bg-indigo-700 px-5 py-2.5 text-sm font-black text-white disabled:opacity-40">{saving ? 'جارٍ التنفيذ…' : 'تنفيذ القص المخزني'}</button>
      </div>

      {done && (
        <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
          <div className="flex flex-wrap items-center gap-2"><b>تم تنفيذ {done.dispatch_no}</b><span className="text-xs">{done.totals.originalRolls} توب ← {done.totals.resultRolls} توب — {done.totals.lengthBeforeM} م = {done.totals.lengthAfterM} م</span>
            <StickerPrintButton rollIds={done.lines.map((l) => l.pieceRollId)} label="طباعة كل الستيكرات" onPrinted={() => logStockCutPrint(done.id)} />
            <button type="button" onClick={() => printDoc(done)} className="rounded-lg border bg-white px-3 py-1.5 text-xs font-bold">طباعة الإرسالية</button></div>
          <table className="w-full text-xs"><thead><tr className="text-right text-slate-500"><th>الأصل</th><th>قبل</th><th>الناتج</th><th>بعد</th><th>الوزن</th></tr></thead>
            <tbody>{done.lines.map((l) => <tr key={l.pieceRollId} className="border-t"><td className="font-mono">{l.originalBarcode}</td><td className="font-mono">{l.lengthBeforeM}</td><td className="font-mono font-bold">{l.pieceBarcode}{l.isOriginal ? ' (الأصلي)' : ''}</td><td className="font-mono">{l.lengthAfterM}</td><td className="font-mono">{l.weightAfterKg ?? '—'}</td></tr>)}</tbody></table>
        </div>
      )}

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="mb-2 flex items-center gap-2"><h2 className="font-black">إرساليات القص المخزني</h2><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="رقم الإرسالية أو باركود" className="rounded-lg border px-3 py-1.5 text-xs" /></div>
        <table className="w-full text-xs"><thead><tr className="bg-slate-50 text-right"><th className="p-2">الرقم</th><th>تاريخ الحركة</th><th>أتواب</th><th>الموظف</th><th>السبب</th><th>الحالة</th><th /></tr></thead>
          <tbody>{list.map((r) => (
            <tr key={r.id} className="border-t"><td className="p-2 font-mono font-bold">{r.dispatch_no}</td><td>{r.movement_date}</td><td>{r.original_rolls} ← {r.result_rolls}</td><td>{r.created_by_name ?? '—'}</td><td>{r.reason ?? '—'}</td><td>{r.status === 'VOID' ? 'ملغاة' : 'منفَّذة'}</td>
              <td className="space-x-1 space-x-reverse whitespace-nowrap">
                <button type="button" className="rounded border px-2 py-1" onClick={() => void show(r)}>تفاصيل</button>
                <button type="button" className="rounded border px-2 py-1" onClick={() => setHistory(r)}>السجل</button>
                {r.status !== 'VOID' && <button type="button" className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-amber-800" onClick={() => void doEdit(r)}>تعديل</button>}
                {r.status !== 'VOID' && canVoid && <button type="button" className="rounded border border-rose-300 px-2 py-1 text-rose-700" onClick={() => void doVoid(r)}>إلغاء</button>}
              </td></tr>))}
          </tbody></table>
        {!list.length && <div className="p-3 text-center text-xs text-slate-400">لا توجد إرساليات</div>}
      </div>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"><div className="max-h-[90vh] w-full max-w-3xl space-y-2 overflow-auto rounded-2xl bg-white p-5">
          <h3 className="text-lg font-black">{open.dispatch_no} — {open.movement_date}</h3>
          <table className="w-full text-xs"><thead><tr className="text-right text-slate-500"><th>الأصل</th><th>قبل</th><th>الناتج</th><th>بعد</th></tr></thead><tbody>{open.lines.map((l) => <tr key={l.pieceRollId} className="border-t"><td className="font-mono">{l.originalBarcode}</td><td>{l.lengthBeforeM}</td><td className="font-mono font-bold">{l.pieceBarcode}</td><td>{l.lengthAfterM}</td></tr>)}</tbody></table>
          <div className="flex gap-2"><StickerPrintButton rollIds={open.lines.map((l) => l.pieceRollId)} label="إعادة طباعة الستيكرات" onPrinted={() => logStockCutPrint(open.id)} /><button type="button" className="rounded-lg border px-3 py-1.5 text-xs font-bold" onClick={() => printDoc(open)}>طباعة الإرسالية</button><button type="button" className="rounded-lg border px-3 py-1.5 text-xs" onClick={() => setOpen(null)}>إغلاق</button></div>
        </div></div>
      )}
      {dialog}
      {history && <OperationHistoryModal title={`سجل عمليات ${history.dispatch_no}`} load={() => stockCutHistory(history.id)} onClose={() => setHistory(null)} />}
    </div>
  );
}

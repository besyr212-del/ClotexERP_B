import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../../lib/api/managementApi';
import type { BulkCostBody, BulkCostPreview, CostBatch, CostRoll, StockCostRow, StockCostTable, StockQuery, StockValuation } from '../../lib/api/managementApi';
import { ErrorLine, errMsg, nf, when } from './kit';
import { SUPPORTED_CURRENCIES } from '../../lib/currency';
import { useCurrencyWithBranchDefault } from '../../hooks/useDefaultCurrency';
import { ValuationCard } from './AdminCostValuation';
import { ImportDialog, downloadTemplate, exportStockTable } from './AdminCostExcel';
import { DateInput } from '../../components/common/DateInput';

const unitLabel = (u: StockCostRow['unit']) => (u === 'WEIGHT' ? 'كغ' : u === 'LENGTH' ? 'متر' : 'مختلط');
const basisLabel = (b: 'METER' | 'KG') => (b === 'KG' ? 'كغ' : 'م');
const BATCH_KIND: Record<string, string> = { COST: 'تكلفة إدارية', SELLING_PRICE: 'سعر بيع افتراضي', DEFAULT: 'تكلفة افتراضية للجديد', IMPORT: 'استيراد Excel' };

/**
 * التسعير الإداري الجماعي وقيمة المخزون بالتكلفة — قسم سرّي للمالك (يفرضه الخادم).
 * كله إداري: لا قيود محاسبية ولا تغيير للتكلفة الرسمية أو الكميات أو الفواتير السابقة.
 */
export function StockCostView({ branchId }: { branchId: string }) {
  const [q, setQ] = useState<StockQuery>({ status: 'all', unit: '' });
  const [table, setTable] = useState<StockCostTable | null>(null);
  const [val, setVal] = useState<StockValuation | null>(null);
  const [err, setErr] = useState(''), [ok, setOk] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [rollIds, setRollIds] = useState<Set<string>>(new Set());
  const [allUnpriced, setAllUnpriced] = useState(false);
  const [cost, setCost] = useState(''), [basis, setBasis] = useState<'METER' | 'KG'>('METER'), [mode, setMode] = useState<'MISSING_ONLY' | 'ALL'>('MISSING_ONLY');
  const [defOn, setDefOn] = useState(false), [defLevel, setDefLevel] = useState<'COLOR' | 'ITEM'>('COLOR'), [defFrom, setDefFrom] = useState(''), [note, setNote] = useState('');
  const [cur, setCur] = useCurrencyWithBranchDefault<string>();
  const [preview, setPreview] = useState<BulkCostPreview | null>(null), [busy, setBusy] = useState(false);
  const [sell, setSell] = useState<Record<string, string>>({}), [bulkSell, setBulkSell] = useState('');
  const [drill, setDrill] = useState<StockCostRow | null>(null), [importing, setImporting] = useState(false);
  const [batches, setBatches] = useState<CostBatch[] | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  const query = useMemo<StockQuery>(() => ({ ...q }), [q]);
  const load = useCallback(async () => {
    setErr('');
    try {
      const [t, v] = await Promise.all([api.fetchStockCost(branchId, query), api.fetchStockValuation(branchId, { ...query, status: undefined, search: undefined })]);
      setTable(t); setVal(v);
    } catch (e) { setErr(errMsg(e)); }
  }, [branchId, query]);
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [load]);

  const rows = table?.rows ?? [];
  const selectedRows = rows.filter((r) => sel.has(r.key));
  const hasTarget = sel.size > 0 || rollIds.size > 0 || allUnpriced;
  const targetText = [allUnpriced ? 'كل الأتواب غير المسعّرة' : '', sel.size ? `${sel.size} خامة/لون` : '', rollIds.size ? `${rollIds.size} توب محدد` : ''].filter(Boolean).join(' + ');
  const groups = () => [...sel].map((k) => { const [itemId, colorId] = k.split('|'); return { itemId, colorId: colorId || null }; });
  const body = (): BulkCostBody => ({
    selection: { groups: groups(), rollIds: [...rollIds], warehouseId: q.warehouseId || null, unit: q.unit || null, stage: q.stage || null, allUnpriced },
    cost: Number(cost), basis, currency: cur, mode, setAsDefault: defOn ? { level: defLevel, effectiveFrom: defFrom || null } : null, note: note.trim() || null,
  });
  const valid = Number(cost) > 0 && hasTarget && !!cur;
  const toggle = (k: string) => setSel((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const selectItem = (itemId: string) => setSel((s) => { const n = new Set(s); const ks = rows.filter((r) => r.itemId === itemId).map((r) => r.key); const all = ks.every((k) => n.has(k)); ks.forEach((k) => (all ? n.delete(k) : n.add(k))); return n; });
  const clearSel = () => { setSel(new Set()); setRollIds(new Set()); setAllUnpriced(false); setPreview(null); };

  const doPreview = async () => { setBusy(true); setErr(''); setOk(''); try { setPreview(await api.previewBulkCost(branchId, body())); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); } };
  const doApply = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api.applyBulkCost(branchId, body());
      setOk(`تم تطبيق التكلفة على ${r.applied} توب (القيمة ${nf(r.preview.newValue, 2)} ${r.preview.currency})${r.defaultsSet ? ` واعتماد ${r.defaultsSet} تكلفة افتراضية للأتواب الجديدة` : ''}. يسري من الآن ولا يغيّر مبيعات سابقة.`);
      setPreview(null); setCost(''); clearSel(); setBatches(null); await load();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const doDefaultOnly = async () => {
    setBusy(true); setErr(''); setOk('');
    try {
      const r = await api.saveDefaultCosts(branchId, { groups: groups(), cost: Number(cost), basis, currency: cur, level: defLevel, effectiveFrom: defFrom || null, note: note.trim() || null });
      setOk(`اعتُمدت ${r.saved} تكلفة افتراضية للأتواب الجديدة${defFrom ? ` من ${defFrom}` : ' من الآن'} — لم يتغير أي توب موجود. تُحفظ على كل توب جديد لحظة إدخاله ولا تظهر لمسؤول المخزون.`);
      setCost(''); setBatches(null); await load();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const saveSell = async (items: Array<{ itemId: string; price: number }>) => {
    if (!items.length) return;
    setBusy(true); setErr(''); setOk('');
    try { const r = await api.saveSellingPrices(branchId, items); setOk(`تم تحديث سعر البيع الافتراضي (USD) لـ ${r.updated} صنف — دون أي تغيير في التكلفة أو الفواتير السابقة.`); setSell({}); setBulkSell(''); setBatches(null); await load(); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const showUnpriced = () => { setQ((x) => ({ ...x, status: 'unpriced' })); setTimeout(() => tableRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 300); };
  const loadBatches = async () => { try { setBatches(await api.fetchCostBatches(branchId)); } catch (e) { setErr(errMsg(e)); } };
  const selItemIds = [...new Set(selectedRows.map((r) => r.itemId))];

  return <div className="space-y-3" dir="rtl">
    <ValuationCard branchId={branchId} v={val} onUnpriced={showUnpriced} onFxSaved={() => void load()} />
    <ErrorLine msg={err} />{ok && <p role="status" className="rounded-lg px-3 py-2 text-sm font-bold" style={{ background: 'var(--cx-good-bg)', color: 'var(--cx-good)' }}>{ok}</p>}

    <div className="cx-card flex flex-wrap items-center gap-2 p-2 text-sm">
      <input aria-label="بحث" placeholder="بحث: خامة / كود / لون" value={q.search ?? ''} onChange={(e) => setQ({ ...q, search: e.target.value })} className="cx-input min-w-40 flex-1" />
      <select aria-label="المستودع" value={q.warehouseId ?? ''} onChange={(e) => setQ({ ...q, warehouseId: e.target.value || undefined })} className="cx-input"><option value="">كل المستودعات</option>{table?.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
      <select aria-label="المرحلة" value={q.stage ?? ''} onChange={(e) => setQ({ ...q, stage: e.target.value as StockQuery['stage'] })} className="cx-input"><option value="">الكل</option><option value="RAW">الخام</option><option value="FINISHED">الجاهز</option></select>
      <select aria-label="وحدة القياس" value={q.unit ?? ''} onChange={(e) => setQ({ ...q, unit: e.target.value as StockQuery['unit'] })} className="cx-input"><option value="">كل الوحدات</option><option value="LENGTH">بالمتر</option><option value="WEIGHT">بالكيلو</option></select>
      <select aria-label="حالة التسعير" value={q.status ?? 'all'} onChange={(e) => setQ({ ...q, status: e.target.value as StockQuery['status'] })} className="cx-input"><option value="all">كل الحالات</option><option value="unpriced">فيها أتواب غير مسعّرة</option><option value="partial">مسعّرة جزئياً</option><option value="priced">مسعّرة بالكامل</option></select>
    </div>

    <div className="cx-card flex flex-wrap items-center gap-2 p-2 text-sm">
      <b className="text-xs">تحديد سريع:</b>
      <button type="button" className="cx-btn" onClick={() => setSel(new Set(rows.map((r) => r.key)))}>كل ما في الجدول ({rows.length})</button>
      <button type="button" className="cx-btn" aria-pressed={allUnpriced} style={allUnpriced ? { background: 'var(--cx-brand)', color: '#fff' } : undefined} onClick={() => setAllUnpriced((x) => !x)}>جميع الأتواب غير المسعّرة{q.warehouseId ? ' (بالمستودع المختار)' : ''}</button>
      <button type="button" className="cx-btn" onClick={clearSel} disabled={!hasTarget}>مسح التحديد</button>
      <span className="cx-muted text-xs">لخامة كاملة: «كل الألوان» بصفها. لأتواب محددة: «الأتواب».</span>
      <span className="ms-auto flex flex-wrap gap-2">
        <button type="button" className="cx-btn" onClick={() => void exportStockTable(rows, branchId.slice(0, 8))} disabled={!rows.length}>تصدير Excel</button>
        <button type="button" className="cx-btn" onClick={() => void downloadTemplate(rows)} disabled={!rows.length}>تنزيل قالب التعبئة</button>
        <button type="button" className="cx-btn" onClick={() => setImporting(true)}>استيراد Excel</button>
      </span>
    </div>

    {importing && <ImportDialog branchId={branchId} onClose={() => setImporting(false)} onDone={(m) => { setImporting(false); setOk(m); setBatches(null); void load(); }} />}

    <div ref={tableRef} className="cx-card overflow-auto p-2" style={{ maxHeight: '32rem' }}>
      <table className="cx-tbl" style={{ minWidth: '1320px' }}>
        <thead><tr><th /><th>الخامة</th><th>اللون / الكارتيلة</th><th>أتواب</th><th>الكمية</th><th>مسعّرة</th><th>غير مسعّرة</th><th>التكلفة الحالية</th><th>افتراضية للجديد</th><th>قيمة المخزون بالتكلفة</th><th>سعر البيع (USD)</th><th>قيمة البيع المتوقعة</th><th>الربح المتوقع</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => <tr key={r.key} style={sel.has(r.key) ? { background: 'var(--cx-brand-soft)' } : undefined}>
            <td><input type="checkbox" aria-label={`تحديد ${r.itemName}`} checked={sel.has(r.key)} onChange={() => toggle(r.key)} /></td>
            <td><b>{r.itemName}</b><div className="cx-muted text-xs num">{r.itemCode ?? ''} · {unitLabel(r.unit)}</div></td>
            <td>{r.colorName ?? '—'}<div className="cx-muted text-xs num">{[r.colorCode, r.cartela].filter(Boolean).join(' · ')}</div></td>
            <td className="num">{r.rolls}</td>
            <td className="num">{r.unit === 'WEIGHT' ? `${nf(r.kg, 1)} كغ` : r.unit === 'LENGTH' ? `${nf(r.meters, 1)} م` : `${nf(r.meters, 1)} م + ${nf(r.kg, 1)} كغ`}</td>
            <td className="num">{r.pricedRolls}</td>
            <td className="num" style={r.unpricedRolls ? { color: 'var(--cx-warn)', fontWeight: 700 } : undefined}>{r.unpricedRolls}</td>
            <td className="num">{r.rate ? `${nf(r.rate.cost, 4)} ${r.rate.currency}/${basisLabel(r.rate.basis)}` : r.mixedRate ? 'متعددة' : <span className="cx-muted">بلا تكلفة</span>}</td>
            <td className="num text-xs">{r.defaultRate ? <>{nf(r.defaultRate.cost, 4)} {r.defaultRate.currency}/{basisLabel(r.defaultRate.basis)} ({r.defaultRate.level === 'COLOR' ? 'لون' : 'خامة'}){r.defaultRate.upcoming && <div className="cx-muted">تبدأ {r.defaultRate.since.slice(0, 10)}</div>}</> : <span className="cx-muted">—</span>}</td>
            <td className="num">{r.costValue.length ? r.costValue.map((c) => <div key={c.currency}>{nf(c.value, 2)} {c.currency}</div>) : '—'}</td>
            <td><input type="number" min="0" step="0.0001" aria-label={`سعر بيع ${r.itemName}`} placeholder={r.sellPriceUsd != null ? nf(r.sellPriceUsd, 4) : '—'} value={sell[r.itemId] ?? ''} onChange={(e) => setSell({ ...sell, [r.itemId]: e.target.value })} className="cx-input num w-24" /></td>
            <td className="num">{r.sellValueUsd != null ? `${nf(r.sellValueUsd, 2)} USD` : '—'}</td>
            <td className="num">{r.comparable ? <span style={{ color: r.comparable.profit < 0 ? 'var(--cx-bad)' : 'var(--cx-good)', fontWeight: 700 }}>{nf(r.comparable.profit, 2)} USD{r.comparable.marginPct != null ? ` (هامش ${nf(r.comparable.marginPct, 1)}%)` : ''}<div className="cx-muted text-xs" style={{ fontWeight: 400 }}>على التكلفة {r.comparable.markupPct != null ? `${nf(r.comparable.markupPct, 1)}%` : '—'} · {r.comparable.rolls} توب</div></span> : <span className="cx-muted" title="يلزم تكلفة وسعر بيع للأتواب نفسها (وسعر صرف تحليلي إن اختلفت العملة)">غير قابل للمقارنة</span>}</td>
            <td className="whitespace-nowrap"><button type="button" className="cx-btn" onClick={() => selectItem(r.itemId)}>كل الألوان</button> <button type="button" className="cx-btn" onClick={() => setDrill(r)}>الأتواب</button>{sell[r.itemId] && Number(sell[r.itemId]) > 0 && <> <button type="button" className="cx-btn cx-btn-primary" disabled={busy} onClick={() => void saveSell([{ itemId: r.itemId, price: Number(sell[r.itemId]) }])}>حفظ السعر</button></>}</td>
          </tr>)}
          {!rows.length && <tr><td colSpan={14} className="cx-muted p-4 text-center">{table ? 'لا نتائج.' : 'جارٍ التحميل…'}</td></tr>}
        </tbody>
      </table>
      {table?.truncated && <p className="cx-muted p-2 text-xs">عُرض أول 1500 صف فقط؛ ضيّق التصفية.</p>}
    </div>

    {hasTarget && <div className="cx-card sticky bottom-2 space-y-2 p-3 text-sm" style={{ borderColor: 'var(--cx-brand)', zIndex: 5, maxHeight: '75vh', overflow: 'auto' }}>
      <div className="flex flex-wrap items-center gap-2">
        <b>تكلفة إدارية على: {targetText}</b>
        <input type="number" min="0" step="0.0001" aria-label="التكلفة الجديدة" placeholder="التكلفة الجديدة" value={cost} onChange={(e) => { setCost(e.target.value); setPreview(null); }} className="cx-input num w-32" />
        <select aria-label="وحدة التكلفة" value={basis} onChange={(e) => { setBasis(e.target.value as 'METER' | 'KG'); setPreview(null); }} className="cx-input"><option value="METER">لكل متر</option><option value="KG">لكل كيلو</option></select>
        <select aria-label="عملة التكلفة" value={cur} onChange={(e) => { setCur(e.target.value); setPreview(null); }} className="cx-input">{SUPPORTED_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.code} — {c.nameAr}</option>)}</select>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-1"><input type="radio" name="mode" checked={mode === 'MISSING_ONLY'} onChange={() => { setMode('MISSING_ONLY'); setPreview(null); }} /> الأتواب غير المسعّرة فقط (الافتراضي)</label>
        <label className="flex items-center gap-1"><input type="radio" name="mode" checked={mode === 'ALL'} onChange={() => { setMode('ALL'); setPreview(null); }} /> جميع الأتواب المحددة بما فيها المسعّرة سابقاً</label>
        <input placeholder="ملاحظة (اختياري)" value={note} onChange={(e) => setNote(e.target.value)} className="cx-input min-w-40 flex-1" />
      </div>
      <div className="rounded-lg border p-2" style={{ borderColor: 'var(--cx-line)' }}>
        <label className="flex items-center gap-2 font-bold"><input type="checkbox" checked={defOn} onChange={(e) => setDefOn(e.target.checked)} /> اعتماد هذه التكلفة للأتواب الجديدة مستقبلاً</label>
        {defOn && <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
          <label>المستوى<select className="cx-input mx-1" value={defLevel} onChange={(e) => setDefLevel(e.target.value as 'COLOR' | 'ITEM')}><option value="COLOR">لكل لون من المحدد</option><option value="ITEM">للخامة (كل ألوانها)</option></select></label>
          <label>تاريخ بداية السريان<DateInput className="cx-input mx-1" value={defFrom} onChange={(e) => setDefFrom(e.target.value)} /></label>
          <span className="cx-muted">الأولوية عند الإدخال: تكلفة التوب الخاصة (تسعير الأتواب المحددة) ← افتراضية اللون ← افتراضية الخامة. تُثبَّت على كل توب جديد لحظة إدخاله دون إظهارها لمسؤول المخزون، وتغييرها لاحقاً لا يغيّر الأتواب القديمة (للقديمة استخدم هذا التسعير الجماعي).</span>
          <button type="button" className="cx-btn" disabled={busy || !(Number(cost) > 0) || sel.size === 0} title={sel.size === 0 ? 'حدّد خامات/ألواناً من الجدول' : ''} onClick={() => void doDefaultOnly()}>حفظ كافتراضية فقط (دون تغيير الأتواب الحالية)</button>
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="cx-btn cx-btn-primary" disabled={!valid || busy} onClick={() => void doPreview()}>معاينة قبل الحفظ</button>
        {selItemIds.length > 0 && <span className="flex flex-wrap items-center gap-1 text-xs"><b>سعر البيع الافتراضي (USD) لـ {selItemIds.length} صنف محدد — مستقل عن التكلفة:</b>
          <input type="number" min="0" step="0.0001" aria-label="سعر بيع جماعي" value={bulkSell} onChange={(e) => setBulkSell(e.target.value)} className="cx-input num w-24" />
          <button type="button" className="cx-btn" disabled={busy || !(Number(bulkSell) > 0)} onClick={() => void saveSell(selItemIds.map((itemId) => ({ itemId, price: Number(bulkSell) })))}>حفظ سعر البيع فقط</button></span>}
      </div>
      {preview && <div className="rounded-lg border p-3" style={{ borderColor: 'var(--cx-line)', background: 'var(--cx-brand-soft)' }} role="dialog" aria-label="معاينة التسعير">
        <b>معاينة قبل الحفظ</b>
        <ul className="mt-1 space-y-0.5 text-sm">
          <li>الأتواب المتأثرة: <b className="num">{preview.affectedRolls}</b> من {preview.selectedRolls} محدد ({preview.items} صنف)</li>
          <li>إجمالي كمياتها: <b className="num">{nf(preview.meters, 2)} م</b> و<b className="num">{nf(preview.kg, 2)} كغ</b></li>
          <li>قيمتها بالتكلفة الجديدة: <b className="num">{nf(preview.newValue, 2)} {preview.currency}</b> (على أساس {preview.basis === 'KG' ? 'الكيلو' : 'المتر'})</li>
          {defOn && <li>ستُعتمد أيضاً كتكلفة افتراضية للأتواب الجديدة ({defLevel === 'COLOR' ? 'لكل لون' : 'للخامة'}){defFrom ? ` من ${defFrom}` : ' من الآن'}.</li>}
          {preview.alreadyPricedAffected > 0 && <li style={{ color: 'var(--cx-warn)' }}>سيُستبدل سعر {preview.alreadyPricedAffected} توب مسعّر سابقاً (يبقى في السجل).</li>}
          {preview.leftUntouched > 0 && <li className="cx-muted">{preview.leftUntouched} توب مسعّر سابقاً سيبقى كما هو (الوضع: غير المسعّرة فقط).</li>}
          {preview.skippedNoQuantity > 0 && <li style={{ color: 'var(--cx-warn)' }}>{preview.skippedNoQuantity} توب بلا كمية بهذه الوحدة سيُتخطّى (لا نختلق تكلفة).</li>}
        </ul>
        <div className="mt-2 flex gap-2"><button type="button" className="cx-btn cx-btn-primary" disabled={busy || (preview.affectedRolls === 0 && !defOn)} onClick={() => void doApply()}>تأكيد وحفظ</button><button type="button" className="cx-btn" onClick={() => setPreview(null)}>إلغاء</button></div>
      </div>}
    </div>}

    {drill && <RollPicker branchId={branchId} g={drill} picked={rollIds} onClose={() => setDrill(null)} onAdd={(ids) => { setRollIds((s) => new Set([...s, ...ids])); setDrill(null); }} />}

    <details className="cx-card p-3" onToggle={(e) => { if (e.currentTarget.open && !batches) void loadBatches(); }}>
      <summary className="cursor-pointer text-sm font-bold">سجل التعديلات (التكلفة السابقة والجديدة والمستخدم والتاريخ)</summary>
      {batches && <div className="mt-2 max-h-72 overflow-auto"><table className="cx-tbl" style={{ minWidth: '560px' }}><thead><tr><th>التاريخ</th><th>النوع</th><th>التفاصيل</th><th>بواسطة</th></tr></thead><tbody>
        {batches.map((b) => <tr key={b.id}><td className="num">{when(b.at)}</td><td>{BATCH_KIND[b.kind] ?? b.kind}</td>
          <td className="text-xs">{b.kind === 'SELLING_PRICE'
            ? <>{b.summary?.items?.map((i) => `${i.name}: ${i.previous != null ? nf(i.previous, 4) : '—'} ← ${nf(i.price, 4)}`).join(' · ')} USD</>
            : b.kind === 'IMPORT' ? <>استيراد: {b.rolls} توب · {b.items} صنف</>
            : <>{nf(b.unitValue ?? 0, 4)} {b.currency}/{basisLabel((b.basis as 'METER' | 'KG') ?? 'METER')}{b.kind === 'DEFAULT' ? ` — افتراضية ${b.summary?.level === 'ITEM' ? 'للخامة' : 'للون'} لـ ${b.items} صنف${b.summary?.effectiveFrom ? ` من ${b.summary.effectiveFrom}` : ''}` : ` على ${b.rolls} توب (${b.items} صنف) — ${b.mode === 'ALL' ? 'جميع المحددة' : 'غير المسعّرة فقط'}${b.replaced ? ` — استبدل ${b.replaced} سعراً سابقاً` : ''}`}</>}</td><td>{b.by ?? '—'}</td></tr>)}
        {!batches.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">لا تعديلات بعد.</td></tr>}</tbody></table></div>}
    </details>
  </div>;
}

function RollPicker({ branchId, g, picked, onClose, onAdd }: { branchId: string; g: StockCostRow; picked: Set<string>; onClose: () => void; onAdd: (ids: string[]) => void }) {
  const [rolls, setRolls] = useState<CostRoll[]>([]), [only, setOnly] = useState(false), [sel, setSel] = useState<Set<string>>(new Set(picked)), [err, setErr] = useState('');
  useEffect(() => { api.fetchCostRolls(branchId, g.itemId, g.colorId, only).then(setRolls).catch((e) => setErr(errMsg(e))); }, [branchId, g, only]);
  return <div className="cx-card space-y-2 p-3" role="dialog" aria-label="تحديد أتواب">
    <div className="flex items-center justify-between"><b style={{ color: 'var(--cx-brand)' }}>{g.itemName}{g.colorName ? ` — ${g.colorName}` : ''}: اختيار أتواب محددة</b><button type="button" className="cx-btn" onClick={onClose}>إغلاق</button></div>
    <ErrorLine msg={err} />
    <div className="flex flex-wrap items-center gap-3 text-sm"><label className="flex items-center gap-1"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> غير المسعّرة فقط</label>
      <button type="button" className="cx-btn" onClick={() => setSel(new Set(rolls.map((r) => r.rollId)))}>تحديد الكل</button><button type="button" className="cx-btn" onClick={() => setSel(new Set())}>مسح</button>
      <span className="cx-muted text-xs">يُعرض حتى 500 توب.</span></div>
    <div className="max-h-64 overflow-auto"><table className="cx-tbl"><thead><tr><th /><th>الباركود</th><th>أمتار</th><th>وزن (كغ)</th><th>التكلفة الحالية</th></tr></thead><tbody>
      {rolls.map((r) => <tr key={r.rollId}><td><input type="checkbox" aria-label={`تحديد ${r.barcode}`} checked={sel.has(r.rollId)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(r.rollId)) n.delete(r.rollId); else n.add(r.rollId); return n; })} /></td>
        <td className="num">{r.barcode}</td><td className="num">{nf(r.meters, 2)}</td><td className="num">{r.kg != null ? nf(r.kg, 1) : '—'}</td>
        <td className="num">{r.rate ? `${nf(r.rate.cost, 4)} ${r.rate.currency}/${basisLabel(r.rate.basis)}` : <span className="cx-muted">بلا تكلفة</span>}</td></tr>)}
      {!rolls.length && <tr><td colSpan={5} className="cx-muted p-3 text-center">لا أتواب.</td></tr>}</tbody></table></div>
    <button type="button" className="cx-btn cx-btn-primary" disabled={!sel.size} onClick={() => onAdd([...sel])}>إضافة {sel.size} توب إلى التحديد</button>
  </div>;
}

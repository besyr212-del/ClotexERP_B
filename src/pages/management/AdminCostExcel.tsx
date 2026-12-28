import { useState } from 'react';
import * as api from '../../lib/api/managementApi';
import type { ImportOptions, ImportPreview, ImportRow, StockCostRow } from '../../lib/api/managementApi';
import { ErrorLine, errMsg, nf } from './kit';
import { DateInput } from '../../components/common/DateInput';
import { todayYmd } from '../../lib/businessDate';

const HEADERS = ['كود الخامة', 'كود اللون', 'باركود التوب', 'التكلفة', 'العملة', 'وحدة القياس', 'سعر البيع الافتراضي (USD)'];
const unitLabel = (b: 'METER' | 'KG') => (b === 'KG' ? 'كيلو' : 'متر');

/** تصدير جدول التسعير الإداري إلى Excel (بالقيم الأصلية لكل عملة). الصفحة نفسها للمالك فقط. */
export async function exportStockTable(rows: StockCostRow[], branchLabel: string) {
  const XLSX = await import('xlsx');
  const data = rows.map((r) => ({
    'الخامة': r.itemName, 'كود الخامة': r.itemCode ?? '', 'اللون': r.colorName ?? '', 'كود اللون': r.colorCode ?? '', 'كود الكارتيلة': r.cartela ?? '',
    'الأتواب': r.rolls, 'الأمتار': r.meters, 'الكيلوغرامات': r.kg, 'مسعّرة': r.pricedRolls, 'غير مسعّرة': r.unpricedRolls,
    'التكلفة الحالية': r.rate ? r.rate.cost : r.mixedRate ? 'متعددة' : '', 'عملة التكلفة': r.rate?.currency ?? '', 'وحدة التكلفة': r.rate ? unitLabel(r.rate.basis) : '',
    'التكلفة الافتراضية للجديد': r.defaultRate ? r.defaultRate.cost : '', 'عملة الافتراضية': r.defaultRate?.currency ?? '',
    'قيمة المخزون بالتكلفة': r.costValue.map((c) => `${c.value} ${c.currency}`).join(' + '), 'سعر البيع الافتراضي (USD)': r.sellPriceUsd ?? '', 'قيمة البيع المتوقعة (USD)': r.sellValueUsd ?? '',
    'الربح المتوقع (USD)': r.comparable?.profit ?? '', 'هامش من البيع %': r.comparable?.marginPct ?? '', 'نسبة على التكلفة %': r.comparable?.markupPct ?? '',
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), 'التسعير الإداري');
  XLSX.writeFile(wb, `admin-cost-${branchLabel}-${todayYmd()}.xlsx`);
}

/** قالب لتعبئة التكاليف وأسعار البيع: صف لكل خامة/لون من الجدول الحالي، يُملأ ثم يُستورد. */
export async function downloadTemplate(rows: StockCostRow[]) {
  const XLSX = await import('xlsx');
  const body = rows.map((r) => [r.itemCode ?? '', r.colorCode ?? '', '', '', r.rate?.currency ?? '', r.rate ? unitLabel(r.rate.basis) : '', r.sellPriceUsd ?? '']);
  const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...body]);
  const help = XLSX.utils.aoa_to_sheet([
    ['تعليمات'], ['كود الخامة: مطلوب (أو الباركود). كود اللون اختياري ويحدد لوناً بعينه.'], ['باركود التوب: للتسعير الفردي لتوب بعينه (يُهمل كود اللون).'],
    ['العملة: USD أو SYP أو TRY أو EGP. وحدة القياس: متر أو كيلو.'], ['التكلفة وسعر البيع: أكبر من صفر. اترك التكلفة فارغة لتحديث سعر البيع فقط (والعكس).'],
    ['لا يغيّر الاستيراد الكميات ولا بيانات الأتواب ولا المحاسبة. تظهر معاينة كاملة قبل الاعتماد.'],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'التكاليف'); XLSX.utils.book_append_sheet(wb, help, 'تعليمات');
  XLSX.writeFile(wb, 'admin-cost-template.xlsx');
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, '');
const COLS: Record<string, keyof ImportRow> = {
  'كودالخامة': 'itemCode', itemcode: 'itemCode', 'كودالنوع': 'itemCode', 'كوداللون': 'colorCode', colorcode: 'colorCode', 'باركودالتوب': 'barcode', 'الباركود': 'barcode', barcode: 'barcode',
  'التكلفة': 'cost', cost: 'cost', 'العملة': 'currency', currency: 'currency', 'وحدةالقياس': 'unit', 'الوحدة': 'unit', unit: 'unit',
  'سعرالبيعالافتراضي(usd)': 'sellPrice', 'سعرالبيعالافتراضي': 'sellPrice', 'سعرالبيع': 'sellPrice', sellprice: 'sellPrice',
};
const toNum = (v: unknown): number | null => {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};

/** قراءة ملف Excel إلى سجلات (الحد الأقصى 5000 صف). رقم السطر = رقم الصف في الملف. */
export async function parseImportFile(file: File): Promise<ImportRow[]> {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
  if (aoa.length < 2) throw new Error('الملف فارغ أو بلا صفوف بيانات');
  const map = new Map<number, keyof ImportRow>();
  (aoa[0] as unknown[]).forEach((h, i) => { const k = COLS[norm(h)]; if (k) map.set(i, k); });
  if (![...map.values()].some((k) => k === 'itemCode' || k === 'barcode')) throw new Error('لم أجد عمود «كود الخامة» أو «باركود التوب» في الصف الأول');
  const out: ImportRow[] = [];
  for (let r = 1; r < aoa.length && out.length < 5000; r++) {
    const row: Record<string, unknown> = { line: r + 1 };
    let any = false;
    (aoa[r] as unknown[]).forEach((v, i) => {
      const k = map.get(i); if (!k) return;
      if (String(v ?? '').trim() !== '') any = true;
      row[k] = k === 'cost' || k === 'sellPrice' ? toNum(v) : String(v ?? '').trim() || null;
    });
    if (any) out.push(row as unknown as ImportRow);
  }
  if (!out.length) throw new Error('لا صفوف بيانات في الملف');
  return out;
}

const STATUS: Record<string, { t: string; c: string }> = { OK: { t: 'صحيح', c: 'var(--cx-good)' }, REJECTED: { t: 'مرفوض', c: 'var(--cx-bad)' }, DUPLICATE: { t: 'مكرر', c: 'var(--cx-warn)' } };

/** استيراد Excel: معاينة كاملة (صحيح/مرفوض/مكرر) ثم اعتماد. لا يغيّر الكميات ولا بيانات الأتواب ولا المحاسبة. */
export function ImportDialog({ branchId, onClose, onDone }: { branchId: string; onClose: () => void; onDone: (msg: string) => void }) {
  const [rows, setRows] = useState<ImportRow[] | null>(null), [file, setFile] = useState('');
  const [opt, setOpt] = useState<ImportOptions>({ target: 'EXISTING', mode: 'MISSING_ONLY', defaultFrom: null });
  const [pv, setPv] = useState<ImportPreview | null>(null), [err, setErr] = useState(''), [busy, setBusy] = useState(false), [filter, setFilter] = useState<'ALL' | 'OK' | 'REJECTED' | 'DUPLICATE'>('ALL');
  const pick = async (f: File | undefined) => {
    if (!f) return; setErr(''); setPv(null); setFile(f.name);
    try { setRows(await parseImportFile(f)); } catch (e) { setRows(null); setErr(errMsg(e)); }
  };
  const preview = async () => { if (!rows) return; setBusy(true); setErr(''); try { setPv(await api.previewCostImport(branchId, rows, opt)); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); } };
  const apply = async () => {
    if (!rows || !pv) return; setBusy(true); setErr('');
    try { const r = await api.applyCostImport(branchId, rows, opt); onDone(`اكتمل الاستيراد: ${r.appliedRolls} توب سُعّر، ${r.defaultsSet} تكلفة افتراضية، ${r.pricesUpdated} سعر بيع. لم تتغير الكميات ولا المحاسبة.`); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const shown = pv?.rows.filter((r) => filter === 'ALL' || r.status === filter) ?? [];
  return <div className="cx-card space-y-3 p-3" role="dialog" aria-label="استيراد Excel" style={{ borderColor: 'var(--cx-brand)' }}>
    <div className="flex items-center justify-between"><b style={{ color: 'var(--cx-brand)' }}>استيراد التكاليف وأسعار البيع من Excel</b><button type="button" className="cx-btn" onClick={onClose}>إغلاق</button></div>
    <ErrorLine msg={err} />
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <label className="cx-btn cursor-pointer">اختيار ملف Excel<input type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} /></label>
      <span className="cx-muted text-xs">{file ? `${file} — ${rows?.length ?? 0} صف` : 'استخدم القالب المنزَّل (الأعمدة: كود الخامة، كود اللون، باركود التوب، التكلفة، العملة، وحدة القياس، سعر البيع الافتراضي).'}</span>
    </div>
    <div className="flex flex-wrap items-center gap-4 text-sm">
      <label className="text-xs">تطبيق التكلفة على<select className="cx-input mt-1 block" value={opt.target} onChange={(e) => { setOpt({ ...opt, target: e.target.value as ImportOptions['target'] }); setPv(null); }}><option value="EXISTING">الأتواب الحالية فقط</option><option value="DEFAULT">افتراضية للأتواب الجديدة فقط</option><option value="BOTH">الحالية + افتراضية للجديدة</option></select></label>
      <label className="text-xs">الأتواب الحالية<select className="cx-input mt-1 block" value={opt.mode} onChange={(e) => { setOpt({ ...opt, mode: e.target.value as ImportOptions['mode'] }); setPv(null); }}><option value="MISSING_ONLY">غير المسعّرة فقط (الافتراضي)</option><option value="ALL">جميع المطابقة بما فيها المسعّرة</option></select></label>
      {opt.target !== 'EXISTING' && <label className="text-xs">بداية سريان الافتراضية<DateInput className="cx-input mt-1 block" value={opt.defaultFrom ?? ''} onChange={(e) => { setOpt({ ...opt, defaultFrom: e.target.value || null }); setPv(null); }} /></label>}
      <button type="button" className="cx-btn cx-btn-primary" disabled={!rows || busy} onClick={() => void preview()}>معاينة كاملة قبل الاعتماد</button>
    </div>
    {pv && <>
      <div className="cx-grid">
        <div className="cx-tile good"><div className="l">سجلات صحيحة</div><div className="v num">{pv.summary.ok}</div></div>
        <div className="cx-tile bad"><div className="l">مرفوضة</div><div className="v num">{pv.summary.rejected}</div></div>
        <div className="cx-tile warn"><div className="l">مكررة</div><div className="v num">{pv.summary.duplicate}</div></div>
        <div className="cx-tile"><div className="l">أتواب متأثرة</div><div className="v num">{pv.summary.affectedRolls}</div><div className="h num">{nf(pv.summary.meters, 1)} م · {nf(pv.summary.kg, 1)} كغ</div></div>
        <div className="cx-tile"><div className="l">القيمة بالتكلفة الجديدة</div><div className="v">{pv.summary.valueByCurrency.length ? pv.summary.valueByCurrency.map((x) => <div key={x.currency} className="num">{nf(x.value, 2)} {x.currency}</div>) : '—'}</div></div>
        <div className="cx-tile"><div className="l">تحديثات سعر البيع / افتراضيات</div><div className="v num">{pv.summary.priceUpdates} / {pv.summary.defaultsToSet}</div></div>
      </div>
      <div className="cx-hscroll">{(['ALL', 'OK', 'REJECTED', 'DUPLICATE'] as const).map((f) => <button key={f} type="button" aria-pressed={filter === f} className="cx-chip" onClick={() => setFilter(f)}>{f === 'ALL' ? `الكل (${pv.rows.length})` : `${STATUS[f].t} (${pv.rows.filter((r) => r.status === f).length})`}</button>)}</div>
      <div className="max-h-72 overflow-auto"><table className="cx-tbl" style={{ minWidth: '640px' }}><thead><tr><th>السطر</th><th>السجل</th><th>الحالة</th><th>السبب</th><th>أتواب متأثرة</th><th>القيمة</th></tr></thead><tbody>
        {shown.map((r) => <tr key={r.line}><td className="num">{r.line}</td><td className="num" dir="ltr">{r.label}</td><td style={{ color: STATUS[r.status].c, fontWeight: 700 }}>{STATUS[r.status].t}</td><td className="text-xs">{r.reason ?? (r.kind === 'PRICE_ONLY' ? 'تحديث سعر بيع فقط' : '')}</td><td className="num">{r.affectedRolls}</td><td className="num">{r.currency ? `${nf(r.newValue, 2)} ${r.currency}` : '—'}</td></tr>)}
        {!shown.length && <tr><td colSpan={6} className="cx-muted p-3 text-center">لا سجلات.</td></tr>}</tbody></table></div>
      <button type="button" className="cx-btn cx-btn-primary" disabled={busy || pv.summary.ok === 0} onClick={() => void apply()}>اعتماد الاستيراد ({pv.summary.ok} سجل صالح — المرفوض والمكرر يُتجاهلان)</button>
    </>}
  </div>;
}

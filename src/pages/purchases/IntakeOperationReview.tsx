import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Loader2, Printer, Pencil, Trash2, X } from 'lucide-react';
import {
  finalizeIntakeOperation,
  getIntakeOperationReview,
  removeIntakeOperationRoll,
  updateIntakeOperationRoll,
  type IntakeReviewOperation,
  type IntakeReviewRoll,
} from '../../lib/api/intakeOperationsApi';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { usePermissions } from '../../hooks/usePermissions';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { useToast } from '../../components/NonBlockingToast';

/**
 * مراجعة واستكمال عملية إدخال غير منتهية (استكمال N-0213): تعرض كل الأتواب المدخلة سابقاً مجمّعة،
 * وتسمح بتعديل/إزالة محمية، وإضافة أتواب بشاشة الإدخال الأصلية، وطباعة الكشف/الستيكرات، ثم إنهاء بمعاينة.
 * لا تعرض أي بيانات مالية؛ الإنهاء يُنتج مسودة للمحاسب كما قبل.
 */

const ACTION_LABEL: Record<string, string> = { STOCK: 'إدخال مخزون', RETURN: 'مرتجع', PURCHASE: 'شراء', PROCESSING: 'مصنعية' };
const RESULT_DOC: Record<string, string> = {
  STOCK: 'إرسالية مخزون (مسودة للمحاسب)', PURCHASE: 'إرسالية شراء (مسودة للمحاسب)',
  RETURN: 'مسودة فاتورة مرتجع (للمحاسب)', PROCESSING: 'مهمة مصنعية',
};
const STATUS_LABEL: Record<string, string> = { AVAILABLE: 'متاح', RESERVED: 'محجوز', SOLD: 'مباع', INACTIVE: 'غير فعّال' };
const fmt = (n: number, d = 2) => (Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: d }) : '0');
const rollKg = (r: IntakeReviewRoll) => (r.weight_kg ?? 0);
const rollM = (r: IntakeReviewRoll) => (r.entry_basis === 'WEIGHT' ? 0 : r.length_m);

type Totals = { count: number; meters: number; kg: number };
const sumOf = (rows: IntakeReviewRoll[]): Totals => ({
  count: rows.length,
  meters: rows.reduce((s, r) => s + rollM(r), 0),
  kg: rows.reduce((s, r) => s + rollKg(r), 0),
});

function groupRolls(rolls: IntakeReviewRoll[]) {
  const map = new Map<string, { key: string; title: string; rows: IntakeReviewRoll[] }>();
  for (const r of rolls) {
    const key = `${r.item_id}|${r.variant_id ?? ''}|${r.color_id ?? ''}`;
    const g = map.get(key) ?? {
      key,
      title: `${r.item_name}${r.item_code ? ` (${r.item_code})` : ''}${r.design_code ? ` — دسان ${r.design_code}` : ''} — ${r.color_code ? `${r.color_code} ` : ''}${r.color_name ?? 'بلا لون'}`,
      rows: [],
    };
    g.rows.push(r);
    map.set(key, g);
  }
  return [...map.values()];
}

const TotalsLine = ({ label, t, strong }: { label: string; t: Totals; strong?: boolean }) => (
  <span className={strong ? 'font-black text-slate-900' : 'text-slate-700'}>
    {label}: <b>{t.count}</b> توب · <b>{fmt(t.meters)}</b> م · <b>{fmt(t.kg)}</b> كغ
  </span>
);

export const IntakeOperationReview: React.FC = () => {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { user } = usePermissions();
  // وضع المصفوفة المخصّصة: الزر يظهر لمن مُنح الصلاحية فقط؛ الخادم يفرض الصلاحية دوماً.
  const canEdit = !!user && canMatrix(user, 'inventory.rolls', 'edit');
  const canDelete = !!user && canMatrix(user, 'inventory.rolls', 'delete');
  const canPrint = !!user && canMatrix(user, 'inventory.rolls', 'view');

  const [op, setOp] = useState<IntakeReviewOperation | null>(null);
  const [rolls, setRolls] = useState<IntakeReviewRoll[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [editRoll, setEditRoll] = useState<IntakeReviewRoll | null>(null);
  const [removeRoll, setRemoveRoll] = useState<IntakeReviewRoll | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // بداية جلسة المراجعة: ما أُضيف بعدها يُعرض في قسم «أُضيفت في هذه الجلسة».
  const sessionStart = useMemo(() => {
    const k = `clotex.intakeReviewStart:${id}`;
    const saved = sessionStorage.getItem(k);
    if (saved) return saved;
    const now = new Date().toISOString();
    sessionStorage.setItem(k, now);
    return now;
  }, [id]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const r = await getIntakeOperationReview(id);
      setOp(r.operation);
      setRolls(r.rolls);
      setSel((prev) => new Set([...prev].filter((x) => r.rolls.some((y) => y.id === x))));
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'تعذّر تحميل العملية');
    } finally {
      setLoading(false);
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const earlier = useMemo(() => rolls.filter((r) => r.created_at < sessionStart), [rolls, sessionStart]);
  const added = useMemo(() => rolls.filter((r) => r.created_at >= sessionStart), [rolls, sessionStart]);
  const total = useMemo(() => sumOf(rolls), [rolls]);
  const isDraft = op?.status === 'DRAFT';

  const printSheet = () => {
    if (!op) return;
    const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const body = groupRolls(rolls).map((g) => {
      const t = sumOf(g.rows);
      return `<tr class="g"><td colspan="9">${esc(g.title)} — ${t.count} توب · ${fmt(t.meters)} م · ${fmt(t.kg)} كغ</td></tr>` + g.rows.map((r, i) =>
        `<tr><td>${i + 1}</td><td>${esc(r.barcode)}</td><td>${esc(r.roll_no)}</td><td>${r.entry_basis === 'WEIGHT' ? '—' : fmt(r.length_m)}</td><td>${fmt(rollKg(r))}</td><td>${esc(r.lot_no)}</td><td>${esc(r.width_cm ?? '')}/${esc(r.gsm ?? '')}</td><td>${esc(r.notes)}</td><td>${esc(STATUS_LABEL[r.status] ?? r.status)}</td></tr>`).join('');
    }).join('');
    const html = `<html dir="rtl"><head><meta charset="utf-8"><title>كشف أتواب ${esc(op.order_no)}</title><style>
      body{font-family:Tahoma,Arial,sans-serif;font-size:12px;margin:12mm}h1{font-size:16px;margin:0 0 6px}
      table{width:100%;border-collapse:collapse}td,th{border:1px solid #888;padding:3px 5px;text-align:right}
      th{background:#eee}tr.g td{background:#f3f4f6;font-weight:bold}.tot{margin-top:8px;font-weight:bold}</style></head><body>
      <h1>كشف أتواب عملية الإدخال ${esc(op.order_no)}</h1>
      <div>${esc(ACTION_LABEL[op.action_type] ?? op.action_type)} · ${esc(op.warehouse_name)} · ${esc(op.party_name)} · ${esc((op.movement_date ?? op.created_at).slice(0, 10))} · أدخلها: ${esc(op.created_by_name)}</div>
      <table><thead><tr><th>#</th><th>الباركود</th><th>رقم التوب</th><th>الطول (م)</th><th>الوزن (كغ)</th><th>اللوط</th><th>العرض/GSM</th><th>ملاحظات</th><th>الحالة</th></tr></thead><tbody>${body}</tbody></table>
      <div class="tot">الإجمالي: ${total.count} توب · ${fmt(total.meters)} م · ${fmt(total.kg)} كغ</div>
      </body></html>`;
    const w = window.open('', '_blank');
    if (!w) { showToast({ type: 'error', message: 'تعذّر فتح نافذة الطباعة' }); return; }
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
  };

  const printStickers = async (ids: string[]) => {
    if (!ids.length) { showToast({ type: 'error', message: 'اختر أتواباً للطباعة' }); return; }
    setBusy(true);
    try {
      const pv = await previewRollLabels(ids, undefined, { reprint: true });
      if (!pv.data.length) { showToast({ type: 'error', message: 'لا لصاقات للطباعة' }); return; }
      const r = await printRollLabels(pv.data, { log: { source: 'INTAKE_REVIEW' }, template: pv.template });
      showToast(r.ok ? { type: 'success', message: `أُرسلت ${pv.data.length} لصاقة للطباعة` } : { type: 'error', message: r.error || 'تعذّرت الطباعة' });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت الطباعة' });
    } finally { setBusy(false); }
  };

  const doFinalize = async () => {
    if (!op) return;
    setBusy(true);
    try {
      // نمرّر العدد المعروض: يرفض الخادم الإنهاء إن اختلف عن الفعلي.
      const res = await finalizeIntakeOperation(op.id, undefined, rolls.length);
      const doc = res.returnInvoice?.returnNo ?? res.dispatchSlip?.slipNo ?? res.salesInvoice?.invoiceNo ?? res.externalJob?.jobNo ?? '';
      showToast({ type: 'success', message: `تم إنهاء العملية ${op.order_no}${doc ? ` — ${doc}` : ''}` });
      navigate('/purchases/intake-operations');
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر إنهاء العملية' });
      setConfirmOpen(false);
      void load();
    } finally { setBusy(false); }
  };

  if (loading && !op) return <div className="flex items-center gap-2 p-6 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> جارٍ التحميل…</div>;
  if (loadError || !op) {
    return (
      <div className="space-y-3 p-4" data-testid="intake-review-error">
        <p role="alert" className="rounded bg-rose-50 p-3 text-sm font-bold text-rose-700">{loadError || 'العملية غير موجودة'}</p>
        <p className="text-xs text-slate-600">لا يمكن إنهاء العملية بدون تحميل أتوابها.</p>
        <button type="button" className="rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-bold" onClick={() => void load()}>إعادة المحاولة</button>
      </div>
    );
  }

  const renderSection = (title: string, list: IntakeReviewRoll[], tone: string, testId: string) => (
    <section className={`rounded-xl border ${tone} bg-white`} data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
        <h2 className="text-sm font-black">{title}</h2>
        <TotalsLine label="إجمالي القسم" t={sumOf(list)} />
      </div>
      {list.length === 0 ? <p className="p-4 text-center text-xs text-slate-500">لا أتواب في هذا القسم.</p> : groupRolls(list).map((g) => (
        <div key={g.key} className="border-b border-slate-100 last:border-0">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3 py-1.5 text-xs">
            <b>{g.title}</b>
            <TotalsLine label="المجموع" t={sumOf(g.rows)} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="w-8 px-2 py-1" />
                  <th className="px-2 py-1 text-start">#</th><th className="px-2 py-1 text-start">الباركود</th><th className="px-2 py-1 text-start">رقم التوب</th>
                  <th className="px-2 py-1 text-start">الطول (م)</th><th className="px-2 py-1 text-start">الوزن (كغ)</th><th className="px-2 py-1 text-start">اللوط</th>
                  <th className="px-2 py-1 text-start">العرض / GSM</th><th className="px-2 py-1 text-start">ملاحظات / عيوب</th><th className="px-2 py-1 text-start">الحالة</th><th className="px-2 py-1" />
                </tr>
              </thead>
              <tbody>
                {g.rows.map((r, i) => (
                  <tr key={r.id} className="border-t border-slate-100" data-testid={`review-roll-${r.barcode}`}>
                    <td className="px-2 py-1"><input type="checkbox" aria-label={`تحديد ${r.barcode}`} checked={sel.has(r.id)} onChange={() => setSel((p) => { const n = new Set(p); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; })} /></td>
                    <td className="px-2 py-1">{i + 1}</td>
                    <td className="px-2 py-1 font-mono font-bold">{r.barcode}</td>
                    <td className="px-2 py-1">{r.roll_no ?? '—'}</td>
                    <td className="px-2 py-1 font-mono">{r.entry_basis === 'WEIGHT' ? '—' : fmt(r.length_m)}</td>
                    <td className="px-2 py-1 font-mono">{fmt(rollKg(r))}</td>
                    <td className="px-2 py-1">{r.lot_no ?? '—'}</td>
                    <td className="px-2 py-1">{r.width_cm ?? '—'} / {r.gsm ?? '—'}</td>
                    <td className="px-2 py-1">{r.notes ?? '—'}</td>
                    <td className="px-2 py-1">{STATUS_LABEL[r.status] ?? r.status}</td>
                    <td className="whitespace-nowrap px-2 py-1 text-end">
                      {isDraft && canEdit && (
                        <button type="button" title={r.block_reason ?? 'تعديل'} disabled={!r.editable} onClick={() => setEditRoll(r)} className="me-1 rounded p-1 text-indigo-700 hover:bg-indigo-50 disabled:opacity-30" data-testid={`edit-${r.barcode}`}><Pencil className="h-4 w-4" /></button>
                      )}
                      {isDraft && canDelete && (
                        <button type="button" title={r.block_reason ?? 'إزالة'} disabled={!r.editable} onClick={() => setRemoveRoll(r)} className="me-1 rounded p-1 text-rose-700 hover:bg-rose-50 disabled:opacity-30" data-testid={`remove-${r.barcode}`}><Trash2 className="h-4 w-4" /></button>
                      )}
                      {canPrint && (
                        <button type="button" title="طباعة ستيكر" onClick={() => void printStickers([r.id])} className="rounded p-1 text-slate-700 hover:bg-slate-100"><Printer className="h-4 w-4" /></button>
                      )}
                      {isDraft && !r.editable && r.block_reason && <div className="text-[10px] text-amber-700">{r.block_reason}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </section>
  );

  return (
    <div className="space-y-4" data-testid="intake-operation-review">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-black text-[var(--text-heading)]">مراجعة عملية الإدخال {op.order_no}</h1>
        <Link to="/purchases/intake-operations" className="rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-bold text-slate-700">رجوع للقائمة</Link>
      </div>

      <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-white p-3 text-sm md:grid-cols-4">
        <div><span className="text-xs text-slate-500">رقم العملية</span><div className="font-mono font-black">{op.order_no}</div></div>
        <div><span className="text-xs text-slate-500">تاريخ ووقت الإدخال</span><div>{new Date(op.created_at).toLocaleString('en-GB')}</div></div>
        <div><span className="text-xs text-slate-500">نوع العملية</span><div>{ACTION_LABEL[op.action_type] ?? op.action_type}</div></div>
        <div><span className="text-xs text-slate-500">{op.party_kind === 'customer' ? 'العميل' : 'المورد'}</span><div>{op.party_name ?? '—'}</div></div>
        <div><span className="text-xs text-slate-500">المستودع</span><div>{op.warehouse_name ?? '—'}</div></div>
        <div><span className="text-xs text-slate-500">أدخلها</span><div>{op.created_by_name ?? '—'}</div></div>
        <div><span className="text-xs text-slate-500">الحالة</span><div className={isDraft ? 'font-bold text-amber-700' : ''}>{isDraft ? 'غير منتهية' : op.status === 'COMPLETED' ? 'منتهية' : 'ملغاة'}</div></div>
        <div><span className="text-xs text-slate-500">ملاحظات سابقة</span><div className="truncate">{[...new Set(rolls.map((r) => r.notes).filter(Boolean))].join('، ') || '—'}</div></div>
      </div>

      {isDraft && (
        <div className="flex flex-wrap items-center gap-2">
          <Link to={`/inventory/create?intakeOperationId=${op.id}`} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-black text-white hover:bg-emerald-700" data-testid="review-add-rolls">+ إضافة أتواب جديدة</Link>
          <button type="button" onClick={printSheet} className="rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-bold text-slate-800">طباعة كشف الأتواب</button>
          {canPrint && <button type="button" disabled={busy || sel.size === 0} onClick={() => void printStickers([...sel])} className="rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-bold text-slate-800 disabled:opacity-40">طباعة ستيكرات المحدد ({sel.size})</button>}
          {canPrint && <button type="button" disabled={busy || rolls.length === 0} onClick={() => void printStickers(rolls.map((r) => r.id))} className="rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-bold text-slate-800 disabled:opacity-40">طباعة كل الستيكرات</button>}
          <button type="button" onClick={() => { showToast({ type: 'success', message: 'التعديلات محفوظة والعملية ما زالت غير منتهية' }); navigate('/purchases/intake-operations'); }} className="rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-bold text-slate-800" data-testid="review-save-later">حفظ دون إنهاء</button>
          <button type="button" disabled={busy || rolls.length === 0} onClick={() => setConfirmOpen(true)} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm font-black text-white hover:bg-indigo-700 disabled:opacity-40" data-testid="review-finalize">إنهاء العملية</button>
        </div>
      )}

      {renderSection('أتواب مُدخلة ومحفوظة سابقاً في المخزون', earlier, 'border-slate-200', 'review-earlier')}
      {renderSection('أتواب أُضيفت في هذه الجلسة', added, 'border-emerald-300', 'review-added')}

      <div className="rounded-xl border-2 border-indigo-200 bg-indigo-50 px-4 py-3 text-sm" data-testid="review-grand-total">
        <TotalsLine label="الإجمالي النهائي للعملية" t={total} strong />
      </div>

      {editRoll && (
        <RollEditModal
          roll={editRoll}
          onClose={() => setEditRoll(null)}
          onSave={async (payload) => {
            await updateIntakeOperationRoll(op.id, editRoll.id, payload);
            showToast({ type: 'success', message: `تم تعديل التوب ${editRoll.barcode}` });
            setEditRoll(null);
            await load();
          }}
        />
      )}
      {removeRoll && (
        <ReasonModal
          title={`إزالة التوب ${removeRoll.barcode}`}
          hint="يُزال توب أُدخل بالخطأ فقط: يصير غير فعّال ويُفصل عن العملية دون حذف سجله، ويُسجَّل السبب في سجل التدقيق."
          confirmLabel="إزالة"
          danger
          onClose={() => setRemoveRoll(null)}
          onConfirm={async (reason) => {
            await removeIntakeOperationRoll(op.id, removeRoll.id, reason);
            showToast({ type: 'success', message: `أُزيل التوب ${removeRoll.barcode}` });
            setRemoveRoll(null);
            await load();
          }}
        />
      )}

      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl" data-testid="review-confirm">
          <div className="max-h-[90vh] w-full max-w-2xl space-y-3 overflow-auto rounded-2xl bg-white p-5 shadow-xl">
            <div className="flex items-center justify-between"><h3 className="text-lg font-black">تأكيد إنهاء العملية {op.order_no}</h3>
              <button type="button" onClick={() => setConfirmOpen(false)} aria-label="إغلاق نافذة تأكيد الإنهاء"><X className="h-5 w-5" /></button></div>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div>النوع: <b>{ACTION_LABEL[op.action_type] ?? op.action_type}</b></div>
              <div>{op.party_kind === 'customer' ? 'العميل' : 'المورد'}: <b>{op.party_name ?? '—'}</b></div>
              <div>المستودع: <b>{op.warehouse_name ?? '—'}</b></div>
              <div>المستند الناتج: <b>{RESULT_DOC[op.action_type] ?? '—'}</b></div>
            </div>
            <table className="w-full text-xs">
              <thead><tr className="text-slate-500"><th className="text-start">الخامة / اللون</th><th className="text-start">الأتواب</th><th className="text-start">الأمتار</th><th className="text-start">الكيلوغرام</th></tr></thead>
              <tbody>{groupRolls(rolls).map((g) => { const t = sumOf(g.rows); return (
                <tr key={g.key} className="border-t"><td className="py-1">{g.title}</td><td>{t.count}</td><td>{fmt(t.meters)}</td><td>{fmt(t.kg)}</td></tr>); })}</tbody>
            </table>
            <div className="rounded bg-indigo-50 p-2 text-sm"><TotalsLine label="الإجمالي" t={total} strong /></div>
            <p className="text-[11px] text-slate-500">لن تُنشأ أتواب جديدة ولن تتغير الباركودات ولا حركات المخزون؛ يُنشأ المستند أعلاه فقط ويبقى للمحاسب اعتماده.</p>
            <div className="flex gap-2">
              <button type="button" disabled={busy} onClick={() => void doFinalize()} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-black text-white disabled:opacity-50" data-testid="review-confirm-finalize">{busy ? 'جارٍ الإنهاء…' : 'تأكيد الإنهاء'}</button>
              <button type="button" onClick={() => setConfirmOpen(false)} className="rounded-lg bg-slate-100 px-4 py-2 text-sm font-bold">رجوع</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const ReasonModal = ({ title, hint, confirmLabel, danger, onClose, onConfirm }: {
  title: string; hint?: string; confirmLabel: string; danger?: boolean; onClose: () => void; onConfirm: (reason: string) => Promise<void>;
}) => {
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); setErr('');
    try { await onConfirm(reason.trim()); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="w-full max-w-md space-y-3 rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between"><h3 className="text-lg font-black">{title}</h3><button type="button" onClick={onClose} aria-label="إغلاق نافذة إدخال السبب"><X className="h-5 w-5" /></button></div>
        {hint && <p className="text-xs text-slate-600">{hint}</p>}
        {err && <div role="alert" className="rounded bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
        <label className="block text-xs font-bold">السبب (إلزامي)
          <textarea className="mt-1 w-full rounded border p-2 text-sm" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="reason-input" />
        </label>
        <div className="flex gap-2">
          <button type="button" disabled={busy || reason.trim().length < 3} onClick={() => void go()} className={`rounded-lg px-4 py-2 text-sm font-black text-white disabled:opacity-40 ${danger ? 'bg-rose-600' : 'bg-indigo-600'}`} data-testid="reason-confirm">{busy ? 'جارٍ التنفيذ…' : confirmLabel}</button>
          <button type="button" onClick={onClose} className="rounded-lg bg-slate-100 px-4 py-2 text-sm font-bold">إلغاء</button>
        </div>
      </div>
    </div>
  );
};

const RollEditModal = ({ roll, onClose, onSave }: {
  roll: IntakeReviewRoll; onClose: () => void; onSave: (p: { reason: string; lengthM?: number; weightKg?: number; widthCm?: number | null; gsm?: number | null; lotNo?: string | null; notes?: string | null }) => Promise<void>;
}) => {
  const byWeight = roll.entry_basis === 'WEIGHT';
  const [qty, setQty] = useState(String(byWeight ? (roll.weight_kg ?? roll.length_m) : roll.length_m));
  const [width, setWidth] = useState(roll.width_cm == null ? '' : String(roll.width_cm));
  const [gsm, setGsm] = useState(roll.gsm == null ? '' : String(roll.gsm));
  const [lot, setLot] = useState(roll.lot_no ?? '');
  const [notes, setNotes] = useState(roll.notes ?? '');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); setErr('');
    try {
      const q = Number(qty);
      const payload: Parameters<typeof onSave>[0] = { reason: reason.trim() };
      const origQty = byWeight ? (roll.weight_kg ?? roll.length_m) : roll.length_m;
      if (q !== origQty) { if (byWeight) payload.weightKg = q; else payload.lengthM = q; }
      const w = width.trim() === '' ? null : Number(width); if (w !== roll.width_cm) payload.widthCm = w;
      const g = gsm.trim() === '' ? null : Number(gsm); if (g !== roll.gsm) payload.gsm = g;
      if ((lot.trim() || null) !== roll.lot_no) payload.lotNo = lot.trim() || null;
      if ((notes.trim() || null) !== roll.notes) payload.notes = notes.trim() || null;
      await onSave(payload);
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setBusy(false); }
  };
  const field = 'mt-1 w-full rounded border p-1.5 text-sm';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-auto rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between"><h3 className="text-lg font-black">تعديل التوب {roll.barcode}</h3><button type="button" onClick={onClose} aria-label="إغلاق نافذة تعديل التوب"><X className="h-5 w-5" /></button></div>
        <p className="text-xs text-slate-600">{roll.item_name} — الباركود ثابت لا يتغير. التعديل يُسجَّل بحركة وسجل تدقيق.</p>
        {err && <div role="alert" className="rounded bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-bold">{byWeight ? 'الوزن (كغ)' : 'الطول (م)'}<input className={field} type="number" step="0.01" value={qty} onChange={(e) => setQty(e.target.value)} data-testid="edit-qty" /></label>
          <label className="text-xs font-bold">اللوط<input className={field} value={lot} onChange={(e) => setLot(e.target.value)} /></label>
          <label className="text-xs font-bold">العرض (سم)<input className={field} type="number" step="0.01" value={width} onChange={(e) => setWidth(e.target.value)} /></label>
          <label className="text-xs font-bold">GSM<input className={field} type="number" step="0.01" value={gsm} onChange={(e) => setGsm(e.target.value)} /></label>
        </div>
        <label className="block text-xs font-bold">ملاحظات / عيوب<textarea className={field} rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        <label className="block text-xs font-bold">سبب التعديل (إلزامي)<textarea className={field} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="edit-reason" /></label>
        <div className="flex gap-2">
          <button type="button" disabled={busy || reason.trim().length < 3} onClick={() => void go()} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-black text-white disabled:opacity-40" data-testid="edit-save">{busy ? 'جارٍ الحفظ…' : 'حفظ التعديل'}</button>
          <button type="button" onClick={onClose} className="rounded-lg bg-slate-100 px-4 py-2 text-sm font-bold">إلغاء</button>
        </div>
      </div>
    </div>
  );
};

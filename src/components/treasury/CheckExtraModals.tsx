import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api/client';
import type { CheckDto } from '../../lib/api/checksApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { createVoucher, confirmVoucher } from '../../lib/api/vouchersApi';
import { SmartPartySearch } from '../SmartPartySearch';

const Shell = ({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3" dir="rtl" data-testid={testId}>
    <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-4 space-y-3 max-h-[90vh] overflow-y-auto">
      <h3 className="font-bold text-slate-800">{title}</h3>
      {children}
    </div>
  </div>
);
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const today = () => new Date().toISOString().slice(0, 10);

/** تظهير شيك لمورد: يُنشئ سند دفع بالشيك ويؤكده (يصبح الشيك «مظهّر» ويُخصم من ذمة المورد). */
export function EndorseModal(props: { check: CheckDto; suppliers: ApiSupplier[]; checksBoxId: string | null; onClose: () => void; onDone: () => void; onError: (m: string) => void }) {
  const { check } = props;
  const [supplierId, setSupplierId] = useState('');
  const [delivery, setDelivery] = useState(today());
  const [receiver, setReceiver] = useState('');
  const [notes, setNotes] = useState('');
  const [before, setBefore] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const amount = Number(check.amount);
  // بحث الموردين من الخادم (القائمة المحمّلة قد تُقتطع في الشركات الكبيرة).
  const [fetched, setFetched] = useState<ApiSupplier[]>([]);
  const supplier = [...fetched, ...props.suppliers].find((s) => s.id === supplierId);
  const fetchSuppliers = async (q: string) => { const res = await listSuppliers({ search: q || undefined, pageSize: 30 }); setFetched((prev) => { const m = new Map(prev.map((x) => [x.id, x])); res.data.forEach((x) => m.set(x.id, x)); return [...m.values()]; }); return res.data as unknown as Array<{ id: string; name: string; code?: string | null; phone?: string | null }>; };

  useEffect(() => {
    setBefore(null);
    if (!supplierId) return;
    void apiFetch<{ ok: boolean; data: { byCurrency?: Array<{ currency: string; totals?: { closingBalance?: number } }> } }>(`/api/suppliers/${supplierId}/statement-by-currency`)
      .then((r) => { const by = r.data.byCurrency?.find((x) => x.currency === check.currency_code); setBefore(by?.totals?.closingBalance != null ? Number(by.totals.closingBalance) : 0); })
      .catch(() => setBefore(null));
  }, [supplierId, check.currency_code]);

  const submit = async () => {
    if (!supplier) return props.onError('اختر المورد');
    if (!props.checksBoxId) return props.onError('لا توجد خزينة شيكات مُعرَّفة');
    setBusy(true);
    try {
      const v = await createVoucher({
        voucherType: 'PAYMENT', voucherDate: delivery, partyType: 'SUPPLIER', partyId: supplier.id, partyName: supplier.name, amount, currencyCode: check.currency_code, paymentMethod: 'OTHER',
        description: `تظهير شيك ${check.check_no}${receiver ? ' — المستلم: ' + receiver : ''}`, notes: notes || null,
        lines: [{ cashboxId: props.checksBoxId, paymentMethod: 'CHECK', amount, checkId: check.id }],
      } as never);
      await confirmVoucher(v.data.id);
      props.onDone();
    } catch (e) { props.onError(e instanceof Error ? e.message : 'تعذّر التظهير'); } finally { setBusy(false); }
  };

  return (
    <Shell title={`تظهير الشيك ${check.check_no} لمورد`} testId="endorse-modal">
      <p className="text-xs text-slate-500">{fmt(amount)} {check.currency_code}{check.party_name ? ` — من ${check.party_name}` : ''} — استحقاق {String(check.due_date).slice(0, 10)}</p>
      <div className="space-y-1">
        <div className="text-sm">المورد</div>
        <SmartPartySearch options={props.suppliers as Array<{ id: string; name: string; code?: string | null; phone?: string | null }>} selectedId={supplierId} onSelect={(id: string) => setSupplierId(id)} placeholder="ابحث عن المورد" fetchOptions={(q) => fetchSuppliers(q)} />
      </div>
      {supplier && (
        <div className="rounded-lg bg-slate-50 p-2 text-sm" data-testid="endorse-balance">
          رصيد المورد ({check.currency_code}) — قبل: <b>{before == null ? '—' : fmt(before)}</b> ← بعد: <b>{before == null ? '—' : fmt(before - amount)}</b>
          <div className="text-[11px] text-slate-500">الإشارة: موجب = للمورد علينا، والتظهير يخفضه.</div>
        </div>
      )}
      <label className="block text-sm">تاريخ التسليم<input type="date" value={delivery} onChange={(e) => setDelivery(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" /></label>
      <label className="block text-sm">اسم مستلم الشيك<input value={receiver} onChange={(e) => setReceiver(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" /></label>
      <label className="block text-sm">ملاحظات<input value={notes} onChange={(e) => setNotes(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" /></label>
      <p className="text-[11px] text-slate-500">صورة ظهر الشيك تُرفق من «التفاصيل والسجل ← صور الشيك» بعد التظهير.</p>
      <div className="flex gap-2 justify-end">
        <button type="button" onClick={props.onClose} className="px-3 py-1.5 text-sm rounded border">إلغاء</button>
        <button type="button" disabled={busy || !supplier} onClick={() => void submit()} className="px-3 py-1.5 text-sm rounded text-white bg-violet-600 disabled:opacity-50" data-testid="endorse-submit">تأكيد التظهير</button>
      </div>
    </Shell>
  );
}

const KINDS = [
  { v: 'CHEQUE', l: 'استبدال بشيك جديد' }, { v: 'CASH', l: 'سداد نقدي' }, { v: 'BANK_TRANSFER', l: 'تحويل بنكي' }, { v: 'LEFT_ON_CUSTOMER', l: 'يبقى على ذمة العميل' },
] as const;

/** معالجة شيك مرتجع: استبدال/سداد/إبقاء على الذمة. التوثيق فقط — السداد الفعلي يُسجَّل بسند قبض. */
export function ReplaceModal(props: { check: CheckDto; onClose: () => void; onDone: () => void; onError: (m: string) => void }) {
  const [kind, setKind] = useState<(typeof KINDS)[number]['v']>('LEFT_ON_CUSTOMER');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await apiFetch(`/api/checks/${props.check.id}/replace`, { method: 'POST', body: JSON.stringify({ kind, note: note || null }) });
      props.onDone();
    } catch (e) { props.onError(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setBusy(false); }
  };
  return (
    <Shell title={`معالجة الشيك المرتجع ${props.check.check_no}`} testId="replace-modal">
      <label className="block text-sm">طريقة المعالجة
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} className="mt-1 w-full border rounded px-2 py-1.5" data-testid="replace-kind">
          {KINDS.map((k) => <option key={k.v} value={k.v}>{k.l}</option>)}
        </select>
      </label>
      <label className="block text-sm">ملاحظة / مرجع السداد (رقم الشيك الجديد أو السند)
        <input value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" data-testid="replace-note" />
      </label>
      <p className="text-[11px] text-slate-500">هذا توثيق للمعالجة فقط؛ تسجيل الشيك الجديد أو النقد يتم بسند قبض مستقل.</p>
      <div className="flex gap-2 justify-end">
        <button type="button" onClick={props.onClose} className="px-3 py-1.5 text-sm rounded border">إلغاء</button>
        <button type="button" disabled={busy} onClick={() => void submit()} className="px-3 py-1.5 text-sm rounded text-white bg-slate-700" data-testid="replace-submit">حفظ</button>
      </div>
    </Shell>
  );
}

type Settings = { collectionFeeAccountId: string | null; returnFeeAccountId: string | null; expenseAccounts: Array<{ id: string; code: string; name: string }> };

/** إعداد حسابات عمولة التحصيل ورسوم الارتجاع (حسابات مصروف تابعة للمصاريف البنكية). */
export function CheckAccountingSettingsModal(props: { onClose: () => void; onDone: () => void; onError: (m: string) => void }) {
  const [s, setS] = useState<Settings | null>(null);
  const [col, setCol] = useState('');
  const [ret, setRet] = useState('');
  useEffect(() => {
    void apiFetch<{ ok: boolean; data: Settings }>('/api/checks/accounting-settings').then((r) => { setS(r.data); setCol(r.data.collectionFeeAccountId ?? ''); setRet(r.data.returnFeeAccountId ?? ''); }).catch((e) => props.onError(e instanceof Error ? e.message : 'تعذّر التحميل'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async () => {
    try {
      await apiFetch('/api/checks/accounting-settings', { method: 'PUT', body: JSON.stringify({ collectionFeeAccountId: col || null, returnFeeAccountId: ret || null }) });
      props.onDone();
    } catch (e) { props.onError(e instanceof Error ? e.message : 'تعذّر الحفظ'); }
  };
  const opts = (s?.expenseAccounts ?? []).map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>);
  return (
    <Shell title="إعدادات حسابات الشيكات" testId="check-settings-modal">
      {!s ? <p className="text-sm text-slate-500">جارٍ التحميل…</p> : (
        <>
          <label className="block text-sm">حساب عمولات تحصيل الشيكات
            <select value={col} onChange={(e) => setCol(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" data-testid="settings-collection">{opts}</select>
          </label>
          <label className="block text-sm">حساب رسوم ارتجاع الشيكات (عند تحمّل الشركة)
            <select value={ret} onChange={(e) => setRet(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" data-testid="settings-return">{opts}</select>
          </label>
          <p className="text-[11px] text-slate-500">الافتراضي: 6231 و6232 تحت «مصاريف بنكية» 6230. لا تؤثر على قيود سابقة.</p>
        </>
      )}
      <div className="flex gap-2 justify-end">
        <button type="button" onClick={props.onClose} className="px-3 py-1.5 text-sm rounded border">إغلاق</button>
        <button type="button" disabled={!s} onClick={() => void save()} className="px-3 py-1.5 text-sm rounded text-white bg-slate-700" data-testid="settings-save">حفظ</button>
      </div>
    </Shell>
  );
}

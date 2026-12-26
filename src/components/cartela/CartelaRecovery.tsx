import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api/client';
import { type CartelaColorLookupResult } from '../../lib/api/cartelaColorApi';

export function CartelaRecovery() {
  const [enabled, setEnabled] = useState(false);
  const [approve, setApprove] = useState(false);
  const [token, setToken] = useState('');
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const [target, setTarget] = useState<CartelaColorLookupResult>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    apiFetch<{ recover: boolean }>('/api/cartela/lifecycle')
      .then((r) => setEnabled(r.recover))
      .catch(() => setEnabled(false));
  }, []);
  if (!enabled) return null;
  const isColor = token.includes('-');
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setMessage('');
    setBusy(true);
    try {
      if (approve && !target) {
        const { data } = await apiFetch<{ data: CartelaColorLookupResult }>(
          '/api/cartela/lookup?barcode=' + encodeURIComponent(code.trim()),
        );
        if (data.lifecycle !== 'active' || data.original_serial || Boolean(data.color) !== isColor)
          throw new Error('اختر الرقم الفعلي المعتمد من النوع نفسه');
        setTarget(data);
        return;
      }
      if (
        !window.confirm(
          approve ? 'اعتماد الربط الدائم بعد التحقق من المطابقة؟' : 'حجز الهوية بشكل دائم وفق النسخة الاحتياطية؟',
        )
      )
        return;
      const body = approve
        ? { operation: 'approve', token, reason, targetId: target?.id, colorId: target?.color?.id }
        : { operation: 'reserve', token, evidence: reason };
      await apiFetch('/api/cartela/recovered-identities', { method: 'POST', body: JSON.stringify(body) });
      setMessage(approve ? 'تم اعتماد المرجع البديل' : 'تم الحجز دون إنشاء كارتيلة');
      setToken('');
      setReason('');
      setCode('');
      setTarget(undefined);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'تعذّر الاسترداد');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rounded-xl border bg-white p-3 text-sm" dir="rtl">
      <summary className="cursor-pointer font-bold text-indigo-800">استرداد هوية تاريخية</summary>
      <p className="my-2">
        احجز كل رقم مسترد من النسخة الاحتياطية على حدة. اعتمد ربط السيريال أولاً ثم باركود اللون بعد التحقق. يبقى
        الرقم المعاد استخدامه بحاجة إلى اختيار صريح.
      </p>
      <form onSubmit={submit}>
        <fieldset
          disabled={busy}
          className="grid gap-2 sm:grid-cols-2 [&>*]:min-w-0 [&>*]:rounded-lg [&>*]:border [&>*]:p-2"
        >
          <select
            aria-label="عملية الاسترداد"
            value={approve ? 'approve' : 'reserve'}
            onChange={(e) => {
              setApprove(e.target.value === 'approve');
              setTarget(undefined);
              setMessage('');
              setReason('');
            }}
          >
            <option value="reserve">حجز رقم مسترد</option>
            <option value="approve">اعتماد مرجع بديل</option>
          </select>
          <input
            required
            dir="ltr"
            placeholder="السيريال أو الباركود التاريخي"
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setTarget(undefined);
            }}
          />
          {approve && (
            <input
              required
              dir="ltr"
              placeholder={isColor ? 'باركود اللون المعتمد' : 'سيريال الكارتيلة المعتمدة'}
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setTarget(undefined);
              }}
            />
          )}
          {target && (
            <p className="bg-[#F4F1FA] text-[#242333] font-medium">
              {[target.art_code, target.design_no, target.serial_no ? `#${target.serial_no}` : ''].filter(Boolean).join(' · ')}{' '}
              {target.color && ' · ' + target.color.name_ar + ' · ' + target.color.barcode_code}
            </p>
          )}
          <input
            required
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={approve ? 'سبب الاعتماد ومرجع المطابقة' : 'مرجع النسخة الاحتياطية وسجل الإثبات'}
          />
          <button className="bg-indigo-700 font-bold text-white">
            {approve ? (target ? 'تأكيد الربط الدائم' : 'معاينة المطابقة') : 'تأكيد الحجز'}
          </button>
        </fieldset>
        <p role="status">{message}</p>
      </form>
    </details>
  );
}

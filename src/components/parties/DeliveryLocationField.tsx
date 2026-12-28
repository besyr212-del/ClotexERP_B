import React, { useEffect, useRef, useState } from 'react';
import { MapPin } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { listPartyLocations, type PartyLocation } from '../../lib/api/partyMetaApi';

/**
 * اختيار موقع تسليم العميل على مستند بيع (حجز / فاتورة / إرسالية قص).
 * - اختياري دائماً («بدون موقع» متاح) ولا يمنع الحفظ.
 * - autoPrimary: يقترح الموقع الرئيسي للعميل افتراضياً في المستند الجديد فقط، ويمكن تغييره أو مسحه.
 * - الموقع المحفوظ على المستند (اللقطة التاريخية) يبقى ظاهراً حتى لو عُدّل موقع العميل أو أُلغي لاحقاً.
 * لا يعرض أي بيانات مالية.
 */
export const DeliveryLocationField: React.FC<{
  customerId: string;
  value: string | null;
  snapshot?: { name: string | null; url: string | null } | null;
  onChange: (id: string | null, loc?: PartyLocation | null) => void;
  autoPrimary?: boolean;
  disabled?: boolean;
  testId?: string;
  className?: string;
}> = ({ customerId, value, snapshot, onChange, autoPrimary, disabled, testId = 'delivery-location', className = '' }) => {
  const { t } = useTranslation();
  const [locs, setLocs] = useState<PartyLocation[]>([]);
  const touched = useRef(false);
  const lastCustomer = useRef(customerId);
  useEffect(() => {
    if (lastCustomer.current !== customerId) { lastCustomer.current = customerId; touched.current = false; }
    if (!customerId) { setLocs([]); return; }
    let live = true;
    void listPartyLocations('customers', customerId).then((rows) => {
      if (!live) return;
      setLocs(rows);
      if (autoPrimary && !touched.current && !value) {
        const p = rows.find((r) => r.is_primary);
        if (p) onChange(p.id, p);
      }
    }).catch(() => { if (live) setLocs([]); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId]);
  const known = locs.some((l) => l.id === value);
  return (
    <label className={`text-xs block ${className}`}>
      <span className="inline-flex items-center gap-1"><MapPin className="h-3.5 w-3.5" />{t('deliveryLocation.label')}</span>
      <select
        data-testid={testId}
        className="w-full rounded-lg border border-slate-300 bg-white px-2 py-2 text-sm"
        value={value ?? ''}
        disabled={disabled || !customerId}
        onChange={(e) => { touched.current = true; const v = e.target.value || null; onChange(v, locs.find((l) => l.id === v) ?? null); }}
      >
        <option value="">{t('deliveryLocation.none')}</option>
        {value && !known && <option value={value}>{t('deliveryLocation.saved', { name: snapshot?.name || t('deliveryLocation.onDocument') })}</option>}
        {locs.map((l) => <option key={l.id} value={l.id}>{l.is_primary ? '★ ' : ''}{l.name}</option>)}
      </select>
    </label>
  );
};

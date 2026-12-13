import React, { useEffect, useState } from 'react';
import { tx } from '../../lib/orders/orderI18n';
import { fetchLineFinishing, type FinishingSummary } from '../../lib/api/orderTrackingApi';

const f = (n: number | null) => (n === null ? '—' : (Math.round(n * 100) / 100).toLocaleString('en-US'));
/** مسار «يحتاج تجهيز»: الخام المرسل مقابل الجاهز المستلم والفرق الفعلي، دون جمع الخام والجاهز الناتج عنه ككميتين مؤمنتين. */
export const FinishingSummaryPanel: React.FC<{ lineId: string }> = ({ lineId }) => {
  const [s, setS] = useState<FinishingSummary | null>(null);
  useEffect(() => { void fetchLineFinishing(lineId).then(setS).catch(() => setS(null)); }, [lineId]);
  if (!s || (s.sentM === 0 && s.plannedRawM === 0)) return null;
  const cell = (label: string, v: string, warn = false) => <div className={`rounded bg-white p-1.5 ${warn ? 'ring-1 ring-rose-300' : ''}`}><div className="text-[11px] text-slate-500">{tx(label)}</div><b>{v}</b></div>;
  return (
    <div className="space-y-2 rounded-xl border border-teal-200 bg-teal-50/40 p-3 text-sm" data-testid="finishing-summary">
      <div className="font-bold text-slate-800">{tx('مسار التجهيز (من الخام)')}</div>
      <div className="grid grid-cols-3 gap-2 text-xs">
        {cell('خام مخطط', f(s.plannedRawM))}{cell('خام مرسل للمصنعية', f(s.sentM))}{cell('لم يُرسل بعد', f(s.notYetSentM))}
        {cell('جاهز مستلم', f(s.receivedM))}{cell('قيد التجهيز', f(s.inTransitM))}{cell('الفرق الفعلي', `${f(s.lossM)}${s.lossPct != null ? ` (${f(s.lossPct)}%)` : ''}`, s.lossM > 0.0005)}
        {cell('المؤمَّن (محجوز + مسلَّم)', f(s.securedM))}{cell('متبقٍّ للتأمين', f(s.needsToSecureM))}{cell('نقص متوقع بعد وصول ما قيد التجهيز', f(s.shortfallAfterFinishingM), (s.shortfallAfterFinishingM ?? 0) > 0)}
      </div>
      <div className="text-[11px] text-slate-500">{tx('الفرق محسوب من الاستلامات الفعلية فقط، والكمية المطلوبة الأصلية لا تتغير. الخام والجاهز الناتج عنه لا يُحتسبان كميتين مؤمنتين.')}</div>
    </div>
  );
};

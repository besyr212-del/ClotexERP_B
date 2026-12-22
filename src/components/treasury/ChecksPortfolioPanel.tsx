import { useEffect, useState } from 'react';
import { getChecksPortfolioSummary, getCheckTimeline, type ChecksPortfolioSummary, type CheckTimelineEvent, type CheckStatus } from '../../lib/api/checksApi';

const LABEL: Record<CheckStatus, string> = {
  RECEIVED: 'بحوزتنا', CANCELLED: 'ملغى', DEPOSITED: 'مودع بالبنك (قيد التحصيل)', PAID_OUT: 'مظهّر ومسلّم لطرف', CLEARED: 'محصّل', RETURNED: 'مرتجع',
};
const ORDER: CheckStatus[] = ['RECEIVED', 'DEPOSITED', 'PAID_OUT', 'CLEARED', 'RETURNED', 'CANCELLED'];
const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** إجماليات محفظة الشيكات لكل حالة وعملة (بلا تحويل بين العملات) + إجمالي غير المحصّل. */
export function ChecksPortfolioCards({ refreshKey }: { refreshKey?: unknown }) {
  const [s, setS] = useState<ChecksPortfolioSummary | null>(null);
  useEffect(() => { void getChecksPortfolioSummary().then(setS).catch(() => setS(null)); }, [refreshKey]);
  if (!s || (!s.byStatus.length)) return null;
  const currencies = [...new Set(s.byStatus.map((x) => x.currency))];
  return (
    <div className="space-y-2" data-testid="checks-portfolio-summary">
      {currencies.map((ccy) => {
        const unc = s.uncollected.find((u) => u.currency === ccy);
        return (
          <div key={ccy} className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2">
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-2.5">
              <div className="text-[11px] text-amber-800">غير محصّل ({ccy})</div>
              <div className="font-mono text-sm font-bold text-amber-900">{money(unc?.total ?? 0)}</div>
              <div className="text-[10px] text-amber-700">{unc?.count ?? 0} شيك</div>
            </div>
            {ORDER.map((st) => {
              const r = s.byStatus.find((x) => x.status === st && x.currency === ccy);
              return (
                <div key={st} className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <div className="text-[11px] text-slate-500">{LABEL[st]}</div>
                  <div className="font-mono text-sm font-bold text-slate-800">{money(r?.total ?? 0)}</div>
                  <div className="text-[10px] text-slate-400">{r?.count ?? 0} شيك</div>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

const KIND_LABEL: Record<CheckTimelineEvent['kind'], string> = { STATUS: 'حالة', RECEIPT: 'استلام', ENDORSE: 'تظهير', GL: 'قيد', FEE: 'رسم', REPLACEMENT: 'معالجة' };

/** الخط الزمني الكامل للشيك: استلام/تظهير/تغيّر الحالات/القيود، مع المستخدم والوقت. */
export function CheckTimeline({ checkId }: { checkId: string }) {
  const [ev, setEv] = useState<CheckTimelineEvent[] | null>(null);
  useEffect(() => { setEv(null); void getCheckTimeline(checkId).then(setEv).catch(() => setEv([])); }, [checkId]);
  if (ev === null) return <div className="text-xs text-slate-400">جارٍ تحميل السجل…</div>;
  if (!ev.length) return <div className="text-xs text-slate-400">لا سجل.</div>;
  return (
    <div className="max-h-48 overflow-auto rounded-lg border border-slate-200 p-2 text-[12px] space-y-1" data-testid="check-timeline">
      <div className="font-bold text-slate-700 mb-1">سجل الشيك</div>
      {ev.map((e, i) => (
        <div key={i} className="flex gap-2">
          <span className="font-mono text-slate-400 shrink-0" dir="ltr">{e.at.slice(0, 16).replace('T', ' ')}</span>
          <span className="shrink-0 rounded bg-slate-100 px-1 text-slate-600">{KIND_LABEL[e.kind]}</span>
          <span className="text-slate-800">{e.label.replace(/\b(RECEIVED|DEPOSITED|PAID_OUT|CLEARED|RETURNED)\b/g, (m) => LABEL[m as CheckStatus])}{e.ref ? ` (${e.ref})` : ''}{e.user ? ` — ${e.user}` : ''}</span>
        </div>
      ))}
    </div>
  );
}

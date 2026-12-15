import React from 'react';

/** حالات التسعير الموحّدة على مستوى النظام (فواتير البيع والشراء وغيرها). */
export type PricingState = 'WAITING' | 'PARTIAL' | 'FULL' | 'APPROVED';
export const PRICING_STATE_LABEL: Record<PricingState, string> = {
  WAITING: 'بانتظار التسعير', PARTIAL: 'مسعّر جزئياً', FULL: 'مسعّر بالكامل', APPROVED: 'معتمد / مفوتر',
};
const CLS: Record<PricingState, string> = {
  WAITING: 'bg-orange-100 text-orange-800', PARTIAL: 'bg-amber-100 text-amber-800', FULL: 'bg-emerald-100 text-emerald-800', APPROVED: 'bg-slate-100 text-slate-700',
};

export const PricingStateBadge: React.FC<{ state?: PricingState | null }> = ({ state }) =>
  state && state !== 'APPROVED' ? <span className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-bold ${CLS[state]}`} data-testid="pricing-state">{PRICING_STATE_LABEL[state]}</span> : null;

export const PricingStateFilter: React.FC<{ value: '' | PricingState; onChange: (v: '' | PricingState) => void }> = ({ value, onChange }) => (
  <label className="flex items-center gap-1 text-sm font-bold text-slate-700 whitespace-nowrap">حالة التسعير
    <select value={value} onChange={(e) => onChange(e.target.value as '' | PricingState)} aria-label="حالة التسعير" className="text-sm font-medium text-slate-800 bg-transparent border-none outline-none cursor-pointer">
      <option value="">الكل</option>
      {(Object.keys(PRICING_STATE_LABEL) as PricingState[]).map((k) => <option key={k} value={k}>{PRICING_STATE_LABEL[k]}</option>)}
    </select>
  </label>
);

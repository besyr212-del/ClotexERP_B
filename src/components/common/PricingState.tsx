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

/** حالات سير فاتورة البيع (مشتقة من الإرسال الفعلي للمحاسبة، لا من السعر). */
export type SalesWorkflowState = 'DRAFT' | 'RESERVED' | 'SENT' | 'PROCESSING' | 'PRICED' | 'DELIVERED' | 'APPROVED';
export const WORKFLOW_LABEL: Record<SalesWorkflowState, string> = {
  DRAFT: 'مسودة عادية', RESERVED: 'محجوز (لم يُرسل)', SENT: 'بانتظار التسعير', PROCESSING: 'قيد المعالجة', PRICED: 'مسعّر بانتظار الاعتماد', DELIVERED: 'سُلّمت — بانتظار الاعتماد', APPROVED: 'معتمدة',
};
const WF_CLS: Record<SalesWorkflowState, string> = {
  DRAFT: 'bg-slate-100 text-slate-600', RESERVED: 'bg-sky-100 text-sky-800', SENT: 'bg-orange-100 text-orange-800', PROCESSING: 'bg-amber-100 text-amber-800', PRICED: 'bg-emerald-100 text-emerald-800', DELIVERED: 'bg-rose-100 text-rose-800', APPROVED: 'bg-slate-100 text-slate-700',
};
export const WORKFLOW_ROW_CLS: Partial<Record<SalesWorkflowState, string>> = {
  SENT: 'bg-orange-50 hover:bg-orange-100/70 border-s-4 border-orange-400',
  PROCESSING: 'bg-amber-50 hover:bg-amber-100/70 border-s-4 border-amber-400',
  DELIVERED: 'bg-rose-50 hover:bg-rose-100/70 border-s-4 border-rose-400',
};
export const WorkflowStateBadge: React.FC<{ state?: SalesWorkflowState | null }> = ({ state }) =>
  state && state !== 'APPROVED' ? <span className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-bold ${WF_CLS[state]}`} data-testid="workflow-state">{WORKFLOW_LABEL[state]}</span> : null;

export const WorkflowStateFilter: React.FC<{ value: '' | SalesWorkflowState | 'NEEDS_PRICING'; onChange: (v: '' | SalesWorkflowState | 'NEEDS_PRICING') => void }> = ({ value, onChange }) => (
  <label className="flex items-center gap-1 text-sm font-bold text-slate-700 whitespace-nowrap">حالة الفاتورة
    <select value={value} onChange={(e) => onChange(e.target.value as '' | SalesWorkflowState | 'NEEDS_PRICING')} aria-label="حالة الفاتورة" className="text-sm font-medium text-slate-800 bg-transparent border-none outline-none cursor-pointer">
      <option value="">الكل</option>
      <option value="NEEDS_PRICING">مطلوب تسعيرها (بانتظار + قيد المعالجة)</option>
      {(Object.keys(WORKFLOW_LABEL) as SalesWorkflowState[]).map((k) => <option key={k} value={k}>{WORKFLOW_LABEL[k]}</option>)}
    </select>
  </label>
);

/** عدّادان مستقلان بأولوية العرض: مطلوب تسعيرها · سُلّمت ولم تُعتمد. */
export const WorkflowCounters: React.FC<{ sent: number; delivered: number; active: '' | SalesWorkflowState | 'NEEDS_PRICING'; onPick: (v: '' | SalesWorkflowState | 'NEEDS_PRICING') => void }> = ({ sent, delivered, active, onPick }) => (
  <div className="flex flex-wrap gap-2" data-testid="workflow-counters">
    <button type="button" onClick={() => onPick(active === 'NEEDS_PRICING' ? '' : 'NEEDS_PRICING')} className={`rounded-lg border px-3 py-1.5 text-sm font-bold ${active === 'NEEDS_PRICING' ? 'bg-orange-500 text-white border-orange-500' : 'bg-orange-50 text-orange-800 border-orange-200'}`}>
      مطلوب تسعيرها (بانتظار التسعير): <span data-testid="count-sent">{sent}</span>
    </button>
    <button type="button" onClick={() => onPick(active === 'DELIVERED' ? '' : 'DELIVERED')} className={`rounded-lg border px-3 py-1.5 text-sm font-bold ${active === 'DELIVERED' ? 'bg-rose-500 text-white border-rose-500' : 'bg-rose-50 text-rose-800 border-rose-200'}`}>
      سُلّمت ولم تُعتمد: <span data-testid="count-delivered">{delivered}</span>
    </button>
  </div>
);

import React from 'react';
import { useTranslation } from 'react-i18next';

const useIsTr = () => {
  const { i18n } = useTranslation();
  return (i18n.language || '').startsWith('tr');
};

/** حالات التسعير الموحّدة على مستوى النظام (فواتير البيع والشراء وغيرها). */
export type PricingState = 'WAITING' | 'PARTIAL' | 'FULL' | 'APPROVED';
export const PRICING_STATE_LABEL: Record<PricingState, string> = {
  WAITING: 'بانتظار التسعير', PARTIAL: 'مسعّر جزئياً', FULL: 'مسعّر بالكامل', APPROVED: 'معتمد / مفوتر',
};
const PRICING_STATE_LABEL_TR: Record<PricingState, string> = {
  WAITING: 'Fiyat bekliyor', PARTIAL: 'Kısmen fiyatlı', FULL: 'Tam fiyatlı', APPROVED: 'Onaylı / Faturalı',
};
const CLS: Record<PricingState, string> = {
  WAITING: 'bg-orange-100 text-orange-800', PARTIAL: 'bg-amber-100 text-amber-800', FULL: 'bg-emerald-100 text-emerald-800', APPROVED: 'bg-slate-100 text-slate-700',
};

export const PricingStateBadge: React.FC<{ state?: PricingState | null }> = ({ state }) => {
  const isTr = useIsTr();
  return state && state !== 'APPROVED' ? (
    <span className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-bold ${CLS[state]}`} data-testid="pricing-state">
      {(isTr ? PRICING_STATE_LABEL_TR : PRICING_STATE_LABEL)[state]}
    </span>
  ) : null;
};

export type PurchasePricingFilter = '' | PricingState | 'NEEDS_PRICING';

export const PricingStateFilter: React.FC<{
  value: PurchasePricingFilter;
  onChange: (v: PurchasePricingFilter) => void;
  showPricing?: boolean;
}> = ({ value, onChange, showPricing = true }) => {
  const isTr = useIsTr();
  const labels = isTr ? PRICING_STATE_LABEL_TR : PRICING_STATE_LABEL;
  return (
    <label className="flex items-center gap-1 text-sm font-bold text-slate-700 whitespace-nowrap max-w-full">{isTr ? 'Fiyatlama durumu' : 'حالة التسعير'}
      <select value={value} onChange={(e) => onChange(e.target.value as PurchasePricingFilter)} aria-label={isTr ? 'Fiyatlama durumu' : 'حالة التسعير'} className="text-sm font-medium text-slate-800 bg-transparent border-none outline-none cursor-pointer max-w-[180px]">
        <option value="">{isTr ? 'Tümü' : 'الكل'}</option>
        {showPricing && <option value="NEEDS_PRICING">{isTr ? 'Fiyatlama gerekli' : 'مطلوب تسعيرها'}</option>}
        {(Object.keys(PRICING_STATE_LABEL) as PricingState[]).map((k) => <option key={k} value={k}>{labels[k]}</option>)}
      </select>
    </label>
  );
};

/** حالات سير فاتورة البيع (مشتقة من الإرسال الفعلي للمحاسبة، لا من السعر). */
export type SalesWorkflowState = 'DRAFT' | 'RESERVED' | 'SENT' | 'PROCESSING' | 'PRICED' | 'DELIVERED' | 'APPROVED';
export const WORKFLOW_LABEL: Record<SalesWorkflowState, string> = {
  DRAFT: 'مسودة عادية', RESERVED: 'محجوز (لم يُرسل)', SENT: 'بانتظار التسعير', PROCESSING: 'قيد المعالجة', PRICED: 'مسعّر بانتظار الاعتماد', DELIVERED: 'سُلّمت — بانتظار الاعتماد', APPROVED: 'معتمدة',
};
const WORKFLOW_LABEL_TR: Record<SalesWorkflowState, string> = {
  DRAFT: 'Taslak', RESERVED: 'Rezerve (gönderilmedi)', SENT: 'Fiyat bekliyor', PROCESSING: 'İşleniyor', PRICED: 'Fiyatlandı (onay bekliyor)', DELIVERED: 'Teslim edildi — onay bekliyor', APPROVED: 'Onaylı',
};
const WF_CLS: Record<SalesWorkflowState, string> = {
  DRAFT: 'bg-slate-100 text-slate-600', RESERVED: 'bg-sky-100 text-sky-800', SENT: 'bg-orange-100 text-orange-800', PROCESSING: 'bg-amber-100 text-amber-800', PRICED: 'bg-emerald-100 text-emerald-800', DELIVERED: 'bg-rose-100 text-rose-800', APPROVED: 'bg-slate-100 text-slate-700',
};
export const WORKFLOW_ROW_CLS: Partial<Record<SalesWorkflowState, string>> = {
  SENT: 'bg-white hover:bg-[#F8F8FA] border-s-2 border-s-amber-300',
  PROCESSING: 'bg-white hover:bg-[#F8F8FA] border-s-2 border-s-[#9579CF]',
  DELIVERED: 'bg-white hover:bg-[#F8F8FA] border-s-2 border-s-rose-300',
};
export const WorkflowStateBadge: React.FC<{ state?: SalesWorkflowState | null }> = ({ state }) => {
  const isTr = useIsTr();
  return state && state !== 'APPROVED' ? (
    <span className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-bold ${WF_CLS[state]}`} data-testid="workflow-state">
      {(isTr ? WORKFLOW_LABEL_TR : WORKFLOW_LABEL)[state]}
    </span>
  ) : null;
};

export const WorkflowStateFilter: React.FC<{ value: '' | SalesWorkflowState | 'NEEDS_PRICING'; onChange: (v: '' | SalesWorkflowState | 'NEEDS_PRICING') => void; showPricing?: boolean }> = ({ value, onChange, showPricing = true }) => {
  const isTr = useIsTr();
  const labels = isTr ? WORKFLOW_LABEL_TR : WORKFLOW_LABEL;
  return (
    <label className="flex items-center gap-1 text-sm font-bold text-slate-700 whitespace-nowrap max-w-full">{isTr ? 'Fatura durumu' : 'حالة الفاتورة'}
      <select value={value} onChange={(e) => onChange(e.target.value as '' | SalesWorkflowState | 'NEEDS_PRICING')} aria-label={isTr ? 'Fatura durumu' : 'حالة الفاتورة'} className="text-sm font-medium text-slate-800 bg-transparent border-none outline-none cursor-pointer max-w-[180px]">
        <option value="">{isTr ? 'Tümü' : 'الكل'}</option>
        {showPricing && <option value="NEEDS_PRICING">{isTr ? 'Fiyatlama gerekli (bekliyor + işleniyor)' : 'مطلوب تسعيرها (بانتظار + قيد المعالجة)'}</option>}
        {(Object.keys(WORKFLOW_LABEL) as SalesWorkflowState[]).map((k) => <option key={k} value={k}>{labels[k]}</option>)}
      </select>
    </label>
  );
};

/** عدّادان مستقلان بأولوية العرض: مطلوب تسعيرها · سُلّمت ولم تُعتمد. */
export const WorkflowCounters: React.FC<{
  sent: number;
  delivered: number;
  active: '' | SalesWorkflowState | 'NEEDS_PRICING';
  onPick: (v: '' | SalesWorkflowState | 'NEEDS_PRICING') => void;
  showPricing?: boolean;
}> = ({ sent, delivered, active, onPick, showPricing = true }) => {
  const isTr = useIsTr();
  return (
    <div className="flex flex-wrap gap-2" data-testid="workflow-counters">
      {showPricing && (
        <button type="button" onClick={() => onPick(active === 'NEEDS_PRICING' ? '' : 'NEEDS_PRICING')} className={`rounded-lg border px-3 py-1.5 text-sm font-bold ${active === 'NEEDS_PRICING' ? 'bg-orange-500 text-white border-orange-500' : 'bg-orange-50 text-orange-800 border-orange-200'}`}>
          {isTr ? 'Fiyatlama gerekli (bekleyen): ' : 'مطلوب تسعيرها (بانتظار التسعير): '}<span data-testid="count-sent">{sent}</span>
        </button>
      )}
      <button type="button" onClick={() => onPick(active === 'DELIVERED' ? '' : 'DELIVERED')} className={`rounded-lg border px-3 py-1.5 text-sm font-bold ${active === 'DELIVERED' ? 'bg-rose-500 text-white border-rose-500' : 'bg-rose-50 text-rose-800 border-rose-200'}`}>
        {isTr ? 'Teslim edildi (onaysız): ' : 'سُلّمت ولم تُعتمد: '}<span data-testid="count-delivered">{delivered}</span>
      </button>
    </div>
  );
};

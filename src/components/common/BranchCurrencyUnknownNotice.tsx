import React from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';

export interface BranchCurrencyUnknownNoticeProps {
  visible: boolean;
  loading?: boolean;
  onRetry: () => void;
  testId?: string;
}

export const BranchCurrencyUnknownNotice: React.FC<BranchCurrencyUnknownNoticeProps> = ({
  visible,
  loading = false,
  onRetry,
  testId = 'branch-currency-unknown-notice',
}) => {
  const { t } = useTranslation('common');
  if (!visible) return null;

  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs sm:text-sm font-bold text-amber-950"
    >
      <span className="inline-flex items-center gap-2">
        <AlertCircle className="h-4 w-4 shrink-0 text-amber-600" />
        <span>{t('branchCurrency.unknown')}</span>
      </span>
      <button
        type="button"
        data-testid={`${testId}-retry`}
        disabled={loading}
        onClick={onRetry}
        className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-amber-400 bg-white px-3 py-1 text-xs font-bold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
      >
        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
        {loading ? t('branchCurrency.retrying') : t('branchCurrency.retry')}
      </button>
    </div>
  );
};

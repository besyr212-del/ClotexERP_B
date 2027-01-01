import React from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';

export interface UnknownOutcomeBannerProps {
  visible: boolean;
  verifying?: boolean;
  onVerify: () => void;
  testId?: string;
}

export const UnknownOutcomeBanner: React.FC<UnknownOutcomeBannerProps> = ({
  visible,
  verifying = false,
  onVerify,
  testId = 'unknown-outcome-banner',
}) => {
  const { t } = useTranslation('common');
  if (!visible) return null;

  return (
    <div
      role="alert"
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950"
    >
      <div className="flex items-center gap-2 text-sm font-bold">
        <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600" />
        <span>{t('unknownOutcome.message')}</span>
      </div>
      <button
        type="button"
        data-testid={`${testId}-verify`}
        disabled={verifying}
        onClick={onVerify}
        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-1.5 text-sm font-bold text-white hover:bg-amber-800 disabled:opacity-50"
      >
        {verifying ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        {verifying ? t('unknownOutcome.verifying') : t('unknownOutcome.verifyButton')}
      </button>
    </div>
  );
};

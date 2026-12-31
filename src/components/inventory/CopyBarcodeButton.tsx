import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy } from 'lucide-react';
import { copyText } from '../../lib/copyText';
import { useToast } from '../NonBlockingToast';

/** أيقونة نسخ بجانب باركود التوب؛ لا تفتح تفاصيل التوب الذي تقع داخل سطره. */
export const CopyBarcodeButton = ({ barcode, className = 'h-8 w-8' }: { barcode: string; className?: string }) => {
  const { t } = useTranslation('inventory');
  const { showToast } = useToast();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (!barcode) return null;
  return (
    <button
      type="button"
      data-testid="copy-barcode"
      aria-label={`${t('copyBarcode.label')} ${barcode}`}
      title={t('copyBarcode.label')}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(barcode).then((ok) => {
          setCopied(ok);
          showToast(ok ? { type: 'success', message: t('copyBarcode.done', { barcode }) } : { type: 'error', message: t('rolls.copyFailed') });
        });
      }}
      className={`inline-flex shrink-0 items-center justify-center rounded-lg transition hover:bg-[#F1EDFA] ${copied ? 'text-emerald-700' : 'text-[#54349A]'} ${className}`}
    >
      {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
    </button>
  );
};

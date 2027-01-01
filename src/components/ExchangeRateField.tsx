import React from 'react';
import { useTranslation } from 'react-i18next';
import { isNativeEgpRateIgnored } from '../lib/nativeLedgerUi';

/**
 * سعر الصرف اختياري بزر تفعيل (ملاحظة بشير):
 *  - مطفأ (الافتراضي): يُستعمل آخر سعر معتمد للعملة تلقائياً ولا يظهر حقل إدخال.
 *  - مفعّل: يدخل المستخدم سعراً يدوياً لهذه المعاملة فقط.
 * العملة الأساسية (USD) لا تحتاج سعراً فلا يُعرض شيء.
 * في فرع مصر (EGP) لمستند بالجنيه (EGP): الخادم يتجاهل السعر عمداً فلا يُعرض الخيار بل توضيح السياسة (C-058).
 */
export function resolveExchangeRate(opts: {
  currencyCode: string;
  manual: boolean;
  manualValue: string;
  storedRate: number | null;
  normalize: (v: string) => number | null;
}): number | null {
  if (opts.currencyCode === 'USD') return 1;
  if (opts.manual) return opts.normalize(opts.manualValue);
  return opts.storedRate !== null && opts.storedRate > 0 ? opts.storedRate : null;
}

export const ExchangeRateField: React.FC<{
  currencyCode: string;
  storedRate: number | null;
  manual: boolean;
  onManualChange: (manual: boolean) => void;
  value: string;
  onValueChange: (value: string) => void;
  inputClassName?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  /** سندات القبض/الدفع: عند الإطفاء يُسجَّل المبلغ بعملته بلا معادل دولار. */
  noConversionWhenOff?: boolean;
  /** العملة الافتراضية للفرع النشط (C-058). */
  branchDefaultCurrency?: string | null;
}> = ({ currencyCode, storedRate, manual, onManualChange, value, onValueChange, inputClassName, onKeyDown, noConversionWhenOff, branchDefaultCurrency }) => {
  const { t } = useTranslation('common');
  if (currencyCode === 'USD') return null;
  if (isNativeEgpRateIgnored(branchDefaultCurrency, currencyCode)) {
    return (
      <p data-testid="native-egp-rate-notice" className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
        {t('rate.nativeEgpNotice')}
      </p>
    );
  }
  return (
    <div className="space-y-1">
      <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-600">
        <input
          type="checkbox"
          checked={manual}
          onChange={(e) => {
            onManualChange(e.target.checked);
            if (e.target.checked && storedRate !== null) onValueChange(String(storedRate));
          }}
        />
        {t('rate.manualToggle')}
      </label>
      {manual ? (
        <input
          type="number"
          step="0.000001"
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
          onKeyDown={onKeyDown}
          className={inputClassName ?? 'w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg font-mono text-left'}
          dir="ltr"
        />
      ) : noConversionWhenOff ? (
        <p className="text-xs text-slate-500">{t('rate.noConversionHint')}</p>
      ) : storedRate !== null ? (
        <p className="text-xs text-slate-500">
          {t('rate.autoHint', { code: currencyCode, rate: storedRate })}
        </p>
      ) : (
        <p className="text-xs font-bold text-rose-600">{t('rate.noStored', { code: currencyCode })}</p>
      )}
    </div>
  );
};

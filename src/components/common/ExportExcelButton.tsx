import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileSpreadsheet, Loader2 } from 'lucide-react';

/** زر «تصدير Excel» الموحَّد: يوضع بجانب زر PDF في كل الشاشات بنفس الشكل والمكان. */
export const ExportExcelButton: React.FC<{
  onExport: () => void | Promise<void>;
  disabled?: boolean;
  className?: string;
  label?: string;
  onError?: (message: string) => void;
}> = ({ onExport, disabled, className, label, onError }) => {
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      data-testid="export-excel"
      disabled={disabled || busy}
      onClick={() => {
        setBusy(true);
        void Promise.resolve().then(onExport).catch((e) => onError?.(e instanceof Error ? e.message : t('exportExcel.failed'))).finally(() => setBusy(false));
      }}
      className={className ?? 'inline-flex items-center gap-2 rounded-lg border border-emerald-600 bg-white px-4 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60'}
    >
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
      {label ?? t('exportExcel.label')}
    </button>
  );
};

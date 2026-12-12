import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Loader2, Upload, X } from 'lucide-react';
import { parseLegacyStatementWorkbook, type ParsedLegacyStatement } from '../../lib/customerLegacyStatementExcelParser';
import { importCustomerLegacyStatementChunked, type LegacyImportResult } from '../../lib/api/customerLegacyImportApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import i18n from '../../i18n/config';
import { useCurrencyWithBranchDefault } from '../../hooks/useDefaultCurrency';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'customerLegacyStatement', ...options });

interface Props {
  open: boolean;
  customerId: string;
  onClose: () => void;
  onImported: () => void;
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
      <div className="text-xs font-bold text-slate-500">{label}</div>
      <div className="mt-1 text-sm font-black text-slate-900">{value}</div>
    </div>
  );
}

export function CustomerLegacyImportModal({ open, customerId, onClose, onImported }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState<string>('');
  const [parsed, setParsed] = useState<ParsedLegacyStatement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LegacyImportResult | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState('');
  const [currencies, setCurrencies] = useState<ExchangeRateDto[]>([]);
  // عملة الملف تبدأ بعملة الفرع الافتراضية (الجنيه بفرع مصر) ويمكن تغييرها يدوياً
  const [currencyCode, setCurrencyCode] = useCurrencyWithBranchDefault();
  const [completeMissing, setCompleteMissing] = useState(false);

  useEffect(() => {
    if (!open) return;
    listExchangeRates()
      .then((res) => setCurrencies(res.data))
      .catch(() => setCurrencies([]));
  }, [open]);

  if (!open) return null;

  const money = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError(null);
    setResult(null);
    setParsed(null);
    setFileName(file.name);
    setLoadingFile(true);
    try {
      const parsedResult = await parseLegacyStatementWorkbook(file);
      setParsed(parsedResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('modal.parseFailed'));
    } finally {
      setLoadingFile(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  async function handleConfirm() {
    if (!parsed) return;
    // سعر الصرف اختياري: بلا قيمة يُستخدم سعر الفرع المخزَّن، والكشف يبقى بالعملة الأصلية
    const rate = currencyCode === 'USD' ? 1 : undefined; // غير الدولار: بلا سعر صرف مُدخَل (تبقى الحركات بعملتها)
    setImporting(true);
    setError(null);
    try {
      const res = await importCustomerLegacyStatementChunked(customerId, {
        fileName,
        currencyCode,
        exchangeRateToUsd: rate,
        openingBalanceDebit: parsed.openingBalanceDebit,
        openingBalanceCredit: parsed.openingBalanceCredit,
        completeMissing,
        rows: parsed.rows,
      }, (done, total) => setProgress(total > 1 ? `جارٍ الاستيراد: الجزء ${Math.min(done + 1, total)} من ${total}` : ''));
      setResult(res);
      onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('modal.importFailed'));
    } finally {
      setImporting(false);
      setProgress('');
    }
  }

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-950/55 p-4">
      <div className="max-h-[92vh] w-full max-w-4xl overflow-hidden rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-lg font-black text-slate-900">{t('modal.title')}</h3>
            <p className="mt-1 text-xs text-slate-500">{t('modal.subtitle')}</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="max-h-[calc(92vh-76px)] overflow-y-auto p-5">
          <div className="flex flex-wrap items-center gap-3">
            <input ref={inputRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={(event) => void handleFileChange(event)} />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={loadingFile || importing}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {loadingFile ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              {t('modal.chooseFile')}
            </button>
            <div className="flex items-center gap-2 text-sm text-slate-500">
              <FileSpreadsheet className="h-4 w-4" />
              <span>{fileName || t('modal.noFileChosen')}</span>
            </div>
          </div>

          {error && (
            <div className="mt-4 flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              <AlertTriangle className="h-4 w-4" />
              {error}
            </div>
          )}

          {result && (
            <div className="mt-4 space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4" />
                {t('modal.importSuccess', { invoices: result.invoicesCreated, journals: result.journalEntriesCreated })}
              </div>
              {result.openingBalancePosted && <div>{t('modal.openingBalancePosted')}</div>}
              {typeof (result as { alreadyPresent?: number }).alreadyPresent === 'number' && <div className="text-slate-600">موجود مسبقاً وتُجوزت: {(result as { alreadyPresent?: number }).alreadyPresent} مستنداً</div>}
              {result.rateSource === 'UNKNOWN' && <div className="text-amber-700">لم يتوفر سعر صرف لهذه العملة: الكشف والقيود بالعملة الأصلية، والمكافئ بالدولار غير دقيق حتى تُضبط أسعار الصرف.</div>}
              {!!result.recordedAsEntries?.length && (
                <div data-testid="import-recorded-as-entries" className="mt-2 rounded-lg border border-blue-200 bg-blue-50 p-2 text-xs font-normal text-blue-900">
                  <div className="font-bold">مستندات سُجّلت كقيد مالي بدل فاتورة ({result.recordedAsEntries.length})</div>
                  <ul className="mt-1 list-disc pr-4">
                    {result.recordedAsEntries.map((r) => (<li key={r.documentNo + r.row}>فاتورة {r.documentNo} (صف {r.row}) — {r.amount.toLocaleString('en-US')} — {r.reason}</li>))}
                  </ul>
                </div>
              )}
              {result.skipped.length > 0 && (
                <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs font-normal text-amber-800">
                  <div className="font-bold">{t('modal.skippedTitle', { count: result.skipped.length })}</div>
                  <ul className="mt-1 list-inside list-disc space-y-0.5">
                    {result.skipped.slice(0, 20).map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {parsed && !result && (
            <div className="mt-5 space-y-4">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
                <SummaryCard label={t('summary.rowCount')} value={parsed.rows.length.toLocaleString()} />
                <SummaryCard label={t('summary.openingBalance')} value={`${money(parsed.openingBalanceDebit)} / ${money(parsed.openingBalanceCredit)}`} />
                <SummaryCard label={t('summary.closingBalance')} value={`${money(parsed.closingBalanceDebit)} / ${money(parsed.closingBalanceCredit)}`} />
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="text-xs font-bold text-slate-500">{t('summary.documentTypes')}</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {Object.entries(parsed.documentTypeCounts).map(([type, count]) => (
                    <span key={type} className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-700">
                      {type}: {count}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 md:grid-cols-2">
                <div>
                  <label className="block text-xs font-bold text-slate-600">{t('modal.currencyLabel')}</label>
                  <select
                    value={currencyCode}
                    onChange={(e) => setCurrencyCode(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    <option value="USD">USD</option>
                    {currencies.filter((c) => c.currency_code !== 'USD').map((c) => (
                      <option key={c.currency_code} value={c.currency_code}>
                        {c.currency_code} — {c.currency_name_ar}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-center gap-2 self-end rounded-lg bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900" data-testid="legacy-complete-missing">
                  <input type="checkbox" checked={completeMissing} onChange={(e) => setCompleteMissing(e.target.checked)} />
                  استكمال الناقص (ملف مستورد سابقاً: يستورد ما لم يُستورد منه فقط دون تكرار الموجود)
                </label>
                {currencyCode !== 'USD' && (
                  <p className="self-end rounded-lg bg-sky-50 px-3 py-2 text-[11px] font-bold text-sky-800" data-testid="import-native-currency-note">
                    تبقى كل الحركات والرصيد بعملة الملف ({currencyCode}) كما أُدخلت، بلا سعر صرف ولا تحويل للدولار.
                  </p>
                )}
              </div>

              <div className="flex justify-end gap-2">
                <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 font-bold text-slate-600 hover:bg-slate-50">
                  {t('modal.close')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirm()}
                  disabled={importing}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 font-bold text-white hover:bg-emerald-700 disabled:opacity-60"
                >
                  {importing ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  {importing ? (progress || t('modal.importing')) : t('modal.confirmImport')}
                </button>
              </div>
            </div>
          )}

          {result && (
            <div className="mt-4 flex justify-end">
              <button type="button" onClick={onClose} className="rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white hover:bg-indigo-700">
                {t('modal.close')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

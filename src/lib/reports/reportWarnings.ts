import i18n from '../../i18n/config';
import type { ReportWarningDef, UnifiedReportPayload } from './types';

export function formatReportWarning(warning: ReportWarningDef): string {
  let base: string;
  switch (warning.code) {
    case 'BRANCH_CURRENCY_CURRENT_RATE':
      base = i18n.t('warnings.branchCurrencyCurrentRate', {
        ns: 'profitDetails',
        rate: warning.rate ?? '',
      });
      break;
    case 'MISSING_EXCHANGE_RATE':
      base = i18n.t('warnings.missingExchangeRate', { ns: 'profitDetails' });
      break;
    case 'MISSING_COST':
      base = i18n.t('warnings.missingCost', { ns: 'profitDetails' });
      break;
    case 'CURRENT_COST_FALLBACK':
      base = i18n.t('warnings.currentCostFallback', { ns: 'profitDetails' });
      break;
    case 'PARTIAL_COST':
      base = i18n.t('warnings.partialCost', { ns: 'profitDetails' });
      break;
    case 'VOUCHER_ALLOCATION_LIMITED':
      base = i18n.t('warnings.voucherAllocationLimited', { ns: 'profitDetails' });
      break;
    default:
      base = warning.message;
      break;
  }
  return warning.count != null ? `${base} (${warning.count})` : base;
}

export function formatReportWarningsList(report: UnifiedReportPayload): string[] {
  const warnings = report.warnings ?? [];
  if (!warnings.length) {
    return report.meta?.note ? [report.meta.note] : [];
  }
  const formatted = warnings.map((w) => formatReportWarning(w));
  const rawJoined = warnings.map((w) => w.message).join(' ');
  const note = report.meta?.note?.trim();
  if (note && note !== rawJoined && !warnings.some((w) => w.message === note)) {
    return [note, ...formatted];
  }
  return formatted;
}

export function localizeCostQualityCode(quality: unknown, fallbackLabel?: unknown): string {
  switch (String(quality || '')) {
    case 'HISTORICAL_SNAPSHOT':
      return i18n.t('costQuality.historical', { ns: 'profitDetails' });
    case 'CURRENT_COST_FALLBACK':
      return i18n.t('costQuality.fallback', { ns: 'profitDetails' });
    case 'MISSING_COST':
      return i18n.t('costQuality.missing', { ns: 'profitDetails' });
    case 'MISSING_EXCHANGE_RATE':
      return i18n.t('costQuality.missingExchangeRate', { ns: 'profitDetails' });
    case 'PARTIAL_COST':
      return i18n.t('costQuality.partial', { ns: 'profitDetails' });
    default:
      return fallbackLabel ? String(fallbackLabel) : i18n.t('costQuality.unknown', { ns: 'profitDetails' });
  }
}

const PROFIT_MONEY_COLS = new Set([
  'sales_amount',
  'paid_amount',
  'remaining_amount',
  'cost_amount',
  'gross_profit',
  'realized_profit',
  'receivable_profit',
]);

export function formatExportCellForProfit(
  reportKey: string | undefined,
  row: Record<string, unknown>,
  colKey: string,
  val: unknown,
): unknown {
  if (reportKey !== 'profit_details' && reportKey !== 'profit_details_line') {
    return val;
  }
  if (colKey === 'cost_quality_label' && row.cost_quality) {
    return localizeCostQualityCode(row.cost_quality, val);
  }
  if ((val === null || val === undefined) && PROFIT_MONEY_COLS.has(colKey)) {
    if (row.cost_quality === 'MISSING_EXCHANGE_RATE') {
      return i18n.t('costQuality.missingExchangeRate', { ns: 'profitDetails' });
    }
    if (colKey === 'gross_profit' || colKey === 'realized_profit' || colKey === 'receivable_profit') {
      return i18n.t('costQuality.missing', { ns: 'profitDetails' });
    }
  }
  return val;
}

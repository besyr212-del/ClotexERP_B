import * as XLSX from 'xlsx';
import { fmtDate } from '../dateFormat';
import i18n from '../../i18n/config';
import { formatExportCellForProfit, formatReportWarningsList } from './reportWarnings';
import type { UnifiedReportPayload } from './types';

function t(key: string, options?: Record<string, unknown>): string {
  return i18n.t(key, { ns: 'reportsCenter', ...options });
}

function exportTotalLabel(label: string): string {
  const map: Record<string, string> = {
    total_materials: t('export.totals.totalMaterials'),
    total_rolls: t('export.totals.totalRolls'),
    total_length_m: t('export.totals.totalLengthM'),
    total_remaining_length_m: t('export.totals.totalRemainingLengthM'),
    total_sold_length_m: t('export.totals.totalSoldLengthM'),
    total_weight_kg: t('export.totals.totalWeightKg'),
    sold_meters: t('export.totals.soldMeters'),
    sold_kg: 'إجمالي الكيلوغرامات المباعة',
    returned_kg: 'الكيلوغرامات المرتجعة',
    returned_meters: 'الأمتار المرتجعة',
    net_kg: 'صافي الكيلوغرامات',
    net_meters: 'صافي الأمتار',
    remaining_receivable_meters: t('export.totals.remainingReceivableMeters'),
    gross_profit: 'صافي الربح الإجمالي',
    realized_profit: 'الربح المحقق',
    receivable_profit: 'الربح قيد التحصيل',
    sales_amount: 'إجمالي المبيعات',
    gross_sales_amount: 'المبيعات الإجمالية',
    net_sales_amount: 'صافي المبيعات',
    net_revenue_after_returns: 'صافي الإيراد بعد المرتجعات',
    returned_amount: 'قيمة المرتجعات',
    cost_amount: 'التكلفة',
    paid_amount: 'المدفوع',
    remaining_amount: 'المتبقي',
    discount_amount: 'الخصم',
    quantity_meters: 'الكمية بالمتر',
    missing_cost_count: 'أسطر بلا تكلفة',
    missing_exchange_rate_count: 'فواتير بلا سعر صرف',
    fallback_cost_count: 'أسطر بتكلفة تقديرية',
    historical_snapshot_count: 'أسطر بلقطة تاريخية',
    partial_cost_count: 'أسطر بتكلفة جزئية',
  };
  return map[label] || label;
}

function exportFilterLabel(key: string): string {
  const map: Record<string, string> = {
    fromDate: 'من تاريخ',
    toDate: 'إلى تاريخ',
    groupBy: 'تجميع حسب',
    detailLevel: 'مستوى التفاصيل',
    warehouseId: 'المستودع',
    search: 'بحث',
    includeReturns: 'تضمين المرتجعات',
    currency: 'العملة',
    status: 'الحالة',
    stage: 'المرحلة',
  };
  return map[key] || key;
}

function pad(n: number): string {
  return n.toString().padStart(2, '0');
}

export function safeReportFilename(reportKey: string): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const safe = reportKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return `clotex-report-${safe}-${stamp}.xlsx`;
}

export function exportReportToExcel(report: UnifiedReportPayload, filename: string): void {
  const wsData: (string | number | boolean | null | undefined)[][] = [];

  wsData.push(['CLOTEX ERP']);
  wsData.push([report.title]);
  if (report.subtitle) wsData.push([t('export.descriptionLabel'), report.subtitle]);
  for (const noteLine of formatReportWarningsList(report)) {
    wsData.push([t('export.noteLabel'), noteLine]);
  }
  wsData.push([t('export.generatedDateLabel'), fmtDate(new Date(report.generatedAt))]);
  wsData.push([
    t('export.filtersLabel'),
    Object.entries(report.filtersApplied || {})
      .filter(([k, v]) => !['page', 'pageSize'].includes(k) && v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${exportFilterLabel(k)}: ${String(v)}`)
      .join(' | ') || '—',
  ]);
  wsData.push([]);

  const headers = report.columns.map((c) => c.label);
  wsData.push(headers);

  for (const row of report.rows) {
    wsData.push(
      report.columns.map((col) => {
        const v = formatExportCellForProfit(report.key, row, col.key, row[col.key]);
        if (v === null || v === undefined) return '';
        if (typeof v === 'object') return JSON.stringify(v);
        return v as string | number | boolean;
      }),
    );
  }

  if (report.totals && Object.keys(report.totals).length > 0) {
    wsData.push([]);
    wsData.push([t('export.totalsSectionLabel')]);
    for (const [k, v] of Object.entries(report.totals)) {
      wsData.push([exportTotalLabel(k), String(v)]);
    }
  }

  if (report.summaryCards?.length) {
    wsData.push([]);
    wsData.push([t('export.summarySectionLabel')]);
    for (const c of report.summaryCards) {
      wsData.push([c.label, String(c.value), c.hint ?? '']);
    }
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(wsData);
  const colWidths = headers.map((h) => ({ wch: Math.min(40, Math.max(10, String(h).length + 2)) }));
  ws['!cols'] = colWidths;
  XLSX.utils.book_append_sheet(wb, ws, t('export.sheetName'));
  XLSX.writeFile(wb, filename);
}

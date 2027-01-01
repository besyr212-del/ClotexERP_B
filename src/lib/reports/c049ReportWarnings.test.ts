import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18n from '../../i18n/config';
import { buildPrintableHtml } from './printReport';
import { formatExportCellForProfit, formatReportWarningsList } from './reportWarnings';
import type { UnifiedReportPayload } from './types';

test('C-049: report warnings and missing-exchange-rate cells render in Arabic and Turkish across screen, PDF/print HTML, and Excel cell formatter', async () => {
  const sampleReport: UnifiedReportPayload = {
    key: 'profit_details',
    title: 'كشف الأرباح التفصيلي',
    generatedAt: '2026-12-30T10:00:00.000Z',
    filtersApplied: {},
    columns: [
      { key: 'invoice_no', label: 'رقم الفاتورة', type: 'text' },
      { key: 'sales_amount', label: 'البيع', type: 'currency' },
      { key: 'gross_profit', label: 'الربح الكلي', type: 'currency' },
      { key: 'cost_quality_label', label: 'جودة التكلفة', type: 'text' },
    ],
    rows: [
      {
        invoice_no: 'FB-001',
        sales_amount: null,
        gross_profit: null,
        cost_quality: 'MISSING_EXCHANGE_RATE',
        cost_quality_label: 'بلا سعر صرف',
      },
    ],
    warnings: [
      {
        code: 'BRANCH_CURRENCY_CURRENT_RATE',
        rate: '50 EGP',
        message: 'فواتير بعملة الفرع محسوبة بسعر الصرف الحالي: 50 EGP',
      },
      {
        code: 'MISSING_EXCHANGE_RATE',
        count: 2,
        message: 'توجد فواتير بعملة الفرع بلا سعر صرف نشط: لم تدخل في إجمالي الربح.',
      },
    ],
  };

  await i18n.changeLanguage('ar');
  const arWarnings = formatReportWarningsList(sampleReport);
  assert.ok(arWarnings.includes('فواتير بعملة الفرع محسوبة بسعر الصرف الحالي: 50 EGP'));
  assert.ok(arWarnings.some((w) => w.includes('(2)')));
  const arHtml = buildPrintableHtml(sampleReport);
  assert.match(arHtml, /<p class="note note-meta">فواتير بعملة الفرع محسوبة بسعر الصرف الحالي: 50 EGP<\/p>/);
  assert.match(arHtml, /<td>بلا سعر صرف<\/td>/);
  assert.equal(formatExportCellForProfit('profit_details', sampleReport.rows[0], 'gross_profit', null), 'بلا سعر صرف');

  await i18n.changeLanguage('tr');
  const trWarnings = formatReportWarningsList(sampleReport);
  assert.ok(trWarnings.includes('Şube para birimindeki faturalar güncel döviz kuru ile hesaplanmıştır: 50 EGP'));
  assert.ok(trWarnings.some((w) => w.includes('Aktif döviz kuru olmayan') && w.includes('(2)')));
  const trHtml = buildPrintableHtml(sampleReport);
  assert.match(trHtml, /<p class="note note-meta">Şube para birimindeki faturalar güncel döviz kuru ile hesaplanmıştır: 50 EGP<\/p>/);
  assert.match(trHtml, /<td>Döviz kuru yok<\/td>/);
  assert.equal(formatExportCellForProfit('profit_details', sampleReport.rows[0], 'gross_profit', null), 'Döviz kuru yok');

  await i18n.changeLanguage('ar');
});

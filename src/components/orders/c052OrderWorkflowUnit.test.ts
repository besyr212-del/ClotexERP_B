import test from 'node:test';
import assert from 'node:assert/strict';
import i18n from '../../i18n/config.js';
import { resolveOrderWorkflowUnitLabel } from '../../lib/orders/orderWorkflowUnit.js';

test('C-052: OrderWorkflowPanel unit labels, table headers, unclassified notice, and production prompt show كغ/kg for kg lines and متر/metre for meter lines in AR and TR', async () => {
  await i18n.changeLanguage('ar');
  const tAr = (key: string, opts?: Record<string, unknown>) =>
    String(i18n.t(key, { ns: 'orderWorkflow', ...opts }));

  assert.equal(resolveOrderWorkflowUnitLabel('kg', tAr), 'كغ');
  assert.equal(resolveOrderWorkflowUnitLabel('meter', tAr), 'متر');
  assert.equal(resolveOrderWorkflowUnitLabel(undefined, tAr), 'متر');
  assert.equal(
    tAr('unclassified', { quantity: '15', unit: resolveOrderWorkflowUnitLabel('kg', tAr) }),
    'يوجد 15 كغ في مستودعات لم يصنف نوع قماشها؛ لا تدخل ضمن الجاهز تلقائياً.',
  );
  assert.match(
    tAr('confirmProductionPrompt', {
      quantity: '10.000',
      unit: resolveOrderWorkflowUnitLabel('kg', tAr),
      code: 'SP-1',
      name: 'ريب',
    }),
    /10\.000 كغ/,
  );

  await i18n.changeLanguage('tr');
  const tTr = (key: string, opts?: Record<string, unknown>) =>
    String(i18n.t(key, { ns: 'orderWorkflow', ...opts }));

  assert.equal(resolveOrderWorkflowUnitLabel('kg', tTr), 'kg');
  assert.equal(resolveOrderWorkflowUnitLabel('meter', tTr), 'metre');
  assert.equal(
    tTr('unclassified', { quantity: '15', unit: resolveOrderWorkflowUnitLabel('kg', tTr) }),
    'Kumaş aşaması tanımlanmamış depolarda 15 kg var; otomatik hazır sayılmaz.',
  );
  assert.match(
    tTr('confirmProductionPrompt', {
      quantity: '10.000',
      unit: resolveOrderWorkflowUnitLabel('kg', tTr),
      code: 'SP-1',
      name: 'Rib',
    }),
    /10\.000 kg/,
  );

  await i18n.changeLanguage('ar');
});

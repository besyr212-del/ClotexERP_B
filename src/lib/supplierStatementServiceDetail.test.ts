import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServiceDetailGroups, summarizeServiceInvoices } from './supplierStatementServiceDetail';
import type { ServiceInvoiceDetail, ServiceInvoiceLineDetail } from './api/partyStatementsApi';

const line = (o: Partial<ServiceInvoiceLineDetail>): ServiceInvoiceLineDetail => ({
  lineId: Math.random().toString(), jobNo: 'LX1', dyePaperNo: 'P1', receivedAt: null, fabricId: 'F1', fabricName: 'خامة', designCode: 'D', internalCode: null,
  colors: 'أحمر', colorCodes: 'R', service: 'صباغة', pricingUnit: 'METER', rolls: 0, qty: 100, unitPrice: 2, total: 200, currency: 'EGP',
  physicalRolls: 12, physicalMeters: 1000, physicalKg: 0, ...o,
});
const inv = (o: Partial<ServiceInvoiceDetail>, lines: ServiceInvoiceLineDetail[]): ServiceInvoiceDetail => ({
  invoiceId: o.invoiceNo ?? 'x', invoiceNo: 'XI1', supplierInvoiceNo: 'S1', supplierInvoiceDate: '2026-12-16', currency: 'EGP', entryNo: 'JE1',
  subtotal: 0, discountAmount: 0, taxAmount: 0, total: 0, status: 'POSTED', lines, ...o,
});

test('الأتواب والأمتار الفعلية لا تتضاعف بتعدد الخدمات ولا بتعدد الفواتير على الاستلام نفسه', () => {
  const a = inv({ invoiceNo: 'XI1', subtotal: 300, total: 300 }, [line({ service: 'تحضير' }), line({ service: 'لف', total: 100 })]);
  const b = inv({ invoiceNo: 'XI2', supplierInvoiceDate: '2026-12-17', subtotal: 50, total: 50 }, [line({ service: 'تعبئة' }), line({ jobNo: 'LX2', physicalRolls: 42, physicalMeters: 2893 })]);
  const s = summarizeServiceInvoices([b, a]);
  assert.equal(s.rolls, 12 + 42);
  assert.equal(s.meters, 1000 + 2893);
  assert.equal(s.subtotal, 350);
  assert.equal(s.rows[0].invoice.invoiceNo, 'XI1', 'ترتيب زمني');
  assert.equal(s.rows[1].rolls, 42, 'ما سبق احتسابه لا يُحتسب ثانية');
});

test('الحسم والضريبة وصافي المصنعيات', () => {
  const a = inv({ subtotal: 1000, discountAmount: 100, taxAmount: 45, total: 945 }, [line({})]);
  const s = summarizeServiceInvoices([a]);
  assert.deepEqual([s.subtotal, s.discount, s.tax, s.net], [1000, 100, 45, 945]);
});

test('التجميع حسب الخامة/اللون يحسب الفعلي مرة واحدة', () => {
  const a = inv({}, [line({ service: 'تحضير' }), line({ service: 'لف', total: 100, qty: 12 })]);
  const g = buildServiceDetailGroups([a]);
  assert.equal(g.length, 1);
  assert.equal(g[0].rolls, 12);
  assert.equal(g[0].services.length, 2);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInvoiceFormLineDraftsFromDbLines } from './invoiceDbMappers.js';

test('C-056: buildInvoiceFormLineDraftsFromDbLines resolves design code from item_supplier_code / item_internal_code when metadata omitted designCode', () => {
  const drafts = buildInvoiceFormLineDraftsFromDbLines([
    {
      id: 'line-1',
      fabric_roll_id: 'roll-1',
      description: 'ROYAL OXFORD',
      quantity: '50',
      unit: 'meter',
      unit_cost: '4.5',
      line_total: '225',
      item_internal_code: 'IMP-AUTO-001',
      item_supplier_code: '1657',
      roll_barcode: '0005259',
      roll_color_name: 'كحلي',
      roll_color_code: 'V2',
      metadata: {},
    },
    {
      id: 'line-2',
      fabric_roll_id: 'roll-2',
      description: 'TOKYO',
      quantity: '30',
      unit: 'meter',
      unit_cost: '3',
      line_total: '90',
      item_internal_code: '339',
      item_supplier_code: null,
      roll_barcode: '0010073',
      metadata: { note: '30 م × 3' },
    },
    {
      id: 'line-3',
      fabric_roll_id: 'roll-3',
      description: 'خامة بلا كود',
      quantity: '20',
      unit: 'meter',
      unit_cost: '2',
      line_total: '40',
      item_internal_code: 'IMP-AUTO-999',
      item_supplier_code: null,
      roll_barcode: '0099999',
      metadata: {},
    },
  ]);

  assert.equal(drafts[0].dsamNumber, '1657', 'Supplier code must populate dsamNumber instead of falling back to غير محدد');
  assert.equal(drafts[1].dsamNumber, '339', 'Internal code must populate dsamNumber when supplier code is absent');
  assert.equal(drafts[2].dsamNumber, '', 'Generated internal code without supplier code must stay empty');
});


import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvoiceFormLineDraftsFromDbLines } from './invoiceDbMappers';

const base = { id: 'l1', fabric_roll_id: 'r1', quantity: '10', unit: 'meter', unit_price: '5', roll_barcode: '0000700', roll_item_name: 'كتان', item_internal_code: 'LN', metadata: {} };

test('تعديل فاتورة قص وبيع: باركود القطعة واسم الخامة، والمرجع يبقى التوب الأصل', () => {
  const [cut] = buildInvoiceFormLineDraftsFromDbLines([{ ...base, description: 'قص توب', cut_barcode: '0000701' }]);
  assert.deepEqual([cut.supplierBarcode, cut.printBarcode, cut.materialName, cut.internalRollId], ['0000701', '0000701', 'كتان', 'r1']);
  const [plain] = buildInvoiceFormLineDraftsFromDbLines([{ ...base, description: 'كتان خاص' }]);
  assert.deepEqual([plain.supplierBarcode, plain.printBarcode, plain.materialName, plain.dsamNumber], ['0000700', '', 'كتان خاص', '']);
});

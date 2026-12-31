import assert from 'node:assert/strict';
import type { FabricRollDto } from '../api/fabricRollsApi';
import * as XLSX from 'xlsx';
import { buildRollsReportModel, linesOfItem, netAvailable, prepareRoll, ROLLS_REPORT_KINDS, summaryLinesOf, type RollsReportKind } from './rollsReportModel';
import { rollsReportDataRows, rollsReportWorkbook } from './rollsReportExcel';
import { isRollStrictlyAvailableForSale } from './rollAvailability';
import { renderInventoryRollsReportHtml, type RollsReportFilters } from '../printing/renderInventoryRollsReport';
import { loadRollsReportSettings, saveRollsReportSettings } from '../printing/inventoryRollsReportSettings';

const brand = { name: 'CLOTEX', logoSrc: 'data:image/png;base64,AA==', tagline: 'شعار' };
let seq = 0;
const roll = (o: Partial<FabricRollDto> & { len?: number }): FabricRollDto => {
  seq += 1;
  const { len, ...rest } = o;
  return {
    id: `r${seq}`, company_id: 'c', roll_no: null, barcode: `B${String(seq).padStart(4, '0')}`, item_id: 'i1', color_id: 'c1',
    variant_id: null, supplier_id: null, warehouse_id: 'w', location_id: null, length_m: String(len ?? 100),
    width_cm: null, gsm: null, calculated_weight_kg: '999', actual_weight_kg: '999', unit_cost: null, currency_code: null,
    batch_no: null, container_no: null, purchase_invoice_no: null, supplier_roll_ref: null, status: 'AVAILABLE', notes: null,
    created_at: '', updated_at: '', item_name: 'فرو', item_unit: 'meter', internal_code: 'F1', color_name_ar: 'أحمر', color_code: 'R1',
    warehouse_name: 'مستودع سري', ...rest,
  } as FabricRollDto;
};

// ── AC-09: 1000 م والمحجوز 250 م ولا غير متاح → المتاح 750 ──
{
  const rolls = [
    ...Array.from({ length: 7 }, () => roll({ len: 100 })),
    roll({ len: 50 }), roll({ len: 100, status: 'RESERVED' }), roll({ len: 150, status: 'RESERVED' }),
  ];
  const m = buildRollsReportModel(rolls);
  assert.equal(m.grand.m.qty, 1000);
  assert.equal(m.grand.m.reserved, 250);
  assert.equal(netAvailable(m.grand.m), 750);
  assert.equal(m.rollsCount, 10);
}

// ── حجز جزئي: الكمية المحجوزة فعلياً فقط؛ حجز كامل بلا reserved_qty = كامل التوب؛ لا يتجاوز كمية التوب ──
{
  assert.equal(prepareRoll(roll({ len: 100, status: 'RESERVED', reserved_qty: '40' })).reserved, 40);
  assert.equal(prepareRoll(roll({ len: 100, status: 'RESERVED' })).reserved, 100);
  assert.equal(prepareRoll(roll({ len: 100, status: 'RESERVED', reserved_qty: 500 })).reserved, 100);
  assert.equal(prepareRoll(roll({ len: 100, status: 'AVAILABLE', reserved_qty: 40 })).reserved, 0, 'غير المحجوز لا يحمل حجزاً');
}

// ── المعيب والمباع ليسا حجزاً تجارياً، ويُستبعدان من المتاح ──
{
  const m = buildRollsReportModel([roll({ len: 100 }), roll({ len: 30, status: 'DAMAGED' }), roll({ len: 20, status: 'SOLD' })]);
  assert.equal(m.grand.m.reserved, 0);
  assert.equal(m.grand.m.unavailable, 50);
  assert.equal(netAvailable(m.grand.m), 100);
}

// ── نفس تعريف القائمة: الحجز النشط على توب AVAILABLE محجوز، وما هو تحت الفحص غير متاح ولا محجوز ──
{
  const rolls = [
    roll({ len: 100 }), roll({ len: 40, has_active_reservation: true, reserved_qty: 0 }), roll({ len: 30, inspection_hold_ref: 'QC-1' }),
    roll({ len: 20, quality_hold: true }), roll({ len: 10, status: 'RESERVED', inspection_hold_ref: 'QC-2' }), roll({ len: 5, status: 'DAMAGED' }),
  ];
  const { grand } = buildRollsReportModel(rolls);
  assert.equal(grand.m.qty, 205);
  assert.equal(grand.m.reserved, 40);
  assert.equal(grand.m.unavailable, 65);
  const listAvailable = rolls.filter((r) => isRollStrictlyAvailableForSale(r) && !r.quality_hold).reduce((a, r) => a + Number(r.length_m), 0);
  assert.equal(netAvailable(grand.m), listAvailable, 'المتاح في «المخزون الفعلي» = متاح القائمة');
}

// ── الأنواع الأربعة وExcel: نفس المجاميع، وكل عمود يُجمع مباشرة ──
{
  const rolls = [
    roll({ len: 20, barcode: '0000012', internal_code: '0077', lot_no: 'L1' }), roll({ len: 22, lot_no: 'L2' }), roll({ len: 4, lot_no: 'L3' }),
    roll({ len: 30, color_name_ar: 'أزرق', color_code: 'B1', status: 'RESERVED', reserved_qty: 10 }),
    roll({ entry_basis: 'WEIGHT', len: 25, actual_weight_kg: '25' }), roll({ entry_basis: 'WEIGHT', len: 12.5, actual_weight_kg: '12.5', item_name: 'قطن', internal_code: 'C9' }),
  ];
  const model = buildRollsReportModel(rolls);
  assert.deepEqual(model.listMismatch, []);
  const lines: Record<RollsReportKind, number> = { item: 0, summary: 0, colorLot: 0, detail: 0 };
  for (const kind of ROLLS_REPORT_KINDS) {
    const wb = XLSX.read(XLSX.write(rollsReportWorkbook(model, kind, 'كشف', [['المستودع', 'TEST']], true), { type: 'buffer', bookType: 'xlsx' }));
    assert.deepEqual(wb.SheetNames, ['البيانات', 'الملخص']);
    const rows = XLSX.utils.sheet_to_json<Record<string, string | number>>(wb.Sheets['البيانات']);
    lines[kind] = rows.length;
    const sum = (col: string) => rows.reduce((a, row) => a + (typeof row[col] === 'number' ? row[col] : 0), 0);
    assert.equal(sum('عدد الأتواب'), 6, kind);
    assert.equal(sum('الكمية (متر)'), 76, kind);
    assert.equal(sum('الكمية (كيلو)'), 37.5, kind);
    assert.equal(sum('المحجوز (متر)'), 10, kind);
    assert.equal(sum('المتاح (متر)'), 66, kind);
    assert.equal(sum('المتاح (كيلو)'), 37.5, kind);
    assert.ok(rows.some((row) => row['كود الخامة'] === '0077'), 'الكود نص بأصفاره');
    if (kind === 'detail') assert.ok(rows.some((row) => row['الباركود'] === '0000012'), 'الباركود نص بأصفاره');
    const summary = XLSX.utils.sheet_to_json<Array<string | number>>(wb.Sheets['الملخص'], { header: 1 });
    assert.ok(summary.some((row) => row[0] === 'المستودع' && row[1] === 'TEST'), 'الفلاتر في الملخص');
    assert.ok(summary.some((row) => row[0] === 'إجمالي الكمية' && row[1] === 76 && row[2] === 37.5));
  }
  assert.equal(lines.detail, 6);
  assert.ok(lines.item < lines.summary && lines.summary < lines.colorLot, JSON.stringify(lines));
  assert.ok(!rollsReportDataRows(model, 'item')[0].includes('اسم اللون'));
  assert.equal(model.items.reduce((a, item) => a + linesOfItem(item, 'item').length, 0), lines.item);
}

// ── توب كيلو وزنه الفعلي غير كميته، وتوب طول خامته بالكيلو: يُذكران ولا تتغير الكمية ──
{
  const model = buildRollsReportModel([
    roll({ entry_basis: 'WEIGHT', len: 20, actual_weight_kg: '25' }), roll({ len: 50, item_unit: 'kg', actual_weight_kg: '8' }), roll({ len: 10 }),
  ]);
  assert.equal(model.listMismatch.length, 2);
  assert.equal(model.grand.kg.qty, 20);
  assert.equal(model.grand.m.qty, 60);
}

// ── المتر والكيلو منفصلان؛ كمية توب الوزن = length_m (الكيلو المتبقي) لا الوزن المعلوماتي ──
{
  const m = buildRollsReportModel([
    roll({ len: 100 }),
    roll({ entry_basis: 'WEIGHT', len: 25.5, actual_weight_kg: '25.5', calculated_weight_kg: '777' }),
    roll({ entry_basis: 'WEIGHT', len: 10, status: 'RESERVED' }),
  ]);
  assert.equal(m.grand.m.qty, 100);
  assert.equal(m.grand.kg.qty, 35.5);
  assert.equal(m.grand.kg.reserved, 10);
  const item = m.items[0];
  const lines = item.colors.flatMap((c) => summaryLinesOf(item, c, false));
  assert.deepEqual(lines.map((l) => l.unit).sort(), ['kg', 'm'], 'سطر لكل وحدة، بلا خلط');
}

// ── لا تكرار احتساب للتوب نفسه ──
{
  const r = roll({ len: 100 });
  const m = buildRollsReportModel([r, { ...r }, r]);
  assert.equal(m.rollsCount, 1);
  assert.equal(m.grand.m.qty, 100);
}

// ── AC-10: إجماليات التفصيلي والإجمالي متطابقة بنفس الفلاتر ──
{
  const rolls = [
    roll({ len: 100, lot_no: 'L1' }), roll({ len: 60, lot_no: 'L2', status: 'RESERVED', reserved_qty: 25 }),
    roll({ len: 40, color_id: 'c2', color_name_ar: 'أزرق', color_code: 'B1' }),
    roll({ len: 70, item_id: 'i2', item_name: 'قطن', internal_code: 'C9' }),
    roll({ entry_basis: 'WEIGHT', len: 12, item_id: 'i2', item_name: 'قطن', internal_code: 'C9' }),
  ];
  const m = buildRollsReportModel(rolls);
  for (const splitByLot of [true, false]) {
    let rollsN = 0; let qtyM = 0; let qtyKg = 0; let resM = 0; let netM = 0;
    for (const item of m.items) for (const color of item.colors) for (const l of summaryLinesOf(item, color, splitByLot)) {
      rollsN += l.rolls;
      if (l.unit === 'm') { qtyM += l.qty; resM += l.reserved; netM += l.net; } else qtyKg += l.qty;
    }
    assert.equal(rollsN, m.grand.rolls);
    assert.equal(qtyM, m.grand.m.qty);
    assert.equal(qtyKg, m.grand.kg.qty);
    assert.equal(resM, m.grand.m.reserved);
    assert.equal(Math.round(netM * 1000) / 1000, netAvailable(m.grand.m));
  }
}

// ── الرسم: تفصيلي ──
const filters: RollsReportFilters = {
  printedAt: new Date(2026, 11, 6, 15, 30), warehouses: 'مستودع الصالة', season: 'صيفي', patterns: 'سادة', scope: 'المتاح والمحجوز',
};
const sample = [
  roll({ len: 100, lot_no: 'LOT-9' }), roll({ len: 100, status: 'RESERVED' }), roll({ len: 80, status: 'RESERVED', reserved_qty: 30 }),
  roll({ len: 50, color_id: 'c2', color_name_ar: 'أزرق', color_code: 'B1' }),
];
{
  const html = renderInventoryRollsReportHtml({ rolls: sample, kind: 'detail', orientation: 'portrait', filters, brand });
  const head = html.split('<thead>')[1].split('</thead>')[0];
  for (const col of ['الباركود', 'اسم الخامة', 'كود الدسان', 'اسم اللون', 'كود اللون', 'رقم اللوط', 'الكمية المتبقية']) assert.ok(head.includes(col), col);
  for (const gone of ['المستودع', 'الحالة', 'وزن', 'كغ']) assert.ok(!head.includes(gone), `العمود ${gone} محذوف`);
  const body = html.split('<tbody>')[1].split('</tbody>')[0];
  assert.ok(!body.includes('مستودع سري'), 'لا اسم مستودع بالصفوف');
  assert.ok(!body.includes('متاح'), 'لا كلمة متاح');
  assert.equal((body.match(/class="line reserved/g) ?? []).length, 2, 'تظليل الأتواب المحجوزة فقط');
  assert.ok(!/<td[^>]*>\s*محجوز\s*<\/td>/.test(body), 'لا كلمة محجوز كحالة بكل صف');
  assert.ok(html.includes('الصفوف المظللة تمثل الأتواب المحجوزة'), 'مفتاح توضيحي');
  assert.ok(html.includes('محجوز 30.00 م'), 'الحجز الجزئي بجانب الكمية');
  assert.equal((body.match(/class="sub color-total"/g) ?? []).length, 2, 'إجمالي بعد كل لون');
  assert.equal((body.match(/class="sub item-total"/g) ?? []).length, 1, 'إجمالي بعد كل خامة');
  assert.equal((body.match(/class="sub grand-total"/g) ?? []).length, 1, 'إجمالي عام');
  // الترويسة: الفلاتر
  const meta = html.split('<div class="meta">')[1].split('</div>\n')[0];
  for (const t of ['06-12-2026 15:30', 'مستودع الصالة', 'صيفي', 'سادة', 'المتاح والمحجوز', '4']) assert.ok(meta.includes(t), t);
  assert.ok(html.includes('thead { display: table-header-group; }'));
  assert.ok(html.includes('A4 portrait'));
  assert.ok(renderInventoryRollsReportHtml({ rolls: sample, kind: 'detail', orientation: 'landscape', filters, brand }).includes('A4 landscape'));
}
// اللوت يظهر عند وجوده فقط، والمفتاح التوضيحي فقط عند وجود محجوز
{
  const nolot = renderInventoryRollsReportHtml({ rolls: [roll({ len: 10 })], kind: 'detail', orientation: 'landscape', filters, brand });
  assert.ok(!/اللوت|اللوط/.test(nolot.split('<thead>')[1].split('</thead>')[0]));
  assert.ok(!nolot.includes('الصفوف المظللة'));
  assert.ok(!nolot.includes('class="meta"') || !nolot.split('<div class="meta">')[1].split('</div>\n')[0].includes('اللوت:'));
  const withLotFilter = renderInventoryRollsReportHtml({ rolls: [roll({ len: 10 })], kind: 'detail', orientation: 'landscape', brand, filters: { ...filters, lot: 'LOT-9' } });
  assert.ok(withLotFilter.split('<div class="meta">')[1].split('</div>\n')[0].includes('LOT-9'));
}

// ── الرسم: الكشوف المجمّعة ──
{
  const render = (kind: RollsReportKind, availableOnly = false, rolls = sample) => renderInventoryRollsReportHtml({ rolls, kind, orientation: 'landscape', filters, brand, availableOnly });
  const headOf = (html: string) => html.split('<thead>')[1].split('</thead>')[0];
  const bodyOf = (html: string) => html.split('<tbody>')[1].split('</tbody>')[0];
  const lot = render('colorLot');
  for (const col of ['اسم الخامة', 'كود الخامة', 'اسم اللون', 'كود اللون', 'اللوت', 'عدد الأتواب', 'إجمالي الكمية', 'الكمية المحجوزة', 'صافي المتاح للبيع']) assert.ok(headOf(lot).includes(col), col);
  assert.ok(!headOf(lot).includes('الباركود'));
  assert.ok(!bodyOf(lot).includes('B000'), 'لا باركودات بالإجمالي');
  assert.equal((bodyOf(lot).match(/class="sub item-total"/g) ?? []).length, 1);
  assert.equal((bodyOf(lot).match(/class="sub grand-total"/g) ?? []).length, 1);
  // اللون مقسوم: LOT-9 (100 متاح) وبلا لوت (180 م محجوز منها 130 → صافي 50)؛ إجمالي الخامة 330 محجوز 130 صافي 200
  for (const v of ['100.00', '180.00', '130.00', '50.00', '330.00', '200.00']) assert.ok(bodyOf(lot).includes(v), v);
  // حسب الخامة واللون: سطر واحد للون الأحمر (280 م، محجوز 130، صافي 150) ولو اختلفت لوطاته
  const color = render('summary');
  assert.ok(!headOf(color).includes('اللوت'));
  for (const v of ['280.00', '130.00', '150.00']) assert.ok(bodyOf(color).includes(v), v);
  // حسب الخامة: سطر واحد بلا سطر إجمالي مكرر
  const item = render('item');
  assert.ok(!headOf(item).includes('اسم اللون'));
  assert.equal((bodyOf(item).match(/class="line"/g) ?? []).length, 1);
  assert.equal((bodyOf(item).match(/class="sub item-total"/g) ?? []).length, 0);
  // «المتاح للبيع»: عمودا المحجوز والمتاح يختفيان عندما لا محجوز، ولا يختفيان إن وُجد
  assert.ok(!headOf(render('summary', true, [roll({ len: 10 })])).includes('المحجوزة'));
  assert.ok(headOf(render('summary', true)).includes('المحجوزة'));
  assert.ok(headOf(render('summary', false, [roll({ len: 10 })])).includes('المحجوزة'));
  // لا تكلفة ولا سعر، والورقة بعرضها الحقيقي، وترقيم الصفحات للخادم
  for (const kind of ROLLS_REPORT_KINDS) assert.ok(!/تكلفة|سعر/.test(render(kind)), kind);
  assert.ok(!/body \{[^}]*max-width/.test(lot));
  assert.ok(lot.slice(0, 600).includes('data-page-label="صفحة"'));
}

// ── حفظ الإعدادات واستعادتها ──
{
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(), key: () => null, length: 0,
  } as Storage;
  assert.deepEqual(loadRollsReportSettings(), { kind: 'detail', orientation: 'landscape' }, 'افتراضي أول استخدام');
  saveRollsReportSettings({ kind: 'summary', orientation: 'portrait' });
  assert.deepEqual(loadRollsReportSettings(), { kind: 'summary', orientation: 'portrait' }, 'تُستعاد بعد الحفظ');
  for (const kind of ROLLS_REPORT_KINDS) { saveRollsReportSettings({ kind, orientation: 'landscape' }); assert.equal(loadRollsReportSettings().kind, kind); }
  store.set([...store.keys()][0], '{"kind":"x","orientation":"y"}');
  assert.deepEqual(loadRollsReportSettings(), { kind: 'detail', orientation: 'landscape' }, 'قيم تالفة ← الافتراضي');
}

console.log('rollsReportModel tests passed');

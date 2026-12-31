import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('bulk sale from entry screens: creates a DRAFT unpriced sales invoice (no validation error), reserves rolls, appears in pricing queue', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'bs_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { finalizeIntakeOperation } = await import('./intakeOperationService.js');
    const { createDraftSalesInvoiceForRolls } = await import('./draftSaleFromRollsService.js');
    const { listPricingQueue } = await import('./pricingQueueService.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'BS','مصر','EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'u','x')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S','s')", [sup, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C','عميل')", [cust, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','w')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','POPLIN')", [item, co]);
    // قاعدة وحدة البيع: توب الوزن يلزمه صنف بالكيلو (صنف بالمتر + توب وزن ممنوع بيعه)
    const itemKg = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,unit) VALUES ($1,$2,'I2','POPLIN KG','kg')", [itemKg, co]);
    await q("INSERT INTO currencies(code,name,symbol,is_active) VALUES ('EGP','EGP','E',true) ON CONFLICT (code) DO NOTHING");
    // توب الوزن كميته هي وزنه كما تحفظه شاشات الإدخال؛ وتوب المتر له وزن معروف أيضاً، فلا يُباع به
    const mkOp = async (type: string) => (await q("INSERT INTO intake_operations(company_id,order_no,supplier_id,warehouse_id,action_type,status) VALUES ($1,$2,$3,$4,$5,'DRAFT') RETURNING id", [co, 'IN' + randomUUID().slice(0, 6), sup, wh, type]))[0].id as string;
    const roll = async (op: string, bc: string, len: number, basis = 'LENGTH', itemId = item) => (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status,intake_operation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,'AVAILABLE',$8) RETURNING id", [co, bc, itemId, wh, len, basis === 'WEIGHT' ? len : 24.75, basis, op]))[0].id as string;

    // STOCK: توب بالمتر مباع (بلا سعر — كان يسبب «بيانات الفاتورة غير صالحة») + توب بالوزن مباع + توب يبقى للمخزون
    const op1 = await mkOp('STOCK');
    const a = await roll(op1, 'A1', 110), b = await roll(op1, 'A2', 50, 'WEIGHT', itemKg), c = await roll(op1, 'A3', 30);
    const r1 = await finalizeIntakeOperation(client, co, user, op1, { customerId: cust, lines: [{ rollId: a }, { rollId: b, unitPrice: 0 }] });
    assert.ok(r1.salesInvoice, 'أُنشئت فاتورة');
    const inv = (await q('SELECT document_status, total_amount::float t FROM sales_invoices WHERE id=$1', [r1.salesInvoice!.id]))[0];
    assert.deepEqual([inv.document_status, inv.t], ['DRAFT', 0], 'مسودة بلا أسعار');
    const lines = await q('SELECT unit, commodity_type, quantity::float qty, unit_price::float p FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY quantity DESC', [r1.salesInvoice!.id]);
    assert.deepEqual(lines.map((l) => [l.unit, l.qty, l.p]), [['meter', 110, 0], ['kg', 50, 0]], 'المتر بالمتر والوزن بالكيلو');
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [a]))[0].status, 'RESERVED', 'التوب محجوز للمسودة');
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [c]))[0].status, 'AVAILABLE');
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [r1.dispatchSlip!.id]))[0].n, 1, 'الإرسالية بالتوب غير المباع فقط');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE source_type='SALES_INVOICE'"))[0].n, 0, 'لا قيد قبل الاعتماد');
    // اللوط المحفوظ على التوب يصل لسطر الفاتورة (كشف/طباعة)
    await q("UPDATE fabric_rolls SET lot_no='LOT7' WHERE id=$1", [a]);
    const { getSalesInvoiceById } = await import('./salesInvoiceService.js');
    const full = await getSalesInvoiceById(client, co, r1.salesInvoice!.id);
    assert.ok(full!.lines.some((l) => l.roll_lot_no === 'LOT7'), 'roll_lot_no في سطر البيع');
    // بيانات الكشف الأساسية (اسم الخامة/الباركود) تصل من التوب نفسه لأن المسودة لا تحمل metadata
    const ln = full!.lines.find((l) => l.roll_lot_no === 'LOT7')!;
    assert.ok(String(ln.roll_barcode ?? '').length > 0, 'roll_barcode');
    assert.ok(String(ln.roll_item_name ?? '').length > 0, 'roll_item_name');
    const queue = await listPricingQueue(client, co);
    // C-011: البيع المباشر أو الجماعي بلا سعر ينتظر التسعير من نفسه، بلا «إرسال للمحاسب»
    assert.ok(queue.items.some((i) => i.kind === 'SALES' && i.id === r1.salesInvoice!.id), 'مسودة بيع بلا سعر تظهر في طلبات التسعير');
    // تسعير المسودة غير المسعّرة: الإجمالي = كمية × سعر، لا قيد ولا تغيير بالمخزون/الكمية، والحالة تبقى مسودة
    const { applyInvoicePriceEdit } = await import('./invoicePriceEditService.js');
    const ids = (await q('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY quantity DESC', [r1.salesInvoice!.id])).map((x) => x.id as string);
    await applyInvoicePriceEdit(client, co, user, 'SALES', r1.salesInvoice!.id, [{ lineId: ids[0], unitPrice: 2 }, { lineId: ids[1], unitPrice: 4 }], 'test');
    const priced = (await q('SELECT document_status, total_amount::float t FROM sales_invoices WHERE id=$1', [r1.salesInvoice!.id]))[0];
    assert.deepEqual([priced.document_status, priced.t], ['DRAFT', 110 * 2 + 50 * 4], 'إجمالي المسودة بعد التسعير');
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [a]))[0].status, 'RESERVED', 'التسعير لا يغيّر حالة التوب');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE source_type='SALES_INVOICE'"))[0].n, 0, 'لا قيد بالتسعير قبل الاعتماد');
    // تسعير شامل: حسم 10% + ضريبة ثابتة 10 + بيع نقدي ثم آجل — على المسودة نفسها دون قيد أو تغيير مخزون
    const { applyDraftSalesPricing } = await import('./salesInvoiceDraftPricingService.js');
    const pid = r1.salesInvoice!.id;
    const full1 = await applyDraftSalesPricing(client, co, user, pid, { lines: [{ lineId: ids[0], unitPrice: 2 }, { lineId: ids[1], unitPrice: 4 }], discount: { mode: 'PERCENT', value: 10 }, tax: { mode: 'FIXED', value: 10 }, saleType: 'cash' });
    assert.deepEqual([full1.subtotal, full1.discountTotal, full1.taxTotal, full1.total, full1.paid], [420, 42, 10, 388, 388]);
    const hdr = (await q('SELECT document_status st, payment_status ps, remaining_amount::float rem FROM sales_invoices WHERE id=$1', [pid]))[0];
    assert.deepEqual([hdr.st, hdr.ps, hdr.rem], ['DRAFT', 'paid', 0]);
    const ls = await q('SELECT line_discount::float d, line_total::float t FROM sales_invoice_lines WHERE invoice_id=$1', [pid]);
    assert.equal(Math.round(ls.reduce((x, l) => x + l.d, 0) * 100) / 100, 42, 'الحسم موزَّع على البنود');
    assert.equal(Math.round(ls.reduce((x, l) => x + l.t, 0) * 100) / 100, 378, 'صافي البنود بعد الحسم');
    const cr = await applyDraftSalesPricing(client, co, user, pid, { lines: [], discount: { mode: 'FIXED', value: 0 }, tax: { mode: 'FIXED', value: 0 }, saleType: 'credit' });
    assert.deepEqual([cr.total, cr.paid, cr.remaining, cr.paymentStatus], [420, 0, 420, 'unpaid']);
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [a]))[0].status, 'RESERVED');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE source_type='SALES_INVOICE'"))[0].n, 0, 'لا قيد');
    await db.query('SAVEPOINT s2');
    await assert.rejects(applyDraftSalesPricing(client, co, user, pid, { lines: [], discount: { mode: 'PERCENT', value: 120 } }), /100/);
    await db.query('ROLLBACK TO SAVEPOINT s2');
    // PURCHASE: يدعم البيع الجماعي أيضاً
    const op2 = await mkOp('PURCHASE');
    const d = await roll(op2, 'B1', 40), e = await roll(op2, 'B2', 20);
    const r2 = await finalizeIntakeOperation(client, co, user, op2, { customerId: cust, lines: [{ rollId: d }] }, false);
    assert.ok(r2.salesInvoice && r2.dispatchSlip);
    // من أي شاشة أخرى: توب بعد حفظه
    const op3 = await mkOp('STOCK'); const f = await roll(op3, 'C1', 15);
    const inv3 = await createDraftSalesInvoiceForRolls(client, co, user, { customerId: cust, rolls: [{ rollId: f, unitPrice: 5 }], notes: 'x' });
    assert.equal((await q('SELECT total_amount::float t FROM sales_invoices WHERE id=$1', [inv3.id]))[0].t, 75);
    await db.query('SAVEPOINT s');
    await assert.rejects(createDraftSalesInvoiceForRolls(client, co, user, { customerId: cust, rolls: [{ rollId: f }], notes: 'x' }), /غير متاح/);
    await db.query('ROLLBACK TO SAVEPOINT s');
    void e;
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});

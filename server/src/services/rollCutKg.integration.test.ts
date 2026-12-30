import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('قص وبيع جزئي لتوب بالكيلو: يُخصم الكيلو فقط، التوب بالمتر لا يُقصّ بالكيلو، والمتر لا يختلط بالكيلو', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ck_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const client = db as unknown as import('pg').PoolClient;
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const { cutAndSellRoll } = await import('./rollCutService.js');
    const company = randomUUID(), user = randomUUID(), cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'CK','ck')", [company]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, company]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, company]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','مخزن')", [wh, company]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','قماش')", [item, company]);
    const kgItem = randomUUID(); // خامة بالكيلو لتوب الوزن (وحدة البيع من تعريف الخامة)
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,unit) VALUES ($1,$2,'I2','قماش كيلو','kg')", [kgItem, company]);
    const mk = async (bc: string, len: number, basis: string) => (await q(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status,entry_basis) VALUES ($1,$2,$3,$4,$5,4,'USD','AVAILABLE',$6) RETURNING id",
      [company, bc, basis === 'WEIGHT' ? kgItem : item, wh, len, basis]))[0].id as string;
    const kgRoll = await mk('K1', 50, 'WEIGHT'), mRoll = await mk('M1', 80, 'LENGTH');
    const base = { customerId: cust, currencyCode: 'USD', paidAmount: 0 };

    // الكيلو يُقصّ بالكيلو فقط، والمتر لا يُقصّ بالكيلو
    await assert.rejects(cutAndSellRoll(client, company, user, { ...base, originalRollId: kgRoll, cutLengthM: 10, unit: 'meter', unitPrice: 3 }), /بالكيلو/);
    await assert.rejects(cutAndSellRoll(client, company, user, { ...base, originalRollId: mRoll, cutLengthM: 10, unit: 'kg', unitPrice: 3 }), /بالمتر/);

    // قص مسعَّر بالكيلو: 12.5 كغ × 3 = 37.5
    const r = await cutAndSellRoll(client, company, user, { ...base, originalRollId: kgRoll, cutLengthM: 12.5, unit: 'kg', unitPrice: 3 });
    assert.equal(r.pricingStatus, 'PRICED'); assert.equal(r.originalRoll.remainingLengthM, 37.5);
    const roll = (await q('SELECT length_m::float l, status, entry_basis FROM fabric_rolls WHERE id=$1', [kgRoll]))[0];
    assert.deepEqual([roll.l, roll.status, roll.entry_basis], [37.5, 'AVAILABLE', 'WEIGHT']);
    const piece = (await q('SELECT length_m::float l, status, entry_basis FROM fabric_rolls WHERE id=$1', [r.cutPiece.id]))[0];
    assert.deepEqual([piece.l, piece.status, piece.entry_basis], [0, 'SOLD', 'WEIGHT']);
    const inv = (await q('SELECT total_amount::float t FROM sales_invoices WHERE id=$1', [r.invoice!.id]))[0];
    assert.equal(inv.t, 37.5);
    const ln = (await q('SELECT unit, quantity::float q FROM sales_invoice_lines WHERE invoice_id=$1', [r.invoice!.id]))[0];
    assert.deepEqual([ln.unit, ln.q], ['kg', 12.5]);
    // لا تزيد القطعة على الرصيد
    await assert.rejects(cutAndSellRoll(client, company, user, { ...base, originalRollId: kgRoll, cutLengthM: 99, unit: 'kg', unitPrice: 3 }), /أكبر/);

    // قص مؤجَّل التسعير بالكيلو ثم تسعيره: لا خصم ثانٍ
    const p = await cutAndSellRoll(client, company, user, { customerId: cust, originalRollId: kgRoll, cutLengthM: 7.5, unit: 'kg', deferPricing: true });
    assert.equal(p.pricingStatus, 'PENDING');
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [kgRoll]))[0].l, 30);
    const { priceRollCut } = await import('./rollCutService.js');
    const priced = await priceRollCut(client, company, user, { cutId: p.cutLogId, unitPrice: 4, currencyCode: 'USD', paidAmount: 0 } as never);
    assert.ok(priced);
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [kgRoll]))[0].l, 30, 'التسعير لا يخصم ثانية');
    const l2 = (await q('SELECT sl.id, sl.unit, sl.quantity::float q, sl.line_total::float t FROM sales_invoice_lines sl JOIN sales_invoices si ON si.id=sl.invoice_id WHERE si.invoice_no=$1', [(priced as { invoice: { invoiceNo: string } }).invoice.invoiceNo]))[0];
    assert.deepEqual([l2.unit, l2.q, l2.t], ['kg', 7.5, 30]);
    // مرتجع جزئي بالكيلو لسطر القص: تعود الكمية إلى القطعة المقصوصة لا التوب الأصلي (C-003، وبوحدة الكيلو بلا تحويل)
    const { applyReturnInvoiceInventory } = await import('./returnInvoiceStockService.js');
    const ret = await applyReturnInvoiceInventory(client, { companyId: company, userId: user, returnInvoiceId: randomUUID(), returnNo: 'R1', returnType: 'SALES_RETURN', lines: [{ fabricRollId: p.cutPiece.id, quantity: 5, unit: 'kg', originalSalesInvoiceLineId: String(l2.id) }] });
    assert.equal(ret.linesForCogs[0].quantityMeters, 5);
    const afterRetPiece = (await q('SELECT length_m::float l, status, entry_basis FROM fabric_rolls WHERE id=$1', [p.cutPiece.id]))[0];
    assert.deepEqual([afterRetPiece.l, afterRetPiece.status, afterRetPiece.entry_basis], [5, 'AVAILABLE', 'WEIGHT']);
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [kgRoll]))[0].l, 30, 'التوب الأصلي يبقى عند 30 كغ بعد إرجاع القطعة');
    // توب المتر لم يتأثر
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [mRoll]))[0].l, 80);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});

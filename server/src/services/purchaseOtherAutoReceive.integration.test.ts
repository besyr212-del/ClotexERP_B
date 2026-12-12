import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('purchase invoice (non via-warehouse): OTHER catalog line lands in the operating warehouse on confirm, shows as received, and void reverses it', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'po_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { createPurchaseInvoice, confirmPurchaseInvoice, voidPurchaseInvoice } = await import('./purchaseInvoiceService.js');
    const { listReceivingInvoices } = await import('./purchaseReceivingService.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), wh = randomUUID(), cat = randomUUID();
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'PO','مصر','EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [sup, co]);
    await q("INSERT INTO operating_warehouses(id,company_id,name) VALUES ($1,$2,'مواد البوش')", [wh, co]);
    await q("INSERT INTO purchase_catalog_items(id,company_id,material_kind,name,default_unit,operating_warehouse_id) VALUES ($1,$2,'OTHER','PVA1799','kg',$3)", [cat, co, wh]);

    const pur = await createPurchaseInvoice(client, co, user, {
      invoiceNo: 'x', invoiceDate: '2026-12-09', supplierId: sup, currencyCode: 'EGP', convertToUsd: false, receiveViaWarehouse: false,
      subtotal: 19125, discountTotal: 0, taxTotal: 0, totalAmount: 19125, paidAmount: 0, remainingAmount: 19125,
      lines: [{ description: 'PVA1799', quantity: 125, unit: 'kg', unitPrice: 153, lineDiscount: 0, lineTax: 0, lineTotal: 19125, catalogItemId: cat, materialKind: 'OTHER', metadata: { materialKind: 'OTHER', operatingWarehouseId: wh } }],
      confirm: false,
    } as never);
    await confirmPurchaseInvoice(client, co, user, pur.id);

    assert.equal(Number((await q('SELECT quantity FROM operating_stock WHERE warehouse_id=$1 AND catalog_item_id=$2', [wh, cat]))[0].quantity), 125, 'دخلت المستودع التشغيلي');
    assert.equal((await q('SELECT count(*)::int n FROM yarn_lots'))[0].n, 0, 'لا دفعة خيط في مستودع الأقمشة');
    const rec = await listReceivingInvoices(client, co, { id: pur.id });
    assert.equal(rec[0].lines[0].status, 'COMPLETE');
    assert.equal(rec[0].lines[0].received, 125);

    await voidPurchaseInvoice(client, co, user, pur.id);
    assert.equal(Number((await q('SELECT quantity FROM operating_stock WHERE warehouse_id=$1 AND catalog_item_id=$2', [wh, cat]))[0].quantity), 0, 'الإلغاء يعكس الاستلام');
    assert.equal((await q("SELECT status FROM purchase_receipts WHERE invoice_id=$1", [pur.id]))[0].status, 'CANCELLED');

    // مادة بلا مستودع افتراضي ولا مستودع بالبند: الاعتماد يُرفض ولا تُنشأ دفعة خيط
    const cat2 = randomUUID();
    await q("INSERT INTO purchase_catalog_items(id,company_id,material_kind,name,default_unit) VALUES ($1,$2,'OTHER','مادة بلا مستودع','kg')", [cat2, co]);
    const pur2 = await createPurchaseInvoice(client, co, user, {
      invoiceNo: 'y', invoiceDate: '2026-12-09', supplierId: sup, currencyCode: 'EGP', convertToUsd: false, receiveViaWarehouse: false,
      subtotal: 800, discountTotal: 0, taxTotal: 0, totalAmount: 800, paidAmount: 0, remainingAmount: 800,
      lines: [{ description: 'مادة بلا مستودع', quantity: 25, unit: 'kg', unitPrice: 32, lineDiscount: 0, lineTax: 0, lineTotal: 800, catalogItemId: cat2, materialKind: 'OTHER', metadata: { materialKind: 'OTHER' } }],
      confirm: false,
    } as never);
    await q('SAVEPOINT g');
    await assert.rejects(() => confirmPurchaseInvoice(client, co, user, pur2.id), /حدّد المستودع التشغيلي/);
    await q('ROLLBACK TO SAVEPOINT g');
    assert.equal((await q('SELECT count(*)::int n FROM yarn_lots'))[0].n, 0, 'لا دفعة خيط بديلة');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

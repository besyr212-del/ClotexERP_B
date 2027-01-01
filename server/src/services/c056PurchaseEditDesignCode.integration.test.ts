import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { buildInvoiceFormLineDraftsFromDbLines } from '../../../src/lib/invoiceDbMappers.js';
import { createPurchaseInvoiceFromDispatchSlip } from './intakeDispatchSlipService.js';
import { getPurchaseInvoiceById, updatePurchaseInvoiceConfirmed } from './purchaseInvoiceService.js';

test('C-056: purchase invoice created from dispatch slip keeps design code in edit form and on confirmed re-save', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'c056_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(f, dir), 'utf8'));
    }

    const client = db as unknown as pg.PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), wh = randomUUID();
    const itemId = randomUUID(), colorId = randomUUID(), rollId = randomUUID(), opId = randomUUID(), slipId = randomUUID();

    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'TR','تركيا','USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد أقمشة')", [sup, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'W1','مستودع جاهز','FINISHED')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,supplier_code,fabric_stage,is_active) VALUES ($1,$2,'ROYAL OXFORD','1657-FIN','1657','FINISHED',true)", [itemId, co]);
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'كحلي','V2')", [colorId, co]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,entry_basis,status) VALUES ($1,$2,'R056-1',$3,$4,$5,50,'LENGTH','AVAILABLE')", [rollId, co, itemId, colorId, wh]);
    await q("INSERT INTO intake_operations(id,company_id,order_no,action_type,warehouse_id,supplier_id,status) VALUES ($1,$2,'OP-056','PURCHASE',$3,$4,'COMPLETED')", [opId, co, wh, sup]);
    await q("INSERT INTO intake_dispatch_slips(id,company_id,intake_operation_id,slip_no,slip_type,warehouse_id,supplier_id) VALUES ($1,$2,$3,'DS-056','PURCHASE',$4,$5)", [slipId, co, opId, wh, sup]);
    await q("INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id,unit_price,line_total,price_basis,billable_qty) VALUES ($1,$2,4,200,'METER',50)", [slipId, rollId]);

    const inv = await createPurchaseInvoiceFromDispatchSlip(client, co, user, slipId);
    const loaded = (await getPurchaseInvoiceById(db as never, co, inv.id))!;
    const drafts = buildInvoiceFormLineDraftsFromDbLines(loaded.lines);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].dsamNumber, '1657', 'Newly posted dispatch-slip purchase invoice must show design code 1657');

    // Simulate a legacy dispatch-slip purchase invoice whose stored metadata had no designCode
    await q("UPDATE purchase_invoice_lines SET metadata='{}'::jsonb WHERE invoice_id=$1", [inv.id]);
    const legacyLoaded = (await getPurchaseInvoiceById(db as never, co, inv.id))!;
    const legacyDrafts = buildInvoiceFormLineDraftsFromDbLines(legacyLoaded.lines);
    assert.equal(legacyDrafts[0].dsamNumber, '1657', 'Legacy dispatch-slip purchase invoice must also resolve design code 1657');

    // Re-save confirmed purchase invoice (e.g. changing unit price from 4 to 5) and verify item_id and designCode stay intact
    await updatePurchaseInvoiceConfirmed(client, co, user, inv.id, {
      invoiceNo: inv.invoiceNo,
      invoiceDate: '2026-12-30',
      supplierId: sup,
      warehouseId: wh,
      currencyCode: 'USD',
      subtotal: 250,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 250,
      paidAmount: 0,
      remainingAmount: 250,
      lines: legacyDrafts.map((d) => ({
        fabricRollId: d.internalRollId,
        description: d.materialName,
        quantity: Number(d.length),
        unit: d.unit,
        unitPrice: 5,
        lineDiscount: 0,
        lineTax: 0,
        lineTotal: Number(d.length) * 5,
        metadata: {
          materialName: d.materialName,
          designCode: d.dsamNumber,
          colorName: d.colorName,
          colorCode: d.colorCode,
          shownColorName: d.shownColor.name,
          shownColorCode: d.shownColor.code,
        },
      })),
    });

    const [rollAfter] = await q('SELECT item_id FROM fabric_rolls WHERE id=$1', [rollId]);
    assert.equal(rollAfter.item_id, itemId, 'Re-saving must preserve the original roll item_id without creating a duplicate item');
    const afterResaveDrafts = buildInvoiceFormLineDraftsFromDbLines((await getPurchaseInvoiceById(db as never, co, inv.id))!.lines);
    assert.equal(afterResaveDrafts[0].dsamNumber, '1657', 'Design code must remain 1657 after re-saving');

    await db.query('ROLLBACK');
  } finally {
    await db.end();
  }
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('editing a confirmed purchase matched to an external job keeps the match in step with the lines', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'pm_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { createPurchaseInvoice, confirmPurchaseInvoice, updatePurchaseInvoiceConfirmed, updatePurchaseInvoiceDraft, voidPurchaseInvoice } = await import('./purchaseInvoiceService.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), wh = randomUUID(), item = randomUUID(), sentRoll = randomUUID();
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'PM','سوريا','USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مصبغة')", [sup, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','مخزن')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','قماش')", [item, co]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,'R1',$3,$4,100,'AVAILABLE')", [sentRoll, co, item, wh]);
    const prep = randomUUID();
    await q("INSERT INTO external_job_preparation_types(id,company_id,name) VALUES ($1,$2,'صباغة')", [prep, co]);
    const [jobA, jobB, lineA, lineB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const [id, no, date] of [[jobA, 'J1', '2026-12-01'], [jobB, 'J2', '2026-12-02']]) {
      await q("INSERT INTO external_jobs(id,company_id,job_no,job_kind,supplier_id,sent_date,fabric_stage,preparation_type_id,source_warehouse_id,supplier_order_no) VALUES ($1,$2,$3,'PROCESSING',$4,$5,'RAW',$6,$7,$8)", [id, co, no, sup, date, prep, wh, Number(no.slice(1))]);
    }
    for (const [id, job, sent] of [[lineA, jobA, 40], [lineB, jobB, 100]]) {
      await q('INSERT INTO external_job_lines(id,company_id,job_id,roll_id,sent_item_id,sent_length_m) VALUES ($1,$2,$3,$4,$5,$6)', [id, co, job, sentRoll, item, sent]);
    }
    let rollId: string | undefined;
    const body = (quantity: number, price = 2) => ({
      invoiceNo: 'x', invoiceDate: '2026-12-09', supplierId: sup, warehouseId: wh, currencyCode: 'USD',
      subtotal: quantity * price, discountTotal: 0, taxTotal: 0, totalAmount: quantity * price, paidAmount: 0, remainingAmount: quantity * price,
      lines: [{ fabricRollId: rollId, description: 'قماش', quantity, unit: 'meter' as const, unitPrice: price, lineDiscount: 0, lineTax: 0, lineTotal: quantity * price, metadata: { materialName: 'قماش', designCode: 'I1' } }],
    });
    const inv = await createPurchaseInvoice(client, co, user, { ...body(30), confirm: false } as never);
    await confirmPurchaseInvoice(client, co, user, inv.id);
    rollId = (await q('SELECT fabric_roll_id FROM purchase_invoice_lines WHERE invoice_id=$1', [inv.id]))[0].fabric_roll_id;
    const books = async () => {
      const [gl] = await q('SELECT COALESCE(sum(l.debit),0)::float d, COALESCE(sum(l.credit),0)::float c FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.company_id=$1', [co]);
      const [doc] = await q('SELECT pi.total_amount::float AS total, r.length_m::float AS length FROM purchase_invoices pi, fabric_rolls r WHERE pi.id=$1 AND r.id=$2', [inv.id, rollId]);
      return { diff: gl.d - gl.c, posted: gl.d > 0, ...doc };
    };
    const matched = async () => (await q('SELECT id, matched_length_m::float AS m FROM external_job_lines WHERE id = ANY($1::uuid[]) ORDER BY (id = $2) DESC', [[lineA, lineB], lineA])).map((r) => r.m);
    const rows = async () => Number((await q('SELECT COALESCE(sum(m.matched_length_m),0) s FROM external_job_line_matches m JOIN purchase_invoice_lines l ON l.id=m.purchase_invoice_line_id WHERE l.invoice_id=$1', [inv.id]))[0].s);
    assert.deepEqual(await matched(), [30, 0], 'التأكيد يطابق الأقدم أولاً');

    await updatePurchaseInvoiceConfirmed(client, co, user, inv.id, body(30, 3));
    assert.deepEqual(await matched(), [30, 0], 'تغيير السعر وحده لا يغيّر المطابقة');
    assert.deepEqual(await books(), { diff: 0, posted: true, total: 90, length: 30 });

    // تُغلق المهمة الأولى: تعديل الفاتورة لا يفقدها كميتها
    await q('UPDATE external_jobs SET lifecycle_closed_at=now() WHERE id=$1', [jobA]);
    await updatePurchaseInvoiceConfirmed(client, co, user, inv.id, body(50));
    assert.deepEqual(await matched(), [30, 20], 'القديم يبقى على سطره والزيادة على المفتوح');
    assert.equal(await rows(), 50);
    assert.deepEqual(await books(), { diff: 0, posted: true, total: 100, length: 50 });

    await updatePurchaseInvoiceConfirmed(client, co, user, inv.id, body(20));
    assert.deepEqual(await matched(), [20, 0], 'النقص يعيد الفرق للإرسالية');
    assert.equal(await rows(), 20);

    // إلغاء فاتورة مطابَقة يعيد كميتها مفتوحة على الإرسالية ولا يمس مطابقات غيرها
    const voided = await createPurchaseInvoice(client, co, user, { ...body(15), invoiceNo: 'v', lines: [{ ...body(15).lines[0], fabricRollId: undefined }], confirm: false } as never);
    await confirmPurchaseInvoice(client, co, user, voided.id);
    assert.deepEqual(await matched(), [20, 15]);
    await voidPurchaseInvoice(client, co, user, voided.id);
    assert.deepEqual(await matched(), [20, 0]);
    assert.equal((await q('SELECT 1 FROM external_job_line_matches WHERE purchase_invoice_id=$1', [voided.id])).length, 0);
    assert.equal(await rows(), 20);
    assert.equal((await books()).diff, 0);

    // تعديل المسودة يفك أي مطابقة قائمة ولا ينشئ جديدة
    const draft = await createPurchaseInvoice(client, co, user, { ...body(10), invoiceNo: 'y', lines: [{ ...body(10).lines[0], fabricRollId: undefined }], confirm: false } as never);
    const [draftLine] = await q('SELECT id FROM purchase_invoice_lines WHERE invoice_id=$1', [draft.id]);
    await q("INSERT INTO external_job_line_matches(company_id,external_job_line_id,match_type,purchase_invoice_id,purchase_invoice_line_id,matched_length_m) VALUES ($1,$2,'PURCHASE_INVOICE',$3,$4,10)", [co, lineB, draft.id, draftLine.id]);
    await q('UPDATE external_job_lines SET matched_length_m=10 WHERE id=$1', [lineB]);
    await updatePurchaseInvoiceDraft(client, co, user, draft.id, { ...body(12), lines: [{ ...body(12).lines[0], fabricRollId: undefined }] } as never);
    assert.deepEqual(await matched(), [20, 0]);

    // فاتورة بلا مطابقة لا تُنشأ لها مطابقة بالتعديل
    await q('DELETE FROM external_job_line_matches');
    await q('UPDATE external_job_lines SET matched_length_m=0');
    await updatePurchaseInvoiceConfirmed(client, co, user, inv.id, body(25));
    assert.deepEqual(await matched(), [0, 0]);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

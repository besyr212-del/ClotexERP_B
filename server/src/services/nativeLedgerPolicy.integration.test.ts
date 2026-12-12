import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** فرع مصر (عملته الافتراضية EGP): سعر الصرف المُدخَل (يدوياً) لا يحوّل القيد للدولار؛ فرع آخر يبقى على منطقه. */
test('native-ledger company (EGP): manual rate never converts the ledger; other branches unchanged', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'nl_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const client = db as unknown as import('pg').PoolClient;
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const { createSalesInvoice, confirmSalesInvoice } = await import('./salesInvoiceService.js');

    const mk = async (code: string, ccy: string) => {
      const company = randomUUID(), user = randomUUID(), cust = randomUUID();
      await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,$2,$2,$3)", [company, code, ccy]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,$3,'x','admin')", [user, company, 'u' + code]);
      await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, company]);
      return { company, user, cust };
    };
    const body = (cust: string, ccy: string) => ({
      invoiceNo: 'x', invoiceDate: '2026-11-10', customerId: cust, currencyCode: ccy, exchangeRateToUsd: 55, convertToUsd: true,
      subtotal: 5500, discountTotal: 0, taxTotal: 0, totalAmount: 5500, paidAmount: 0, remainingAmount: 5500,
      lines: [{ description: 'خدمة', quantity: 1, unit: 'meter', unitPrice: 5500, lineDiscount: 0, lineTax: 0, lineTotal: 5500 }], confirm: false,
    });

    // مصر: سعر يدوي 55 + convertToUsd=true ⇒ يبقى بالجنيه بلا معادل مخزَّن
    const eg = await mk('EG', 'EGP');
    const wh = randomUUID(), item = randomUUID(), roll = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','مخزن')", [wh, eg.company]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','قماش')", [item, eg.company]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status) VALUES ($1,$2,'R1',$3,$4,100,5,'USD','AVAILABLE')", [roll, eg.company, item, wh]);
    const b1 = body(eg.cust, 'EGP');
    b1.lines = [{ fabricRollId: roll, fabricItemId: item, description: 'قماش', quantity: 1, unit: 'meter', unitPrice: 5500, lineDiscount: 0, lineTax: 0, lineTotal: 5500 }] as never;
    const s1 = await createSalesInvoice(client, eg.company, eg.user, b1 as never);
    const r1 = (await q('SELECT usd_converted, total_amount, total_amount_usd FROM sales_invoices WHERE id=$1', [s1.id]))[0];
    assert.equal(r1.usd_converted, false);
    assert.equal(Number(r1.total_amount), 5500);
    assert.equal(Number(r1.total_amount_usd), 0);
    await confirmSalesInvoice(client, eg.company, eg.user, s1.id);
    const gl = await q(`SELECT jl.currency_code, SUM(jl.debit) d FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.source_type='SALES_INVOICE' AND je.source_id=$1 AND jl.party_type='CUSTOMER' GROUP BY 1`, [s1.id]);
    assert.equal(gl.length, 1);
    assert.equal(gl[0].currency_code, 'EGP');
    assert.equal(Number(gl[0].d), 5500, 'الذمم بالجنيه بالقيمة الكاملة (لا ÷55)');

    // استيراد كشف بعملة غير عملة الفرع مرفوض في مصر، ومقبول بالجنيه
    const { importLegacyStatementAsRealRecords } = await import('./customerLegacyImportService.js');
    const rows = [{ rowIndex: 1, headerRowIndex: 1, documentType: 'قيد', documentNo: 'J1', documentDate: '2026-01-12', credit: 0, debit: 500 }] as never;
    await assert.rejects(() => importLegacyStatementAsRealRecords(db as never, { companyId: eg.company, userId: null, customerId: eg.cust, fileName: 'a.xlsx', currencyCode: 'USD', rows }), /عملة هذا الفرع هي EGP/);
    const okImp = await importLegacyStatementAsRealRecords(db as never, { companyId: eg.company, userId: null, customerId: eg.cust, fileName: 'b.xlsx', currencyCode: 'EGP', rows });
    assert.equal(okImp.journalEntriesCreated, 1);

    // فرع آخر (سوريا SYP): السلوك السابق — الطلب الصريح بالتحويل يُنفَّذ
    const sy = await mk('SY', 'SYP');
    const s2 = await createSalesInvoice(client, sy.company, sy.user, { ...body(sy.cust, 'SYP'), exchangeRateToUsd: 100 } as never);
    const r2 = (await q('SELECT usd_converted FROM sales_invoices WHERE id=$1', [s2.id]))[0];
    assert.equal(r2.usd_converted, true);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

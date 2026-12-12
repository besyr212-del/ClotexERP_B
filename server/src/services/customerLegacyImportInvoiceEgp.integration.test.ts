import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** فواتير الكشف المستورد بالجنيه تُسجَّل وتُرحَّل بالجنيه (لا مكافئ دولار في القيد)، وعملة الملف المتعارضة تُرفض،
 * وفاتورة اختلف إجمالي رأسها عن بنودها تُسجَّل قيداً وتظهر بقائمة «سُجّلت كقيد»، ودفعة الاستيراد تُحفظ. */
test('legacy import: EGP invoices post in EGP, mismatch rejected, entries listed, batch saved', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'li_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), cust = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','وليد')", [cust, co]);

    const { importLegacyStatementAsRealRecords } = await import('./customerLegacyImportService.js');
    const base = { companyId: co, userId: null, customerId: cust, fileName: 'وليد.xlsx', currencyCode: 'EGP' };

    // 1) عملة ملف تخالف المختارة: يُرفض كله
    await assert.rejects(() => importLegacyStatementAsRealRecords(db as never, {
      ...base, fileName: 'x.xlsx',
      rows: [{ rowIndex: 1, headerRowIndex: 1, documentType: 'قيد', documentNo: 'J0', documentDate: '2026-01-01', debit: 10, credit: 0, currencyCode: 'USD' }] as never,
    }), /تخالف العملة المختارة/);

    // 2) فاتورة متطابقة (بنودها = رأسها) + فاتورة رأسها أكبر من بنودها (مثل 3493)
    const res = await importLegacyStatementAsRealRecords(db as never, {
      ...base,
      rows: [
        { rowIndex: 1, headerRowIndex: 1, documentType: 'فاتورة بيع', documentNo: '100', documentDate: '2026-02-01', debit: 1000, credit: 0 },
        { rowIndex: 2, headerRowIndex: 1, description: 'قماش أ', quantity: 10, unitPrice: 100, lineTotal: 1000, unit: 'متر' },
        { rowIndex: 3, headerRowIndex: 3, documentType: 'فاتورة بيع', documentNo: '3493', documentDate: '2026-02-02', debit: 701.5, credit: 0 },
        { rowIndex: 4, headerRowIndex: 3, description: 'قماش ب', quantity: 6, unitPrice: 100, lineTotal: 600, unit: 'متر' },
      ] as never,
    });
    assert.equal(res.invoicesCreated, 1, JSON.stringify(res.skipped));
    assert.equal(res.recordedAsEntries?.length, 1);
    assert.equal(res.recordedAsEntries?.[0].documentNo, '3493');
    assert.equal(res.recordedAsEntries?.[0].amount, 701.5);

    const inv = (await q(`SELECT currency_code, usd_converted, total_amount, total_amount_usd FROM sales_invoices WHERE company_id=$1`, [co]))[0];
    assert.equal(inv.currency_code, 'EGP');
    assert.equal(inv.usd_converted, false);
    assert.equal(Number(inv.total_amount), 1000);
    assert.equal(Number(inv.total_amount_usd), 0);
    // القيد بالجنيه وبنفس القيمة (لا ÷ سعر الصرف)
    const gl = await q(`SELECT jl.currency_code, jl.debit, jl.credit FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.company_id=$1 AND je.source_type='SALES_INVOICE'`, [co]);
    assert.ok(gl.length >= 2);
    for (const l of gl) assert.equal(l.currency_code, 'EGP');
    assert.equal(Math.max(...gl.map((l) => Number(l.debit))), 1000);
    // لا سطر بغير الجنيه لهذا العميل إطلاقاً
    const other = await q(`SELECT 1 FROM journal_lines WHERE company_id=$1 AND currency_code<>'EGP' LIMIT 1`, [co]);
    assert.equal(other.length, 0);

    // 3) دفعة الاستيراد محفوظة بعملتها وملخصها
    assert.ok(res.batchId);
    const b = (await q(`SELECT currency_code, summary FROM customer_legacy_statement_batches WHERE id=$1`, [res.batchId]))[0];
    assert.equal(b.currency_code, 'EGP');
    assert.equal(b.summary.recordedAsEntries[0].documentNo, '3493');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

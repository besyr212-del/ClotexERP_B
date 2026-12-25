/**
 * N-0244 — اختبار PostgreSQL معزول للملاحظات الحسابية:
 * 1) فاتورة 100 USD + قيد يدوي 150,000 SYP (بسعر 15,000 SYP لكل 1 USD) ← الرصيد الموحد 110.00 USD للعميل والمورد (لا 150,100).
 * 2) غياب سعر الصرف لعملة غير USD ← رفض صريح (MISSING_EXCHANGE_RATE) بلا افتراض سعر 1 أو إسقاط الصف.
 * 3) الحالة التاريخية لجميع انتقالات الشيكات: مستلم → مودع بتاريخ 15 ديسمبر (مستلم في 10 ديسمبر، مودع في 16 ديسمبر) في الملخص ووصف الحركة.
 * 4) شيك مورد صادر (PAID_OUT) → محصَّل (CLEARED) بتاريخ 15 ديسمبر (صادر قيد الصرف في 10 ديسمبر، محصَّل في 16 ديسمبر) في الملخص ووصف الحركة.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0244 FX conversion on journals & full historical cheque transitions', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const stmtSvc = await import('../services/partyStatementService.js');
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n244fx_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    stmtSvc.__setStatementDbForTests(db as never);
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), coNoRate = randomUUID();
    const cust = randomUUID(), supp = randomUUID(), custNR = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_language,default_currency_code) VALUES ($1,'SY','CLOTEX SY',true,'ar','USD'),($2,'SY2','NO RATE',true,'ar','USD')", [co, coNoRate]);
    const { ensureCompanyInvoiceGlAccounts } = await import('../services/glCoaService.js');
    await ensureCompanyInvoiceGlAccounts(fakeClient as never, co);
    await ensureCompanyInvoiceGlAccounts(fakeClient as never, coNoRate);

    // SYP = 15,000 per 1 USD in co (NO SYP rate in coNoRate)
    await q("INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,currency_name_en,currency_symbol,exchange_rate_to_usd,is_base,is_active) VALUES ($1,'SYP','ليرة سورية','SYP','ل.س',15000,false,true) ON CONFLICT (company_id,currency_code) DO UPDATE SET exchange_rate_to_usd=15000, is_active=true", [co]);
    await q("DELETE FROM exchange_rates WHERE company_id=$1 AND currency_code='SYP'", [coNoRate]);

    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل مختلط'),($3,$4,'CNR','عميل بلا سعر')", [cust, co, custNR, coNoRate]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد مختلط')", [supp, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES ($1,$2,'B1','صندوق','USD')", [box, co]);

    const glCo = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 LIMIT 1", [co]))[0].id;
    const glNR = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 LIMIT 1", [coNoRate]))[0].id;

    // 1) Customer: 100 USD sales invoice + 150,000 SYP manual journal debit => MUST equal 110.00 USD
    await q("INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,total_amount,total_amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'SI-100',$3,'2026-12-01','CONFIRMED','USD',100,100,1)", [randomUUID(), co, cust]);
    const jeC = randomUUID();
    await q("INSERT INTO journal_entries(id,company_id,entry_no,entry_date,source_type,description,status) VALUES ($1,$2,'JE-C1','2026-12-02','MANUAL','قيد سوري','POSTED')", [jeC, co]);
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,description,debit,credit,currency_code) VALUES ($1,$2,1,$3,'CUSTOMER',$4,'قيد سوري',150000,0,'SYP')", [co, jeC, glCo, cust]);
    const stC = await stmtSvc.getCustomerStatement(co, cust, { fromDate: '2026-12-01', toDate: '2026-12-31' });
    assert.equal(Number(stC.totals.closingBalance.toFixed(2)), 110, `expected 110 USD, got ${stC.totals.closingBalance}`);
    assert.equal(stC.rows.length, 2);

    // 2) Supplier: 100 USD purchase invoice + 150,000 SYP manual journal credit => MUST equal 110.00 USD
    await q("INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,invoice_date,document_status,currency_code,total_amount,total_amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'PI-100',$3,'2026-12-01','CONFIRMED','USD',100,100,1)", [randomUUID(), co, supp]);
    const jeS = randomUUID();
    await q("INSERT INTO journal_entries(id,company_id,entry_no,entry_date,source_type,description,status) VALUES ($1,$2,'JE-S1','2026-12-02','MANUAL','قيد سوري','POSTED')", [jeS, co]);
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,description,debit,credit,currency_code) VALUES ($1,$2,1,$3,'SUPPLIER',$4,'قيد سوري',0,150000,'SYP')", [co, jeS, glCo, supp]);
    const stS = await stmtSvc.getSupplierStatement(co, supp, { fromDate: '2026-12-01', toDate: '2026-12-31' });
    assert.equal(Number(stS.totals.closingBalance.toFixed(2)), 110, `expected 110 USD, got ${stS.totals.closingBalance}`);
    assert.equal(stS.rows.length, 2);

    // 3) Missing SYP rate => explicit error (NO rate=1 assumption, NO silent drop)
    const jeNR = randomUUID();
    await q("INSERT INTO journal_entries(id,company_id,entry_no,entry_date,source_type,description,status) VALUES ($1,$2,'JE-NR','2026-12-02','MANUAL','بلا سعر','POSTED')", [jeNR, coNoRate]);
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,description,debit,credit,currency_code) VALUES ($1,$2,1,$3,'CUSTOMER',$4,'بلا سعر',150000,0,'SYP')", [coNoRate, jeNR, glNR, custNR]);
    await assert.rejects(
      () => stmtSvc.getCustomerStatement(coNoRate, custNR, { fromDate: '2026-12-01', toDate: '2026-12-31' }),
      /MISSING_EXCHANGE_RATE|لعدم وجود سعر صرف/,
    );

    // 4) Customer cheque: RECEIVED on Dec 1, DEPOSITED on Dec 15
    const rvId = randomUUID(), chkId = randomUUID();
    await q("INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'RV-DEP','RECEIPT','2026-12-01','CUSTOMER',$3,'عميل مختلط',50,'USD','CONFIRMED',50,1)", [rvId, co, cust]);
    await q("INSERT INTO checks(id,company_id,check_no,bank_name,amount,currency_code,due_date,status) VALUES ($1,$2,'CH-DEP','بنك',50,'USD','2026-12-30','DEPOSITED')", [chkId, co]);
    await q("INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code,check_id) VALUES ($1,$2,$3,'CHECK',50,'USD',$4)", [co, rvId, box, chkId]);
    await q("INSERT INTO check_status_history(check_id,from_status,to_status,changed_at) VALUES ($1,'RECEIVED','DEPOSITED','2026-12-15T09:00:00Z')", [chkId]);

    const cDec10 = await stmtSvc.getCustomerStatement(co, cust, { fromDate: '2026-12-01', toDate: '2026-12-10' });
    assert.equal(cDec10.pendingChecks[0].status, 'RECEIVED');
    assert.match(cDec10.rows.find((r) => r.documentNo === 'RV-DEP')!.description, /مستلم/);
    assert.equal(Number(cDec10.totals.closingBalance.toFixed(2)), 60); // 110 - 50 (direct deduction policy unchanged!)

    const cDec16 = await stmtSvc.getCustomerStatement(co, cust, { fromDate: '2026-12-01', toDate: '2026-12-16' });
    assert.equal(cDec16.pendingChecks[0].status, 'DEPOSITED');
    assert.match(cDec16.rows.find((r) => r.documentNo === 'RV-DEP')!.description, /مودع بالبنك/);
    assert.equal(Number(cDec16.totals.closingBalance.toFixed(2)), 60);

    // 5) Supplier cheque: PAID_OUT on Dec 1, CLEARED on Dec 15
    const pvId = randomUUID(), schkId = randomUUID();
    await q("INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'PV-CLR','PAYMENT','2026-12-01','SUPPLIER',$3,'مورد مختلط',40,'USD','CONFIRMED',40,1)", [pvId, co, supp]);
    await q("INSERT INTO checks(id,company_id,check_no,bank_name,amount,currency_code,due_date,status) VALUES ($1,$2,'SCH-CLR','بنك',40,'USD','2026-12-30','CLEARED')", [schkId, co]);
    await q("INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code,check_id) VALUES ($1,$2,$3,'CHECK',40,'USD',$4)", [co, pvId, box, schkId]);
    await q("INSERT INTO check_status_history(check_id,from_status,to_status,changed_at) VALUES ($1,'PAID_OUT','CLEARED','2026-12-15T10:00:00Z')", [schkId]);

    const sDec10 = await stmtSvc.getSupplierStatement(co, supp, { fromDate: '2026-12-01', toDate: '2026-12-10' });
    assert.equal(sDec10.pendingChecks.length, 1);
    assert.equal(sDec10.pendingChecks[0].status, 'PAID_OUT');
    assert.match(sDec10.rows.find((r) => r.documentNo === 'PV-CLR')!.description, /صادر قيد الصرف/);
    assert.equal(Number(sDec10.totals.closingBalance.toFixed(2)), 70); // 110 - 40

    const sDec16 = await stmtSvc.getSupplierStatement(co, supp, { fromDate: '2026-12-01', toDate: '2026-12-16' });
    assert.equal(sDec16.pendingChecks.length, 0);
    assert.match(sDec16.rows.find((r) => r.documentNo === 'PV-CLR')!.description, /محصَّل/);
    assert.equal(Number(sDec16.totals.closingBalance.toFixed(2)), 70);

    console.log('FX_CHECKS_RESULTS:', JSON.stringify({
      customerClosing100UsdPlus150kSyp: Number(stC.totals.closingBalance.toFixed(2)),
      supplierClosing100UsdPlus150kSyp: Number(stS.totals.closingBalance.toFixed(2)),
      customerDec10Check: cDec10.pendingChecks[0].status,
      customerDec16Check: cDec16.pendingChecks[0].status,
      supplierDec10Check: sDec10.pendingChecks[0].status,
      supplierDec16PendingCount: sDec16.pendingChecks.length,
    }));
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

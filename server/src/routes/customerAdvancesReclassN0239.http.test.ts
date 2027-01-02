import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const MIGRATIONS_DIR = new URL('../db/migrations/', import.meta.url);

async function runMigrations(client: pg.Client) {
  for (const file of (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, MIGRATIONS_DIR), 'utf8'));
  }
}

test('N-0239 customer advances & GL reconciliation across EG/SY/TR, edits, voids, returns, discounts, opening balances, and cashboxes', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const { __setStatementDbForTests, getCustomerStatement } = await import('../services/partyStatementService.js');

  try {
    await db.query('BEGIN');
    const schema = 'n0239_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runMigrations(db);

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
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    __setStatementDbForTests(db as never);

    const q = async <T extends Record<string, any> = Record<string, any>>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const { getPartyBalances } = await import('../services/partyBalancesService.js');
    const { getTrialBalanceReport } = await import('../services/accountingReportsService.js');
    const { postCustomerOpeningBalance } = await import('../services/customerOpeningBalanceService.js');
    const { insertBalancedJournal } = await import('../services/glPostingService.js');
    const { ensureCompanyInvoiceGlAccounts, ensureCompanyOpeningBalanceGlAccount, getGlAccountIdByKey } = await import('../services/glCoaService.js');

    const app = await buildApp();

    // ─── إعداد الفروع الثلاثة (مصر EGP، سوريا USD، تركيا TRY/USD) ───
    const eg = randomUUID(), sy = randomUUID(), tr = randomUUID();
    const uEg = randomUUID(), uSy = randomUUID(), uTr = randomUUID();
    await q(`INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','مصر',true,'EGP'),($2,'SY','سوريا',true,NULL),($3,'TR','تركيا',true,NULL)`, [eg, sy, tr]);
    await q(`INSERT INTO currencies(code,name) VALUES ('EGP','جنيه'),('TRY','ليرة تركية') ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm_eg','x','admin',true),($3,$4,'adm_sy','x','admin',true),($5,$6,'adm_tr','x','admin',true)`, [uEg, eg, uSy, sy, uTr, tr]);
    for (const [cid] of [[eg], [sy], [tr]]) {
      await setCompanyActivationStatus(fakeClient as never, cid, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    }
    const tokEg = signAuthToken({ sub: uEg, companyId: eg, username: 'adm_eg', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokSy = signAuthToken({ sub: uSy, companyId: sy, username: 'adm_sy', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokTr = signAuthToken({ sub: uTr, companyId: tr, username: 'adm_tr', role: 'admin', permissions: [], isPlatformAdmin: false });

    const call = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as never });

    const glAccountNet = async (companyId: string, customerId: string, systemKey: string, currency: string) =>
      Number(
        (
          await q(
            `SELECT COALESCE(SUM(jl.debit - jl.credit),0)::float AS n
             FROM journal_lines jl
             JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id
             JOIN gl_accounts ga ON ga.id=jl.gl_account_id AND ga.company_id=jl.company_id
             WHERE jl.company_id=$1 AND je.status='POSTED' AND jl.party_type='CUSTOMER' AND jl.party_id=$2
               AND ga.system_key=$3 AND COALESCE(NULLIF(UPPER(TRIM(jl.currency_code)),''),'USD')=$4`,
            [companyId, customerId, systemKey, currency],
          )
        )[0].n,
      ) || 0;

    const assertCustomerReconciled = async (
      companyId: string,
      customerId: string,
      currency: string,
      expectedSignedBalance: number, // موجب = مدين علينا له، سالب = دائن (رصيد له)
      expectedHold = 0,
      label = '',
    ) => {
      const ar = await glAccountNet(companyId, customerId, 'GL_AR', currency);
      const adv = -(await glAccountNet(companyId, customerId, 'GL_CUSTOMER_ADVANCES', currency)) || 0; // دائن 2196 كرقم موجب
      const glNet = Math.round((ar - adv) * 100) / 100;
      const expectedAdvTarget = expectedSignedBalance < 0 ? Math.max(0, Math.round((-expectedSignedBalance - expectedHold) * 100) / 100) : 0;
      const expectedAr = Math.round((expectedSignedBalance + expectedAdvTarget) * 100) / 100;

      assert.equal(glNet, expectedSignedBalance, `${label} GL net (1120+2196) mismatch`);
      assert.equal(Math.round(adv * 100) / 100, expectedAdvTarget, `${label} GL 2196 mismatch`);
      assert.equal(Math.round(ar * 100) / 100, expectedAr, `${label} GL 1120 mismatch`);
      assert.ok(adv >= -0.005, `${label} GL 2196 liability must never go negative debit`);

      const pb = await getPartyBalances(db as never, companyId, 'CUSTOMER', {});
      const row = pb.rows.find((r) => r.id === customerId)?.currencies.find((c) => c.currency === currency);
      const pbBal = row ? Math.round(row.balance * 100) / 100 : 0;
      assert.equal(pbBal, expectedSignedBalance, `${label} partyBalances mismatch`);

      const stm = await getCustomerStatement(companyId, customerId, { currency });
      const stmBal = Math.round(stm.totals.closingBalance * 100) / 100;
      assert.equal(stmBal, expectedSignedBalance, `${label} customerStatement mismatch`);

      const tb = await getTrialBalanceReport(companyId, { currency });
      for (const t of tb.totals) assert.equal(t.balanced, true, `${label} trial balance unbalanced for ${t.currency}`);
    };

    // ═══════════════════════════════════════════════════════════════
    // 1. فرع مصر (EGP أصلية بلا تحويل للدولار): دفعة مقدمة -> فاتورة -> تعديل سعر (حتى الصفر وفوقه) -> تعديل فاتورة -> إلغاء ورفض إعادة اعتماد -> مرتجع وإلغاء -> حسم وإلغاء -> إلغاء سند
    // ═══════════════════════════════════════════════════════════════
    const custEg = randomUUID(), whEg = randomUUID(), itemEg = randomUUID(), cashEg = randomUUID();
    const rEg1 = randomUUID(), rEg2 = randomUUID(), rEg3 = randomUUID();
    await q(`INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C-EG','عميل مصر')`, [custEg, eg]);
    await q(`INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W-EG','مخزن مصر')`, [whEg, eg]);
    await q(`INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'F-EG','قطن مصري')`, [itemEg, eg]);
    await q(`INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'CB-EG','خزينة مصر','EGP',0,'CASH')`, [cashEg, eg]);
    await q(
      `INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status) VALUES
       ($1,$2,'EG-R1',$3,$4,100,10,'USD','AVAILABLE'),
       ($5,$2,'EG-R2',$3,$4,100,10,'USD','AVAILABLE'),
       ($6,$2,'EG-R3',$3,$4,100,10,'USD','AVAILABLE')`,
      [rEg1, eg, itemEg, whEg, rEg2, rEg3],
    );

    // 1a. سند قبض 2000 EGP دفعة مقدمة -> 2196 = 2000 Cr
    const v1Res = await call(tokEg, 'POST', '/api/vouchers', {
      voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: custEg, partyName: 'عميل مصر',
      cashboxId: cashEg, amount: 2000, currencyCode: 'EGP', paymentMethod: 'CASH', convertToUsd: false, purpose: 'ADVANCE',
    });
    assert.equal(v1Res.statusCode, 201, v1Res.body);
    const v1Id = v1Res.json().data.id as string;
    assert.equal((await call(tokEg, 'PATCH', `/api/vouchers/${v1Id}/confirm`, {})).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -2000, 0, 'EG Step 1a advance receipt');

    // 1b. فاتورة بيع 1200 EGP (12م × 100) -> تستهلك 1200 من 2196
    const si1Res = await call(tokEg, 'POST', '/api/sales-invoices', {
      invoiceNo: 'SI-EG-1', invoiceDate: '2026-12-20', customerId: custEg, currencyCode: 'EGP', convertToUsd: false,
      subtotal: 1200, totalAmount: 1200, paidAmount: 0, remainingAmount: 1200, confirm: true,
      lines: [{ fabricRollId: rEg1, fabricItemId: itemEg, description: 'قطن', quantity: 12, unit: 'meter', unitPrice: 100, lineTotal: 1200 }],
    });
    assert.equal(si1Res.statusCode, 201, si1Res.body);
    const si1Id = si1Res.json().data.id as string;
    const si1No = (await q(`SELECT invoice_no FROM sales_invoices WHERE id=$1 AND company_id=$2`, [si1Id, eg]))[0].invoice_no as string;
    const si1LineId = (await q(`SELECT id FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2`, [si1Id, eg]))[0].id as string;
    await assertCustomerReconciled(eg, custEg, 'EGP', -800, 0, 'EG Step 1b invoice 1200');

    // 1c. تعديل السعر على المؤكد (applyInvoicePriceEdit): رفع 1200 -> 2500 (يمر عبر الصفر ليصبح العميل مديناً 500)
    const peUp = await call(tokEg, 'PUT', `/api/sales-invoices/${si1Id}/prices`, {
      lines: [{ lineId: si1LineId, unitPrice: 2500 / 12 }], note: 'رفع السعر فوق الدفعة المقدمة',
    });
    assert.equal(peUp.statusCode, 200, peUp.body);
    await assertCustomerReconciled(eg, custEg, 'EGP', 500, 0, 'EG Step 1c price edit up to 2500');

    // 1d. خفض السعر 2500 -> 1400 (يعود الرصيد زائداً عن الذمة فينتقل الفائض 600 إلى 2196)
    const peDown = await call(tokEg, 'PUT', `/api/sales-invoices/${si1Id}/prices`, {
      lines: [{ lineId: si1LineId, unitPrice: 1400 / 12 }], note: 'خفض السعر وإعادة الدفعة',
    });
    assert.equal(peDown.statusCode, 200, peDown.body);
    await assertCustomerReconciled(eg, custEg, 'EGP', -600, 0, 'EG Step 1d price edit down to 1400');

    // 1e. خفض السعر إلى صفر ثم رفعه مجدداً إلى 500 (يضمن معالجة الصفر <-> قيمة غير صفرية)
    assert.equal((await call(tokEg, 'PUT', `/api/sales-invoices/${si1Id}/prices`, { lines: [{ lineId: si1LineId, unitPrice: 0 }] })).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -2000, 0, 'EG Step 1e price edit to 0');
    assert.equal((await call(tokEg, 'PUT', `/api/sales-invoices/${si1Id}/prices`, { lines: [{ lineId: si1LineId, unitPrice: 500 / 12 }] })).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -1500, 0, 'EG Step 1e price edit 0->500');

    // 1f. تعديل الفاتورة المؤكدة عبر PUT /:id/confirmed (clearAndRepostSalesInvoiceGl): 500 -> 900 EGP
    const updConf = await call(tokEg, 'PUT', `/api/sales-invoices/${si1Id}/confirmed`, {
      invoiceNo: si1No, invoiceDate: '2026-12-20', customerId: custEg, currencyCode: 'EGP', convertToUsd: false,
      subtotal: 900, discountTotal: 0, taxTotal: 0, totalAmount: 900, paidAmount: 0, remainingAmount: 900,
      lines: [{ fabricRollId: rEg1, fabricItemId: itemEg, description: 'قطن', quantity: 9, unit: 'meter', unitPrice: 100, lineDiscount: 0, lineTax: 0, lineTotal: 900 }],
    });
    assert.equal(updConf.statusCode, 200, updConf.body);
    assert.equal((await q(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1 AND source_type='SALES_INVOICE' AND source_id=$2`, [eg, si1Id]))[0].n, 1, 'لا قيود مبيعات مكررة بعد تعديل المؤكد');
    await assertCustomerReconciled(eg, custEg, 'EGP', -1100, 0, 'EG Step 1f edit confirmed invoice to 900');

    // 1g. إلغاء الفاتورة المؤكدة ومنع إعادة اعتماد الملغاة
    const voidRes = await call(tokEg, 'POST', `/api/sales-invoices/${si1Id}/void`, { reason: 'اختبار إلغاء' });
    assert.equal(voidRes.statusCode, 200, voidRes.body);
    await assertCustomerReconciled(eg, custEg, 'EGP', -2000, 0, 'EG Step 1g void confirmed invoice');
    const reconf = await call(tokEg, 'POST', `/api/sales-invoices/${si1Id}/confirm`, {});
    assert.ok(reconf.statusCode >= 400 && reconf.statusCode < 500, 'ممنوع إعادة اعتماد فاتورة ملغاة');
    await assertCustomerReconciled(eg, custEg, 'EGP', -2000, 0, 'EG Step 1g rejected reconfirm keeps GL clean');

    // 1h. فاتورة جديدة 1000 EGP + مرتجع 200 EGP + إلغاء المرتجع
    const si2Res = await call(tokEg, 'POST', '/api/sales-invoices', {
      invoiceNo: 'SI-EG-2', invoiceDate: '2026-12-21', customerId: custEg, currencyCode: 'EGP', convertToUsd: false,
      subtotal: 1000, totalAmount: 1000, paidAmount: 0, remainingAmount: 1000, confirm: true,
      lines: [{ fabricRollId: rEg2, fabricItemId: itemEg, description: 'قطن', quantity: 20, unit: 'meter', unitPrice: 50, lineTotal: 1000 }],
    });
    assert.equal(si2Res.statusCode, 201, si2Res.body);
    const si2Id = si2Res.json().data.id as string;
    const si2LineId = (await q(`SELECT id FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2`, [si2Id, eg]))[0].id as string;
    await assertCustomerReconciled(eg, custEg, 'EGP', -1000, 0, 'EG Step 1h SI-2 1000');

    const retDraft = await call(tokEg, 'POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: custEg, originalSalesInvoiceId: si2Id, currencyCode: 'EGP', convertToUsd: false, settlementType: 'CREDIT_BALANCE',
      lines: [{ description: 'مرتجع 4م', quantity: 4, unitPrice: 50, unit: 'meter', fabricRollId: rEg2, originalSalesInvoiceLineId: si2LineId }],
    });
    assert.equal(retDraft.statusCode, 201, retDraft.body);
    const retId = retDraft.json().data.id as string;
    assert.equal((await call(tokEg, 'PATCH', `/api/returns/${retId}/confirm`, {})).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -1200, 0, 'EG Step 1h confirm sales return 200');
    assert.equal((await call(tokEg, 'PATCH', `/api/returns/${retId}/cancel`, { reason: 'إلغاء المرتجع' })).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -1000, 0, 'EG Step 1h cancel sales return 200');

    // 1i. فاتورة ثالثة SI-3 بمبلغ 1200 (ينقلب الرصيد مديناً +200) -> حسم عميل 150 EGP ثم إلغاؤه
    const si3Res = await call(tokEg, 'POST', '/api/sales-invoices', {
      invoiceNo: 'SI-EG-3', invoiceDate: '2026-12-22', customerId: custEg, currencyCode: 'EGP', convertToUsd: false,
      subtotal: 1200, totalAmount: 1200, paidAmount: 0, remainingAmount: 1200, confirm: true,
      lines: [{ fabricRollId: rEg3, fabricItemId: itemEg, description: 'قطن', quantity: 24, unit: 'meter', unitPrice: 50, lineTotal: 1200 }],
    });
    assert.equal(si3Res.statusCode, 201, si3Res.body);
    const si3Id = si3Res.json().data.id as string;
    await assertCustomerReconciled(eg, custEg, 'EGP', 200, 0, 'EG Step 1i SI-3 crosses to debtor +200');

    const discRes = await call(tokEg, 'POST', '/api/customer-discounts', {
      customerId: custEg, discountDate: '2026-12-22', amount: 150, currencyCode: 'EGP', description: 'حسم جودة',
    });
    assert.equal(discRes.statusCode, 201, discRes.body);
    const discId = discRes.json().data.id as string;
    await assertCustomerReconciled(eg, custEg, 'EGP', 50, 0, 'EG Step 1i discount 150');
    assert.equal((await call(tokEg, 'POST', `/api/customer-discounts/${discId}/cancel`, { reason: 'تراجع عن الحسم' })).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', 200, 0, 'EG Step 1i cancel discount 150');

    // 1j. سند قبض 1500 (يعود لدائن 1300 في 2196) ثم إلغاؤه + إلغاء SI-3 + مطابقة الصندوق بالكامل
    const v2Res = await call(tokEg, 'POST', '/api/vouchers', {
      voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: custEg, partyName: 'عميل مصر',
      cashboxId: cashEg, amount: 1500, currencyCode: 'EGP', paymentMethod: 'CASH', convertToUsd: false,
    });
    const v2Id = v2Res.json().data.id as string;
    assert.equal((await call(tokEg, 'PATCH', `/api/vouchers/${v2Id}/confirm`, {})).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -1300, 0, 'EG Step 1j voucher 2 confirm 1500');
    assert.equal((await call(tokEg, 'PATCH', `/api/vouchers/${v2Id}/cancel`, { reason: 'سبب الإلغاء' })).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', 200, 0, 'EG Step 1j voucher 2 cancel');
    assert.equal((await call(tokEg, 'POST', `/api/sales-invoices/${si3Id}/void`, { reason: 'تنظيف' })).statusCode, 200);
    await assertCustomerReconciled(eg, custEg, 'EGP', -1000, 0, 'EG Step 1j void SI-3 restores -1000');

    const cbRow = (await q(`SELECT current_balance::float b FROM cashboxes WHERE id=$1 AND company_id=$2`, [cashEg, eg]))[0];
    const movSum = (await q(`SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0)::float m FROM cashbox_movements WHERE cashbox_id=$1 AND company_id=$2`, [cashEg, eg]))[0];
    const glCash = (await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0)::float g FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE jl.cashbox_id=$1 AND jl.company_id=$2 AND je.status='POSTED'`, [cashEg, eg]))[0];
    assert.deepEqual([cbRow.b, movSum.m, glCash.g], [2000, 2000, 2000], 'مطابقة الصندوق والحركات ودفتر الأستاذ');

    // ═══════════════════════════════════════════════════════════════
    // 2. فرع سوريا (USD): أرصدة افتتاحية (إنشاء + إلغاء) + customerOpeningBalanceService
    // ═══════════════════════════════════════════════════════════════
    const custSy = randomUUID(), cashSy = randomUUID();
    await q(`INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C-SY','عميل سوريا')`, [custSy, sy]);
    await q(`INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'CB-SY','صندوق سوريا','USD',0,'CASH')`, [cashSy, sy]);

    const obCr = await call(tokSy, 'POST', '/api/finance/opening-balances', {
      kind: 'CUSTOMER', subjectId: custSy, currencyCode: 'USD', amount: 500, side: 'CREDIT', asOfDate: '2026-12-01',
    });
    assert.equal(obCr.statusCode, 201, obCr.body);
    const obCrId = obCr.json().data.id as string;
    await assertCustomerReconciled(sy, custSy, 'USD', -500, 0, 'SY CREDIT opening balance syncs immediately to 2196');

    assert.equal((await call(tokSy, 'POST', `/api/finance/opening-balances/${obCrId}/void`, { reason: 'تصحيح' })).statusCode, 200);
    await assertCustomerReconciled(sy, custSy, 'USD', 0, 0, 'SY void opening balance clears 2196');

    await postCustomerOpeningBalance(fakeClient as never, {
      companyId: sy, userId: uSy, customerId: custSy, amount: 300, direction: 'CREDIT', asOfDate: '2026-12-02', currencyCode: 'USD',
    });
    await assertCustomerReconciled(sy, custSy, 'USD', -300, 0, 'SY customerOpeningBalanceService syncs to 2196');

    // ═══════════════════════════════════════════════════════════════
    // 3. فرع تركيا (عزل كامل + رصيد محجوز customer_credit_holds + تطبيع حالة حروف العملة)
    // ═══════════════════════════════════════════════════════════════
    const custTr = randomUUID();
    await q(`INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C-TR','عميل تركيا')`, [custTr, tr]);
    await ensureCompanyInvoiceGlAccounts(fakeClient as never, tr);
    await ensureCompanyOpeningBalanceGlAccount(fakeClient as never, tr);
    const arTr = await getGlAccountIdByKey(fakeClient as never, tr, 'GL_AR');
    const eqTr = await getGlAccountIdByKey(fakeClient as never, tr, 'GL_OPENING_BALANCE_EQUITY');
    await insertBalancedJournal(fakeClient as never, {
      companyId: tr, entryDate: '2026-12-01', description: 'رصيد دائن سابق', sourceType: 'OPENING', sourceId: randomUUID(), userId: uTr, skipAdvanceSync: true,
      lines: [
        { glAccountId: eqTr, debit: 500, credit: 0, currencyCode: 'USD', description: 'مقابل' },
        { glAccountId: arTr, debit: 0, credit: 500, currencyCode: 'USD', description: 'سابق', partyType: 'CUSTOMER', partyId: custTr },
      ],
    });
    await q(`INSERT INTO customer_credit_holds(company_id,customer_id,currency_code,amount,reason) VALUES ($1,$2,'USD',500,'سابق')`, [tr, custTr]);

    // إضافة دفعة جديدة بحروف عملة صغيرة 'usd' -> تُطبع 'USD' ويُفصل الجديد فقط (300 إلى 2196 بينما المحجوز 500 في 1120)
    const cashTr = randomUUID(), whTr = randomUUID(), itemTr = randomUUID(), rTr1 = randomUUID();
    await q(`INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'CB-TR','خزينة تركيا','USD',0,'CASH')`, [cashTr, tr]);
    await q(`INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W-TR','مخزن تركيا')`, [whTr, tr]);
    await q(`INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'F-TR','قماش تركيا')`, [itemTr, tr]);
    await q(`INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status) VALUES ($1,$2,'TR-R1',$3,$4,100,2,'USD','AVAILABLE')`, [rTr1, tr, itemTr, whTr]);
    const vTr = await call(tokTr, 'POST', '/api/vouchers', {
      voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: custTr, partyName: 'عميل تركيا',
      cashboxId: cashTr, amount: 300, currencyCode: 'usd', paymentMethod: 'CASH',
    });
    assert.equal(vTr.statusCode, 201, vTr.body);
    assert.equal((await call(tokTr, 'PATCH', `/api/vouchers/${vTr.json().data.id}/confirm`, {})).statusCode, 200);
    await assertCustomerReconciled(tr, custTr, 'USD', -800, 500, 'TR held 500 stays on 1120 while new 300 moves to 2196');

    // استهلاك 400 بالفاتورة الحقيقية -> تصفير 300 من 2196 وتقليص الحجز إلى 400 مع بقاء 1120 = -400
    const siTr = await call(tokTr, 'POST', '/api/sales-invoices', {
      invoiceNo: 'SI-TR-1', invoiceDate: '2026-12-23', customerId: custTr, currencyCode: 'usd', convertToUsd: true,
      subtotal: 400, totalAmount: 400, paidAmount: 0, remainingAmount: 400, confirm: true,
      lines: [{ fabricRollId: rTr1, fabricItemId: itemTr, description: 'قماش تركيا', quantity: 20, unit: 'meter', unitPrice: 20, lineTotal: 400 }],
    });
    assert.equal(siTr.statusCode, 201, siTr.body);
    await assertCustomerReconciled(tr, custTr, 'USD', -400, 400, 'TR invoice 400 settles 2196 and shrinks hold to 400');

    // التأكد من عدم تغيّر مصر وسوريا بعد حركات تركيا
    await assertCustomerReconciled(eg, custEg, 'EGP', -1000, 0, 'EG isolated after SY/TR ops');
    await assertCustomerReconciled(sy, custSy, 'USD', -300, 0, 'SY isolated after TR ops');

    await app.close();
  } finally {
    setPoolOverrideForTests(null as never);
    __setStatementDbForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

test('N-0239 concurrency: parallel transactions consuming same customer advance never over-debit 2196', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const admin = new pg.Client({ connectionString: url.href });
  const c1 = new pg.Client({ connectionString: url.href });
  const c2 = new pg.Client({ connectionString: url.href });
  await Promise.all([admin.connect(), c1.connect(), c2.connect()]);

  const schema = 'n0239_race_' + randomUUID().replaceAll('-', '');
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    await c1.query(`SET search_path TO ${schema},public`);
    await c2.query(`SET search_path TO ${schema},public`);
    await runMigrations(admin);

    const { ensureChequePolicyAccounts, ensureCompanyInvoiceGlAccounts, getGlAccountIdByKey, GL_KEYS } = await import('../services/glCoaService.js');
    const { insertBalancedJournal } = await import('../services/glPostingService.js');

    const co = randomUUID(), user = randomUUID(), cust = randomUUID();
    await admin.query(`INSERT INTO companies(id,code,name,is_active) VALUES ($1,'RC','سباق',true)`, [co]);
    await admin.query(`INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)`, [user, co]);
    await admin.query(`INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C-RC','عميل متزامن')`, [cust, co]);
    await ensureCompanyInvoiceGlAccounts(admin as unknown as pg.PoolClient, co);
    await ensureChequePolicyAccounts(admin as unknown as pg.PoolClient, co);
    const arId = await getGlAccountIdByKey(admin as unknown as pg.PoolClient, co, GL_KEYS.AR);
    const revId = await getGlAccountIdByKey(admin as unknown as pg.PoolClient, co, GL_KEYS.SALES_REVENUE);
    const cashGlId = await getGlAccountIdByKey(admin as unknown as pg.PoolClient, co, GL_KEYS.CASH);
    const advId = await getGlAccountIdByKey(admin as unknown as pg.PoolClient, co, GL_KEYS.CUSTOMER_ADVANCES);

    // رصيد دفعة مقدمة 1,000 USD -> 2196 = 1,000 Cr
    await insertBalancedJournal(admin as unknown as pg.PoolClient, {
      companyId: co, entryDate: '2026-12-24', description: 'دفعة مقدمة', sourceType: 'VOUCHER', sourceId: randomUUID(), userId: user,
      lines: [
        { glAccountId: cashGlId, debit: 1000, credit: 0, currencyCode: 'USD', description: 'قبض' },
        { glAccountId: arId, debit: 0, credit: 1000, currencyCode: 'USD', description: 'عميل', partyType: 'CUSTOMER', partyId: cust },
      ],
    });

    const runInvoiceTx = async (client: pg.Client, invNo: string) => {
      await client.query('BEGIN');
      try {
        await insertBalancedJournal(client as unknown as pg.PoolClient, {
          companyId: co, entryDate: '2026-12-24', description: `فاتورة ${invNo}`, sourceType: 'SALES_INVOICE', sourceId: randomUUID(), userId: user,
          lines: [
            { glAccountId: arId, debit: 800, credit: 0, currencyCode: 'USD', description: invNo, partyType: 'CUSTOMER', partyId: cust },
            { glAccountId: revId, debit: 0, credit: 800, currencyCode: 'USD', description: invNo },
          ],
        });
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
    };

    // تنفيذ فاتورتين بقيمة 800+800=1600 بالتوازي على دفعة 1000
    await Promise.all([runInvoiceTx(c1, 'SI-C1'), runInvoiceTx(c2, 'SI-C2')]);

    const res = await admin.query<{ ar: number; adv: number }>(
      `SELECT ROUND(COALESCE(SUM(jl.debit - jl.credit) FILTER (WHERE jl.gl_account_id=$2),0),2)::float AS ar,
              ROUND(COALESCE(SUM(jl.credit - jl.debit) FILTER (WHERE jl.gl_account_id=$3),0),2)::float AS adv
         FROM journal_lines jl
         JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id
        WHERE jl.company_id=$1 AND je.status='POSTED' AND jl.party_type='CUSTOMER' AND jl.party_id=$4`,
      [co, arId, advId, cust],
    );
    assert.equal(res.rows[0].adv, 0, 'لا يجوز إطلاقاً أن يصبح حساب الدفعات المقدمة 2196 سالباً/مديناً عند التزامن');
    assert.equal(res.rows[0].ar, 600, 'الصافي على 1120 بعد استهلاك 1000 من 1600 يساوي 600 مدينة بدقة');
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await Promise.all([admin.end(), c1.end(), c2.end()]);
  }
});

test('N-0239 posted invoice reconciliation: 4,400 confirmed sale minus 1,750 returns (150 + 1,600) equals 2,650 in statement and GL AR', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const { __setStatementDbForTests, getCustomerStatement } = await import('../services/partyStatementService.js');
  const { getPartyBalances } = await import('../services/partyBalancesService.js');
  const { getTrialBalanceReport } = await import('../services/accountingReportsService.js');

  try {
    await db.query('BEGIN');
    const schema = 'n0239_4400_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runMigrations(db);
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
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    __setStatementDbForTests(db as never);

    const q = async <T extends Record<string, any> = Record<string, any>>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');

    const co = randomUUID(), adm = randomUUID(), cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    const rm = randomUUID(), rk = randomUUID();
    await q(`INSERT INTO companies(id,code,name,is_active) VALUES ($1,'SY','سوريا تجريبي',true)`, [co]);
    await q(`INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)`, [adm, co]);
    await q(`INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C44','عميل 4400')`, [cust, co]);
    await q(`INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')`, [wh, co]);
    await q(`INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'samre','K22','',true)`, [item, co]);
    await q(`INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis) VALUES ($1,$2,'M1',$3,$4,80,12,2,'USD','AVAILABLE','LENGTH'),($5,$2,'K1',$3,$4,1000,1000,3,'USD','AVAILABLE','WEIGHT')`, [rm, co, item, wh, rk]);
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const tok = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const app = await buildApp();
    const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as never });

    // 1. إنشاء وترحيل فاتورة المبيعات فعلياً بمبلغ 4,400 USD (80م×5 + 1000كغ×4)
    const invRes = await call('POST', '/api/sales-invoices', {
      invoiceNo: 'SI-4400', invoiceDate: '2026-12-24', customerId: cust, currencyCode: 'USD', convertToUsd: true,
      subtotal: 4400, totalAmount: 4400, paidAmount: 0, remainingAmount: 4400, confirm: true,
      lines: [
        { fabricRollId: rm, fabricItemId: item, description: 'متر', quantity: 80, unit: 'meter', unitPrice: 5, lineTotal: 400 },
        { fabricRollId: rk, fabricItemId: item, description: 'كيلو', quantity: 1000, unit: 'kg', unitPrice: 4, lineTotal: 4000, commodityType: 'FABRIC' },
      ],
    });
    assert.equal(invRes.statusCode, 201, invRes.body);
    const invId = invRes.json().data.id as string;
    const invLines = await q<{ id: string; fabric_roll_id: string; unit: string }>(`SELECT id, fabric_roll_id, unit FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2 ORDER BY line_no`, [co, invId]);

    // 2. مرتجعان بمجموع 1,750 USD (30م×5 = 150 + 400كغ×4 = 1,600)
    const r1 = await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: invId, currencyCode: 'USD', exchangeRateToUsd: 1, settlementType: 'CREDIT_BALANCE',
      lines: [{ description: 'مرتجع متر', quantity: 30, unitPrice: 5, unit: 'meter', fabricRollId: invLines[0].fabric_roll_id, originalSalesInvoiceLineId: invLines[0].id }],
    });
    assert.equal(r1.statusCode, 201, r1.body);
    assert.equal((await call('PATCH', `/api/returns/${r1.json().data.id}/confirm`, {})).statusCode, 200);

    const r2 = await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: invId, currencyCode: 'USD', exchangeRateToUsd: 1, settlementType: 'CREDIT_BALANCE',
      lines: [{ description: 'مرتجع كيلو', quantity: 400, unitPrice: 4, unit: 'kg', fabricRollId: invLines[1].fabric_roll_id, originalSalesInvoiceLineId: invLines[1].id }],
    });
    assert.equal(r2.statusCode, 201, r2.body);
    assert.equal((await call('PATCH', `/api/returns/${r2.json().data.id}/confirm`, {})).statusCode, 200);

    // 3. التحقق الدقيق من تطابق الأستاذ العام وكشف الحساب والأرصدة على صافي 2,650.00 USD
    const reclassCnt = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1 AND source_type='CUSTOMER_ADVANCE_RECLASS'`, [co]))[0].n;
    assert.equal(reclassCnt, 0, 'لا ينشأ قيد دفعة مقدمة لأن صافي العميل يبقى مديناً (+2,650 > 0)');

    const glByAcct = await q<{ system_key: string; d: number; c: number; net: number }>(
      `SELECT ga.system_key, SUM(jl.debit)::float AS d, SUM(jl.credit)::float AS c, SUM(jl.debit - jl.credit)::float AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id
         JOIN gl_accounts ga ON ga.id=jl.gl_account_id AND ga.company_id=jl.company_id
        WHERE jl.company_id=$1 AND je.status='POSTED' AND jl.party_type='CUSTOMER' AND jl.party_id=$2
          AND ga.system_key IN ('GL_AR','GL_CUSTOMER_ADVANCES')
        GROUP BY ga.system_key`,
      [co, cust],
    );
    const glMap = Object.fromEntries(glByAcct.map((x) => [x.system_key, x]));
    assert.deepEqual([glMap.GL_AR?.d, glMap.GL_AR?.c, glMap.GL_AR?.net], [4400, 1750, 2650]);
    assert.equal(glMap.GL_CUSTOMER_ADVANCES?.net ?? 0, 0);

    const pb = await getPartyBalances(db as never, co, 'CUSTOMER', {});
    const custPb = pb.rows.find((x) => x.id === cust)?.currencies.find((c) => c.currency === 'USD');
    assert.equal(custPb?.balance, 2650);
    assert.equal(custPb?.totalDebit, 4400);
    assert.equal(custPb?.totalCredit, 1750);

    const stm = await getCustomerStatement(co, cust, { currency: 'USD' });
    assert.equal(stm.openingBalance, 0);
    assert.equal(stm.totals.debit, 4400);
    assert.equal(stm.totals.credit, 1750);
    assert.equal(stm.totals.closingBalance, 2650);

    const tb = await getTrialBalanceReport(co, { currency: 'USD' });
    assert.equal(tb.totals[0]?.balanced, true);

    await app.close();
  } finally {
    setPoolOverrideForTests(null as never);
    __setStatementDbForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

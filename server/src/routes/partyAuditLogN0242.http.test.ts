import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0242 party audit logs: EGP/TRY/SYP default currencies, unpriced draft PENDING_PRICING, historical accuracy, NON_FINANCIAL, REDACTED, priceEdits & returns KPIs', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');

  try {
    await db.query('BEGIN');
    const schema = 'audit_n0242_' + randomUUID().replaceAll('-', '');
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
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });

    const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []): Promise<T[]> =>
      (await db.query(sql, p)).rows as T[];

    const egId = randomUUID();
    const trId = randomUUID();
    const syId = randomUUID();
    await q(
      `INSERT INTO companies(id,code,name,default_currency_code,is_active) VALUES
       ($1,'EG','فرع مصر','EGP',true),
       ($2,'TR','فرع تركيا','TRY',true),
       ($3,'SY','فرع سوريا','SYP',true)`,
      [egId, trId, syId],
    );

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const cid of [egId, trId, syId]) {
      await setCompanyActivationStatus(fakeClient as never, cid, {
        planCode: 'TEST',
        activatedAt: new Date().toISOString(),
        keySuffix: 'N0242',
      } as never);
    }

    const egAdmin = randomUUID();
    const egViewOnly = randomUUID();
    const trAdmin = randomUUID();
    const syAdmin = randomUUID();
    await q(
      `INSERT INTO users(id,company_id,username,full_name,password_hash,role,is_active) VALUES
       ($1,$4,'eg_adm','مدير مصر','x','admin',true),
       ($2,$4,'eg_nf','موظف غير مالي','x','accountant',true),
       ($3,$5,'tr_adm','مدير تركيا','x','admin',true),
       ($6,$7,'sy_adm','مدير سوريا','x','admin',true)`,
      [egAdmin, egViewOnly, trAdmin, egId, trId, syAdmin, syId],
    );

    const { saveUserPermissions } = await import('../services/userPermissionService.js');
    await saveUserPermissions(fakeClient as never, {
      companyId: egId,
      targetUserId: egViewOnly,
      changedBy: egAdmin,
      mode: 'CUSTOM',
      codes: ['p:customers.audit_log.view'],
    });

    const { ensureCompanyGlCoa } = await import('../services/glCoaService.js');
    for (const cid of [egId, trId, syId]) {
      await ensureCompanyGlCoa(fakeClient as never, cid);
    }

    const whEg = randomUUID();
    const whTr = randomUUID();
    await q(
      `INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W-EG','مخزن مصر'),($3,$4,'W-TR','مخزن تركيا')`,
      [whEg, egId, whTr, trId],
    );
    const itEg = randomUUID();
    const itTr = randomUUID();
    await q(
      `INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'جبردين مصري','GB-1',true),($3,$4,'قماش تركي','TR-1',true)`,
      [itEg, egId, itTr, trId],
    );

    const custEg = randomUUID();
    const custTr = randomUUID();
    const custSy = randomUUID();
    await q(
      `INSERT INTO customers(id,company_id,code,name) VALUES
       ($1,$4,'CEG-1','عميل مصر للأقمشة'),
       ($2,$5,'CTR-1','عميل تركيا'),
       ($3,$6,'CSY-1','عميل سوريا')`,
      [custEg, custTr, custSy, egId, trId, syId],
    );

    const { buildApp } = await import('../app.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const app = await buildApp();
    const tokEg = signAuthToken({ sub: egAdmin, companyId: egId, username: 'eg_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokEgNf = signAuthToken({ sub: egViewOnly, companyId: egId, username: 'eg_nf', role: 'accountant', permissions: [], isPlatformAdmin: false });
    const tokTr = signAuthToken({ sub: trAdmin, companyId: trId, username: 'tr_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokSy = signAuthToken({ sub: syAdmin, companyId: syId, username: 'sy_adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const call = (method: 'GET' | 'POST' | 'PUT', urlPath: string, tok: string, payload?: unknown) =>
      app.inject({ method, url: urlPath, headers: { authorization: `Bearer ${tok}` }, payload: payload as never });

    // ------------------------------------------------------------------
    // 1. Intake Return without currency/invoice MUST use company default (EGP in EG, TRY in TR — NEVER hardcoded USD!)
    // ------------------------------------------------------------------
    const opEgRes = await call('POST', '/api/intake-operations', tokEg, {
      warehouseId: whEg,
      actionType: 'RETURN',
      customerId: custEg,
    });
    assert.equal(opEgRes.statusCode, 201, opEgRes.body);
    const opEgId = opEgRes.json().data.id as string;
    await q(
      `INSERT INTO fabric_rolls(company_id,item_id,warehouse_id,barcode,length_m,width_cm,gsm,status,intake_operation_id)
       VALUES ($1,$2,$3,'0242001',25,150,200,'AVAILABLE',$4)`,
      [egId, itEg, whEg, opEgId],
    );
    const finEgRes = await call('POST', `/api/intake-operations/${opEgId}/finalize`, tokEg, {});
    assert.equal(finEgRes.statusCode, 200, finEgRes.body);
    const egRetId = finEgRes.json().data.returnInvoice.id as string;
    const egRetRow = (await q<{ currency_code: string; return_no: string }>(`SELECT currency_code, return_no FROM return_invoices WHERE id=$1`, [egRetId]))[0];
    assert.equal(egRetRow.currency_code, 'EGP', 'مرتجع الإدخال في مصر يجب أن يأخذ عملة الشركة EGP لا USD');

    const opTrRes = await call('POST', '/api/intake-operations', tokTr, {
      warehouseId: whTr,
      actionType: 'RETURN',
      customerId: custTr,
    });
    assert.equal(opTrRes.statusCode, 201, opTrRes.body);
    const opTrId = opTrRes.json().data.id as string;
    await q(
      `INSERT INTO fabric_rolls(company_id,item_id,warehouse_id,barcode,length_m,width_cm,gsm,status,intake_operation_id)
       VALUES ($1,$2,$3,'0242002',15,150,200,'AVAILABLE',$4)`,
      [trId, itTr, whTr, opTrId],
    );
    const finTrRes = await call('POST', `/api/intake-operations/${opTrId}/finalize`, tokTr, {});
    assert.equal(finTrRes.statusCode, 200, finTrRes.body);
    const trRetId = finTrRes.json().data.returnInvoice.id as string;
    const trRetRow = (await q<{ currency_code: string }>(`SELECT currency_code FROM return_invoices WHERE id=$1`, [trRetId]))[0];
    assert.equal(trRetRow.currency_code, 'TRY', 'مرتجع الإدخال في تركيا يجب أن يأخذ TRY');

    // Linked to USD sales invoice MUST inherit USD
    const usdInvId = (
      await q<{ id: string }>(
        `INSERT INTO sales_invoices(company_id,invoice_no,customer_id,currency_code,subtotal,total_amount,remaining_amount,document_status,confirmed_at)
         VALUES ($1,'SI-USD-LINK',$2,'USD',400,400,400,'CONFIRMED',now()) RETURNING id`,
        [egId, custEg],
      )
    )[0].id;
    await q(
      `INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_item_id,description,quantity,unit,unit_price,line_total)
       VALUES ($1,$2,1,$3,'جبردين مصري',40,'meter',10,400)`,
      [egId, usdInvId, itEg],
    );
    const opLinkedRes = await call('POST', '/api/intake-operations', tokEg, {
      warehouseId: whEg,
      actionType: 'RETURN',
      customerId: custEg,
      originalSalesInvoiceId: usdInvId,
    });
    assert.equal(opLinkedRes.statusCode, 201, opLinkedRes.body);
    const opLinkedId = opLinkedRes.json().data.id as string;
    await q(
      `INSERT INTO fabric_rolls(company_id,item_id,warehouse_id,barcode,length_m,width_cm,gsm,status,intake_operation_id)
       VALUES ($1,$2,$3,'0242003',10,150,200,'AVAILABLE',$4)`,
      [egId, itEg, whEg, opLinkedId],
    );
    const finLinkedRes = await call('POST', `/api/intake-operations/${opLinkedId}/finalize`, tokEg, {});
    assert.equal(finLinkedRes.statusCode, 200, finLinkedRes.body);
    const linkedRetId = finLinkedRes.json().data.returnInvoice.id as string;
    const linkedRetRow = (await q<{ currency_code: string }>(`SELECT currency_code FROM return_invoices WHERE id=$1`, [linkedRetId]))[0];
    assert.equal(linkedRetRow.currency_code, 'USD', 'مرتجع الإدخال المرتبط بفاتورة USD يرث USD');

    // ------------------------------------------------------------------
    // 2. Unpriced Draft Invoice -> PENDING_PRICING (NOT 0.00) + Preserved Historically After Pricing & Price Edit
    // ------------------------------------------------------------------
    const unpricedInvRes = await call('POST', '/api/sales-invoices', tokEg, {
      invoiceNo: 'SI-UNPRICED-01',
      invoiceDate: new Date().toISOString().slice(0, 10),
      customerId: custEg,
      subtotal: 0,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 0,
      remainingAmount: 0,
      confirm: false,
      lines: [
        {
          fabricItemId: itEg,
          description: 'جبردين بانتظار التسعير',
          quantity: 50,
          unit: 'meter',
          unitPrice: 0,
          lineTotal: 0,
        },
      ],
    });
    assert.equal(unpricedInvRes.statusCode, 201, unpricedInvRes.body);
    const unpricedInvId = (unpricedInvRes.json().data.id ?? unpricedInvRes.json().data.invoiceId) as string;
    const unpricedInvNo = unpricedInvRes.json().data.invoiceNo as string;
    const unpricedLineId = (await q<{ id: string }>(`SELECT id FROM sales_invoice_lines WHERE invoice_id=$1`, [unpricedInvId]))[0].id;

    // Check audit BEFORE pricing
    const logsBeforePrice = await call('GET', `/api/party-logs/customers?partyId=${custEg}&search=${encodeURIComponent(unpricedInvNo)}`, tokEg);
    assert.equal(logsBeforePrice.statusCode, 200);
    const crBefore = (logsBeforePrice.json().rows as Array<{ activityType: string; amount: number | null; amountKind: string; currencyCode: string | null }>).find(
      (r) => r.activityType === 'INVOICE_CREATED',
    );
    assert.ok(crBefore, `لم يُعثر على INVOICE_CREATED للفاتورة ${unpricedInvNo}`);
    assert.equal(crBefore.amount, null, 'مسودة غير مسعّرة لا يجب أن تظهر كمبلغ 0.00');
    assert.equal(crBefore.amountKind, 'PENDING_PRICING');
    assert.equal(crBefore.currencyCode, 'EGP');

    // Apply draft pricing & price edit
    const priceDraftRes = await call('PUT', `/api/sales-invoices/${unpricedInvId}/draft-pricing`, tokEg, {
      lines: [{ lineId: unpricedLineId, unitPrice: 20 }],
      note: 'تسعير أولي للمسودة',
    });
    assert.equal(priceDraftRes.statusCode, 200, priceDraftRes.body);

    const priceEditRes = await call('PUT', `/api/sales-invoices/${unpricedInvId}/prices`, tokEg, {
      lines: [{ lineId: unpricedLineId, unitPrice: 25 }],
      note: 'تعديل السعر النهائي',
    });
    assert.equal(priceEditRes.statusCode, 200, priceEditRes.body);

    // Check audit AFTER pricing & edit: INVOICE_CREATED MUST REMAIN PENDING_PRICING (historical fidelity!)
    const logsAfterPrice = await call('GET', `/api/party-logs/customers?partyId=${custEg}&search=${encodeURIComponent(unpricedInvNo)}`, tokEg);
    const crAfter = (logsAfterPrice.json().rows as Array<{ activityType: string; amount: number | null; amountKind: string }>).find(
      (r) => r.activityType === 'INVOICE_CREATED',
    );
    assert.ok(crAfter);
    assert.equal(crAfter.amount, null, 'القيمة التاريخية عند الإنشاء تبقى بانتظار التسعير ولا تُستبدل بالقيمة الحالية');
    assert.equal(crAfter.amountKind, 'PENDING_PRICING');

    // ------------------------------------------------------------------
    // 3. NO_FINANCIAL_EFFECT return -> NON_FINANCIAL; Genuine 0.00 confirmed invoice -> PRICED
    // ------------------------------------------------------------------
    const nfRetRes = await call('POST', '/api/returns', tokEg, {
      returnType: 'SALES_RETURN',
      customerId: custEg,
      settlementType: 'NO_FINANCIAL_EFFECT',
      reason: 'مرتجع بديل عيني بدون أثر مالي',
      lines: [{ description: 'عوض عيني', quantity: 5, unit: 'meter', unitPrice: 0 }],
    });
    assert.equal(nfRetRes.statusCode, 201, nfRetRes.body);
    const nfRetData = nfRetRes.json().data ?? nfRetRes.json();
    const nfRetId = nfRetData.id as string | undefined;
    const nfRetNo = (nfRetData.return_no ?? nfRetData.returnNo ?? (await q<{ return_no: string }>(`SELECT return_no FROM return_invoices WHERE id=$1`, [nfRetId]))[0]?.return_no) as string;

    const zeroRollId = randomUUID();
    await q(
      `INSERT INTO fabric_rolls(id,company_id,item_id,warehouse_id,barcode,length_m,width_cm,gsm,status)
       VALUES ($1,$2,$3,$4,'0242004',10,150,200,'AVAILABLE')`,
      [zeroRollId, egId, itEg, whEg],
    );

    const zeroInvRes = await call('POST', '/api/sales-invoices', tokEg, {
      invoiceNo: 'SI-GENUINE-ZERO-01',
      invoiceDate: new Date().toISOString().slice(0, 10),
      customerId: custEg,
      currencyCode: 'EGP',
      subtotal: 500,
      discountTotal: 500,
      taxTotal: 0,
      totalAmount: 0,
      remainingAmount: 0,
      confirm: true,
      lines: [
        {
          fabricRollId: zeroRollId,
          fabricItemId: itEg,
          description: 'بند مسعّر بخصم كامل',
          quantity: 10,
          unit: 'meter',
          unitPrice: 50,
          lineTotal: 500,
        },
      ],
    });
    assert.equal(zeroInvRes.statusCode, 201, zeroInvRes.body);
    const zeroInvNo = zeroInvRes.json().data.invoiceNo as string;

    // ------------------------------------------------------------------
    // 4. Legacy lgc_imp batch with NULL currency_code resolves EGP (EG) / SYP (SY)
    // ------------------------------------------------------------------
    const batEg = randomUUID();
    const batSy = randomUUID();
    await q(
      `INSERT INTO customer_legacy_statement_batches(id,company_id,customer_id,file_name,total_debit,total_credit,imported_by_user_id,currency_code)
       VALUES ($1,$2,$3,'legacy-eg-null-ccy.xlsx',150,0,$4,NULL),
              ($5,$6,$7,'legacy-sy-null-ccy.xlsx',250,0,$8,NULL)`,
      [batEg, egId, custEg, egAdmin, batSy, syId, custSy, syAdmin],
    );

    const lgcEg = await call('GET', `/api/party-logs/customers?search=legacy-eg-null-ccy`, tokEg);
    assert.equal(lgcEg.statusCode, 200);
    assert.equal(lgcEg.json().rows[0]?.currencyCode, 'EGP');
    const lgcSy = await call('GET', `/api/party-logs/customers?search=legacy-sy-null-ccy`, tokSy);
    assert.equal(lgcSy.statusCode, 200);
    assert.equal(lgcSy.json().rows[0]?.currencyCode, 'SYP');

    // Verify amountKind distinctions on EG list
    const allEgRes = await call('GET', `/api/party-logs/customers?partyId=${custEg}`, tokEg);
    assert.equal(allEgRes.statusCode, 200);
    const allEgRows = allEgRes.json().rows as Array<{ referenceNo: string | null; activityType: string; amount: number | null; amountKind: string; currencyCode: string | null }>;

    const nfRetRow = allEgRows.find((r) => r.referenceNo === nfRetNo);
    assert.ok(nfRetRow, `لم يُعثر على المرتجع غير المالي ${nfRetNo}`);
    assert.equal(nfRetRow.amount, null);
    assert.equal(nfRetRow.amountKind, 'NON_FINANCIAL');

    const zeroInvRow = allEgRows.find((r) => r.referenceNo === zeroInvNo && (r.activityType === 'INVOICE_CREATED' || r.activityType === 'INVOICE_CONFIRMED'));
    assert.ok(zeroInvRow, `لم يُعثر على الفاتورة الصفرية المؤكدة ${zeroInvNo}`);
    assert.equal(zeroInvRow.amount, 0);
    assert.equal(zeroInvRow.amountKind, 'PRICED');

    // ------------------------------------------------------------------
    // 5. KPI filters parity for all 8 cards (authorized & non-financial) + overlap verification
    // ------------------------------------------------------------------
    const allSummary = allEgRes.json().summary as Record<string, number>;
    assert.ok(allSummary.priceEdits >= 1, 'توقّع عداد تعديلات الأسعار >= 1');
    assert.ok(allSummary.returns >= 2, 'توقّع عداد المرتجعات >= 2');

    const kpiKeys = [
      'all',
      'accountsCreated',
      'financialOps',
      'priceEdits',
      'modifications',
      'returns',
      'cancellations',
      'deletionsAndDisabled',
    ] as const;

    for (const key of kpiKeys) {
      const kRes = await call('GET', `/api/party-logs/customers?partyId=${custEg}&kpiFilter=${key}`, tokEg);
      assert.equal(kRes.statusCode, 200, `KPI ${key} failed`);
      const expected = key === 'all' ? allSummary.total : allSummary[key];
      assert.equal(kRes.json().total, expected, `KPI total mismatch for ${key}`);
      assert.equal(kRes.json().rows.length, expected, `KPI rows mismatch for ${key}`);

      const kNfRes = await call('GET', `/api/party-logs/customers?partyId=${custEg}&kpiFilter=${key}`, tokEgNf);
      assert.equal(kNfRes.statusCode, 200, `KPI ${key} non-financial failed`);
      assert.equal(kNfRes.json().total, expected, `KPI non-financial total mismatch for ${key}`);
    }

    // Overlap proof: PRICE_EDIT counts in both financialOps and priceEdits & modifications
    const priceKpiRes = await call('GET', `/api/party-logs/customers?partyId=${custEg}&kpiFilter=priceEdits`, tokEg);
    const finKpiRes = await call('GET', `/api/party-logs/customers?partyId=${custEg}&kpiFilter=financialOps`, tokEg);
    const priceEventKeys = new Set((priceKpiRes.json().rows as Array<{ eventKey: string }>).map((r) => r.eventKey));
    const finEventKeys = new Set((finKpiRes.json().rows as Array<{ eventKey: string }>).map((r) => r.eventKey));
    for (const ek of priceEventKeys) {
      assert.ok(finEventKeys.has(ek), `تداخل تعديل السعر داخل العمليات المالية (${ek})`);
    }

    const nfRes = await call('GET', `/api/party-logs/customers?partyId=${custEg}`, tokEgNf);
    assert.equal(nfRes.statusCode, 200);
    for (const r of nfRes.json().rows as Array<{ categoryGroup: string; amount: unknown; currencyCode: unknown; amountKind: string }>) {
      assert.equal(r.amount, null);
      assert.equal(r.currencyCode, null);
      if (r.categoryGroup === 'FINANCIAL') {
        assert.equal(r.amountKind, 'REDACTED', 'يجب إخفاء حالة التسعير (PENDING_PRICING/PRICED) عن غير المخول مالياً');
      }
    }

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

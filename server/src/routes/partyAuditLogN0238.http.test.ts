import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0238 party audit logs: reconstruction, dedup, lifecycle, search/filters/export, permissions, read-only, 3-branch isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');

  try {
    await db.query('BEGIN');
    const schema = 'audit_n0238_' + randomUUID().replaceAll('-', '');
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
      `INSERT INTO companies(id, code, name, is_active) VALUES
       ($1,'EG','مصر',true),
       ($2,'TR','تركيا',true),
       ($3,'SY','سوريا',true)`,
      [egId, trId, syId],
    );

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const cid of [egId, trId, syId]) {
      await setCompanyActivationStatus(fakeClient as never, cid, {
        planCode: 'TEST',
        activatedAt: new Date().toISOString(),
        keySuffix: 'N0238',
      } as never);
    }

    const mkUser = async (companyId: string, username: string, fullName: string, role: string) => {
      const id = randomUUID();
      await q(
        `INSERT INTO users(id, company_id, username, full_name, password_hash, role, is_active)
         VALUES ($1,$2,$3,$4,'x',$5,true)`,
        [id, companyId, username, fullName, role],
      );
      return id;
    };

    const egAdmin = await mkUser(egId, 'eg_admin', 'أحمد المدير', 'admin');
    const egViewer = await mkUser(egId, 'eg_viewer', 'سارة المشاهدة', 'viewer');
    const egViewOnly = await mkUser(egId, 'eg_audit_view', 'محمود التدقيق', 'accountant');
    const egPrintOnly = await mkUser(egId, 'eg_audit_print', 'كريم الطباعة', 'accountant');
    const egExportOnly = await mkUser(egId, 'eg_audit_export', 'رامي التصدير', 'accountant');
    const egCostUser = await mkUser(egId, 'eg_audit_cost', 'نبيل المالي', 'accountant');
    const trAdmin = await mkUser(trId, 'tr_admin', 'مراد تركيا', 'admin');
    const syAdmin = await mkUser(syId, 'sy_admin', 'باسم سوريا', 'admin');

    const { saveUserPermissions } = await import('../services/userPermissionService.js');
    await saveUserPermissions(fakeClient as never, {
      companyId: egId,
      targetUserId: egViewOnly,
      changedBy: egAdmin,
      mode: 'CUSTOM',
      codes: ['p:customers.audit_log.view'],
    });
    await saveUserPermissions(fakeClient as never, {
      companyId: egId,
      targetUserId: egPrintOnly,
      changedBy: egAdmin,
      mode: 'CUSTOM',
      codes: ['p:customers.audit_log.view', 'p:customers.audit_log.print'],
    });
    await saveUserPermissions(fakeClient as never, {
      companyId: egId,
      targetUserId: egExportOnly,
      changedBy: egAdmin,
      mode: 'CUSTOM',
      codes: ['p:customers.audit_log.view', 'p:customers.audit_log.export'],
    });
    await saveUserPermissions(fakeClient as never, {
      companyId: egId,
      targetUserId: egCostUser,
      changedBy: egAdmin,
      mode: 'CUSTOM',
      codes: ['p:customers.audit_log.view', 'p:customers.audit_log.costView', 'p:suppliers.audit_log.view'],
    });

    const { ensureCompanyGlCoa } = await import('../services/glCoaService.js');
    for (const cid of [egId, trId, syId]) {
      await ensureCompanyGlCoa(fakeClient as never, cid);
    }

    const repEgId = randomUUID();
    await q(`INSERT INTO sales_reps(id, company_id, full_name, is_active) VALUES ($1,$2,'طارق المندوب',true)`, [
      repEgId,
      egId,
    ]);

    const cashEgEgp = randomUUID();
    const cashEgUsd = randomUUID();
    await q(
      `INSERT INTO cashboxes(id, company_id, code, name, currency_code, account_kind, current_balance, is_active) VALUES
       ($1,$3,'CB-EGP','خزينة الجنيه','EGP','CASH',10000,true),
       ($2,$3,'CB-USD','خزينة الدولار','USD','CASH',5000,true)`,
      [cashEgEgp, cashEgUsd, egId],
    );

    const { signAuthToken } = await import('../middleware/auth.js');
    const tok = (sub: string, companyId: string, username: string, role: string) =>
      signAuthToken({ sub, companyId, username, role, permissions: [], isPlatformAdmin: false });

    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = (
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      path: string,
      token: string,
      payload?: unknown,
    ) =>
      app.inject({
        method,
        url: path,
        headers: { authorization: `Bearer ${token}` },
        payload: payload as never,
      });

    const tokEgAdmin = tok(egAdmin, egId, 'eg_admin', 'admin');
    const tokEgViewer = tok(egViewer, egId, 'eg_viewer', 'viewer');
    const tokEgViewOnly = tok(egViewOnly, egId, 'eg_audit_view', 'accountant');
    const tokEgPrintOnly = tok(egPrintOnly, egId, 'eg_audit_print', 'accountant');
    const tokEgExportOnly = tok(egExportOnly, egId, 'eg_audit_export', 'accountant');
    const tokEgCostUser = tok(egCostUser, egId, 'eg_audit_cost', 'accountant');
    const tokTrAdmin = tok(trAdmin, trId, 'tr_admin', 'admin');
    const tokSyAdmin = tok(syAdmin, syId, 'sy_admin', 'admin');

    // ------------------------------------------------------------------
    // 1. Historical Reconstruction + Deduplication (CASH_REFUND return & voucher)
    // ------------------------------------------------------------------
    const histCustId = randomUUID();
    await q(
      `INSERT INTO customers(id, company_id, code, name, phone, sales_rep_id, created_at)
       VALUES ($1,$2,'CUS-HIST-1','عميل تاريخي بمرتجع','01012345678',$3,now() - interval '5 days')`,
      [histCustId, egId, repEgId],
    );
    const histRetId = randomUUID();
    await q(
      `INSERT INTO return_invoices(
         id, company_id, return_no, return_type, customer_id, original_invoice_no,
         return_date, currency_code, subtotal, total_amount, settlement_type, status,
         reason, created_by_user_id, posted_at, created_at
       ) VALUES (
         $1,$2,'RT-HIST-001','SALES_RETURN',$3,'SL-OLD-99',
         current_date,'EGP',250,250,'CASH_REFUND','CONFIRMED',
         'عيب نسج', $4, now() - interval '2 days', now() - interval '3 days'
       )`,
      [histRetId, egId, histCustId, egAdmin],
    );
    await q(
      `INSERT INTO party_activity_logs(
         company_id, party_type, party_id, party_name, activity_type,
         reference_type, reference_id, reference_no, amount, currency_code, description, created_by_user_id
       ) VALUES (
         $1,'CUSTOMER',$2,'عميل تاريخي بمرتجع','RETURN',
         'RETURN_INVOICE',$3,'RT-HIST-001',250,'EGP','رد نقدي — مرتجع RT-HIST-001',$4
       )`,
      [egId, histCustId, histRetId, egAdmin],
    );

    const histListRes = await call('GET', `/api/party-logs/customers?partyId=${histCustId}`, tokEgAdmin);
    assert.equal(histListRes.statusCode, 200, histListRes.body);
    const histRows = histListRes.json().rows as Array<{
      activityType: string;
      referenceNo: string | null;
      eventKey: string;
    }>;
    const rtConfirmRows = histRows.filter((r) => r.referenceNo === 'RT-HIST-001' && r.activityType === 'RETURN_CONFIRMED');
    const rtDupLegacyRows = histRows.filter((r) => r.referenceNo === 'RT-HIST-001' && r.activityType === 'RETURN');
    assert.equal(rtConfirmRows.length, 1, 'يجب إظهار اعتماد المرتجع التاريخي مرة واحدة');
    assert.equal(rtDupLegacyRows.length, 0, 'يجب منع تكرار سطر RETURN مع RETURN_CONFIRMED لنفس المرتجع');

    // ------------------------------------------------------------------
    // 2. Forward Lifecycle across Customers, Opening Balance (incl void), Vouchers, Categories, Purge
    // ------------------------------------------------------------------
    const createCustRes = await call('POST', '/api/customers', tokEgAdmin, {
      name: 'شركة النيل للأقمشة',
      code: 'NILE-777',
      phone: '01223344556',
      salesRepId: repEgId,
      notes: 'عميل جديد للاختبار',
    });
    assert.equal(createCustRes.statusCode, 201, createCustRes.body);
    const nileId = (await q<{ id: string }>(`SELECT id FROM customers WHERE company_id=$1 AND code='NILE-777'`, [egId]))[0].id;

    // Update phone first -> PARTY_UPDATED, then switch salesRepId -> SALES_REP_CHANGED
    const updCustRes = await call('PUT', `/api/customers/${nileId}`, tokEgAdmin, {
      name: 'شركة النيل للأقمشة المطوّرة',
      code: 'NILE-777',
      phone: '01559988776',
      salesRepId: repEgId,
      notes: 'عميل جديد للاختبار',
    });
    assert.equal(updCustRes.statusCode, 200, updCustRes.body);

    const rep2Id = randomUUID();
    await q(`INSERT INTO sales_reps(id, company_id, full_name, is_active) VALUES ($1,$2,'هشام المندوب',true)`, [
      rep2Id,
      egId,
    ]);
    const updRepRes = await call('PUT', `/api/customers/${nileId}`, tokEgAdmin, {
      name: 'شركة النيل للأقمشة المطوّرة',
      code: 'NILE-777',
      phone: '01559988776',
      salesRepId: rep2Id,
      notes: 'عميل جديد للاختبار',
    });
    assert.equal(updRepRes.statusCode, 200, updRepRes.body);

    // Toggle status deactivate then activate
    assert.equal((await call('PATCH', `/api/customers/${nileId}/toggle-status`, tokEgAdmin)).statusCode, 200);
    assert.equal((await call('PATCH', `/api/customers/${nileId}/toggle-status`, tokEgAdmin)).statusCode, 200);

    // Category change
    const catId = randomUUID();
    await q(`INSERT INTO customer_categories(id, company_id, name, sort_order, is_active) VALUES ($1,$2,'كبار العملاء',1,true)`, [
      catId,
      egId,
    ]);
    const catRes = await call('PUT', `/api/customers/${nileId}/categories`, tokEgAdmin, { categoryIds: [catId] });
    assert.equal(catRes.statusCode, 200, catRes.body);

    // Voucher draft -> confirm (RECEIPT EGP)
    const createVchRes = await call('POST', '/api/vouchers', tokEgAdmin, {
      voucherType: 'RECEIPT',
      partyType: 'CUSTOMER',
      partyId: nileId,
      partyName: 'شركة النيل للأقمشة المطوّرة',
      amount: 1500,
      currencyCode: 'EGP',
      cashboxId: cashEgEgp,
      paymentMethod: 'CASH',
      purpose: 'INVOICE_PAYMENT',
      description: 'دفعة من النيل',
    });
    assert.equal(createVchRes.statusCode, 201, createVchRes.body);
    const vchId = createVchRes.json().voucher?.id ?? createVchRes.json().data?.id ?? createVchRes.json().id;
    assert.ok(vchId, 'voucher id returned: ' + createVchRes.body);
    const confVchRes = await call('PATCH', `/api/vouchers/${vchId}/confirm`, tokEgAdmin);
    assert.equal(confVchRes.statusCode, 200, confVchRes.body);

    // Opening balance post + void (verifies voidOpeningBalance input.companyId fix!)
    const obPostRes = await call('POST', '/api/finance/opening-balances', tokEgAdmin, {
      kind: 'CUSTOMER',
      subjectId: nileId,
      side: 'DEBIT',
      amount: 900,
      currencyCode: 'EGP',
      asOfDate: '2026-01-01',
      notes: 'رصيد بداية النيل',
    });
    assert.equal(obPostRes.statusCode, 201, obPostRes.body);
    const obId = obPostRes.json().data?.id ?? obPostRes.json().id;
    assert.ok(obId, 'opening balance id returned: ' + obPostRes.body);
    const obVoidRes = await call('POST', `/api/finance/opening-balances/${obId}/void`, tokEgAdmin, {
      reason: 'إلغاء لتصحيح العملة',
    });
    assert.equal(obVoidRes.statusCode, 200, obVoidRes.body);

    // Disposable customer -> purgeCustomerAccount -> verify PARTY_DELETED survives
    const delCustRes = await call('POST', '/api/customers', tokEgAdmin, {
      name: 'عميل للحذف الرقابي',
      code: 'DEL-999',
      phone: '01099999999',
    });
    assert.equal(delCustRes.statusCode, 201, delCustRes.body);
    const delCustId = (await q<{ id: string }>(`SELECT id FROM customers WHERE company_id=$1 AND code='DEL-999'`, [egId]))[0].id;
    const { purgeCustomerAccount } = await import('../services/purgeCustomerService.js');
    await purgeCustomerAccount(egId, delCustId, egAdmin);

    // ------------------------------------------------------------------
    // 3. Supplier Lifecycle (create, edit, toggle) + TR & SY branch data
    // ------------------------------------------------------------------
    const createSupRes = await call('POST', '/api/suppliers', tokEgAdmin, {
      name: 'مورد الغزل المصري',
      code: 'SUP-EG-1',
      phone: '01112223334',
      country: 'مصر',
    });
    assert.equal(createSupRes.statusCode, 201, createSupRes.body);
    const supEgId = (await q<{ id: string }>(`SELECT id FROM suppliers WHERE company_id=$1 AND code='SUP-EG-1'`, [egId]))[0].id;
    assert.equal(
      (await call('PUT', `/api/suppliers/${supEgId}`, tokEgAdmin, { name: 'مورد الغزل المصري المعدّل', code: 'SUP-EG-1', phone: '01112229999' })).statusCode,
      200,
    );
    assert.equal((await call('PATCH', `/api/suppliers/${supEgId}/toggle-status`, tokEgAdmin)).statusCode, 200);

    // Seed TR and SY branch isolated customers & suppliers
    assert.equal((await call('POST', '/api/customers', tokTrAdmin, { name: 'مشتري إسطنبول', code: 'TR-C1' })).statusCode, 201);
    assert.equal((await call('POST', '/api/suppliers', tokTrAdmin, { name: 'مورد بورصة', code: 'TR-S1' })).statusCode, 201);
    assert.equal((await call('POST', '/api/customers', tokSyAdmin, { name: 'عميل حلب', code: 'SY-C1' })).statusCode, 201);
    assert.equal((await call('POST', '/api/suppliers', tokSyAdmin, { name: 'مورد دمشق', code: 'SY-S1' })).statusCode, 201);

    // ------------------------------------------------------------------
    // 4. Verify Unified Query, Search, Interlinked Filters, Details Modal Data & Full Export
    // ------------------------------------------------------------------
    const nileLogsRes = await call('GET', `/api/party-logs/customers?partyId=${nileId}`, tokEgAdmin);
    assert.equal(nileLogsRes.statusCode, 200, nileLogsRes.body);
    const nileBody = nileLogsRes.json();
    const nileTypes = new Set((nileBody.rows as Array<{ activityType: string }>).map((r) => r.activityType));
    for (const expected of [
      'PARTY_CREATED',
      'PARTY_UPDATED',
      'SALES_REP_CHANGED',
      'PARTY_DEACTIVATED',
      'PARTY_ACTIVATED',
      'CATEGORY_CHANGED',
      'VOUCHER_CREATED',
      'VOUCHER_CONFIRMED',
      'OPENING_BALANCE_POSTED',
      'OPENING_BALANCE_VOIDED',
    ]) {
      assert.ok(nileTypes.has(expected), `متوقع ظهور نوع العملية ${expected}، الموجود: ${[...nileTypes].join(', ')}`);
    }

    // Detail endpoint with before/after diff check on PARTY_UPDATED
    const updRow = (nileBody.rows as Array<{ eventKey: string; activityType: string; before: any; after: any }>).find(
      (r) => r.activityType === 'PARTY_UPDATED',
    );
    assert.ok(updRow);
    const detailRes = await call('GET', `/api/party-logs/customers/${encodeURIComponent(updRow.eventKey)}`, tokEgAdmin);
    assert.equal(detailRes.statusCode, 200, detailRes.body);
    assert.equal(detailRes.json().row.before?.phone, '01223344556');
    assert.equal(detailRes.json().row.after?.phone, '01559988776');

    // Survival of PARTY_DELETED customer
    const deletedLogsRes = await call('GET', `/api/party-logs/customers?search=${encodeURIComponent('DEL-999')}`, tokEgAdmin);
    assert.equal(deletedLogsRes.statusCode, 200);
    const delRow = (deletedLogsRes.json().rows as Array<{ activityType: string; partyDeleted: boolean; before: any }>).find(
      (r) => r.activityType === 'PARTY_DELETED',
    );
    assert.ok(delRow, 'يجب بقاء سجل حذف العميل في سجل التدقيق');
    assert.equal(delRow.partyDeleted, true);
    assert.equal(delRow.before?.name, 'عميل للحذف الرقابي');

    // Search by phone & referenceNo & actor name
    assert.ok((await call('GET', '/api/party-logs/customers?search=01559988776', tokEgAdmin)).json().total >= 1);
    const rtSearchJson = (await call('GET', '/api/party-logs/customers?search=RT-HIST-001', tokEgAdmin)).json();
    assert.equal(rtSearchJson.total, 2, 'إنشاء المرتجع واعتماده دون تكرار السجل القديم');
    assert.ok((rtSearchJson.rows as Array<{ activityType: string }>).every((r) => r.activityType !== 'RETURN'));
    assert.ok((await call('GET', `/api/party-logs/customers?search=${encodeURIComponent('أحمد المدير')}`, tokEgAdmin)).json().total >= 5);

    // Filter options & KPI counts & Pagination vs Export full dataset
    const optsRes = await call('GET', '/api/party-logs/customers/filters', tokEgAdmin);
    assert.equal(optsRes.statusCode, 200);
    assert.ok(optsRes.json().parties.some((p: { id: string; name: string }) => p.id === delCustId && p.name.includes('محذوف')));
    assert.ok(optsRes.json().currencies.includes('EGP'));

    const page1Res = await call('GET', `/api/party-logs/customers?partyId=${nileId}&page=1&pageSize=2`, tokEgAdmin);
    assert.equal(page1Res.json().rows.length, 2);
    assert.ok(page1Res.json().total >= 10);
    const expAllRes = await call('GET', `/api/party-logs/customers/export?partyId=${nileId}&mode=excel`, tokEgAdmin);
    assert.equal(expAllRes.statusCode, 200);
    assert.equal(expAllRes.json().rows.length, page1Res.json().total, 'التصدير يجب أن يعيد كامل النتائج المفلترة');

    // Snapshot financial invariants BEFORE security checks
    const glCountBefore = (await q<{ cnt: string }>(`SELECT count(*)::text cnt FROM journal_entries WHERE company_id=$1`, [egId]))[0].cnt;
    const cashAfterOps = (await q<{ current_balance: string }>(`SELECT current_balance::text FROM cashboxes WHERE id=$1`, [cashEgEgp]))[0].current_balance;

    // ------------------------------------------------------------------
    // 5. Read-Only Enforcement + Granular Independent Permissions + Statement Independence
    // ------------------------------------------------------------------
    assert.equal((await call('POST', '/api/party-logs', tokEgAdmin, { partyType: 'CUSTOMER', description: 'fake' })).statusCode, 403);
    assert.equal((await call('PUT', '/api/party-logs/customers/fake', tokEgAdmin, {})).statusCode, 403);
    assert.equal((await call('DELETE', '/api/party-logs/customers/fake', tokEgAdmin)).statusCode, 403);

    // Non-financial CUSTOM viewer (view only)
    const viewOnlyRes = await call('GET', `/api/party-logs/customers?partyId=${nileId}`, tokEgViewOnly);
    assert.equal(viewOnlyRes.statusCode, 200);
    const voJson = viewOnlyRes.json();
    assert.equal(voJson.canSeeCost, false);
    assert.deepEqual(voJson.permissions, { view: true, costView: false, print: false, export: false });
    assert.deepEqual(voJson.summary.currencyTotals, []);
    for (const r of voJson.rows as Array<{ categoryGroup: string; amount: unknown; currencyCode: unknown; financialDelta: unknown; financialRedacted: boolean; description: string }>) {
      assert.equal(r.amount, null);
      assert.equal(r.currencyCode, null);
      assert.equal(r.financialDelta, null);
      if (r.categoryGroup === 'FINANCIAL') {
        assert.equal(r.financialRedacted, true);
        assert.ok(r.description.includes('محجوبة'), r.description);
      }
    }
    // Reject financial filter/sort & export & suppliers & statement & customer table for view-only customer audit user
    assert.equal((await call('GET', '/api/party-logs/customers?currencyCode=EGP', tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('GET', '/api/party-logs/customers?amountMin=100', tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('GET', '/api/party-logs/customers?sortBy=amountDesc', tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('GET', '/api/party-logs/customers/export?mode=excel', tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('GET', '/api/party-logs/suppliers', tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('GET', `/api/customers/${nileId}/statement`, tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('GET', '/api/party-balances/customers', tokEgViewOnly)).statusCode, 403);
    assert.equal((await call('POST', '/api/customers', tokEgViewOnly, { name: 'ممنوع' })).statusCode, 403);

    // Split print vs export permissions
    assert.equal((await call('GET', '/api/party-logs/customers/print?mode=print', tokEgPrintOnly)).statusCode, 200);
    assert.equal((await call('GET', '/api/party-logs/customers/export?mode=excel', tokEgPrintOnly)).statusCode, 403);
    assert.equal((await call('GET', '/api/party-logs/customers/export?mode=excel', tokEgExportOnly)).statusCode, 200);
    assert.equal((await call('GET', '/api/party-logs/customers/export?mode=pdf', tokEgExportOnly)).statusCode, 200);
    assert.equal((await call('GET', '/api/party-logs/customers/print?mode=print', tokEgExportOnly)).statusCode, 403);

    // User with customers.audit_log.costView + suppliers.audit_log.view (but NO finance/statement permission)
    const costRes = await call('GET', `/api/party-logs/customers?partyId=${nileId}`, tokEgCostUser);
    assert.equal(costRes.statusCode, 200);
    assert.equal(costRes.json().canSeeCost, true);
    assert.ok(costRes.json().summary.currencyTotals.length >= 1);
    assert.equal((await call('GET', '/api/party-logs/suppliers', tokEgCostUser)).json().canSeeCost, false);
    assert.equal((await call('GET', `/api/customers/${nileId}/statement`, tokEgCostUser)).statusCode, 403, 'كشف الحساب المالي يبقى مستقلاً');

    // ROLE viewer -> financial redacted
    const roleViewerRes = await call('GET', `/api/party-logs/customers?partyId=${nileId}`, tokEgViewer);
    assert.equal(roleViewerRes.statusCode, 200);
    assert.equal(roleViewerRes.json().canSeeCost, false);
    assert.equal((await call('GET', '/api/party-logs/customers/export?mode=excel', tokEgViewer)).statusCode, 403);

    // ------------------------------------------------------------------
    // 6. Strict 3-Branch Isolation (EG vs TR vs SY) + Accounting Invariants
    // ------------------------------------------------------------------
    const egCustNames = (await call('GET', '/api/party-logs/customers', tokEgAdmin)).json().rows.map((r: { partyName: string }) => r.partyName);
    const trCustNames = (await call('GET', '/api/party-logs/customers', tokTrAdmin)).json().rows.map((r: { partyName: string }) => r.partyName);
    const syCustNames = (await call('GET', '/api/party-logs/customers', tokSyAdmin)).json().rows.map((r: { partyName: string }) => r.partyName);
    const trSupNames = (await call('GET', '/api/party-logs/suppliers', tokTrAdmin)).json().rows.map((r: { partyName: string }) => r.partyName);

    assert.ok(egCustNames.some((n: string) => n.includes('النيل')));
    assert.ok(!egCustNames.some((n: string) => n.includes('إسطنبول') || n.includes('حلب')));
    assert.ok(trCustNames.some((n: string) => n.includes('إسطنبول')));
    assert.ok(!trCustNames.some((n: string) => n.includes('النيل') || n.includes('حلب')));
    assert.ok(syCustNames.some((n: string) => n.includes('حلب')));
    assert.ok(!syCustNames.some((n: string) => n.includes('النيل') || n.includes('إسطنبول')));
    assert.ok(trSupNames.some((n: string) => n.includes('بورصة')));
    assert.ok(!trSupNames.some((n: string) => n.includes('المصري') || n.includes('دمشق')));

    // Cross-branch detail access blocked
    assert.equal(
      (await call('GET', `/api/party-logs/customers/${encodeURIComponent(updRow.eventKey)}`, tokTrAdmin)).statusCode,
      404,
      'ممنوع الوصول لتفاصيل حدث فرع آخر',
    );

    const glCountAfter = (await q<{ cnt: string }>(`SELECT count(*)::text cnt FROM journal_entries WHERE company_id=$1`, [egId]))[0].cnt;
    const cashAfterAuditCalls = (await q<{ current_balance: string }>(`SELECT current_balance::text FROM cashboxes WHERE id=$1`, [cashEgEgp]))[0].current_balance;
    assert.equal(glCountAfter, glCountBefore, 'طلبات تدقيق السجل لا تنشئ أو تعدّل قيوداً');
    assert.equal(cashAfterAuditCalls, cashAfterOps, 'طلبات تدقيق السجل لا تعدّل أرصدة الصناديق');

    // ------------------------------------------------------------------
    // 7. Deep Non-Financial Redaction (!canSeeCost), Search-Oracle Block, Single-Call includeFilters=1 & period=week
    // ------------------------------------------------------------------
    assert.equal(
      (
        await call('PUT', `/api/party-balances/customers/${nileId}/profile`, tokEgAdmin, {
          creditLimit: 88500,
          creditLimitCurrency: 'USD',
          promisedAmount: 19250,
          promisedCurrency: 'USD',
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await call('POST', `/api/party-balances/customers/${nileId}/notes`, tokEgAdmin, {
          note: 'وعد بدفع مبلغ 19250 USD شيك بنكي',
        })
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await call('PUT', `/api/customers/${nileId}`, tokEgAdmin, {
          name: 'شركة النيل للأقمشة المطوّرة',
          code: 'NILE-777',
          phone: '01559988776',
          salesRepId: rep2Id,
          notes: 'ملاحظة سقف ائتماني 44200 EGP للمراجعة',
        })
      ).statusCode,
      200,
    );
    const vchVoidDraftRes = await call('POST', '/api/vouchers', tokEgAdmin, {
      voucherType: 'RECEIPT',
      partyType: 'CUSTOMER',
      partyId: nileId,
      partyName: 'شركة النيل للأقمشة المطوّرة',
      amount: 950,
      currencyCode: 'EGP',
      cashboxId: cashEgEgp,
      paymentMethod: 'CASH',
      purpose: 'INVOICE_PAYMENT',
      description: 'سند لاختبار حجب السبب والتفاصيل',
    });
    assert.equal(vchVoidDraftRes.statusCode, 201, vchVoidDraftRes.body);
    const vchVoidId = vchVoidDraftRes.json().voucher?.id ?? vchVoidDraftRes.json().data?.id ?? vchVoidDraftRes.json().id;
    assert.equal((await call('PATCH', `/api/vouchers/${vchVoidId}/confirm`, tokEgAdmin)).statusCode, 200);
    const cancelVchRes = await call('PATCH', `/api/vouchers/${vchVoidId}/cancel`, tokEgAdmin, {
      reason: 'خصم تالف 950 EGP',
    });
    assert.equal(cancelVchRes.statusCode, 200, cancelVchRes.body);

    // Single-call list + includeFilters=1 + week filter
    const weekSingleRes = await call('GET', `/api/party-logs/customers?partyId=${nileId}&period=week&includeFilters=1`, tokEgViewOnly);
    assert.equal(weekSingleRes.statusCode, 200, weekSingleRes.body);
    const weekJson = weekSingleRes.json();
    assert.ok(weekJson.rows.length >= 4, 'period=week يجب أن يرجع أحداث الأسبوع الحالي');
    assert.ok(weekJson.filters && Array.isArray(weekJson.filters.parties), 'includeFilters=1 يجب أن يرجع خيارات الفلاتر بالطلب نفسه');
    assert.deepEqual(weekJson.filters.currencies, [], 'غير المخوّل مالياً لا يتلقى قائمة عملات');

    // Deep scan every row, Eye detail, Print & Excel export for zero leaked figures
    const dumpListText = JSON.stringify(weekJson.rows);
    for (const row of weekJson.rows as Array<{
      eventKey: string;
      activityType: string;
      categoryGroup: string;
      amount: unknown;
      currencyCode: unknown;
      financialDelta: unknown;
      reason: unknown;
      before: unknown;
      after: unknown;
      description: string;
      financialRedacted: boolean;
    }>) {
      assert.equal(row.amount, null);
      assert.equal(row.currencyCode, null);
      assert.equal(row.financialDelta, null);
      if (row.categoryGroup === 'FINANCIAL' || row.activityType === 'COLLECTION_NOTE' || row.activityType === 'PARTY_PROFILE') {
        assert.equal(row.financialRedacted, true, `توقع حجب ${row.activityType}`);
        assert.equal(row.reason, null, `توقع حجب السبب عن ${row.activityType}`);
      }
      const det = await call('GET', `/api/party-logs/customers/${encodeURIComponent(row.eventKey)}`, tokEgViewOnly);
      assert.equal(det.statusCode, 200);
      const detStr = JSON.stringify(det.json().row);
      for (const secret of ['88500', '19250', '44200', '950']) {
        assert.ok(!detStr.includes(secret), `تسرب مالي (${secret}) في نافذة التفاصيل للحدث ${row.eventKey}: ${detStr}`);
      }
    }
    for (const secret of ['88500', '19250', '44200', '950', 'USD', 'EGP', 'خصم تالف']) {
      assert.ok(!dumpListText.includes(secret), `تسرب مالي (${secret}) في قائمة السجل لغير المخوّل`);
      // Search-oracle check: searching for hidden numbers/currencies must return 0 rows!
      const oracleRes = await call('GET', `/api/party-logs/customers?search=${encodeURIComponent(secret)}`, tokEgViewOnly);
      assert.equal(oracleRes.statusCode, 200);
      assert.equal(oracleRes.json().total, 0, `ثغرة استنتاج عبر البحث (${secret}) لغير المخوّل! الموجود: ${oracleRes.json().total}`);
    }

    // Non-financial Print & Excel/PDF export endpoints must also redact strictly
    const nfPrintRes = await call('GET', `/api/party-logs/customers/print?partyId=${nileId}&mode=print`, tokEgPrintOnly);
    assert.equal(nfPrintRes.statusCode, 200);
    for (const secret of ['88500', '19250', '44200', '950', 'USD', 'EGP']) {
      assert.ok(!JSON.stringify(nfPrintRes.json().rows).includes(secret), `تسرب مالي (${secret}) في الطباعة`);
    }
    const nfExportRes = await call('GET', `/api/party-logs/customers/export?partyId=${nileId}&mode=excel`, tokEgExportOnly);
    assert.equal(nfExportRes.statusCode, 200);
    for (const secret of ['88500', '19250', '44200', '950', 'USD', 'EGP']) {
      assert.ok(!JSON.stringify(nfExportRes.json().rows).includes(secret), `تسرب مالي (${secret}) في التصدير`);
    }

    // ------------------------------------------------------------------
    // 8. Complete Immutability Even With admin + isPlatformAdmin=true
    // ------------------------------------------------------------------
    const tokPlatformAdmin = signAuthToken({
      sub: egAdmin,
      companyId: egId,
      username: 'eg_admin',
      role: 'admin',
      permissions: [],
      isPlatformAdmin: true,
    });
    const auditLogsCntBefore = (await q<{ c: string }>(`SELECT count(*)::text c FROM audit_logs WHERE company_id=$1`, [egId]))[0].c;
    const partyActCntBefore = (await q<{ c: string }>(`SELECT count(*)::text c FROM party_activity_logs WHERE company_id=$1`, [egId]))[0].c;

    for (const [m, p] of [
      ['POST', '/api/party-logs'],
      ['POST', '/api/party-logs/customers'],
      ['POST', '/api/party-logs/suppliers'],
      ['PUT', '/api/party-logs'],
      ['PUT', '/api/party-logs/customers/test-id'],
      ['PATCH', '/api/party-logs'],
      ['PATCH', '/api/party-logs/suppliers/test-id'],
      ['DELETE', '/api/party-logs'],
      ['DELETE', '/api/party-logs/customers/test-id'],
    ] as const) {
      const r = await call(m, p, tokPlatformAdmin, { description: 'tamper' });
      assert.equal(r.statusCode, 403, `يجب رفض ${m} ${p} حتى لصلاحيات platform admin`);
      assert.equal(r.json().code, 'READ_ONLY_AUDIT_LOG');
    }
    assert.equal((await q<{ c: string }>(`SELECT count(*)::text c FROM audit_logs WHERE company_id=$1`, [egId]))[0].c, auditLogsCntBefore);
    assert.equal((await q<{ c: string }>(`SELECT count(*)::text c FROM party_activity_logs WHERE company_id=$1`, [egId]))[0].c, partyActCntBefore);

    // ------------------------------------------------------------------
    // 9. Transactional Atomicity Proof: Failing Audit Insert Must Roll Back Business Mutations 100%
    // ------------------------------------------------------------------
    await q(`
      CREATE OR REPLACE FUNCTION test_fail_audit_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.action IN ('PARTY_CREATED','PARTY_UPDATED','PARTY_ACTIVATED','PARTY_DEACTIVATED','CATEGORY_CHANGED','VOUCHER_CREATED','PARTY_PROFILE') THEN
          RAISE EXCEPTION 'SIMULATED_AUDIT_LOG_FAILURE';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await q(`CREATE TRIGGER trg_test_fail_audit_insert BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_fail_audit_insert();`);

    const custBeforeCount = (await q<{ c: string }>(`SELECT count(*)::text c FROM customers WHERE company_id=$1`, [egId]))[0].c;
    const nilePhoneBefore = (await q<{ phone: string }>(`SELECT phone FROM customers WHERE id=$1`, [nileId]))[0].phone;
    const nileActiveBefore = (await q<{ is_active: boolean }>(`SELECT is_active FROM customers WHERE id=$1`, [nileId]))[0].is_active;
    const supNameBefore = (await q<{ name: string }>(`SELECT name FROM suppliers WHERE id=$1`, [supEgId]))[0].name;
    const vchCountBefore = (await q<{ c: string }>(`SELECT count(*)::text c FROM vouchers WHERE company_id=$1`, [egId]))[0].c;
    const profBefore = (await q<{ promised_amount: string }>(`SELECT promised_amount::text FROM party_collection_profiles WHERE party_id=$1 AND company_id=$2`, [nileId, egId]))[0].promised_amount;
    const palCountBefore = (await q<{ c: string }>(`SELECT count(*)::text c FROM party_activity_logs WHERE company_id=$1`, [egId]))[0].c;

    // 9a. Customer POST rollback
    const failCreateCust = await call('POST', '/api/customers', tokEgAdmin, { name: 'عميل متراجع', code: 'ROLLBACK-C1', phone: '01900000001' });
    assert.ok(failCreateCust.statusCode >= 500, `توقع 500 عند فشل سجل التدقيق لإنشاء العميل، حصل: ${failCreateCust.statusCode}`);
    assert.equal((await q<{ c: string }>(`SELECT count(*)::text c FROM customers WHERE company_id=$1`, [egId]))[0].c, custBeforeCount);
    assert.equal((await q<{ c: string }>(`SELECT count(*)::text c FROM customers WHERE company_id=$1 AND code='ROLLBACK-C1'`, [egId]))[0].c, '0');

    // 9b. Customer PUT rollback
    const failPutCust = await call('PUT', `/api/customers/${nileId}`, tokEgAdmin, { name: 'اسم متراجع', code: 'NILE-777', phone: '01999888777' });
    assert.ok(failPutCust.statusCode >= 500);
    assert.equal((await q<{ phone: string }>(`SELECT phone FROM customers WHERE id=$1`, [nileId]))[0].phone, nilePhoneBefore);

    // 9c. Customer toggle-status rollback
    const failToggleCust = await call('PATCH', `/api/customers/${nileId}/toggle-status`, tokEgAdmin);
    assert.ok(failToggleCust.statusCode >= 500);
    assert.equal((await q<{ is_active: boolean }>(`SELECT is_active FROM customers WHERE id=$1`, [nileId]))[0].is_active, nileActiveBefore);

    // 9d. Customer categories rollback
    const failCatRes = await call('PUT', `/api/customers/${nileId}/categories`, tokEgAdmin, { categoryIds: [] });
    assert.ok(failCatRes.statusCode >= 500);
    assert.equal((await q<{ c: string }>(`SELECT count(*)::text c FROM customer_category_links WHERE customer_id=$1`, [nileId]))[0].c, '1');

    // 9e. Supplier PUT rollback
    const failPutSup = await call('PUT', `/api/suppliers/${supEgId}`, tokEgAdmin, { name: 'مورد متراجع', code: 'SUP-EG-1', phone: '01000000000' });
    assert.ok(failPutSup.statusCode >= 500);
    assert.equal((await q<{ name: string }>(`SELECT name FROM suppliers WHERE id=$1`, [supEgId]))[0].name, supNameBefore);

    // 9f. Voucher POST rollback
    const failVchRes = await call('POST', '/api/vouchers', tokEgAdmin, {
      voucherType: 'RECEIPT',
      partyType: 'CUSTOMER',
      partyId: nileId,
      partyName: 'شركة النيل للأقمشة المطوّرة',
      amount: 1234,
      currencyCode: 'EGP',
      cashboxId: cashEgEgp,
      paymentMethod: 'CASH',
      purpose: 'INVOICE_PAYMENT',
      description: 'سند متراجع',
    });
    assert.ok(failVchRes.statusCode >= 500);
    assert.equal((await q<{ c: string }>(`SELECT count(*)::text c FROM vouchers WHERE company_id=$1`, [egId]))[0].c, vchCountBefore);

    // 9g. Party collection profile PUT rollback
    const failProfRes = await call('PUT', `/api/party-balances/customers/${nileId}/profile`, tokEgAdmin, {
      promisedAmount: 77777,
      promisedCurrency: 'USD',
    });
    assert.ok(failProfRes.statusCode >= 500);
    assert.equal(
      (await q<{ promised_amount: string }>(`SELECT promised_amount::text FROM party_collection_profiles WHERE party_id=$1 AND company_id=$2`, [nileId, egId]))[0].promised_amount,
      profBefore,
    );

    // Verify zero orphan party_activity_logs were left behind by any of the 7 failed transactions!
    assert.equal(
      (await q<{ c: string }>(`SELECT count(*)::text c FROM party_activity_logs WHERE company_id=$1`, [egId]))[0].c,
      palCountBefore,
      'ممنوع بقاء أي سجل يتيم في party_activity_logs بعد تراجع المعاملة!',
    );

    await q(`DROP TRIGGER trg_test_fail_audit_insert ON audit_logs;`);
    await q(`DROP FUNCTION test_fail_audit_insert();`);

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK');
    await db.end();
  }
});

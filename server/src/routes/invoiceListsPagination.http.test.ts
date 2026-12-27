import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0273 invoice lists: 130 sales + 130 purchases pagination, server counts/filters, RBAC money masking, warehouseScope, and tenant isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n0273_' + randomUUID().replaceAll('-', '');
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
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const cA = randomUUID();
    const cB = randomUUID();
    const adminA = randomUUID();
    const adminB = randomUUID();
    const noPriceUser = randomUUID();
    const scopedAccountant = randomUUID();

    const w1 = randomUUID();
    const w2 = randomUUID();
    const wB = randomUUID();
    const custA = randomUUID();
    const custB = randomUUID();
    const supA = randomUUID();
    const supB = randomUUID();

    await q(
      "INSERT INTO companies(id,code,name,base_currency_code,default_currency_code,is_active) VALUES ($1,'TR-A','فرع أ','USD','USD',true),($2,'EG-B','فرع ب','USD','EGP',true)",
      [cA, cB],
    );
    await q(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES
       ($1,$5,'adm_a','x','admin',true),
       ($2,$5,'noprice_a','x','warehouse',true),
       ($3,$5,'scoped_acc','x','accountant',true),
       ($4,$6,'adm_b','x','admin',true)`,
      [adminA, noPriceUser, scopedAccountant, adminB, cA, cB],
    );
    await q(
      "INSERT INTO warehouses(id,company_id,code,name,is_active) VALUES ($1,$4,'W1','مستودع 1',true),($2,$4,'W2','مستودع 2',true),($3,$5,'WB','مستودع ب',true)",
      [w1, w2, wB, cA, cB],
    );
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$3,'CA','عميل أ'),($2,$4,'CB','عميل ب')", [custA, custB, cA, cB]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$3,'SA','مورد أ'),($2,$4,'SB','مورد ب')", [supA, supB, cA, cB]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, cA, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'A' } as never);
    await setCompanyActivationStatus(fakeClient as never, cB, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'B' } as never);

    const { saveUserWarehouses } = await import('../services/warehouseAccess.js');
    await saveUserWarehouses(fakeClient as never, { companyId: cA, userId: scopedAccountant, warehouseIds: [w1], changedBy: adminA });

    // 130 sales invoices for Company A: 110 in W1 (idx 1..110), 20 in W2 (idx 111..130)
    // Make older invoices (idx 5 in W1 -> NEEDS_PRICING, idx 6 in W1 -> DELIVERED, idx 115 in W2 -> NEEDS_PRICING)
    // Note: idx 1 is oldest date (2025-01-02), idx 130 is newest date (2025-05-11).
    const allSalesIdsA = new Set<string>();
    const w1SalesIds = new Set<string>();
    let oldSalesNeedsPricingId = '';
    let oldSalesDeliveredId = '';

    const baseDate = Date.UTC(2025, 0, 1);
    const fmtDate = (dayOffset: number) => new Date(baseDate + dayOffset * 86400_000).toISOString().slice(0, 10);

    for (let i = 1; i <= 130; i++) {
      const id = randomUUID();
      allSalesIdsA.add(id);
      const wh = i <= 110 ? w1 : w2;
      if (wh === w1) w1SalesIds.add(id);
      const isOldNeedsPricing = i === 5;
      const isOldDelivered = i === 6;
      const isW2NeedsPricing = i === 115;
      const docStatus = (isOldNeedsPricing || isOldDelivered || isW2NeedsPricing) ? 'DRAFT' : 'CONFIRMED';
      const deliveredAt = isOldDelivered ? new Date(baseDate + i * 86400_000).toISOString() : null;
      const amt = 100 + i;
      await q(
        `INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,currency_code,warehouse_id,document_status,goods_delivered_at,subtotal,total_amount,paid_amount,remaining_amount,total_amount_usd,paid_amount_usd,remaining_amount_usd)
         VALUES ($1,$2,$3,$4,$5,'USD',$6,$7,$8,$9,$9,20,$10,$9,20,$10)`,
        [id, cA, `S-${String(i).padStart(4, '0')}`, custA, fmtDate(i), wh, docStatus, deliveredAt, amt, amt - 20],
      );
      if (isOldNeedsPricing || isW2NeedsPricing) {
        const resId = randomUUID();
        await q(
          `INSERT INTO stock_reservations(id,company_id,reservation_no,customer_id,warehouse_id,status,sales_invoice_id)
           VALUES ($1,$2,$3,$4,$5,'PENDING_PRICING',$6)`,
          [resId, cA, `RES-${i}`, custA, wh, id],
        );
        await q(`UPDATE sales_invoices SET stock_reservation_id = $1 WHERE id = $2`, [resId, id]);
        if (isOldNeedsPricing) oldSalesNeedsPricingId = id;
      }
      if (isOldDelivered) oldSalesDeliveredId = id;
    }

    // 5 sales invoices for Company B
    for (let i = 1; i <= 5; i++) {
      await q(
        `INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,currency_code,warehouse_id,document_status,subtotal,total_amount,remaining_amount)
         VALUES ($1,$2,$3,$4,$5,'EGP',$6,'CONFIRMED',500,500,500)`,
        [randomUUID(), cB, `SB-${i}`, custB, fmtDate(i), wB],
      );
    }

    // 130 purchase invoices for Company A: 110 in W1, 20 in W2
    // Make older idx 4 in W1 DRAFT total=0 (NEEDS_PRICING / WAITING) and idx 120 in W2 DRAFT total=0
    const allPurchaseIdsA = new Set<string>();
    const w1PurchaseIds = new Set<string>();
    let oldPurchaseNeedsPricingId = '';

    for (let i = 1; i <= 130; i++) {
      const id = randomUUID();
      allPurchaseIdsA.add(id);
      const wh = i <= 110 ? w1 : w2;
      if (wh === w1) w1PurchaseIds.add(id);
      const isOldNeedsPricing = i === 4;
      const isW2NeedsPricing = i === 120;
      const docStatus = (isOldNeedsPricing || isW2NeedsPricing) ? 'DRAFT' : 'CONFIRMED';
      const amt = (isOldNeedsPricing || isW2NeedsPricing) ? 0 : 200 + i;
      await q(
        `INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,invoice_date,currency_code,warehouse_id,document_status,subtotal,total_amount,paid_amount,remaining_amount,total_amount_usd,paid_amount_usd,remaining_amount_usd)
         VALUES ($1,$2,$3,$4,$5,'USD',$6,$7,$8,$8,0,$8,$8,0,$8)`,
        [id, cA, `P-${String(i).padStart(4, '0')}`, supA, fmtDate(i), wh, docStatus, amt],
      );
      if (isOldNeedsPricing) oldPurchaseNeedsPricingId = id;
    }

    // 5 purchase invoices for Company B
    for (let i = 1; i <= 5; i++) {
      await q(
        `INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,invoice_date,currency_code,warehouse_id,document_status,subtotal,total_amount,remaining_amount)
         VALUES ($1,$2,$3,$4,$5,'EGP',$6,'CONFIRMED',700,700,700)`,
        [randomUUID(), cB, `PB-${i}`, supB, fmtDate(i), wB],
      );
    }

    const { signAuthToken } = await import('../middleware/auth.js');
    const adminAToken = signAuthToken({ sub: adminA, companyId: cA, username: 'adm_a', role: 'admin', permissions: [] });
    const adminBToken = signAuthToken({ sub: adminB, companyId: cB, username: 'adm_b', role: 'admin', permissions: [] });
    const noPriceToken = signAuthToken({
      sub: noPriceUser,
      companyId: cA,
      username: 'noprice_a',
      role: 'warehouse',
      permissions: [],
      customPerms: true,
      matrix: ['p:sales.invoices.view', 'p:purchases.invoices.view'],
    });
    const scopedAccToken = signAuthToken({
      sub: scopedAccountant,
      companyId: cA,
      username: 'scoped_acc',
      role: 'accountant',
      permissions: [],
    });

    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    // 1. Sales pagination across 3 pages (pageSize=50): 50 + 50 + 30 = 130, zero duplicates, zero missing
    const seenSales = new Set<string>();
    const allOrderedSales: Array<{ id: string; workflow_state: string | null }> = [];
    for (const p of [1, 2, 3]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/sales-invoices?page=${p}&pageSize=50`,
        headers: { authorization: `Bearer ${adminAToken}` },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.total, 130);
      assert.equal(body.counts.needsPricing, 2, 'server-wide needsPricing includes older invoice beyond first 100');
      assert.equal(body.counts.delivered, 1, 'server-wide delivered includes older invoice beyond first 100');
      assert.equal(body.rows.length, p < 3 ? 50 : 30);
      for (const r of body.rows) {
        assert.equal(seenSales.has(r.id), false, `duplicate sales invoice id across pages: ${r.id}`);
        seenSales.add(r.id);
        allOrderedSales.push({ id: r.id, workflow_state: r.workflow_state });
      }
    }
    assert.equal(seenSales.size, 130);
    for (const id of allSalesIdsA) assert.ok(seenSales.has(id), `missing sales invoice id: ${id}`);

    // Priority ordering: DELIVERED first, then SENT (needs pricing), then APPROVED
    assert.equal(allOrderedSales[0].id, oldSalesDeliveredId, 'DELIVERED invoice must sort first');
    assert.equal(allOrderedSales[0].workflow_state, 'DELIVERED');
    assert.equal(allOrderedSales[1].workflow_state, 'SENT');
    assert.equal(allOrderedSales[2].workflow_state, 'SENT');
    assert.ok(
      [allOrderedSales[1].id, allOrderedSales[2].id].includes(oldSalesNeedsPricingId),
      'older NEEDS_PRICING invoice must appear in priority slot',
    );

    // Clicking NEEDS_PRICING filter returns exact match to counts.needsPricing (2 rows, including older invoice)
    const salesNp = await app.inject({
      method: 'GET',
      url: '/api/sales-invoices?workflowState=NEEDS_PRICING&page=1&pageSize=50',
      headers: { authorization: `Bearer ${adminAToken}` },
    });
    assert.equal(salesNp.statusCode, 200);
    const salesNpJson = salesNp.json();
    assert.equal(salesNpJson.total, 2);
    assert.equal(salesNpJson.rows.length, 2);
    assert.ok(salesNpJson.rows.some((r: { id: string }) => r.id === oldSalesNeedsPricingId));

    // كل تبويب بالقائمة: عدده = نتيجة فلتره، ويبقى ثابتاً مهما كان التبويب المفتوح
    const tabCounts = salesNpJson.counts;
    assert.equal(tabCounts.all, 130);
    assert.equal(tabCounts.drafts + tabCounts.confirmed + tabCounts.voided, tabCounts.all);
    for (const [query, count] of [
      ['', tabCounts.all],
      ['workflowState=AWAITING_APPROVAL', tabCounts.awaitingApproval],
      ['documentStatus=DRAFT', tabCounts.drafts],
      ['documentStatus=CONFIRMED', tabCounts.confirmed],
      ['documentStatus=VOIDED', tabCounts.voided],
    ] as const) {
      const tab = await app.inject({
        method: 'GET',
        url: `/api/sales-invoices?${query}&page=1&pageSize=50`,
        headers: { authorization: `Bearer ${adminAToken}` },
      });
      assert.equal(tab.statusCode, 200, tab.body);
      assert.equal(tab.json().total, count, `tab total must equal its count: ${query || 'all'}`);
      assert.deepEqual(tab.json().counts, tabCounts, `counts must not depend on the open tab: ${query || 'all'}`);
    }
    assert.ok(tabCounts.awaitingApproval >= 1, 'delivered draft awaits approval');

    // 2. Purchases pagination across 3 pages (pageSize=50): 50 + 50 + 30 = 130, zero duplicates, zero missing
    const seenPurchases = new Set<string>();
    for (const p of [1, 2, 3]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/purchase-invoices?page=${p}&pageSize=50`,
        headers: { authorization: `Bearer ${adminAToken}` },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.total, 130);
      assert.equal(body.counts.needsPricing, 2, 'purchase needsPricing includes older invoice beyond first 100');
      assert.equal(body.rows.length, p < 3 ? 50 : 30);
      for (const r of body.rows) {
        assert.equal(seenPurchases.has(r.id), false, `duplicate purchase invoice id across pages: ${r.id}`);
        seenPurchases.add(r.id);
      }
    }
    assert.equal(seenPurchases.size, 130);
    for (const id of allPurchaseIdsA) assert.ok(seenPurchases.has(id), `missing purchase invoice id: ${id}`);

    // Purchases pricingState=NEEDS_PRICING returns exact match to counts.needsPricing (including older idx 4)
    const purchNp = await app.inject({
      method: 'GET',
      url: '/api/purchase-invoices?pricingState=NEEDS_PRICING&page=1&pageSize=50',
      headers: { authorization: `Bearer ${adminAToken}` },
    });
    assert.equal(purchNp.statusCode, 200);
    const purchNpJson = purchNp.json();
    assert.equal(purchNpJson.total, 2);
    assert.equal(purchNpJson.rows.length, 2);
    assert.ok(purchNpJson.rows.some((r: { id: string }) => r.id === oldPurchaseNeedsPricingId));

    // 3. User without pricing permission sees ZERO money fields and counts.needsPricing === 0
    for (const endpoint of ['/api/sales-invoices?page=1&pageSize=20', '/api/purchase-invoices?page=1&pageSize=20']) {
      const res = await app.inject({ method: 'GET', url: endpoint, headers: { authorization: `Bearer ${noPriceToken}` } });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.counts.needsPricing, 0, `${endpoint}: non-pricer must get needsPricing=0`);
      for (const row of body.rows) {
        assert.equal(row.money_hidden, true);
        assert.equal(Number(row.total_amount), 0);
        assert.equal(Number(row.paid_amount), 0);
        assert.equal(Number(row.remaining_amount), 0);
        assert.equal(Number(row.subtotal), 0);
        if ('returned_amount' in row) assert.equal(Number(row.returned_amount), 0);
      }
    }
    const noPriceSalesNp = await app.inject({
      method: 'GET',
      url: '/api/sales-invoices?workflowState=NEEDS_PRICING',
      headers: { authorization: `Bearer ${noPriceToken}` },
    });
    assert.equal(noPriceSalesNp.json().total, 0);
    const noPricePurchNp = await app.inject({
      method: 'GET',
      url: '/api/purchase-invoices?pricingState=NEEDS_PRICING',
      headers: { authorization: `Bearer ${noPriceToken}` },
    });
    assert.equal(noPricePurchNp.json().total, 0);

    // 4. Warehouse-scoped user (W1 only) sees & counts ONLY W1 invoices (110 total, 1 needsPricing)
    const scopedSales = await app.inject({
      method: 'GET',
      url: '/api/sales-invoices?page=1&pageSize=50',
      headers: { authorization: `Bearer ${scopedAccToken}` },
    });
    assert.equal(scopedSales.statusCode, 200);
    const scopedSalesJson = scopedSales.json();
    assert.equal(scopedSalesJson.total, 110);
    assert.equal(scopedSalesJson.counts.needsPricing, 1, 'W2 needsPricing invoice must NOT be counted for W1 user');
    assert.equal(scopedSalesJson.counts.delivered, 1);
    for (const r of scopedSalesJson.rows) assert.ok(w1SalesIds.has(r.id), 'W2 sales invoice leaked to W1 user');

    const scopedPurch = await app.inject({
      method: 'GET',
      url: '/api/purchase-invoices?page=1&pageSize=50',
      headers: { authorization: `Bearer ${scopedAccToken}` },
    });
    assert.equal(scopedPurch.statusCode, 200);
    const scopedPurchJson = scopedPurch.json();
    assert.equal(scopedPurchJson.total, 110);
    assert.equal(scopedPurchJson.counts.needsPricing, 1, 'W2 purchase needsPricing must NOT be counted for W1 user');
    for (const r of scopedPurchJson.rows) assert.ok(w1PurchaseIds.has(r.id), 'W2 purchase invoice leaked to W1 user');

    // 5. Cross-tenant isolation: Company B sees ONLY its 5 invoices and 0 needsPricing
    const compBSales = await app.inject({
      method: 'GET',
      url: '/api/sales-invoices?page=1&pageSize=50',
      headers: { authorization: `Bearer ${adminBToken}` },
    });
    assert.equal(compBSales.statusCode, 200);
    assert.equal(compBSales.json().total, 5);
    assert.equal(compBSales.json().counts.needsPricing, 0);

    const compBPurch = await app.inject({
      method: 'GET',
      url: '/api/purchase-invoices?page=1&pageSize=50',
      headers: { authorization: `Bearer ${adminBToken}` },
    });
    assert.equal(compBPurch.statusCode, 200);
    assert.equal(compBPurch.json().total, 5);
    assert.equal(compBPurch.json().counts.needsPricing, 0);

    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

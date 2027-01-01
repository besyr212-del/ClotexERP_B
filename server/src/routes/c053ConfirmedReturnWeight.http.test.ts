import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * C-053: وزن المرتجع المؤكد:
 * - في حالة DRAFT يقرأ الوزن الحالي للتوب.
 * - بعد التأكيد (CONFIRMED) يقرأ ABS(im.weight_delta_kg) من inventory_movements بدلاً من وزن التوب الحالي الذي قد يصبح 0 (كمرتجع شراء كامل أو إعادة بيع التوب).
 * - إذا كان الوزن مجهولاً (لا يوجد weight_delta_kg) يعيد null ويُعرض في المستند/الطباعة «—» بدلاً من «0» أو «0.00».
 */
test('C-053: confirmed return reads ABS(weight_delta_kg) (1.80 kg) instead of 0, and renders — when weight is unknown', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  assert.equal(url.hostname, '127.0.0.1');
  process.env.DATABASE_URL ??= url.href;
  process.env.JWT_SECRET ??= 'local-isolated-test-jwt-secret-0123456789';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c53_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    for (const c of ['discount_mode', 'tax_mode']) {
      await db.query(`ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS ${c} text`);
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

    const co = randomUUID();
    const adm = randomUUID();
    const wh = randomUUID();
    const su = randomUUID();
    const item = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'C53','فرع',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [su, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'بوليستر','P53','meter',true)", [item, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, {
      planCode: 'T',
      activatedAt: new Date().toISOString(),
      keySuffix: 'T',
    } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({
      sub: adm,
      companyId: co,
      username: 'adm',
      role: 'admin',
      permissions: [],
      isPlatformAdmin: false,
    });
    const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) => {
      const r = await app.inject({
        method,
        url: path,
        headers: { authorization: `Bearer ${token}` },
        payload: payload as never,
      });
      assert.ok(r.statusCode < 300, `${path}: ${r.body}`);
      return r.json();
    };

    // 1) مرتجع شراء كامل لتوب 10 م وزنه 1.80 كغ -> بعد التأكيد يصبح actual_weight_kg على التوب = 0، لكن المرتجع المؤكد يعرض 1.80 كغ
    const pi1 = randomUUID();
    const pil1 = randomUUID();
    const rollKnown = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'R53-KNOWN',$2,$3,10,1.80,4,'USD','AVAILABLE','LENGTH') RETURNING id`,
        [co, item, wh],
      )
    )[0].id as string;
    await q(
      `INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,warehouse_id,invoice_date,currency_code,exchange_rate_to_usd,subtotal,total_amount,paid_amount,remaining_amount,payment_status,document_status,subtotal_usd,total_amount_usd)
       VALUES ($1,$2,'PI-53-1',$3,$4,'2026-12-28','USD',1,40,40,0,40,'unpaid','CONFIRMED',40,40)`,
      [pi1, co, su, wh],
    );
    await q(
      `INSERT INTO purchase_invoice_lines(id,company_id,invoice_id,line_no,fabric_item_id,fabric_roll_id,description,quantity,unit,unit_cost,line_total,unit_cost_usd,line_total_usd)
       VALUES ($1,$2,$3,1,$4,$5,'بوليستر',10,'meter',4,40,4,40)`,
      [pil1, co, pi1, item, rollKnown],
    );

    const createdRet = (
      await call('POST', '/api/returns', {
        returnType: 'PURCHASE_RETURN',
        supplierId: su,
        originalPurchaseInvoiceId: pi1,
        currencyCode: 'USD',
        exchangeRateToUsd: 1,
        lines: [
          {
            description: 'بوليستر',
            quantity: 10,
            unitPrice: 4,
            unit: 'meter',
            fabricRollId: rollKnown,
            fabricItemId: item,
            originalPurchaseInvoiceLineId: pil1,
          },
        ],
      })
    ).data;

    // في حالة DRAFT يقرأ وزن التوب الحالي (1.80)
    const draftRet = (await call('GET', `/api/returns/${createdRet.id}`)).data;
    assert.equal(Number(draftRet.lines[0].roll_weight_kg), 1.8);

    // تأكيد المرتجع الكامل -> يصبح وزن التوب الحالي في fabric_rolls = 0
    await call('PATCH', `/api/returns/${createdRet.id}/confirm`, {});
    const rollAfterConfirm = (await q('SELECT actual_weight_kg::float8 AS w FROM fabric_rolls WHERE id=$1', [rollKnown]))[0];
    assert.equal(rollAfterConfirm.w, 0, 'full purchase return zeroes roll current weight');

    // المرتجع المؤكد يقرأ ABS(im.weight_delta_kg) = 1.80 لا 0
    const confirmedRet = (await call('GET', `/api/returns/${createdRet.id}`)).data;
    assert.equal(Number(confirmedRet.lines[0].roll_weight_kg), 1.8, 'confirmed return must return 1.80 kg from movement');

    // 2) مرتجع مؤكد لتوب بلا أي وزن معروف -> يعيد null لا 0
    const pi2 = randomUUID();
    const pil2 = randomUUID();
    const rollNoWeight = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,calculated_weight_kg,width_cm,gsm,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'R53-NOWEIGHT',$2,$3,10,NULL,NULL,NULL,NULL,4,'USD','AVAILABLE','LENGTH') RETURNING id`,
        [co, item, wh],
      )
    )[0].id as string;
    await q(
      `INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,warehouse_id,invoice_date,currency_code,exchange_rate_to_usd,subtotal,total_amount,paid_amount,remaining_amount,payment_status,document_status,subtotal_usd,total_amount_usd)
       VALUES ($1,$2,'PI-53-2',$3,$4,'2026-12-28','USD',1,40,40,0,40,'unpaid','CONFIRMED',40,40)`,
      [pi2, co, su, wh],
    );
    await q(
      `INSERT INTO purchase_invoice_lines(id,company_id,invoice_id,line_no,fabric_item_id,fabric_roll_id,description,quantity,unit,unit_cost,line_total,unit_cost_usd,line_total_usd)
       VALUES ($1,$2,$3,1,$4,$5,'بوليستر بلا وزن',10,'meter',4,40,4,40)`,
      [pil2, co, pi2, item, rollNoWeight],
    );
    const createdNoWeight = (
      await call('POST', '/api/returns', {
        returnType: 'PURCHASE_RETURN',
        supplierId: su,
        originalPurchaseInvoiceId: pi2,
        currencyCode: 'USD',
        exchangeRateToUsd: 1,
        lines: [
          {
            description: 'بوليستر بلا وزن',
            quantity: 10,
            unitPrice: 4,
            unit: 'meter',
            fabricRollId: rollNoWeight,
            fabricItemId: item,
            originalPurchaseInvoiceLineId: pil2,
          },
        ],
      })
    ).data;
    await call('PATCH', `/api/returns/${createdNoWeight.id}/confirm`, {});
    const confirmedNoWeight = (await call('GET', `/api/returns/${createdNoWeight.id}`)).data;
    assert.equal(confirmedNoWeight.lines[0].roll_weight_kg, null, 'unknown weight must be null, not 0');

    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-083 (item 3): syncExistingPurchaseRoll updates meter cost on kg-priced weight correction, keeps cut roll meter/yard repricing intact, and updates weight on transferred roll while preserving its warehouse', { skip: SKIP }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c083_w_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const s = String(sql).trim().toUpperCase();
        if (s === 'BEGIN' || s.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (s === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (s === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), supp = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','سوريا',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'W1','مستودع 1','FINISHED'),($2,$3,'W2','مستودع 2','FINISHED')", [wh1, wh2, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [supp, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,fabric_stage,is_active) VALUES ($1,$2,'قطن','CT-83W','meter','FINISHED',true)", [item, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C83W' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status = 200) => {
      const r = await raw(method, path, payload);
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };

    // 1) توب 100 م و25 كغ مسعّر بالكيلو على 4 (تكلفة المتر = 1.00): تصحيح الوزن إلى 30 يحدّث تكلفة المتر إلى 1.20 والوزن إلى 30 مع بقاء الطول 100 م
    const rollByKg = randomUUID();
    await q(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, actual_weight_kg, entry_basis, status)
       VALUES ($1,$2,'R-KG-100',$3,$4,100,25,'LENGTH','AVAILABLE')`,
      [rollByKg, co, item, wh1],
    );
    const invKg = (await call('POST', '/api/purchase-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-20', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, confirm: true,
      lines: [{
        fabricRollId: rollByKg, fabricItemId: item, warehouseId: wh1, description: 'قطن',
        quantity: 25, unit: 'kg', commodityType: 'FABRIC', materialKind: 'FABRIC', unitPrice: 4, lineTotal: 100,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED', weightKg: 25 },
      }],
    }, 201)).data as { id: string; invoiceNo?: string };

    const initKgRoll = (await q('SELECT length_m::float AS len, actual_weight_kg::float AS wt, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [rollByKg]))[0];
    assert.deepEqual(initKgRoll, { len: 100, wt: 25, cost: 1 });

    await call('PUT', `/api/purchase-invoices/${invKg.id}/confirmed`, {
      invoiceNo: invKg.invoiceNo ?? 'PI-KG-1', invoiceDate: '2026-12-20', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 120, discountTotal: 0, taxTotal: 0, totalAmount: 120, paidAmount: 0, remainingAmount: 120,
      lines: [{
        fabricRollId: rollByKg, fabricItemId: item, warehouseId: wh1, description: 'قطن',
        quantity: 30, unit: 'kg', commodityType: 'FABRIC', materialKind: 'FABRIC', unitPrice: 4, lineTotal: 120,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED', weightKg: 30 },
      }],
    });
    const fixedKgRoll = (await q('SELECT length_m::float AS len, actual_weight_kg::float AS wt, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [rollByKg]))[0];
    assert.deepEqual(fixedKgRoll, { len: 100, wt: 30, cost: 1.2 });

    // 2) توب مقصوص مسعّر بالمتر أو الياردة يعمل كما اليوم (مع عدم لمس كمية السطر المحفوظة 30م / 100 ياردة)
    const invCutMeter = (await call('POST', '/api/purchase-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-21', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 150, discountTotal: 0, taxTotal: 0, totalAmount: 150, paidAmount: 0, remainingAmount: 150, confirm: true,
      lines: [{
        warehouseId: wh1, description: 'قطن', quantity: 30, unit: 'meter', unitPrice: 5, lineTotal: 150,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED', weightKg: 9 },
      }],
    }, 201)).data as { id: string; invoiceNo?: string };
    const rollCutM = (await q('SELECT fabric_roll_id AS id FROM purchase_invoice_lines WHERE invoice_id=$1', [invCutMeter.id]))[0].id as string;
    await call('POST', '/api/stock-cuts', { cuts: [{ rollId: rollCutM, pieces: [20, 10] }] }, 201);
    const pieceM = (await q('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1', [rollCutM]))[0].id as string;

    await call('PUT', `/api/purchase-invoices/${invCutMeter.id}/confirmed`, {
      invoiceNo: invCutMeter.invoiceNo ?? 'PI-CM-1', invoiceDate: '2026-12-21', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 210, discountTotal: 0, taxTotal: 0, totalAmount: 210, paidAmount: 0, remainingAmount: 210,
      lines: [{
        fabricRollId: rollCutM, warehouseId: wh1, description: 'قطن', quantity: 30, unit: 'meter', unitPrice: 7, lineTotal: 210,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED', weightKg: 9 },
      }],
    });
    const afterCutM = (await q('SELECT length_m::float AS len, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [rollCutM]))[0];
    assert.deepEqual(afterCutM, { len: 20, cost: 7 });
    const afterCutMPiece = (await q('SELECT unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [pieceM]))[0];
    assert.equal(afterCutMPiece.cost, 7);

    const invCutYard = (await call('POST', '/api/purchase-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-21', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 91.44, discountTotal: 0, taxTotal: 0, totalAmount: 91.44, paidAmount: 0, remainingAmount: 91.44, confirm: true,
      lines: [{
        warehouseId: wh1, description: 'قطن', quantity: 100, unit: 'yard', unitPrice: 0.9144, lineTotal: 91.44,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED' },
      }],
    }, 201)).data as { id: string; invoiceNo?: string };
    const rollCutY = (await q('SELECT fabric_roll_id AS id FROM purchase_invoice_lines WHERE invoice_id=$1', [invCutYard.id]))[0].id as string;
    await call('POST', '/api/stock-cuts', { cuts: [{ rollId: rollCutY, pieces: [80, 11.44] }] }, 201);
    const pieceY = (await q('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1', [rollCutY]))[0].id as string;

    await call('PUT', `/api/purchase-invoices/${invCutYard.id}/confirmed`, {
      invoiceNo: invCutYard.invoiceNo ?? 'PI-CY-1', invoiceDate: '2026-12-21', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 182.88, discountTotal: 0, taxTotal: 0, totalAmount: 182.88, paidAmount: 0, remainingAmount: 182.88,
      lines: [{
        fabricRollId: rollCutY, warehouseId: wh1, description: 'قطن', quantity: 100, unit: 'yard', unitPrice: 1.8288, lineTotal: 182.88,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED' },
      }],
    });
    const afterCutY = (await q('SELECT length_m::float AS len, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [rollCutY]))[0];
    assert.deepEqual(afterCutY, { len: 80, cost: 2 });
    const afterCutYPiece = (await q('SELECT unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [pieceY]))[0];
    assert.equal(afterCutYPiece.cost, 2);

    // 3) توب منقول إلى مستودع آخر صُحّح وزنه في فاتورة الشراء: يتحدث وزنه ويبقى في مستودعه المنقول إليه
    const invMoved = (await call('POST', '/api/purchase-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-22', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 500, discountTotal: 0, taxTotal: 0, totalAmount: 500, paidAmount: 0, remainingAmount: 500, confirm: true,
      lines: [{
        warehouseId: wh1, description: 'قطن', quantity: 100, unit: 'meter', unitPrice: 5, lineTotal: 500,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED', weightKg: 24 },
      }],
    }, 201)).data as { id: string; invoiceNo?: string };
    const rollMoved = (await q('SELECT fabric_roll_id AS id FROM purchase_invoice_lines WHERE invoice_id=$1', [invMoved.id]))[0].id as string;

    // نقل مستودع التوب إلى المستودع الثاني (مثل تعديل مستودع ورقة الإدخال أو توب بمستودع مختلف عن ترويسة الفاتورة)
    await q(`UPDATE fabric_rolls SET warehouse_id=$2 WHERE id=$1`, [rollMoved, wh2]);

    await call('PUT', `/api/purchase-invoices/${invMoved.id}/confirmed`, {
      invoiceNo: invMoved.invoiceNo ?? 'PI-MV-1', invoiceDate: '2026-12-22', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 500, discountTotal: 0, taxTotal: 0, totalAmount: 500, paidAmount: 0, remainingAmount: 500,
      lines: [{
        fabricRollId: rollMoved, warehouseId: wh1, description: 'قطن', quantity: 100, unit: 'meter', unitPrice: 5, lineTotal: 500,
        metadata: { materialName: 'قطن', designCode: 'CT-83W', fabricStage: 'FINISHED', weightKg: 29.5 },
      }],
    });
    const afterMoved = (await q('SELECT warehouse_id, actual_weight_kg::float AS wt, length_m::float AS len FROM fabric_rolls WHERE id=$1', [rollMoved]))[0];
    assert.deepEqual(afterMoved, { warehouse_id: wh2, wt: 29.5, len: 100 });
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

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

test('C-008: نموذج المرتجع يعرض الوزن المباع وكود الخامة', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c008-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c008_' + randomUUID().replaceAll('-', '');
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
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });

    const co = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), supp = randomUUID(), item = randomUUID(), itemKg = randomUUID(), cust2 = randomUUID();
    const u = { admin: randomUUID(), accountant: randomUUID(), pricer: randomUUID(), pricerCost: randomUUID(), noPrice: randomUUID(), wh2: randomUUID() };
    await db.query("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'TR','فرع',true)", [co]);
    await db.query(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES
       ($1,$7,'adm','x','admin',true),($2,$7,'acc','x','accountant',true),($3,$7,'pricer','x','warehouse',true),
       ($4,$7,'pricercost','x','warehouse',true),($5,$7,'noprice','x','warehouse',true),($6,$7,'wh2','x','warehouse',true)`,
      [u.admin, u.accountant, u.pricer, u.pricerCost, u.noPrice, u.wh2, co],
    );
    await db.query("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W1','م1'),($2,$3,'W2','م2')", [wh1, wh2, co]);
    await db.query('INSERT INTO user_warehouses(user_id,warehouse_id,company_id,granted_by) VALUES ($1,$2,$3,$4)', [u.wh2, wh2, co, u.admin]);
    await db.query("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await db.query("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [supp, co]);
    await db.query("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'كتان','LN-7','meter',true)", [item, co]);
    await db.query("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'قطن كيلو','KG-7','kg',true)", [itemKg, co]);
    await db.query("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C2','عميل 2')", [cust2, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C008' } as never);

    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: u.admin, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false } as never);
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status = 200) => {
      const r = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };
    const mkRoll = async (over: Record<string, unknown> = {}) =>
      (await call('POST', '/api/inventory/rolls', { itemId: item, warehouseId: wh1, lengthM: 10, actualWeightKg: 2, ...over }, 201)).data.id as string;
    const sale = async (rollId: string, quantity: number, unit = 'meter') => (await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust, warehouseId: wh1, currencyCode: 'USD', subtotal: 10 * quantity, discountTotal: 0, taxTotal: 0,
      totalAmount: 10 * quantity, paidAmount: 0, remainingAmount: 10 * quantity, paymentStatus: 'unpaid', confirm: true,
      lines: [{ fabricRollId: rollId, warehouseId: wh1, description: 'بيع', quantity, unit, unitPrice: 10, lineTotal: 10 * quantity }],
    }, 201)).data.id as string;
    const source = async (kind: 'sales' | 'purchase', id: string) => {
      const l = (await call('GET', `/api/returns/source-invoice/${kind}/${id}`)).data.lines[0];
      return { weight: l.roll_weight_kg == null ? null : Number(l.roll_weight_kg), code: l.internal_code, name: l.item_name, line: l.id as string };
    };

    await t.test('توب مباع كاملاً: الوزن المباع وكود الخامة ولو كان السطر بلا خامة', async () => {
      const r = await mkRoll({ actualWeightKg: 10.13 });
      const inv = await sale(r, 10);
      await db.query('UPDATE sales_invoice_lines SET fabric_item_id=NULL WHERE invoice_id=$1', [inv]);
      const got = await source('sales', inv);
      assert.deepEqual([got.weight, got.code, got.name], [10.13, 'LN-7', 'كتان']);
    });

    await t.test('توب بيع جزء منه: وزن المباع لا الباقي، ولا يتغير بعد مرتجع جزئي', async () => {
      const r = await mkRoll({ actualWeightKg: 10 });
      const inv = await sale(r, 3);
      const got = await source('sales', inv);
      assert.equal(got.weight, 3);
      const ret = (await call('POST', '/api/returns', { returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: inv, currencyCode: 'USD',
        lines: [{ description: 'مرتجع', quantity: 1, unitPrice: 10, unit: 'meter', fabricRollId: r, originalSalesInvoiceLineId: got.line }] }, 201)).data.id;
      await call('PATCH', `/api/returns/${ret}/confirm`, {});
      assert.equal((await source('sales', inv)).weight, 3);
      assert.equal(Number((await db.query('SELECT actual_weight_kg w FROM fabric_rolls WHERE id=$1', [r])).rows[0].w), 8, 'ما يعود للمخزون كما كان');
    });

    await t.test('فاتورة قديمة: يُحسب من الوزن قبل البيع، وإلا «غير معروف» لا صفر', async () => {
      const r = await mkRoll({ actualWeightKg: 10 });
      const inv = await sale(r, 5);
      await db.query("UPDATE sales_invoice_lines SET metadata = metadata #- '{inventory,sold_weight_kg}' WHERE invoice_id=$1", [inv]);
      assert.equal((await source('sales', inv)).weight, 5);
      await db.query("UPDATE sales_invoice_lines SET metadata = metadata - 'inventory' WHERE invoice_id=$1", [inv]);
      assert.equal((await source('sales', inv)).weight, null);
    });

    await t.test('قطعة مقصوصة: وزنها هي، ويبقى بعد مرتجع جزئي', async () => {
      const r = await mkRoll({ actualWeightKg: 10 });
      const cut = (await call('POST', '/api/inventory/rolls/cut', { originalRollId: r, cutLengthM: 4, customerId: cust, unitPrice: 10, currencyCode: 'USD' }, 201)).data;
      const inv = { id: cut.invoice.id as string, piece: cut.cutPiece.id as string };
      const got = await source('sales', inv.id);
      assert.equal(got.weight, 4);
      const ret = (await call('POST', '/api/returns', { returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: inv.id, currencyCode: 'USD',
        lines: [{ description: 'مرتجع', quantity: 1, unitPrice: 10, unit: 'meter', fabricRollId: inv.piece, originalSalesInvoiceLineId: got.line }] }, 201)).data.id;
      await call('PATCH', `/api/returns/${ret}/confirm`, {});
      assert.equal((await source('sales', inv.id)).weight, 4);
    });

    await t.test('مرتجع شراء: الوزن منسوب إلى الكمية المشتراة بعد بيع جزء من التوب', async () => {
      const r = await mkRoll({ actualWeightKg: 10 });
      const inv = (await call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-30', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', subtotal: 50, discountTotal: 0, taxTotal: 0, totalAmount: 50, paidAmount: 0, remainingAmount: 50, confirm: true,
        lines: [{ fabricRollId: r, fabricItemId: item, warehouseId: wh1, description: 'كتان', quantity: 10, unit: 'meter', unitPrice: 5, lineTotal: 50 }],
      }, 201)).data.id as string;
      assert.equal((await source('purchase', inv)).weight, 10);
      await sale(r, 4);
      await db.query('UPDATE purchase_invoice_lines SET fabric_item_id=NULL WHERE invoice_id=$1', [inv]);
      const got = await source('purchase', inv);
      assert.deepEqual([got.weight, got.code], [10, 'LN-7']);
    });

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** C-043: أوردر فيه متر وكيلو: السطران يُحفظان، والتسليم والمتبقي والفاتورة كلٌّ بوحدته. */
test('C-043: an order with metre and kilo lines keeps both lines and delivers each in its own unit', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c43_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), it = randomUUID(), cu = randomUUID(), su = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة أ','A1',true)", [it, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cu, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [su, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const admin = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, expected?: number) => {
      const r = await app.inject({ method, url: path, headers: { authorization: `Bearer ${admin}` }, payload: payload as never });
      if (expected) assert.equal(r.statusCode, expected, `${path}: ${r.body}`); else assert.ok(r.statusCode < 300, `${path}: ${r.body}`);
      return r.json();
    };
    const kgItem = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'خامة كيلو','K1','kg',true)", [kgItem, co]);
    await q("UPDATE fabric_items SET unit='meter' WHERE id=$1", [it]);
    const roll = async (item: string, bc: string, len: number, basis: 'LENGTH' | 'WEIGHT', weight: number | null) => (await q(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,1,'USD','AVAILABLE',$7) RETURNING id",
      [co, bc, item, wh, len, weight, basis]))[0].id as string;
    const line = (materialName: string, length: number, unitType: 'meter' | 'kg', price: number) => ({ materialName, colorName: 'أحمر', length, metersPerRoll: length, rollCount: 1, unitType, price });
    const order = (await call('POST', '/api/customer-orders', { date: '2026-12-27', customerId: cu, currency: 'USD', items: [line('خامة أ', 6, 'meter', 2), line('خامة كيلو', 4, 'kg', 3)] })).data;
    const saved = await q('SELECT id, unit_type u, length::float8 n, price::float8 p FROM customer_order_lines WHERE order_id=$1 ORDER BY line_no', [order.id]);
    assert.deepEqual(saved.map((l) => [l.u, l.n, l.p]), [['meter', 6, 2], ['kg', 4, 3]], 'السطران محفوظان');
    const [lM, lK] = saved.map((l) => l.id as string);
    for (const status of ['pending_supply', 'partial_ready', 'ready_pickup']) await call('PATCH', `/api/customer-orders/${order.id}/status`, { status });
    await call('PATCH', `/api/customer-orders/${order.id}/status`, { status: 'completed' }, 409);
    const summary = async () => { const s = (await call('GET', `/api/customer-orders/${order.id}`)).data.quantitySummary; return [s.totalMeters, s.deliveredMeters, s.remainingToSupplyMeters, s.kg.total, s.kg.delivered, s.kg.remainingToSupply]; };
    const preview = async () => (await call('GET', `/api/customer-orders/import-preview/${order.orderNumber}`)).data.lines.map((l: { unitType: string; remainingMeters: number }) => [l.unitType, l.remainingMeters]);
    assert.deepEqual(await summary(), [6, 0, 6, 4, 0, 4]);
    assert.deepEqual(await preview(), [['meter', 6], ['kg', 4]]);

    const sell = async (lines: Array<{ rollId: string; orderLine: string; quantity: number; unit: 'meter' | 'kg' }>, expected?: number) => {
      const total = lines.reduce((n, l) => n + l.quantity * 2, 0);
      const inv = (await call('POST', '/api/sales-invoices', { invoiceNo: 'x', invoiceDate: '2026-12-28', customerId: cu, warehouseId: wh, customerOrderId: order.id, currencyCode: 'USD', subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total,
        lines: lines.map((l) => ({ fabricRollId: l.rollId, customerOrderLineId: l.orderLine, quantity: l.quantity, unit: l.unit, ...(l.unit === 'kg' ? { commodityType: 'FABRIC' } : {}), unitPrice: 2, lineDiscount: 0, lineTax: 0, lineTotal: l.quantity * 2, metadata: {} })) })).data.id as string;
      return { inv, res: await call('POST', `/api/sales-invoices/${inv}/confirm`, {}, expected) };
    };
    const m1 = await roll(it, 'M1', 5, 'LENGTH', null), k1 = await roll(kgItem, 'K1', 1.5, 'WEIGHT', 1.5), kL = await roll(kgItem, 'KL', 40, 'LENGTH', 2.5), m2 = await roll(it, 'M2', 1, 'LENGTH', null);
    const freeDrafts = async () => { await q('DELETE FROM inventory_roll_reservations'); await q("UPDATE fabric_rolls SET status='AVAILABLE'"); await q("DELETE FROM sales_invoices WHERE document_status='DRAFT'"); };
    // الوحدتان لا تختلطان: توب كيلو على سطر متر وبالعكس يُرفض كله
    assert.match((await sell([{ rollId: m1, orderLine: lM, quantity: 5, unit: 'meter' }, { rollId: k1, orderLine: lM, quantity: 1.5, unit: 'kg' }], 400)).res.message, /مطلوب بالمتر/);
    await freeDrafts();
    assert.match((await sell([{ rollId: m1, orderLine: lK, quantity: 3, unit: 'meter' }], 400)).res.message, /مطلوب بالكيلو/);
    await freeDrafts();
    // تسليم جزئي في فاتورة واحدة: 5 م و1.5 كغ
    const first = await sell([{ rollId: m1, orderLine: lM, quantity: 5, unit: 'meter' }, { rollId: k1, orderLine: lK, quantity: 1.5, unit: 'kg' }]);
    assert.deepEqual(await summary(), [6, 5, 1, 4, 1.5, 2.5], 'المباع بالكيلو يُحسب بعد خروج التوب من المخزون');
    assert.deepEqual(await preview(), [['meter', 1], ['kg', 2.5]]);
    // توب طوله 40 م ووزنه 2.5 كغ يُسلّم 2.5 كغ لا 40
    await sell([{ rollId: m2, orderLine: lM, quantity: 1, unit: 'meter' }, { rollId: kL, orderLine: lK, quantity: 2.5, unit: 'kg' }]);
    assert.deepEqual(await summary(), [6, 6, 0, 4, 4, 0]);
    assert.equal((await q('SELECT status FROM customer_orders WHERE id=$1', [order.id]))[0].status, 'ready_pickup');
    // إلغاء الفاتورة الأولى يعيد المتبقي بوحدتيه، ثم الإغلاق يُرفض حتى يُسلّم كله
    await call('POST', `/api/sales-invoices/${first.inv}/void`, { reason: 'تجربة' });
    assert.deepEqual(await summary(), [6, 1, 5, 4, 2.5, 1.5]);
    await call('PATCH', `/api/customer-orders/${order.id}/status`, { status: 'completed' }, 409);
    await sell([{ rollId: m1, orderLine: lM, quantity: 5, unit: 'meter' }, { rollId: k1, orderLine: lK, quantity: 1.5, unit: 'kg' }]);
    await call('PATCH', `/api/customer-orders/${order.id}/status`, { status: 'completed' });
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

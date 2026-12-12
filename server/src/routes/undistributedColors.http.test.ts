import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('undistributed colour quantity: visible row, distribute keeps total, no reservation/delivery before allocation, permissions', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'sales', ['customers.view', 'customers.manage']), ac: tok(ac, 'accountant', ['customers.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });

    const cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ')", [cust, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'D1','COMO')", [item, co]);
    const order = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status,expected_date) VALUES ($1,'U1',$2,'pending_supply','2030-01-01') RETURNING id", [co, cust]))[0].id as string;
    const mk = async (no: number, name: string, code: string, len: number, und = false) => (await q(
      "INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_name,color_code,length,unit_type,is_undistributed) VALUES ($1,$2,$3,'COMO','D1',$4,$5,$6,'meter',$7) RETURNING id", [co, order, no, name, code, len, und]))[0].id as string;
    const black = await mk(1, 'أسود', 'V1', 3000), brown = await mk(2, 'بني', 'V2', 2000), und = await mk(3, '', '', 5000, true);
    const adm = as('admin'), wkc = as('wk'), nb = as('nb');
    const total = async () => Number((await q('SELECT sum(length) s FROM customer_order_lines WHERE order_id=$1', [order]))[0].s);
    const undQty = async () => Number((await q('SELECT COALESCE(sum(length),0) s FROM customer_order_lines WHERE order_id=$1 AND is_undistributed', [order]))[0].s);
    const sav = async (n: string, fn: () => Promise<unknown>) => { await db.query(`SAVEPOINT ${n}`); try { return await fn(); } finally { await db.query(`ROLLBACK TO SAVEPOINT ${n}`); } };

    // الصف الظاهر والملخص
    const g = (await adm('GET', `/api/customer-orders/${order}`)).json().data;
    assert.equal(g.quantitySummary.totalMeters, 10000);
    assert.equal(g.quantitySummary.undistributedMeters, 5000);
    assert.equal(g.quantitySummary.distributedMeters, 5000, 'الموزع = الألوان الفعلية فقط');
    assert.equal(g.quantitySummary.remainingToSupplyMeters, 5000, 'المتبقي للتوريد منفصل عن غير الموزع');

    // الحجز والتسليم ممنوعان قبل التوزيع (حارس قاعدة البيانات)
    const roll = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'U-R1',$2,$3,100,'AVAILABLE') RETURNING id", [co, item, wh]))[0].id as string;
    await sav('s1', async () => assert.rejects(db.query("INSERT INTO inventory_roll_reservations(company_id,roll_id,reference_type,reference_id,reference_no) VALUES ($1,$2,'CUSTOMER_ORDER_LINE',$3,'U1')", [co, roll, und]), /كمية غير موزعة/));
    const inv = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,document_status,customer_order_id) VALUES ($1,'UINV',$2,'DRAFT',$3) RETURNING id", [co, cust, order]))[0].id as string;
    await sav('s2', async () => assert.rejects(db.query("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,quantity,customer_order_line_id) VALUES ($1,$2,1,10,$3)", [co, inv, und]), /كمية غير موزعة/));
    // وعلى لون فعلي مسموح
    await db.query("INSERT INTO inventory_roll_reservations(company_id,roll_id,reference_type,reference_id,reference_no) VALUES ($1,$2,'CUSTOMER_ORDER_LINE',$3,'U1')", [co, roll, black]);

    // الصلاحيات
    assert.equal((await nb('POST', `/api/customer-orders/${order}/lines/${und}/distribute`, { allocations: [{ colorName: 'بيج', colorCode: 'V3', qty: 100 }] })).statusCode, 403);

    // توزيع 2000 على البيج: الإجمالي ثابت وغير الموزع 3000
    const r1 = await wkc('POST', `/api/customer-orders/${order}/lines/${und}/distribute`, { allocations: [{ colorName: 'بيج', colorCode: 'V3', qty: 2000 }] });
    assert.equal(r1.statusCode, 200, r1.body);
    assert.equal(await total(), 10000);
    assert.equal(await undQty(), 3000);
    const beige = (await q("SELECT length::float l, price FROM customer_order_lines WHERE order_id=$1 AND color_name='بيج' AND color_code='V3' AND NOT is_undistributed", [order]));
    assert.equal(beige.length, 1); assert.equal(beige[0].l, 2000);
    // توزيع إضافي على اللون نفسه يزيد السطر ولا ينشئ مكرراً
    assert.equal((await wkc('POST', `/api/customer-orders/${order}/lines/${und}/distribute`, { allocations: [{ colorName: 'بيج', colorCode: 'V3', qty: 500 }] })).statusCode, 200);
    assert.equal((await q("SELECT count(*)::int n FROM customer_order_lines WHERE order_id=$1 AND color_name='بيج'", [order]))[0].n, 1);
    assert.equal(await undQty(), 2500); assert.equal(await total(), 10000);

    // رفض: تجاوز المتبقي، سطر ملوّن، ألوان مكررة، كمية صفرية
    assert.equal((await wkc('POST', `/api/customer-orders/${order}/lines/${und}/distribute`, { allocations: [{ colorName: 'احمر', colorCode: 'V9', qty: 2501 }] })).statusCode, 400);
    assert.equal((await wkc('POST', `/api/customer-orders/${order}/lines/${black}/distribute`, { allocations: [{ colorName: 'احمر', colorCode: 'V9', qty: 10 }] })).statusCode, 409);
    assert.equal((await wkc('POST', `/api/customer-orders/${order}/lines/${und}/distribute`, { allocations: [{ colorName: 'x', qty: 1 }, { colorName: 'X', qty: 1 }] })).statusCode, 400);
    assert.equal(await undQty(), 2500);

    // لا حجز ولا حركة مخزنية ناتجة عن التوزيع
    assert.equal((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE reference_id=$1", [und]))[0].n, 0);
    assert.equal((await q("SELECT length_m::float l FROM fabric_rolls WHERE id=$1", [roll]))[0].l, 100);

    // توزيع كامل المتبقي يحذف سطر غير الموزع والإجمالي ثابت
    const r2 = await wkc('POST', `/api/customer-orders/${order}/lines/${und}/distribute`, { allocations: [{ colorName: 'احمر', colorCode: 'V9', qty: 2500 }] });
    assert.equal(r2.statusCode, 200, r2.body);
    assert.equal(await undQty(), 0); assert.equal(await total(), 10000);
    assert.equal((await q('SELECT count(*)::int n FROM customer_order_lines WHERE id=$1', [und]))[0].n, 0);
    assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE entity_id=$1 AND action='DISTRIBUTE_COLORS'", [order]))[0].n, 3);
    // لا لون وهمي في شجرة الألوان
    assert.equal((await q("SELECT count(*)::int n FROM fabric_colors WHERE name_ar IN ('بيج','احمر','')", []))[0].n, 0);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
    await db.end();
  }
});

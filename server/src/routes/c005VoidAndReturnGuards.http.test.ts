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

test('C-005: إلغاء البيع والمرتجع بعد حركة لاحقة، والوزن يعود مع الطول', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c005-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c005_' + randomUUID().replaceAll('-', '');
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
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C005' } as never);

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
    // كل الطلبات داخل معاملة واحدة، فالوقت ثابت: نرتّب الحركات والمستندات كما تحدث فعلاً
    let tick = 0;
    const stamp = async () => {
      tick += 1;
      const at = `now() + interval '${tick} seconds'`;
      await db.query(`UPDATE inventory_movements SET created_at=${at} WHERE company_id=$1 AND created_at=now()`, [co]);
      await db.query(`UPDATE sales_invoices SET confirmed_at=${at} WHERE company_id=$1 AND confirmed_at=now()`, [co]);
      await db.query(`UPDATE return_invoices SET posted_at=${at} WHERE company_id=$1 AND posted_at=now()`, [co]);
    };
    const roll = async (id: string) => {
      const r = (await db.query('SELECT length_m, status, actual_weight_kg a, calculated_weight_kg c FROM fabric_rolls WHERE id=$1', [id])).rows[0];
      return [Number(r.length_m), r.status, r.a == null ? null : Number(r.a), r.c == null ? null : Number(r.c)];
    };
    const newRoll = async (lengthM: number, a: number | null, c: number | null, over: Record<string, unknown> = {}) => {
      const id = await mkRoll({ lengthM, ...(a == null ? { actualWeightKg: undefined } : { actualWeightKg: a }), ...over });
      await db.query('UPDATE fabric_rolls SET actual_weight_kg=$2, calculated_weight_kg=$3 WHERE id=$1', [id, a, c]);
      await stamp();
      return id;
    };
    const sale = async (parts: Array<[string, number]>, unit = 'meter', fabric = item, customerId = cust) => {
      const qty = parts.reduce((n, p) => n + p[1], 0);
      const id = (await call('POST', '/api/sales-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId, warehouseId: wh1, currencyCode: 'USD', subtotal: 10 * qty, discountTotal: 0, taxTotal: 0,
        totalAmount: 10 * qty, paidAmount: 0, remainingAmount: 10 * qty, paymentStatus: 'unpaid', confirm: true,
        lines: parts.map(([rollId, q]) => ({ fabricRollId: rollId, fabricItemId: fabric, warehouseId: wh1, description: 'بيع', quantity: q, unit, ...(unit === 'kg' ? { commodityType: 'FABRIC' } : {}), unitPrice: 10, lineTotal: 10 * q })),
      }, 201)).data.id as string;
      await stamp();
      return id;
    };
    const voidSale = async (id: string, status = 200) => { const r = await call('POST', `/api/sales-invoices/${id}/void`, {}, status); await stamp(); return String(r.message ?? ''); };
    const giveBack = async (inv: string, rollId: string, quantity: number, unit = 'meter', customerId = cust) => {
      const line = (await db.query('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1 AND fabric_roll_id=$2', [inv, rollId])).rows[0].id;
      const d = (await call('POST', '/api/returns', { returnType: 'SALES_RETURN', customerId, originalSalesInvoiceId: inv, currencyCode: 'USD',
        lines: [{ description: 'مرتجع', quantity, unitPrice: 10, unit, fabricRollId: rollId, originalSalesInvoiceLineId: line }] }, 201)).data;
      await call('PATCH', `/api/returns/${d.id}/confirm`, {});
      await stamp();
      return { id: d.id as string, no: (await db.query('SELECT return_no FROM return_invoices WHERE id=$1', [d.id])).rows[0].return_no as string };
    };
    const cancelReturn = async (id: string, status = 200) => { const r = await call('PATCH', `/api/returns/${id}/cancel`, {}, status); await stamp(); return String(r.message ?? ''); };
    const barcode = async (id: string) => (await db.query('SELECT barcode FROM fabric_rolls WHERE id=$1', [id])).rows[0].barcode as string;
    const moves = async (id: string) => {
      const r = (await db.query("SELECT COALESCE(SUM(length_delta_m),0) l, COALESCE(SUM(weight_delta_kg),0) w FROM inventory_movements WHERE roll_id=$1 AND reference_type IN ('SALES_INVOICE','SALES_INVOICE_VOID','SALES_INVOICE_EDIT','RETURN_INVOICE','RETURN_INVOICE_REVERSAL')", [id])).rows[0];
      return [Number(r.l), Number(r.w)];
    };
    const books = async () => {
      const r = (await db.query(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) d FROM journal_lines jl WHERE jl.company_id=$1`, [co])).rows[0];
      assert.equal(Number(r.d), 0, 'القيود متوازنة');
    };
    const rowCounts = async () => (await db.query('SELECT (SELECT count(*) FROM inventory_movements) m, (SELECT count(*) FROM journal_entries) j')).rows[0];

    await t.test('إلغاء بيع جزئي وكامل: الطول والوزن الفعلي والمحسوب يعودون، والحركة فيها الوزن', async () => {
      for (const sold of [5, 35]) {
        const r = await newRoll(35, 7.88, 7.7);
        const inv = await sale([[r, sold]]);
        await voidSale(inv);
        assert.deepEqual(await roll(r), [35, 'AVAILABLE', 7.88, 7.7]);
        assert.deepEqual(await moves(r), [0, 0]);
        await voidSale(inv, 400); // إلغاء ثانٍ لا يعيد الكمية مرتين
        assert.deepEqual(await roll(r), [35, 'AVAILABLE', 7.88, 7.7]);
      }
      const noWeight = await newRoll(20, null, null);
      await voidSale(await sale([[noWeight, 20]]));
      assert.deepEqual(await roll(noWeight), [20, 'AVAILABLE', null, null]);
      await books();
    });

    await t.test('توب بالكيلو: إلغاء بيع جزئي وكامل، وتوب طول يُباع بوزنه', async () => {
      const w = await newRoll(12, 12, null, { itemId: itemKg });
      await db.query("UPDATE fabric_rolls SET entry_basis='WEIGHT' WHERE id=$1", [w]);
      await voidSale(await sale([[w, 5]], 'kg', itemKg));
      assert.deepEqual(await roll(w), [12, 'AVAILABLE', 12, null]);
      await voidSale(await sale([[w, 12]], 'kg', itemKg));
      assert.deepEqual(await roll(w), [12, 'AVAILABLE', 12, null]);
      const byLength = await newRoll(30, 9, null, { itemId: itemKg });
      await voidSale(await sale([[byLength, 9]], 'kg', itemKg));
      assert.deepEqual(await roll(byLength), [30, 'AVAILABLE', 9, null]);
      await books();
    });

    await t.test('توب 100 م: بيع 20 ثم 30 ثم إلغاء الأولى = 70، ثم إلغاء الثانية = 100', async () => {
      const r = await newRoll(100, 20, null);
      const a = await sale([[r, 20]]), b = await sale([[r, 30]]);
      await voidSale(a);
      assert.deepEqual(await roll(r), [70, 'AVAILABLE', 14, null]);
      await voidSale(b);
      assert.deepEqual(await roll(r), [100, 'AVAILABLE', 20, null]);
      const c = await sale([[r, 40]]); await sale([[r, 60]]);
      await voidSale(c); // الباقي مباع بالكامل: يعود المتاح من الأولى فقط
      assert.deepEqual(await roll(r), [40, 'AVAILABLE', 8, null]);
      await books();
    });

    await t.test('تعديل فاتورة مؤكدة: الوزن يُحسب من جديد ولا ينقص مرتين', async () => {
      const r = await newRoll(35, 7, 7);
      const inv = await sale([[r, 5]]);
      const no = (await db.query('SELECT invoice_no FROM sales_invoices WHERE id=$1', [inv])).rows[0].invoice_no;
      await call('PUT', `/api/sales-invoices/${inv}/confirmed`, { invoiceNo: no, invoiceDate: '2026-12-30', customerId: cust, warehouseId: wh1, currencyCode: 'USD',
        subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, paymentStatus: 'unpaid',
        lines: [{ fabricRollId: r, fabricItemId: item, warehouseId: wh1, description: 'بيع', quantity: 10, unit: 'meter', unitPrice: 10, lineTotal: 100 }] });
      await stamp();
      assert.deepEqual(await roll(r), [25, 'AVAILABLE', 5, 5]);
      await voidSale(inv);
      assert.deepEqual(await roll(r), [35, 'AVAILABLE', 7, 7]);
      assert.deepEqual(await moves(r), [0, 0]);
      await books();
    });

    await t.test('فاتورة عليها مرتجع مؤكد: الإلغاء مرفوض برقم المرتجع وبلا أثر، ويمر بعد إلغاء المرتجع', async () => {
      const r = await newRoll(50, 10, null);
      const inv = await sale([[r, 10]]);
      const ret = await giveBack(inv, r, 4);
      const before = await rowCounts();
      assert.match(await voidSale(inv, 400), new RegExp(ret.no));
      assert.deepEqual(await rowCounts(), before);
      assert.deepEqual(await roll(r), [44, 'AVAILABLE', 8.8, null]);
      await cancelReturn(ret.id);
      assert.deepEqual(await roll(r), [40, 'AVAILABLE', 8, null]);
      await voidSale(inv);
      assert.deepEqual(await roll(r), [50, 'AVAILABLE', 10, null]);
      await books();
    });

    await t.test('توب محجوز أو معطّل أو عند مصنع أو نُقل: إلغاء البيع والمرتجع مرفوض بالباركود وبلا أثر', async () => {
      const set = (id: string, status: string) => db.query('UPDATE fabric_rolls SET status=$2 WHERE id=$1', [id, status]);
      const r = await newRoll(50, 10, null), code = await barcode(r);
      const inv = await sale([[r, 10]]);
      const other = await newRoll(50, 10, null), otherInv = await sale([[other, 50]]), ret = await giveBack(otherInv, other, 20), otherCode = await barcode(other);
      for (const [status, why] of [['RESERVED', 'محجوز'], ['DAMAGED', 'معطّل'], ['INACTIVE', 'غير فعّال'], ['TRANSFERRED', 'منقول'], ['AT_EXTERNAL_JOB', 'مصنع']]) {
        await set(r, status); await set(other, status);
        const before = await rowCounts();
        const m1 = await voidSale(inv, 400), m2 = await cancelReturn(ret.id, 400);
        assert.ok(m1.includes(code) && m1.includes(why), m1);
        assert.ok(m2.includes(otherCode) && m2.includes(why), m2);
        assert.deepEqual(await rowCounts(), before);
        assert.equal((await roll(r))[0], 40);
        assert.equal((await roll(other))[0], 20);
        await set(r, 'AVAILABLE'); await set(other, 'AVAILABLE');
      }
      const move = async (to: string) => {
        for (const id of [r, other]) await call('POST', `/api/inventory/rolls/${id}/move`, { toWarehouseId: to });
        await stamp();
      };
      await move(wh2);
      assert.match(await voidSale(inv, 400), /مستودع آخر/);
      assert.match(await cancelReturn(ret.id, 400), /مستودع آخر/);
      await move(wh1);
      await voidSale(inv); await cancelReturn(ret.id);
      assert.deepEqual(await roll(r), [50, 'AVAILABLE', 10, null]);
      assert.deepEqual(await roll(other), [0, 'SOLD', 0, null]);
      await books();
    });

    await t.test('إلغاء مرتجع بعد أن بيعت كميته: مرفوض؛ وبيع جزء مع بقاء الكمية: مقبول', async () => {
      const r = await newRoll(30, 6, null);
      const inv = await sale([[r, 30]]);
      const ret = await giveBack(inv, r, 10);
      const again = await sale([[r, 4]], 'meter', item, cust2);
      assert.ok((await cancelReturn(ret.id, 400)).includes(await barcode(r)));
      assert.deepEqual(await roll(r), [6, 'AVAILABLE', 1.2, null]);
      await voidSale(again);
      await cancelReturn(ret.id);
      assert.deepEqual(await roll(r), [0, 'SOLD', 0, null]);
      await books();
    });

    await t.test('مرتجع لتوب بلا وزن محسوب: لا يُكتب وزن الجزء على أنه وزن التوب', async () => {
      const r = await newRoll(35, 7.88, null);
      const ret = await giveBack(await sale([[r, 5]]), r, 5);
      assert.deepEqual(await roll(r), [35, 'AVAILABLE', 7.88, null]);
      await cancelReturn(ret.id);
      assert.deepEqual(await roll(r), [30, 'AVAILABLE', 6.754, null]);
      const full = await newRoll(35, 7.88, null);
      await giveBack(await sale([[full, 35]]), full, 35);
      assert.deepEqual(await roll(full), [35, 'AVAILABLE', 7.88, null]);
      const none = await newRoll(20, null, null);
      await db.query('UPDATE fabric_rolls SET width_cm=100, gsm=200 WHERE id=$1', [none]);
      await giveBack(await sale([[none, 5]]), none, 5);
      assert.deepEqual(await roll(none), [20, 'AVAILABLE', null, null]);
    });

    await t.test('حذف عميل: بيع ثم مرتجع ثم بيع ثانٍ للتوب نفسه يُعكس من الأحدث، والمخزون يعود كاملاً', async () => {
      const r = await newRoll(30, 6, null);
      const first = await sale([[r, 30]], 'meter', item, cust2);
      await giveBack(first, r, 30, 'meter', cust2);
      await sale([[r, 30]], 'meter', item, cust2);
      const { purgeCustomerAccount } = await import('../services/purgeCustomerService.js');
      const done = await purgeCustomerAccount(co, cust2, u.admin);
      assert.equal(done.cancelledReturnInvoices, 1);
      assert.deepEqual(await roll(r), [30, 'AVAILABLE', 6, null]);
      await books();
    });

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

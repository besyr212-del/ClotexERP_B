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

test('C-011: سعر الشراء يصل إلى تكلفة التوب، ومسودة البيع المباشر بلا سعر تُعدّ «مطلوب تسعيرها»', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c011-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c011_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), supp = randomUUID(), item = randomUUID();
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
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C011' } as never);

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
    const cost = async (id: string) => {
      const r = (await db.query('SELECT unit_cost, currency_code FROM fabric_rolls WHERE id=$1', [id])).rows[0];
      return [r.unit_cost == null ? null : Number(r.unit_cost), r.currency_code];
    };
    const buy = async (rollId: string | null, price: number, over: Record<string, unknown> = {}, confirm = true, currencyCode = 'USD') => {
      const qty = Number(over.quantity ?? 10), total = Math.round(qty * price * 100) / 100;
      const inv = (await call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-30', supplierId: supp, warehouseId: wh1, currencyCode, ...(currencyCode === 'USD' ? {} : { exchangeRateToUsd: 50 }),
        subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, confirm,
        lines: [{ ...(rollId ? { fabricRollId: rollId, fabricItemId: item } : { metadata: { materialName: 'كتان', designCode: 'LN-7', colorName: 'احمر', colorCode: 'R1' } }),
          warehouseId: wh1, description: 'كتان', quantity: qty, unit: 'meter', unitPrice: price, lineTotal: total, ...over }],
      }, 201)).data.id as string;
      const line = (await db.query('SELECT id, fabric_roll_id FROM purchase_invoice_lines WHERE invoice_id=$1', [inv])).rows[0];
      return { inv, line: line.id as string, roll: line.fabric_roll_id as string };
    };
    const reprice = (inv: string, line: string, unitPrice: number) => call('PUT', `/api/purchase-invoices/${inv}/prices`, { lines: [{ lineId: line, unitPrice }] });
    const glBalanced = async () => assert.equal(Number((await db.query(
      'SELECT COALESCE(ABS(SUM(debit-credit)),0) AS d FROM journal_lines WHERE company_id=$1', [co])).rows[0].d), 0);
    const saleBody = (rollId: string, price: number, confirm: boolean) => ({
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust, warehouseId: wh1, currencyCode: 'USD', subtotal: 10 * price, discountTotal: 0, taxTotal: 0,
      totalAmount: 10 * price, paidAmount: 0, remainingAmount: 10 * price, paymentStatus: 'unpaid', confirm,
      lines: [{ fabricRollId: rollId, fabricItemId: item, warehouseId: wh1, description: 'بيع', quantity: 10, unit: 'meter', unitPrice: price, lineTotal: 10 * price }],
    });

    await t.test('توب مُدخل بلا تكلفة ثم اشتُري بسعر: يأخذ السعر، وبيعه يحفظ التكلفة', async () => {
      const roll = await mkRoll();
      assert.equal((await cost(roll))[0], null);
      await buy(roll, 5);
      assert.deepEqual(await cost(roll), [5, 'USD']);
      const sale = (await call('POST', '/api/sales-invoices', saleBody(roll, 9, true), 201)).data.id;
      const line = (await db.query('SELECT cost_total, cost_missing FROM sales_invoice_lines WHERE invoice_id=$1', [sale])).rows[0];
      assert.equal(Number(line.cost_total), 50);
      assert.equal(line.cost_missing, false);
      await glBalanced();
    });

    await t.test('إدخال خامة ← إرسالية شراء ← تسعير ← فاتورة: التكلفة تصل إلى التوب', async () => {
      const op = (await call('POST', '/api/intake-operations', { actionType: 'PURCHASE', warehouseId: wh1, supplierId: supp }, 201)).data.id;
      const roll = await mkRoll({ intakeOperationId: op });
      const fin = (await call('POST', `/api/intake-operations/${op}/finalize`, {})).data;
      const slip = fin.dispatchSlip.id as string;
      const slipLine = (await db.query('SELECT id FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip])).rows[0].id;
      await call('PATCH', `/api/intake-dispatch-slips/${slip}/lines`, { lines: [{ lineId: slipLine, unitPrice: 6 }] });
      await app.inject({ method: 'POST', url: `/api/intake-dispatch-slips/${slip}/create-purchase-invoice`, headers: { authorization: `Bearer ${token}` }, payload: {} });
      assert.deepEqual(await cost(roll), [6, 'USD']);
    });

    await t.test('تعديل السعر بعد الاعتماد: التوب الجديد والمربوط والقطعة المقصوصة منه يتبعون السعر، والمبيع سابقاً لا تتغير لقطته', async () => {
      const made = await buy(null, 5);
      assert.deepEqual(await cost(made.roll), [5, 'USD']);
      await reprice(made.inv, made.line, 7);
      assert.deepEqual(await cost(made.roll), [7, 'USD']);

      const roll = await mkRoll({ lengthM: 30, actualWeightKg: 6 });
      const p = await buy(roll, 4, { quantity: 30 });
      await call('POST', '/api/stock-cuts', { cuts: [{ rollId: roll, pieces: [20, 10] }] }, 201);
      const child = (await db.query('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1', [roll])).rows[0].id as string;
      assert.equal((await cost(child))[0], 4);
      const sale = (await call('POST', '/api/sales-invoices', saleBody(child, 9, true), 201)).data.id;
      await reprice(p.inv, p.line, 3);
      assert.equal((await cost(roll))[0], 3);
      assert.equal((await cost(child))[0], 3);
      assert.equal(Number((await db.query('SELECT cost_total FROM sales_invoice_lines WHERE invoice_id=$1', [sale])).rows[0].cost_total), 40);
      await glBalanced();
    });

    await t.test('توب حُمّلت عليه مصنعية: التعديل يضيف الفرق ولا يمسح المصنعية، والاعتماد لا يغيّر تكلفة موجودة', async () => {
      const p = await buy(await mkRoll(), 5);
      await db.query('UPDATE fabric_rolls SET unit_cost=7 WHERE id=$1', [p.roll]); // 5 شراء + 2 مصبغة
      await reprice(p.inv, p.line, 6);
      assert.equal((await cost(p.roll))[0], 8);
      const loaded = await mkRoll({ unitCost: 8 });
      await buy(loaded, 5);
      assert.equal((await cost(loaded))[0], 8);
    });

    await t.test('سعر سابق يساوي التكلفة صدفة لا يمسح المصنعية، ومسودة الشراء لا تكتب تكلفة', async () => {
      const p = await buy(await mkRoll(), 8);
      await reprice(p.inv, p.line, 5);
      await db.query('UPDATE fabric_rolls SET unit_cost=8 WHERE id=$1', [p.roll]); // 5 شراء + 3 مصبغة
      await reprice(p.inv, p.line, 6);
      assert.equal((await cost(p.roll))[0], 9);

      const roll = await mkRoll();
      const draft = await buy(roll, 5, {}, false);
      await reprice(draft.inv, draft.line, 7);
      assert.equal((await cost(roll))[0], null);
      await call('POST', `/api/purchase-invoices/${draft.inv}/confirm`, {});
      assert.equal((await cost(roll))[0], 7);
      // سعر المسودة القديم (5) يساوي التكلفة بعد خصم أو تعديل يدوي: لا يُعدّ سعراً لم يصل
      await db.query('UPDATE fabric_rolls SET unit_cost=5 WHERE id=$1', [roll]);
      await reprice(draft.inv, draft.line, 8);
      assert.equal((await cost(roll))[0], 6);
    });

    await t.test('تعديل قديم لم يصل إلى التوب قبل الإصلاح: أول تعديل جديد يصحّح التكلفة', async () => {
      for (const [next, want] of [[6, 6], [8, 8]]) {
        const p = await buy(await mkRoll(), 8);
        await reprice(p.inv, p.line, 5);
        // كما تركه البرنامج القديم: السطر 5 والتوب 8 وبلا علامة وصول
        await db.query(`UPDATE purchase_invoice_lines SET metadata = metadata #- '{priceEdits,0,rollCost}' WHERE id=$1`, [p.line]);
        await db.query('UPDATE fabric_rolls SET unit_cost=8 WHERE id=$1', [p.roll]);
        await reprice(p.inv, p.line, next);
        assert.equal((await cost(p.roll))[0], want);
      }
    });

    await t.test('توب جديد يُشترى بالياردة: التكلفة للمتر، والتعديل للمتر، والتوب القديم الخاطئ يتصحّح', async () => {
      const p = await buy(null, 0.9144, { unit: 'yard' });
      assert.equal((await cost(p.roll))[0], 1);
      await reprice(p.inv, p.line, 1.8288);
      assert.equal((await cost(p.roll))[0], 2);
      const old = await buy(null, 0.9144, { unit: 'yard' });
      await db.query('UPDATE fabric_rolls SET unit_cost=0.9144 WHERE id=$1', [old.roll]);
      await reprice(old.inv, old.line, 1.8288);
      assert.equal((await cost(old.roll))[0], 2);
    });

    await t.test('زر التعديل الكامل لفاتورة مؤكدة: الفرق فقط، والمصنعية تبقى، والقطعة المقصوصة تتبعه', async () => {
      const roll = await mkRoll({ lengthM: 30, actualWeightKg: 6 });
      const p = await buy(roll, 5, { quantity: 30 });
      await call('POST', '/api/stock-cuts', { cuts: [{ rollId: roll, pieces: [20, 10] }] }, 201);
      const child = (await db.query('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1', [roll])).rows[0].id as string;
      await db.query('UPDATE fabric_rolls SET unit_cost=7 WHERE id = ANY($1)', [[roll, child]]);
      const edit = (unitPrice: number, unit = 'meter', quantity = 20) => call('PUT', `/api/purchase-invoices/${p.inv}/confirmed`, {
        invoiceNo: `C11-E-${p.inv.slice(0, 8)}`, invoiceDate: '2026-12-30', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', subtotal: quantity * unitPrice, discountTotal: 0, taxTotal: 0, totalAmount: quantity * unitPrice, paidAmount: 0, remainingAmount: quantity * unitPrice,
        lines: [{ fabricRollId: roll, fabricItemId: item, description: 'كتان', quantity, unit, unitPrice, lineTotal: quantity * unitPrice, metadata: { materialName: 'كتان', designCode: 'LN-7', weightKg: 4 } }],
      });
      await edit(6);
      assert.equal((await cost(roll))[0], 8);
      assert.equal((await cost(child))[0], 8);
      await edit(6);
      assert.equal((await cost(roll))[0], 8, 'حفظ بلا تغيير سعر لا يغيّر التكلفة');
      await glBalanced();
    });

    await t.test('وحدات وعملة: ياردة وكيلو لتوب متر وتوب بالكيلو وفاتورة بالجنيه، والسعر صفر لا يكتب شيئاً', async () => {
      const yard = await mkRoll();
      await buy(yard, 0.9144, { unit: 'yard' });
      assert.equal((await cost(yard))[0], 1);
      const kgRoll = await mkRoll({ entryBasis: 'WEIGHT', lengthM: 20, actualWeightKg: 20 });
      await buy(kgRoll, 3, { unit: 'kg', quantity: 20, commodityType: 'FABRIC', materialKind: 'FABRIC' });
      assert.equal((await cost(kgRoll))[0], 3);
      const byKg = await mkRoll(); // 10 م = 2 كغ، والسعر 10 للكيلو = 2 للمتر
      await buy(byKg, 10, { unit: 'kg', quantity: 2, commodityType: 'FABRIC', materialKind: 'FABRIC' });
      assert.equal((await cost(byKg))[0], 2);
      const egp = await mkRoll();
      await buy(egp, 100, {}, true, 'EGP');
      assert.deepEqual(await cost(egp), [100, 'EGP']);
      const free = await mkRoll();
      const draft = await buy(free, 5, {}, false);
      assert.equal((await cost(free))[0], null, 'المسودة لا تكتب تكلفة');
      assert.ok(draft.inv);
    });

    await t.test('بيع مباشر بلا سعر: «بانتظار التسعير» ومعدود في العدّاد والجرس، ويخرج منه بعد التسعير', async () => {
      const roll = await mkRoll({ unitCost: 4 });
      const list = async (q = '') => call('GET', `/api/sales-invoices?documentStatus=DRAFT${q}`);
      const before = (await list()).counts.needsPricing as number;
      const id = (await call('POST', '/api/sales-invoices/draft-from-rolls', { customerId: cust, rolls: [{ rollId: roll }] }, 201)).data.id as string;
      const now = await list();
      assert.equal(now.counts.needsPricing, before + 1);
      const row = now.rows.find((r: { id: string }) => r.id === id);
      assert.equal(row.needs_pricing, true);
      assert.equal(row.workflow_state, 'SENT');
      assert.ok((await list('&workflowState=NEEDS_PRICING')).rows.some((r: { id: string }) => r.id === id));
      const { listPricingQueue } = await import('../services/pricingQueueService.js');
      assert.ok((await listPricingQueue({ query: (s: string, p?: unknown[]) => db.query(s, p) } as never, co)).items.some((x) => x.id === id));
      const line = (await db.query('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1', [id])).rows[0].id;
      await call('PUT', `/api/sales-invoices/${id}/prices`, { lines: [{ lineId: line, unitPrice: 9 }] });
      const after = await list();
      assert.equal(after.counts.needsPricing, before);
      assert.equal(after.rows.find((r: { id: string }) => r.id === id).workflow_state, 'DRAFT');
    });
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

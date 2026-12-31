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

/** كل مفتاح في الرد مهما كان عمقه، مع قيمته. */
function allEntries(value: unknown, out: [string, unknown][] = []): [string, unknown][] {
  if (Array.isArray(value)) for (const v of value) allEntries(v, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.push([k, v]); allEntries(v, out); }
  return out;
}
const costKeys = (body: unknown) => [...new Set(allEntries(body).map(([k]) => k).filter((k) => k.startsWith('cost_')))].sort();

test('C-007: تكلفة السطر لا تصل إلا لمن يرى تكلفة الأتواب، والمرتجع العادي لقطعة قص المخزون مسموح', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c007-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c007_' + randomUUID().replaceAll('-', '');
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
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C007' } as never);

    // صلاحيات مخصّصة محفوظة في القاعدة، يقرؤها الخادم مع كل طلب.
    const base = ['p:sales.invoices.view', 'p:sales.invoices.create', 'p:sales.invoices.edit', 'p:purchases.invoices.view', 'p:purchases.invoices.edit', 'p:sales.returns.view', 'p:sales.returns.create'];
    const { saveUserPermissions } = await import('../services/userPermissionService.js');
    const grant = (targetUserId: string, codes: string[]) =>
      saveUserPermissions(fakeClient as never, { companyId: co, targetUserId, changedBy: u.admin, mode: 'CUSTOM', codes });
    await grant(u.noPrice, base);
    await grant(u.pricer, [...base, 'p:sales.invoices.price']);
    await grant(u.pricerCost, [...base, 'p:sales.invoices.price', 'p:purchases.invoices.price']);

    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (sub: string, role: string, permissions: string[] = []) => signAuthToken({ sub, companyId: co, username: role, role, permissions, isPlatformAdmin: false } as never);
    const T = {
      admin: tok(u.admin, 'admin'), accountant: tok(u.accountant, 'accountant', ['sales.invoices', 'purchases.invoices']),
      pricer: tok(u.pricer, 'warehouse'), pricerCost: tok(u.pricerCost, 'warehouse'), noPrice: tok(u.noPrice, 'warehouse'),
      wh2: tok(u.wh2, 'warehouse', ['sales.returns', 'sales.invoices', 'inventory.rolls']),
    };
    const as = (token: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const mkRoll = async (len: number) => {
      const r = await as(T.admin, 'POST', '/api/inventory/rolls', { itemId: item, warehouseId: wh1, lengthM: len, actualWeightKg: len / 5, unitCost: 4 });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().data.id as string;
    };
    const saleBody = (rollId: string, qty: number, price: number, confirm: boolean, metadata: Record<string, unknown> = {}) => ({
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust, warehouseId: wh1, currencyCode: 'USD',
      subtotal: qty * price, discountTotal: 0, taxTotal: 0, totalAmount: qty * price, paidAmount: 0, remainingAmount: qty * price, paymentStatus: 'unpaid', confirm,
      lines: [{ fabricRollId: rollId, fabricItemId: item, warehouseId: wh1, description: 'بيع', quantity: qty, unit: 'meter', unitPrice: price, lineTotal: qty * price, metadata }],
    });

    const roll = await mkRoll(20);
    const sale = await as(T.admin, 'POST', '/api/sales-invoices', saleBody(roll, 20, 10, true, { materialName: 'كتان', orderReferencePrice: 12 }));
    assert.equal(sale.statusCode, 201, sale.body);
    const saleId = sale.json().data.id as string;

    await t.test('فاتورة البيع: من يملك التكلفة يراها كما كانت', async () => {
      for (const token of [T.admin, T.accountant, T.pricerCost]) {
        const r = await as(token, 'GET', `/api/sales-invoices/${saleId}`);
        assert.equal(r.statusCode, 200, r.body);
        const line = r.json().data.lines[0];
        assert.equal(Number(line.cost_unit_price), 4);
        assert.equal(Number(line.cost_total), 80);
        assert.deepEqual(costKeys(r.json()), [
          'cost_currency_code', 'cost_exchange_rate_to_usd', 'cost_missing', 'cost_snapshot_at', 'cost_source',
          'cost_total', 'cost_total_usd', 'cost_unit_price', 'cost_unit_price_usd',
        ]);
      }
    });

    await t.test('فاتورة البيع: من يسعّر بلا تكلفة يرى السعر ولا يصله أي cost_', async () => {
      const r = await as(T.pricer, 'GET', `/api/sales-invoices/${saleId}`);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(costKeys(r.json()), []);
      const line = r.json().data.lines[0];
      assert.equal(Number(line.unit_price), 10);
      assert.equal(Number(line.line_total), 200);
      assert.equal(line.metadata.orderReferencePrice, 12);
    });

    await t.test('فاتورة البيع: من لا يسعّر لا يصله سعر ولا تكلفة، ولا داخل metadata', async () => {
      const r = await as(T.noPrice, 'GET', `/api/sales-invoices/${saleId}`);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(costKeys(r.json()), []);
      const line = r.json().data.lines[0];
      assert.equal(line.unit_price, 0);
      assert.equal(line.metadata.orderReferencePrice, undefined);
      assert.equal(line.metadata.materialName, 'كتان');
      assert.equal(Number(line.quantity), 20);
      assert.equal(Number(line.metadata.inventory.prev_length_m), 20, 'لقطة المخزون (كميات) تبقى');
    });

    await t.test('مصدر المرتجع بلا سعر: metadata بلا مبالغ', async () => {
      const r = await as(T.noPrice, 'GET', `/api/returns/source-invoice/sales/${saleId}`);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(costKeys(r.json()), []);
      assert.equal(allEntries(r.json()).some(([k]) => k === 'orderReferencePrice'), false);
    });

    await t.test('فاتورة الشراء: بلا تسعير لا يصل unit_cost', async () => {
      const pid = randomUUID();
      await db.query(
        `INSERT INTO purchase_invoices(id,company_id,invoice_no,invoice_date,supplier_id,warehouse_id,currency_code,exchange_rate_to_usd,subtotal,total_amount,subtotal_usd,total_amount_usd,document_status)
         VALUES ($1,$2,'PI-7','2026-12-30',$3,$4,'USD',1,80,80,80,80,'CONFIRMED')`, [pid, co, supp, wh1]);
      await db.query(
        `INSERT INTO purchase_invoice_lines(company_id,invoice_id,line_no,description,quantity,unit,unit_cost,line_total,fabric_item_id,metadata)
         VALUES ($1,$2,1,'شراء',20,'meter',4,80,$3,'{"orderReferencePrice":12,"taxonomySnapshotAt":"2026-12-30"}')`, [co, pid, item]);
      const hidden = (await as(T.noPrice, 'GET', `/api/purchase-invoices/${pid}`)).json().data.lines[0];
      assert.equal(hidden.unit_cost, 0);
      assert.deepEqual(hidden.metadata, { taxonomySnapshotAt: '2026-12-30' });
      const shown = (await as(T.pricerCost, 'GET', `/api/purchase-invoices/${pid}`)).json().data.lines[0];
      assert.equal(Number(shown.unit_cost), 4);
    });

    await t.test('حفظ موظف بلا تسعير لا يمحو السعر المرجعي المخفي عنه', async () => {
      const r2 = await mkRoll(15);
      const draft = await as(T.admin, 'POST', '/api/sales-invoices', saleBody(r2, 15, 0, false, { materialName: 'كتان', orderReferencePrice: 9 }));
      assert.equal(draft.statusCode, 201, draft.body);
      const id = draft.json().data.id as string;
      const put = await as(T.noPrice, 'PUT', `/api/sales-invoices/${id}`, saleBody(r2, 15, 0, false, { materialName: 'كتان', note: 'ملاحظة' }));
      assert.equal(put.statusCode, 200, put.body);
      const meta = (await db.query('SELECT metadata FROM sales_invoice_lines WHERE invoice_id=$1', [id])).rows[0].metadata;
      assert.equal(meta.orderReferencePrice, 9);
      assert.equal(meta.note, 'ملاحظة');
    });

    await t.test('توب من قص المخزون بيع بيعاً عادياً: يُرجعه موظف من مستودع آخر؛ وقطعة قص البيع تبقى مرفوضة', async () => {
      const parent = await mkRoll(30);
      const sc = await as(T.admin, 'POST', '/api/stock-cuts', { cuts: [{ rollId: parent, pieces: [18, 12] }] });
      assert.equal(sc.statusCode, 201, sc.body);
      const child = (await db.query('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1 AND company_id=$2 AND length_m=12', [parent, co])).rows[0].id as string;
      const s = await as(T.admin, 'POST', '/api/sales-invoices', saleBody(child, 12, 10, true));
      assert.equal(s.statusCode, 201, s.body);
      const sid = s.json().data.id as string;
      const src = await as(T.wh2, 'GET', `/api/returns/source-invoice/sales/${sid}`);
      assert.equal(src.statusCode, 200, src.body);
      const ret = (inv: string, rollId: string, lineId?: string, quantity = 5) => as(T.wh2, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: inv, currencyCode: 'USD',
        lines: [{ description: 'مرتجع', quantity, unitPrice: 10, unit: 'meter', fabricRollId: rollId, originalSalesInvoiceLineId: lineId }],
      });
      const ok = await ret(sid, child, src.json().data.lines[0].id);
      assert.equal(ok.statusCode, 201, ok.body);

      const cut = (await as(T.admin, 'POST', '/api/inventory/rolls/cut', { originalRollId: await mkRoll(30), cutLengthM: 5, customerId: cust, unitPrice: 10, currencyCode: 'USD' })).json().data as { invoice: { id: string }; cutPiece: { id: string } };
      const cutLine = (await db.query('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1', [cut.invoice.id])).rows[0].id as string;
      const refused = await ret(cut.invoice.id, cut.cutPiece.id, cutLine);
      assert.equal(refused.statusCode, 403, refused.body);
    });
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

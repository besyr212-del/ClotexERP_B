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

test('C-014: القص بلا سعر يدخل عدّاد وقائمة «مطلوب تسعيرها» والجرس', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c014-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c014_' + randomUUID().replaceAll('-', '');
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

    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const branch = async (code: string) => {
      const b = { co: randomUUID(), user: randomUUID(), cust: randomUUID(), supp: randomUUID(), box: randomUUID(), checks: randomUUID(), wh: randomUUID(), item: randomUUID(), partner: randomUUID(), account: randomUUID() };
      await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$2,true,'USD')", [b.co, code]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)", [b.user, b.co, 'adm' + code]);
      await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [b.cust, b.co]);
      await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [b.supp, b.co]);
      await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES ($1,$2,'MAIN','صندوق','USD')", [b.box, b.co]);
      await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind) VALUES ($1,$2,'CHK','شيكات','USD','CHECKS')", [b.checks, b.co]);
      await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','م1')", [b.wh, b.co]);
      await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'كتان','LN','meter',true)", [b.item, b.co]);
      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      await setCompanyActivationStatus(fakeClient as never, b.co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C014' } as never);
      return b;
    };
    const a = await branch('CA'), other = await branch('CB');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tokenOf = (sub: string, username: string, role: string, companyId = a.co, permissions: string[] = []) => signAuthToken({ sub, companyId, username, role, permissions, isPlatformAdmin: false } as never);
    const admin = tokenOf(a.user, 'admCA', 'admin');
    const call = async (method: 'GET' | 'POST', path: string, payload?: unknown, status = 200, token = admin) => {
      const r = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };
    const user = async (username: string, role: string, codes: string[] | null, warehouse?: string) => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x',$4,true,$5)", [id, a.co, username, role, codes ? 'CUSTOM' : 'ROLE']);
      for (const code of codes ?? []) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [id, a.co, code, a.user]);
      if (warehouse) await q('INSERT INTO user_warehouses(user_id,warehouse_id,company_id,granted_by) VALUES ($1,$2,$3,$4)', [id, warehouse, a.co, a.user]);
      // كما يفعل تسجيل الدخول: صلاحيات الدور داخل الرمز، والمخصّص بلا صلاحيات فيه
      const granted = codes ? [] : (await q('SELECT p.code FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id JOIN roles r ON r.id=rp.role_id WHERE r.code=$1', [role])).map((r) => r.code as string);
      return tokenOf(id, username, role, a.co, granted);
    };
    const wh2 = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W2','م2')", [wh2, a.co]);
    const roll = async (over: Record<string, unknown> = {}, token = admin) => (await call('POST', '/api/inventory/rolls', { itemId: a.item, warehouseId: a.wh, lengthM: 50, actualWeightKg: 10, ...over }, 201, token)).data.id as string;
    const cut = async (originalRollId: string, over: Record<string, unknown> = {}) =>
      (await call('POST', '/api/inventory/rolls/cut', { originalRollId, cutLengthM: 10, customerId: a.cust, currencyCode: 'USD', deferPricing: true, ...over }, 201)).data as { cutLogId: string; cutPiece: { barcode: string } };
    type Item = { kind: string; id: string; invoiceNo: string; href?: string };
    const bell = async (token = admin) => {
// كما يفعل الجرس: رابطا البيع والشراء، ومن يُمنع من أحدهما يعدّه فارغاً
      const read = async (path: string) => {
        const r = await app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${token}` } });
        assert.ok([200, 403].includes(r.statusCode), r.body);
        return r.statusCode === 200 ? r.json() : { data: { items: [] } };
      };
      const [s, p] = [await read('/api/sales-invoices/pricing-queue'), await read('/api/purchase-invoices/pricing-queue')];
      assert.ok(!JSON.stringify([s, p]).includes('warehouseId'));
      return ([...s.data.items, ...p.data.items] as Item[]).filter((it, i, all) => it.kind.startsWith('CUT') && all.findIndex((x) => x.id === it.id) === i);
    };
    const list = (query = '', token = admin) => call('GET', `/api/sales-invoices?workflowState=NEEDS_PRICING${query}`, undefined, 200, token);
    /** نفس الرقم في التبويب والجرس والقائمة. */
    const waiting = async (n: number, token = admin) => {
      const res = await list('', token);
      assert.equal(res.counts?.needsPricing ?? 0, n); // من لا يرى البيع أصلاً تصله قائمة فارغة بلا عدّادات
      assert.equal(res.pendingCuts?.length ?? 0, n);
      assert.equal((await bell(token)).length, n);
      assert.equal((await call('GET', '/api/sales-invoices', undefined, 200, token)).counts?.needsPricing ?? 0, n, 'العدد نفسه من تبويب «الكل»');
      return res.pendingCuts as Array<Record<string, unknown>>;
    };
    /** قراءة القائمة لا تكتب شيئاً. */
    const stock = async () => JSON.stringify([await q('SELECT id,length_m,status FROM fabric_rolls ORDER BY id'), await q('SELECT count(*)::int n FROM inventory_movements'), await q('SELECT count(*)::int n FROM journal_entries')]);

    let single = { cutLogId: '', cutPiece: { barcode: '' } };
    let dispatchId = '';
    await t.test('القص المفرد والإرسالية: سطر لكل واحد، والمسعَّر فوراً لا يدخل', async () => {
      await waiting(0);
      const r1 = await roll();
      single = await cut(r1);
      await call('POST', '/api/inventory/rolls/cut', { originalRollId: r1, cutLengthM: 2, customerId: a.cust, currencyCode: 'USD', unitPrice: 5 }, 201);
      const kgItem = randomUUID();
      await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'قطن كيلو','KG','kg',true)", [kgItem, a.co]);
      const kgRoll = await roll({ itemId: kgItem, lengthM: 20, actualWeightKg: 20, entryBasis: 'WEIGHT' });
      dispatchId = (await call('POST', '/api/inventory/rolls/cut-batch', { customerId: a.cust, currencyCode: 'USD', cuts: [{ originalRollId: r1, cutLengthM: 3 }, { originalRollId: await roll(), cutLengthM: 4 }, { originalRollId: kgRoll, cutLengthM: 5, unit: 'kg' }] }, 201)).data.dispatch.id;
      const before = await stock();
      const cuts = await waiting(2);
      assert.equal(await stock(), before);
      const byKind = Object.fromEntries(cuts.map((c) => [c.kind, c]));
      assert.deepEqual([byKind.CUT.id, byKind.CUT.no, byKind.CUT.meters, byKind.CUT.kg, byKind.CUT.href], [single.cutLogId, single.cutPiece.barcode, 10, 0, `/inventory/roll-cut?price=${single.cutLogId}&barcode=${single.cutPiece.barcode}`]);
      assert.deepEqual([byKind.CUT_DISPATCH.id, byKind.CUT_DISPATCH.pieces, byKind.CUT_DISPATCH.meters, byKind.CUT_DISPATCH.kg, byKind.CUT_DISPATCH.href], [dispatchId, 3, 7, 5, `/inventory/cut-dispatches/${dispatchId}`], 'المتر والكيلو منفصلان');
    });

    await t.test('البحث والتاريخ يصفّيان القص والعدد معاً', async () => {
      const found = await list(`&search=${single.cutPiece.barcode}`);
      assert.deepEqual([found.counts.needsPricing, found.pendingCuts.map((c: Item) => c.id)], [1, [single.cutLogId]]);
      assert.equal((await list('&search=لا-يوجد')).counts.needsPricing, 0);
      assert.equal((await list('&dateTo=2020-01-01')).counts.needsPricing, 0);
      assert.equal((await call('GET', '/api/sales-invoices')).pendingCuts, undefined, 'الأسطر في تبويب التسعير فقط');
    });

    await t.test('الفرع والمستودع والصلاحية', async () => {
      const otherAdmin = tokenOf(other.user, 'admCB', 'admin', other.co);
      await waiting(0, otherAdmin);
      await waiting(0, await user('acc0', 'accountant', null)); // دور بلا invoices.price: مسار التسعير يرفضه فلا يُعرض له ما لا يستطيعه
      // ما تمنحه الترقية 091 لقاعدة فيها الأدوار من قبل
      await q("INSERT INTO roles(code,name) VALUES ('accountant','محاسب') ON CONFLICT DO NOTHING");
      await q("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='accountant' AND p.code='invoices.price' ON CONFLICT DO NOTHING");
      await waiting(2, await user('acc', 'accountant', null));
      await waiting(0, await user('store', 'warehouse', null));
      await waiting(0, await user('acc2', 'accountant', null, wh2));
      await waiting(2, await user('acc1', 'accountant', null, a.wh));
      const base = ['p:sales.invoices.view', 'p:sales.invoices.price', 'p:inventory.rolls.view'];
      const cannot = await user('onlysales', 'warehouse', base);
      await waiting(0, cannot);
      await call('POST', `/api/inventory/rolls/cut/${single.cutLogId}/price`, { unitPrice: 9, currencyCode: 'USD' }, 403, cannot);
      await waiting(2, await user('full', 'warehouse', [...base, 'p:inventory.rolls.create']));
      const buyer = await user('buyer', 'warehouse', ['p:purchases.invoices.view', 'p:purchases.invoices.price', 'p:inventory.rolls.view', 'p:inventory.rolls.create']);
      assert.equal((await bell(buyer)).length, 0, 'مسعّر الشراء لا يصله قص البيع');
    });

    await t.test('ينقص بعد التسعير، ويعود بعد إلغاء الفاتورة لأن القص يعود بلا سعر', async () => {
      const priced = (await call('POST', `/api/inventory/rolls/cut/${single.cutLogId}/price`, { unitPrice: 9, currencyCode: 'USD' })).data;
      await waiting(1);
      const groups = [{ itemId: a.item, colorId: null, unit: 'meter', unitPrice: 4 }];
      const detail = (await call('GET', `/api/inventory/rolls/cut-dispatches/${dispatchId}`)).data;
      for (const l of detail.lines) if (l.unit === 'kg') groups.push({ itemId: l.itemId, colorId: null, unit: 'kg', unitPrice: 6 });
      await call('POST', `/api/inventory/rolls/cut-dispatches/${dispatchId}/price`, { currencyCode: 'USD', groups });
      await waiting(0);
      await call('POST', `/api/sales-invoices/${priced.invoice.id}/void`, {});
      await waiting(1);
    });

    await t.test('C-023: الجرس يحمل الكمية، وفاتورة القص المسعّر لاحقاً تحمل خامة التوب ولونه ولوطه كالمسعّر فوراً', async () => {
      const color = randomUUID();
      await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'أحمر','R1')", [color, a.co]);
      const kgItem = (await q("SELECT id FROM fabric_items WHERE company_id=$1 AND internal_code='KG'", [a.co]))[0].id;
      const mk = (over = {}) => roll({ colorId: color, lotNo: 'L-7', ...over });
      const later = await cut(await mk(), { cutLengthM: 3 });
      const item = (await bell()).find((x) => x.id === later.cutLogId) as Item & { meters: number; kg: number };
      assert.deepEqual([item.meters, item.kg], [3, 0]);
      const kgRoll = await mk({ itemId: kgItem, lengthM: 20, actualWeightKg: 20, entryBasis: 'WEIGHT', colorId: undefined });
      const batch = (await call('POST', '/api/inventory/rolls/cut-batch', { customerId: a.cust, currencyCode: 'USD', cuts: [{ originalRollId: await mk(), cutLengthM: 4 }, { originalRollId: kgRoll, cutLengthM: 5, unit: 'kg' }] }, 201)).data.dispatch.id;
      const sent = (await bell()).find((x) => x.id === batch) as Item & { meters: number; kg: number };
      assert.deepEqual([sent.meters, sent.kg], [4, 5]);
      const priced = (await call('POST', `/api/inventory/rolls/cut/${later.cutLogId}/price`, { unitPrice: 9, currencyCode: 'USD' })).data.invoice.id;
      const pricedBatch = (await call('POST', `/api/inventory/rolls/cut-dispatches/${batch}/price`, { currencyCode: 'USD', groups: [{ itemId: a.item, colorId: color, unit: 'meter', unitPrice: 4 }, { itemId: kgItem, colorId: null, unit: 'kg', unitPrice: 6 }] })).data;
      const now = (await call('POST', '/api/inventory/rolls/cut', { originalRollId: await mk(), cutLengthM: 3, customerId: a.cust, currencyCode: 'USD', unitPrice: 9 }, 201)).data;
      const { mapSalesInvoiceDetailToInvoice } = await import('../../../src/lib/invoiceDbMappers');
      const items = async (id: string) => mapSalesInvoiceDetailToInvoice((await call('GET', `/api/sales-invoices/${id}`)).data).items!.map((i) => [i.materialName, i.designCode, i.colorName, i.colorCode, i.rollNo]);
      const full = ['كتان', 'LN', 'أحمر', 'R1', 'L-7'];
      assert.deepEqual(await items(now.invoice.id), [full]);
      assert.deepEqual(await items(priced), [full]);
      const lines = await items((pricedBatch.invoice ?? pricedBatch).id);
      // قصّات الإرسالية بالوقت نفسه، فترتيب أسطرها غير مضمون
      assert.deepEqual(lines.find((l) => l[0] === 'كتان'), full);
      assert.deepEqual(lines.find((l) => l[0] === 'قطن كيلو'), ['قطن كيلو', 'KG', '', '', 'L-7'], 'كل سطر من توبه');
      assert.equal((await q('SELECT fabric_roll_id FROM sales_invoice_lines WHERE invoice_id=$1', [priced]))[0].fabric_roll_id, null, 'القراءة وحدها تغيّرت');
      // C-025: التقارير حسب اللون تعدّ القص المسعّر لاحقاً تحت لونه: 3 + 4 مؤجل + 3 فوري
      const R = await import('../services/reportServiceMore.js');
      const red = (rows: Array<Record<string, unknown>>) => rows.filter((r) => r.color_name === 'أحمر');
      assert.deepEqual(red((await R.reportSalesByColor(a.co)).rows).map((r) => [Number(r.rolls), Number(r.meters)]), [[3, 10]]);
      assert.deepEqual(red(await R.reportSalesByItemColorForCustomer(a.co, a.cust, '2020-01-01', '2100-01-01') as never).map((r) => [Number(r.roll_count), Number(r.meters_sold)]), [[3, 10]]);
      const total = Number((await q("SELECT sum(l.line_total) t FROM sales_invoice_lines l JOIN sales_invoices si ON si.id=l.invoice_id WHERE si.company_id=$1 AND si.document_status='CONFIRMED'", [a.co]))[0].t);
      const { getBranchMetrics } = await import('../services/managementMetricsService.js');
      const day = (await q('SELECT min(invoice_date)::text f, max(invoice_date)::text t FROM sales_invoices WHERE company_id=$1', [a.co]))[0];
      const { byColor } = (await getBranchMetrics(fakeClient as never, a.co, { kind: 'custom', label: '', from: day.f, to: day.t, prevFrom: day.f, prevTo: day.t })).sales;
      assert.equal(byColor.find((r) => r.name === 'أحمر')?.total, 3 * 9 + 4 * 4 + 3 * 9);
      assert.equal(byColor.reduce((x, r) => x + r.total, 0), total, 'لا يسقط بيع القص المؤجل من التوزيع');
      const src = (await call('GET', `/api/returns/source-invoice/sales/${priced}`)).data.lines[0];
      assert.equal(src.colorName ?? src.color_name_ar ?? src.colorNameAr, 'أحمر');
    });

    await t.test('C-027: لقطة التكلفة الإدارية للقص المؤجل والإرسالية كالمسعّر فوراً، ولا قيد محاسبياً لها', async () => {
      const { setRates } = await import('../services/adminCostService.js');
      const item = async (code: string, unit = 'meter') => {
        const id = randomUUID();
        await q('INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,$3,$3,$4,true)', [id, a.co, code, unit]);
        return id;
      };
      const color = randomUUID();
      await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'أخضر','G1')", [color, a.co]);
      const rate = (r: Record<string, unknown>) => setRates(fakeClient as never, a.co, a.user, [{ currency: 'USD', ...r } as never]);
      const costs = async (invoiceId: string) => (await q('SELECT c.unit_cost_per_meter::float u, c.unit_basis b, c.basis_quantity::float bq, c.total_cost::float t, c.source FROM sales_invoice_lines l LEFT JOIN sales_line_admin_cost c ON c.sales_invoice_line_id=l.id WHERE l.invoice_id=$1', [invoiceId]))[0];
      const cutBody = (rollId: string, unit: string) => ({ originalRollId: rollId, cutLengthM: 4, customerId: a.cust, currencyCode: 'USD', ...(unit === 'kg' ? { unit } : {}) });
      /** القص نفسه من التوب نفسه بالطرق الثلاث. */
      const three = async (rollId: string, itemId: string, unit = 'meter') => {
        const now = (await call('POST', '/api/inventory/rolls/cut', { ...cutBody(rollId, unit), unitPrice: 9 }, 201)).data.invoice.id as string;
        const later = await cut(rollId, cutBody(rollId, unit));
        const priced = (await call('POST', `/api/inventory/rolls/cut/${later.cutLogId}/price`, { unitPrice: 9, currencyCode: 'USD' })).data.invoice.id as string;
        const batch = (await call('POST', '/api/inventory/rolls/cut-batch', { customerId: a.cust, currencyCode: 'USD', cuts: [{ originalRollId: rollId, cutLengthM: 4, ...(unit === 'kg' ? { unit } : {}) }] }, 201)).data.dispatch.id;
        const b = (await call('POST', `/api/inventory/rolls/cut-dispatches/${batch}/price`, { currencyCode: 'USD', groups: [{ itemId, colorId: color, unit, unitPrice: 9 }] })).data;
        const got = [await costs(now), await costs(priced), await costs((b.invoice ?? b).id)];
        assert.deepEqual(got[1], got[0], 'المؤجل كالفوري');
        assert.deepEqual(got[2], got[0], 'الإرسالية كالفوري');
        return got[0];
      };
      const none = { u: null, b: null, bq: null, t: null, source: null };
      const mk = (itemId: string, over = {}) => roll({ itemId, colorId: color, ...over });
      const m = await item('AC-M');
      assert.deepEqual(await three(await mk(m), m), none, 'بلا تكلفة تبقى بلا تكلفة');
      const old = await mk(m);
      await rate({ scope: 'ITEM', itemId: m, unitCostPerMeter: 2 });
      assert.deepEqual(await three(old, m), none, 'تكلفة خامة وُضعت بعد إدخال التوب لا تنسحب عليه');
      assert.deepEqual(await three(await mk(m), m), { u: 2, b: 'METER', bq: 4, t: 8, source: 'ROLL' }, 'الخامة');
      await rate({ scope: 'ITEM_COLOR', itemId: m, colorId: color, unitCostPerMeter: 3 });
      const own = await mk(m);
      assert.deepEqual(await three(own, m), { u: 3, b: 'METER', bq: 4, t: 12, source: 'ROLL' }, 'اللون');
      await rate({ scope: 'ROLL', rollId: own, unitCostPerMeter: 5 });
      assert.deepEqual(await three(own, m), { u: 5, b: 'METER', bq: 4, t: 20, source: 'ROLL' }, 'التوب');
      const byKg = await mk(m, { widthCm: 150, gsm: 200 });
      await rate({ scope: 'ROLL', rollId: byKg, unitCostPerMeter: 10, basis: 'KG' });
      assert.deepEqual(await three(byKg, m), { u: 10, b: 'KG', bq: 1.2, t: 12, source: 'ROLL' }, 'بيع بالمتر وتكلفة بالكيلو: عرض التوب وgsm');
      const k = await item('AC-K', 'kg');
      const kgRoll = await mk(k, { lengthM: 20, actualWeightKg: 20, entryBasis: 'WEIGHT' });
      await rate({ scope: 'ROLL', rollId: kgRoll, unitCostPerMeter: 7, basis: 'KG' });
      assert.deepEqual(await three(kgRoll, k, 'kg'), { u: 7, b: 'KG', bq: 4, t: 28, source: 'ROLL' }, 'الكيلو');
      const gl = async () => (await q("SELECT count(*)::int n, sum(debit-credit)::float diff, md5(string_agg(id::text||debit||credit, ',' ORDER BY id)) h FROM journal_lines WHERE company_id=$1", [a.co]))[0];
      const before = await gl();
      assert.ok(before.n > 0); assert.equal(before.diff, 0, 'GL_DIFF');
      const last = (await q('SELECT invoice_id id FROM sales_line_admin_cost WHERE company_id=$1 LIMIT 1', [a.co]))[0].id;
      await q('DELETE FROM sales_line_admin_cost WHERE invoice_id=$1', [last]);
      const { snapshotAdminCostForInvoice } = await import('../services/adminCostService.js');
      assert.equal(await snapshotAdminCostForInvoice(fakeClient as never, a.co, last), 1);
      assert.deepEqual(await gl(), before, 'اللقطة لا تكتب أي قيد');
    });

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

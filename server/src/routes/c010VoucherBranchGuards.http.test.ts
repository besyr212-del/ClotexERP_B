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

test('C-010: السند لا يقبل عميلاً أو مورداً أو صندوقاً من فرع آخر، والأسعار لا تخرج لمن لا يراها', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c010-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c010_' + randomUUID().replaceAll('-', '');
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
      await setCompanyActivationStatus(fakeClient as never, b.co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C010' } as never);
      return b;
    };
    const a = await branch('CA'), other = await branch('CB');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tokenOf = (sub: string, username: string, role: string) => signAuthToken({ sub, companyId: a.co, username, role, permissions: [], isPlatformAdmin: false } as never);
    const admin = tokenOf(a.user, 'admCA', 'admin');
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status = 200, token = admin) => {
      const r = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };
    const body = (over: Record<string, unknown> = {}) => ({ voucherType: 'RECEIPT', voucherDate: '2026-12-30', partyType: 'CUSTOMER', partyId: a.cust, partyName: 'جهة', amount: 40, currencyCode: 'USD', purpose: 'OTHER', cashboxId: a.box, ...over });
    const line = (cashboxId: string, amount: number) => ({ cashboxId, paymentMethod: 'CASH', amount });
    /** أثر السندات في الفرعين كليهما: لا يتغير بعد أي رفض. */
    const trace = async () => JSON.stringify([
      await q('SELECT id,party_type,party_id,cashbox_id,status,amount FROM vouchers ORDER BY id'), await q('SELECT id,cashbox_id,amount FROM voucher_lines ORDER BY id'),
      await q('SELECT count(*)::int n FROM journal_entries'), await q('SELECT count(*)::int n FROM cashbox_movements'), await q('SELECT id,current_balance FROM cashboxes ORDER BY id'),
      await q('SELECT id,status,used_in_voucher_line_id FROM checks ORDER BY id'), await q('SELECT count(*)::int n FROM audit_logs'),
    ]);
    const refused = async (method: 'POST' | 'PUT' | 'PATCH', path: string, payload: unknown, message: string) => {
      const before = await trace();
      const res = await call(method, path, payload, 400);
      assert.ok(JSON.stringify(res).includes(message), JSON.stringify(res));
      assert.ok(!/فرع|شركة/.test(JSON.stringify(res)), 'الرسالة لا تكشف وجوده في فرع آخر');
      assert.equal(await trace(), before, 'لا كتابة بعد الرفض');
    };
    const NO_CUST = 'العميل المحدد غير موجود', NO_SUPP = 'المورد المحدد غير موجود', NO_BOX = 'الصندوق المحدد غير موجود';
    const foreign: Array<[string, Record<string, unknown>, string]> = [
      ['عميل', { partyId: other.cust }, NO_CUST],
      ['مورد', { voucherType: 'PAYMENT', partyType: 'SUPPLIER', partyId: other.supp }, NO_SUPP],
      ['عميل بمعرّف مورد الفرع نفسه', { partyId: a.supp }, NO_CUST],
      ['صندوق الرأس', { cashboxId: other.box }, NO_BOX],
      ['صندوق بند', { cashboxId: null, lines: [line(a.box, 10), line(other.box, 30)] }, NO_BOX],
    ];

    await t.test('الحفظ والتعديل: كل حالة مرفوضة بلا كتابة', async () => {
      const draft = (await call('POST', '/api/vouchers', body(), 201)).data.id as string;
      for (const [, over, message] of foreign) {
        await refused('POST', '/api/vouchers', body(over), message);
        await refused('PUT', `/api/vouchers/${draft}`, body(over), message);
      }
    });

    await t.test('مسودة مخالفة محفوظة من قبل: تُرفض عند التأكيد ويمكن إلغاؤها', async () => {
      const plant: Array<[string, unknown[], string]> = [
        ['UPDATE vouchers SET party_id=$2 WHERE id=$1', [other.cust], NO_CUST],
        ["UPDATE vouchers SET party_type='SUPPLIER', party_id=$2 WHERE id=$1", [other.supp], NO_SUPP],
        ['UPDATE vouchers SET cashbox_id=$2 WHERE id=$1', [other.box], NO_BOX],
        ['UPDATE voucher_lines SET cashbox_id=$2 WHERE voucher_id=$1', [other.box], NO_BOX],
      ];
      for (const [sql, params, message] of plant) {
        const id = (await call('POST', '/api/vouchers', body({ lines: [line(a.box, 40)] }), 201)).data.id as string;
        await q(sql, [id, ...params]);
        await refused('PATCH', `/api/vouchers/${id}/confirm`, undefined, message);
        await call('PATCH', `/api/vouchers/${id}/cancel`, { reason: 'خطأ' });
        assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [id]))[0].status, 'CANCELLED');
      }
    });

    await t.test('سند مؤكد قديم مخالف: إلغاؤه ما زال ممكناً', async () => {
      const id = (await call('POST', '/api/vouchers', body(), 201)).data.id as string;
      await call('PATCH', `/api/vouchers/${id}/confirm`);
      await q('UPDATE vouchers SET party_id=$2 WHERE id=$1', [id, other.cust]);
      await call('PATCH', `/api/vouchers/${id}/cancel`, { reason: 'خطأ' });
    });

    await t.test('التظهير: مستلم من فرع آخر مرفوض والشيك يبقى مستلماً، ومورد الفرع مقبول', async () => {
      const id = (await call('POST', '/api/vouchers', body({ cashboxId: null, lines: [{ cashboxId: a.checks, paymentMethod: 'CHECK', amount: 40, checkDetails: { checkNo: 'E-1', bankName: 'بنك', dueDate: '2027-01-20' } }] }), 201)).data.id as string;
      await call('PATCH', `/api/vouchers/${id}/confirm`);
      const checkId = (await q('SELECT id FROM checks'))[0].id as string;
      const to = (over: Record<string, unknown>) => ({ checkId, partyName: 'مستلم', voucherDate: '2026-12-30', purpose: 'OTHER', ...over });
      await refused('POST', '/api/vouchers/endorse-check', to({ partyType: 'SUPPLIER', partyId: other.supp }), NO_SUPP);
      await refused('POST', '/api/vouchers/endorse-check', to({ partyType: 'CUSTOMER', partyId: other.cust }), NO_CUST);
      await call('POST', '/api/vouchers/endorse-check', to({ partyType: 'SUPPLIER', partyId: a.supp }), 201);
      assert.equal((await q('SELECT status FROM checks'))[0].status, 'PAID_OUT');
    });

    await t.test('تعديل مرفوض: لا تبقى معاملة مفتوحة على الاتصال بعد 404 ولا INVALID_STATE', async () => {
      assert.equal(sp, 0, 'كل BEGIN قابله COMMIT أو ROLLBACK');
      await call('PUT', `/api/vouchers/${randomUUID()}`, body(), 404);
      assert.equal(sp, 0, 'بعد 404');
      const id = (await call('POST', '/api/vouchers', body(), 201)).data.id as string;
      await call('PATCH', `/api/vouchers/${id}/confirm`);
      assert.equal((await call('PUT', `/api/vouchers/${id}`, body(), 400)).code, 'INVALID_STATE');
      assert.equal(sp, 0, 'بعد INVALID_STATE');
    });

    await t.test('السندات الصحيحة كما كانت: عميل ومورد ومقسّم واسم يدوي وطرف معطّل', async () => {
      await q('UPDATE customers SET is_active=false WHERE id=$1', [a.cust]);
      for (const over of [{}, { voucherType: 'PAYMENT', partyType: 'SUPPLIER', partyId: a.supp }, { cashboxId: null, lines: [line(a.box, 10), line(a.box, 30)] }, { partyId: null, partyName: 'اسم يدوي' }, { partyType: 'OTHER', partyId: null }]) {
        const id = (await call('POST', '/api/vouchers', body(over), 201)).data.id as string;
        await call('PUT', `/api/vouchers/${id}`, body({ ...over, amount: 40, notes: 'معدّل' }));
        await call('PATCH', `/api/vouchers/${id}/confirm`);
        assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [id]))[0].status, 'CONFIRMED');
      }
      await q('UPDATE customers SET is_active=true WHERE id=$1', [a.cust]);
    });

    const custom = async (username: string, codes: string[]) => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x','warehouse',true,'CUSTOM')", [id, a.co, username]);
      for (const code of codes) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [id, a.co, code, a.user]);
      return tokenOf(id, username, 'warehouse');
    };
    const returnsAll = ['view', 'create', 'edit', 'approve'].map((x) => `p:sales.returns.${x}`);

    await t.test('مرتجع الشراء: من يسعّر المرتجعات ولا يرى التكلفة لا يصله سعر الشراء، وحفظه يأخذ سعر المصدر', async () => {
      const noCost = await custom('pricer', returnsAll);
      const cost = await custom('pricercost', [...returnsAll, 'p:purchases.invoices.price']);
      const roll = (await call('POST', '/api/inventory/rolls', { itemId: a.item, warehouseId: a.wh, lengthM: 10, actualWeightKg: 2 }, 201)).data.id as string;
      const inv = (await call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-30', supplierId: a.supp, warehouseId: a.wh, currencyCode: 'USD', subtotal: 50, discountTotal: 0, taxTotal: 0, totalAmount: 50, paidAmount: 0, remainingAmount: 50, confirm: true,
        lines: [{ fabricRollId: roll, fabricItemId: a.item, warehouseId: a.wh, description: 'كتان', quantity: 10, unit: 'meter', unitPrice: 5, lineTotal: 50 }],
      }, 201)).data.id as string;
      const src = (token: string) => call('GET', `/api/returns/source-invoice/purchase/${inv}`, undefined, 200, token);
      const hidden = (await src(noCost)).data, seen = (await src(cost)).data;
      assert.deepEqual([Number(hidden.lines[0].unit_price), Number(hidden.lines[0].line_total), hidden.lines[0].money_hidden], [0, 0, true]);
      assert.deepEqual([Number(seen.lines[0].unit_price), seen.lines[0].money_hidden], [5, undefined]);
      const list = (await call('GET', '/api/returns/eligible-purchase-invoices', undefined, 200, noCost)).data;
      assert.deepEqual([Number(list[0].total_amount), list[0].money_hidden], [0, true]);

      const ret = (unitPrice: number, extra: Record<string, unknown> = {}) => ({ returnType: 'PURCHASE_RETURN', supplierId: a.supp, originalPurchaseInvoiceId: inv, currencyCode: 'USD',
        lines: [{ description: 'كتان', quantity: 10, unit: 'meter', unitPrice, fabricRollId: roll, originalPurchaseInvoiceLineId: seen.lines[0].id }], ...extra });
      const id = (await call('POST', '/api/returns', ret(0), 201, noCost)).data.id as string;
      const total = async () => Number((await q('SELECT total_amount FROM return_invoices WHERE id=$1', [id]))[0].total_amount);
      assert.equal(await total(), 50, 'سعر الشراء لا صفر');
      await call('PUT', `/api/returns/${id}`, ret(0, { notes: 'معدّل' }), 200, noCost);
      assert.equal(await total(), 50);
      const one = (await call('GET', `/api/returns/${id}`, undefined, 200, noCost)).data;
      assert.deepEqual([Number(one.total_amount), Number(one.lines[0].unit_price), one.money_hidden], [0, 0, true]);
      const row = (await call('GET', '/api/returns', undefined, 200, noCost)).data[0];
      assert.deepEqual([Number(row.total_amount), row.money_hidden], [0, true]);
      assert.equal(Number((await call('GET', `/api/returns/${id}`, undefined, 200, cost)).data.total_amount), 50);
      await call('PUT', `/api/returns/${id}`, ret(4), 200, cost);
      assert.equal(await total(), 40, 'من يرى التكلفة ويسعّر يكتب سعره كما كان');
    });

    await t.test('سجل الحجز: بلا مبالغ لمن لا يسعّر', async () => {
      const id = randomUUID();
      await q("INSERT INTO stock_reservations(id,company_id,reservation_no,customer_id,status) VALUES ($1,$2,'R1',$3,'PENDING_PRICING')", [id, a.co, a.cust]);
      await q("INSERT INTO stock_reservation_events(company_id,reservation_id,event_type,details) VALUES ($1,$2,'INVOICE_RECONCILED',$3)", [a.co, id, JSON.stringify({ totalBefore: 100, totalAfter: 130, added: [{ rollId: 'x', barcode: 'B1', suggestedUnitPrice: 3 }], removed: 0 })]);
      const viewer = await custom('reviewer', ['p:inventory.reservations.view', 'p:inventory.reservations.review', 'p:inventory.reservations_accounting.view']);
      for (const path of [`/api/stock-reservations/${id}`, `/api/stock-reservations/accounting/${id}`]) {
        assert.deepEqual((await call('GET', path, undefined, 200, viewer)).data.events[0].details, { added: [{ rollId: 'x', barcode: 'B1' }], removed: 0 }, path);
        assert.equal((await call('GET', path)).data.events[0].details.totalAfter, 130, 'المدير يراها');
      }
    });

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

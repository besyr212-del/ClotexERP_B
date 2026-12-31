import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runMigrations(client: pg.Client, pick: (file: string) => boolean): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && pick(f)).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-016: إلغاء قص قبل تسعيره يعيد القطعة بباركودها', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c016-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c016_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const isCancelMigration = (f: string) => f.startsWith('319_');
    await runMigrations(db, (f) => !isCancelMigration(f));
    // كما هي الحال على الخادم قبل الرفع: الأدوار والموظفون موجودون، ثم يصل الترحيل ويمنح الصلاحية
    const before = { co: randomUUID(), customWarehouse: randomUUID(), customReader: randomUUID(), customAccountant: randomUUID() };
    await db.query("INSERT INTO roles(code,name) VALUES ('admin','a'),('manager','m'),('inventory','i'),('accountant','c'),('viewer','v') ON CONFLICT (code) DO NOTHING");
    await db.query("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'C0','C0',true,'USD')", [before.co]);
    for (const [id, name, role, code] of [[before.customWarehouse, 'w0', 'inventory', 'create'], [before.customReader, 'w1', 'inventory', 'view'], [before.customAccountant, 'w2', 'accountant', 'create']]) {
      await db.query("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x',$4,true,'CUSTOM')", [id, before.co, name, role]);
      await db.query('INSERT INTO user_permission_grants(user_id,company_id,permission_code,granted_by) VALUES ($1,$2,$3,$1)', [id, before.co, `p:inventory.rolls.${code}`]);
    }
    await runMigrations(db, isCancelMigration);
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
      await setCompanyActivationStatus(fakeClient as never, b.co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C016' } as never);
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
    const roll = async (over: Record<string, unknown> = {}) => (await call('POST', '/api/inventory/rolls', { itemId: a.item, warehouseId: a.wh, lengthM: 50, actualWeightKg: 10, ...over }, 201)).data.id as string;
    const cut = async (originalRollId: string, over: Record<string, unknown> = {}) =>
      (await call('POST', '/api/inventory/rolls/cut', { originalRollId, cutLengthM: 10, customerId: a.cust, currencyCode: 'USD', deferPricing: true, ...over }, 201)).data as { cutLogId: string; cutPiece: { id: string; barcode: string } };
    const row = async (id: string) => (await q('SELECT barcode, length_m::float AS len, actual_weight_kg::float AS kg, status FROM fabric_rolls WHERE id=$1', [id]))[0];
    const journal = async () => (await q('SELECT count(*)::int AS n FROM journal_entries'))[0].n;
    const waiting = async () => (await call('GET', '/api/sales-invoices?workflowState=NEEDS_PRICING')).counts.needsPricing;
    const cancel = (id: string, reason: unknown = 'قص بالغلط', status = 200, token = admin) => call('POST', `/api/inventory/rolls/cut/${id}/cancel`, { reason }, status, token);

    await t.test('القطعة ترجع بباركودها ووزنها، والأصل على باقيه، بلا قيد', async () => {
      const original = await roll();
      const c = await cut(original);
      const before = [await row(original), await journal()];
      assert.equal(await waiting(), 1);
      const refused: string[] = [];
      for (const role of ['manager', 'accountant', 'viewer', 'sales']) refused.push(await user('r_' + role, role, null));
      refused.push(await user('cust1', 'inventory', ['p:inventory.rolls.view', 'p:inventory.rolls.create', 'p:inventory.rolls.delete', 'p:sales.invoices.price', 'p:sales.invoices.delete']));
      for (const token of refused) await cancel(c.cutLogId, 'سبب واضح', 403, token);
      await cancel(c.cutLogId, 'سبب واضح', 404, tokenOf(other.user, 'admCB', 'admin', other.co));
      await cancel(c.cutLogId, '  ', 400);
      await cancel(c.cutLogId, null, 400);
      assert.equal((await row(c.cutPiece.id)).status, 'SOLD', 'الرفض بلا أثر');

      await cancel(c.cutLogId);
      assert.deepEqual(await row(c.cutPiece.id), { barcode: c.cutPiece.barcode, len: 10, kg: 2, status: 'AVAILABLE' });
      assert.deepEqual([await row(original), await journal()], before);
      assert.deepEqual([(await row(original)).len, (await row(original)).kg], [40, 8]);
      assert.equal(await waiting(), 0);
      const moves = await q("SELECT movement_type, length_delta_m::float AS d, weight_delta_kg::float AS kg, reference_type, notes FROM inventory_movements WHERE roll_id=$1 ORDER BY created_at DESC, length_delta_m DESC", [c.cutPiece.id]);
      assert.deepEqual({ ...moves.find((m) => m.reference_type === 'ROLL_CUT_CANCEL') }, { movement_type: 'RETURN', d: 10, kg: 2, reference_type: 'ROLL_CUT_CANCEL', notes: 'إلغاء قص قبل تسعيره — قص بالغلط' });
      const log = (await call('GET', `/api/inventory/rolls/cut-log?search=${c.cutPiece.barcode}`)).data[0];
      assert.deepEqual([log.pricing_status, log.piece_lifecycle_status, log.cancel_reason], ['CANCELLED', 'CANCELLED', 'قص بالغلط']);
      const saved = (await q('SELECT cancelled_by_user_id AS u, cancelled_at IS NOT NULL AS at FROM fabric_roll_cuts WHERE id=$1', [c.cutLogId]))[0];
      assert.deepEqual({ ...saved }, { u: a.user, at: true });
      const { reportInventoryCuttingEfficiency } = await import('../services/reportServiceMore.js');
      assert.match(String((await reportInventoryCuttingEfficiency(a.co, {})).rows.find((r) => r.cut_barcode === c.cutPiece.barcode)?.cut_status), /ملغى/);

      await cancel(c.cutLogId, 'مرة ثانية', 400);
      await call('POST', `/api/inventory/rolls/cut/${c.cutLogId}/price`, { unitPrice: 5, currencyCode: 'USD' }, 400);
      const again = await cut(c.cutPiece.id, { cutLengthM: 4 });
      assert.equal((await row(c.cutPiece.id)).len, 6, 'القطعة الراجعة تُقصّ وتُباع كأي توب');
      await cancel(again.cutLogId);
    });

    await t.test('الترحيل يمنح موظف المستودع وحده', async () => {
      const roles = (await q("SELECT r.code FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE p.code='inventory.cut_cancel' ORDER BY 1")).map((r) => r.code);
      assert.deepEqual(roles, ['admin', 'inventory']);
      const users = (await q("SELECT user_id FROM user_permission_grants WHERE company_id=$1 AND permission_code='p:inventory.cut_cancel.cancel'", [before.co])).map((r) => r.user_id);
      assert.deepEqual(users, [before.customWarehouse], 'من لا يقص ومن ليس موظف مستودع لا يُمنح');
    });

    await t.test('موظف المستودع يلغي ضمن مستودعاته فقط، بلا أي سعر', async () => {
      const wh2 = randomUUID();
      await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W2','م2')", [wh2, a.co]);
      const codes = ['p:inventory.rolls.view', 'p:inventory.cut_cancel.cancel'];
      const outside = [await user('k2', 'inventory', null, wh2), await user('k2c', 'inventory', codes, wh2)];
      const inside = [await user('k1', 'inventory', null, a.wh), await user('kAll', 'inventory', null), await user('k1c', 'inventory', codes, a.wh), await user('acc', 'accountant', codes)];
      for (const token of inside) {
        const c = await cut(await roll());
        for (const no of outside) assert.match((await cancel(c.cutLogId, 'سبب واضح', 403, no)).message, /هذا المستودع غير مخصّص/);
        const flag = async (as: string) => (await call('GET', `/api/inventory/rolls/cut-log?search=${c.cutPiece.barcode}`, undefined, 200, as)).data[0].other_warehouse;
        assert.deepEqual([await flag(outside[0]), await flag(token)], [true, false], 'الزر يختفي عمّن سيُرفض فقط');
        assert.equal((await row(c.cutPiece.id)).status, 'SOLD');
        const done = await cancel(c.cutLogId, 'قص بالغلط', 200, token);
        assert.deepEqual(Object.keys(done.data).sort(), ['cutId', 'dispatchCancelled', 'piece']);
        assert.deepEqual(Object.keys(done.data.piece).sort(), ['barcode', 'id', 'quantity']);
        const log = (await call('GET', `/api/inventory/rolls/cut-log?search=${c.cutPiece.barcode}`, undefined, 200, token)).data[0];
        assert.equal(log.pricing_status, 'CANCELLED');
        assert.ok(!Object.keys(log).some((k) => /(price|cost|total|amount)/i.test(k)), 'لا سعر في السجل');
      }
      const priced = await cut(await roll());
      await call('POST', `/api/inventory/rolls/cut/${priced.cutLogId}/price`, { unitPrice: 5, currencyCode: 'USD' });
      await cancel(priced.cutLogId, 'سبب واضح', 400, inside[0]);
    });

    await t.test('المسعَّر لا يُلغى من هنا؛ وبعد إلغاء فاتورته يُلغى القص', async () => {
      const c = await cut(await roll());
      const inv = (await call('POST', `/api/inventory/rolls/cut/${c.cutLogId}/price`, { unitPrice: 5, currencyCode: 'USD' })).data.invoice;
      await cancel(c.cutLogId, 'سبب واضح', 400);
      await call('POST', `/api/sales-invoices/${inv.id}/void`, {});
      await cancel(c.cutLogId);
      assert.equal((await row(c.cutPiece.id)).status, 'AVAILABLE');
    });

    await t.test('قطعة طرأت عليها حركة بعد القص لا تُلغى', async () => {
      const c = await cut(await roll());
      await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,length_delta_m,reference_type) VALUES ($1,$2,'ADJUSTMENT',0,'TEST')", [a.co, c.cutPiece.id]);
      await cancel(c.cutLogId, 'سبب واضح', 400);
      assert.equal((await row(c.cutPiece.id)).len, 0);
      await q("DELETE FROM inventory_movements WHERE roll_id=$1 AND reference_type='TEST'", [c.cutPiece.id]);
      await cancel(c.cutLogId);
    });

    await t.test('الإرسالية: إلغاء قصة لا يمس الباقي، وإلغاء الكل يغلقها', async () => {
      const kgItem = randomUUID();
      await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'قطن كيلو','KG','kg',true)", [kgItem, a.co]);
      const kgRoll = await roll({ itemId: kgItem, lengthM: 20, actualWeightKg: 20, entryBasis: 'WEIGHT' });
      const make = async (rolls: Array<[string, number]>) => (await call('POST', '/api/inventory/rolls/cut-batch', { customerId: a.cust, currencyCode: 'USD', cuts: rolls.map(([originalRollId, cutLengthM]) => ({ originalRollId, cutLengthM })) }, 201)).data;
      const m = await roll();
      const b = await make([[m, 7], [kgRoll, 5]]);
      const detail = async () => (await call('GET', `/api/inventory/rolls/cut-dispatches/${b.dispatch.id}`)).data;
      const kgCut = b.results[1];
      await cancel(kgCut.cutLogId);
      assert.deepEqual(await row(kgCut.cutPiece.id), { barcode: kgCut.cutPiece.barcode, len: 5, kg: 5, status: 'AVAILABLE' });
      let d = await detail();
      assert.deepEqual([d.status, d.lines.length, d.cancelledLines.length], ['UNPRICED', 1, 1]);
      const listed = (await call('GET', '/api/inventory/rolls/cut-dispatches')).data.find((x: { id: string }) => x.id === b.dispatch.id);
      assert.deepEqual([listed.rolls, listed.totalMeters, listed.totalKg], [1, 7, 0]);
      const inv = (await call('POST', `/api/inventory/rolls/cut-dispatches/${b.dispatch.id}/price`, { currencyCode: 'USD', groups: [{ itemId: a.item, colorId: null, unit: 'meter', unitPrice: 2 }] })).data.invoice;
      const lines = (await call('GET', `/api/sales-invoices/${inv.id}`)).data.lines;
      assert.deepEqual(lines.map((l: { quantity: string }) => Number(l.quantity)), [7], 'الملغاة لا تدخل الفاتورة');
      assert.equal((await q('SELECT pricing_status AS s FROM fabric_roll_cuts WHERE id=$1', [kgCut.cutLogId]))[0].s, 'CANCELLED');
      await call('POST', `/api/sales-invoices/${inv.id}/void`, {});
      const last = await cancel(b.results[0].cutLogId);
      assert.equal(last.data.dispatchCancelled, true);
      d = await detail();
      assert.deepEqual([d.status, d.lines.length, d.cancelledLines.length], ['CANCELLED', 0, 2]);
      assert.equal(await waiting(), 0);
      await call('POST', `/api/inventory/rolls/cut-dispatches/${b.dispatch.id}/price`, { currencyCode: 'USD', groups: [{ itemId: a.item, unitPrice: 2 }] }, 400);
    });

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

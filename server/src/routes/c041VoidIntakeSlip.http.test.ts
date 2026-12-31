import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** C-041: إلغاء إرسالية الإدخال يُخرج أتوابها من المخزون، ويُرفض كله إن استُعمل أي توب منها. */
test('C-041: voiding an intake slip takes its rolls out of stock, or refuses entirely', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c41_' + randomUUID().replaceAll('-', '');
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
    const mk = async (key: string, perms: string[]) => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x','accountant',true,'CUSTOM')", [id, co, key]);
      for (const c of perms) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [id, co, c, adm]);
      return signAuthToken({ sub: id, companyId: co, username: key, role: 'accountant', permissions: [], isPlatformAdmin: false });
    };
    const admin = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const noDelete = await mk('nodelete', ['p:inventory.rolls.view', 'p:inventory.rolls.create', 'p:inventory.rolls.edit']);
    const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown, token = admin) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const okCall = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) => {
      const r = await call(method, path, payload);
      assert.ok(r.statusCode < 300, `${path}: ${r.body}`);
      return r.json().data;
    };
    type Line = { id: string; fabric_roll_id: string; barcode: string };
    /** إدخال كامل من الشاشة: عملية، أتواب، إنهاء؛ يعيد الإرسالية وسطورها. */
    const intake = async (rolls: Array<{ m?: number; kg?: number }>) => {
      const op = (await okCall('POST', '/api/intake-operations', { warehouseId: wh, actionType: 'STOCK', supplierId: su })).id as string;
      for (const r of rolls) await okCall('POST', '/api/inventory/rolls', { itemId: it, warehouseId: wh, intakeOperationId: op, unitCost: 2, ...(r.kg ? { entryBasis: 'WEIGHT', lengthM: 0, actualWeightKg: r.kg } : { lengthM: r.m }) });
      await okCall('POST', `/api/intake-operations/${op}/finalize`, {});
      const id = (await q('SELECT id FROM intake_dispatch_slips WHERE intake_operation_id=$1', [op]))[0].id as string;
      return { op, id, lines: await linesOf(id) };
    };
    const linesOf = async (id: string) => (await okCall('GET', `/api/intake-dispatch-slips/${id}`)).lines as Line[];
    const voidSlip = (id: string, reason: unknown = 'إدخال مكرر', token = admin) => call('POST', `/api/intake-dispatch-slips/${id}/void`, { reason }, token);
    const rollsOf = (op: string) => q('SELECT id, barcode, status FROM fabric_rolls WHERE intake_operation_id=$1 ORDER BY barcode', [op]);
    const opStatus = async (op: string) => (await q('SELECT status FROM intake_operations WHERE id=$1', [op]))[0].status;
    const counts = async () => (await q(`SELECT (SELECT count(*)::int FROM fabric_rolls) rolls, (SELECT count(*)::int FROM intake_dispatch_slip_lines) lines,
      (SELECT count(*)::int FROM inventory_movements) moves, (SELECT count(*)::int FROM journal_entries) journals`))[0] as Record<string, number>;
    const available = async () => (await okCall('GET', '/api/inventory/rolls?status=AVAILABLE&limit=100') as Array<{ barcode: string }>).map((r) => r.barcode);

    // 1) كحالة DS0000014: تعديل الطول، إزالة توب، إضافة توب، ثم الإلغاء (متر وكيلو)
    const a = await intake([{ m: 20 }, { m: 30 }, { kg: 12.5 }]);
    const byBarcode = [...a.lines].sort((x, y) => x.barcode.localeCompare(y.barcode));
    await okCall('PATCH', `/api/intake-dispatch-slips/${a.id}/edit`, {
      rolls: [{ lineId: byBarcode[0].id, lengthM: 17 }], removeLineIds: [byBarcode[1].id], addRolls: [{ itemId: it, lengthM: 17 }], reason: 'تصحيح الأطوال',
    });
    assert.equal((await available()).length, 3, 'قبل الإلغاء ثلاثة أتواب متاحة');
    const before = await counts();

    for (const r of [undefined, null, '', '  ', 'اب', 5]) {
      const bad = await call('POST', `/api/intake-dispatch-slips/${a.id}/void`, r === undefined ? undefined : { reason: r });
      assert.equal(bad.statusCode, 400, `سبب ناقص: ${String(r)}`);
      assert.match(bad.json().message, /سبب إلغاء الإرسالية إلزامي/);
    }
    assert.equal((await voidSlip(a.id, 'إدخال مكرر', noDelete)).statusCode, 403, 'بلا صلاحية حذف الأتواب لا يُلغي');
    assert.deepEqual(await counts(), before, 'المحاولات المرفوضة لا تغيّر شيئاً');

    const done = await voidSlip(a.id);
    assert.equal(done.statusCode, 200, done.body);
    const { rollCount, meters, kg } = done.json().data;
    assert.deepEqual({ rollCount, meters, kg }, { rollCount: 3, meters: 34, kg: 12.5 }, 'المتر والكيلو كل لحاله');
    assert.deepEqual(await available(), [], 'لا يبقى أي توب متاحاً للبيع');
    assert.deepEqual((await rollsOf(a.op)).map((r) => r.status), ['INACTIVE', 'INACTIVE', 'INACTIVE', 'INACTIVE']);
    assert.equal(await opStatus(a.op), 'VOID');
    const after = await counts();
    assert.deepEqual(after, { ...before, moves: before.moves + 3 }, 'لا حذف لأي سجل ولا قيد محاسبي؛ حركة لكل توب خرج فقط');
    const outMoves = await q("SELECT roll_id, old_status, new_status, reference_type, notes FROM inventory_movements WHERE reference_id=$1 AND notes LIKE 'إلغاء إرسالية الإدخال%'", [a.id]);
    assert.equal(outMoves.length, 3);
    for (const m of outMoves) assert.deepEqual([m.old_status, m.new_status, m.reference_type, m.notes], ['AVAILABLE', 'INACTIVE', 'INTAKE_SLIP', 'إلغاء إرسالية الإدخال. السبب: إدخال مكرر']);
    const audit = (await q("SELECT details FROM audit_logs WHERE action='INTAKE_SLIP_VOIDED' AND entity_id=$1", [a.id]))[0].details;
    assert.deepEqual([audit.reason, audit.rollCount, audit.meters, audit.kg], ['إدخال مكرر', 3, 34, 12.5]);

    // 2) الإلغاء مرتين: مرفوض وبلا أي أثر
    const twice = await voidSlip(a.id);
    assert.equal(twice.statusCode, 400);
    assert.match(twice.json().message, /ملغاة مسبقاً/);
    assert.deepEqual(await counts(), after);

    // 3) إرسالية أُلغيت بالسلوك القديم وبقيت أتوابها متاحة: لا تُمس
    const old = await intake([{ m: 9 }]);
    await q("UPDATE intake_operations SET status='VOID' WHERE id=$1", [old.op]);
    assert.equal((await voidSlip(old.id)).statusCode, 400);
    assert.deepEqual((await rollsOf(old.op)).map((r) => r.status), ['AVAILABLE']);

    // 4) توب مستعمل يوقف الإلغاء كله، والرسالة تسمّي الباركود والسبب
    const use: Array<[string, RegExp, (l: Line) => Promise<unknown>]> = [
      ['مقصوص', /مرتبط بسجل قص/, (l) => okCall('POST', '/api/inventory/rolls/cut', { originalRollId: l.fabric_roll_id, cutLengthM: 3, customerId: cu, unitPrice: 10, currencyCode: 'USD' })],
      ['محجوز', /حالته «محجوز»/, (l) => okCall('POST', '/api/stock-reservations', { customerId: cu, rollIds: [l.fabric_roll_id] })],
      ['مباع', /حالته «مباع»/, (l) => q("UPDATE fabric_rolls SET status='SOLD' WHERE id=$1", [l.fabric_roll_id])],
      ['منقول', /عليه حركات تشغيلية: تحويل وارد، تحويل صادر/, async (l) => { for (const t of ['TRANSFER_OUT', 'TRANSFER_IN']) await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status) VALUES ($1,$2,$3,'AVAILABLE','AVAILABLE')", [co, l.fabric_roll_id, t]); }],
    ];
    for (const [name, why, act] of use) {
      const s = await intake([{ m: 40 }, { kg: 8 }]);
      const target = (await linesOf(s.id)).find((l) => (l as unknown as { entry_basis: string }).entry_basis === 'LENGTH')!;
      await act(target);
      const was = { c: await counts(), r: await rollsOf(s.op) };
      const no = await voidSlip(s.id);
      assert.equal(no.statusCode, 400, `${name}: ${no.body}`);
      const msg = no.json().message as string;
      assert.match(msg, why, name);
      assert.ok(msg.includes(target.barcode), `${name}: الباركود في الرسالة`);
      for (const l of s.lines) if (l.barcode !== target.barcode) assert.ok(!msg.includes(l.barcode), `${name}: لا يُذكر إلا التوب المستعمل`);
      assert.deepEqual({ c: await counts(), r: await rollsOf(s.op) }, was, `${name}: لا شيء تغيّر`);
      assert.equal(await opStatus(s.op), 'COMPLETED');
    }

    // 5) مستخدم مقيَّد بمستودع آخر لا يلغي
    const s5 = await intake([{ m: 11 }]);
    const wh2 = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W2','آخر')", [wh2, co]);
    const { voidIntakeDispatchSlip } = await import('../services/intakeDispatchSlipService.js');
    await assert.rejects(voidIntakeDispatchSlip(fakeClient as never, co, s5.id, { userId: adm, reason: 'تجربة', warehouseScope: [wh2] }), /هذا المستودع غير مخصّص/);
    // 6) التسعير يمنع الإلغاء كما كان
    await q('UPDATE intake_dispatch_slip_lines SET unit_price=3 WHERE slip_id=$1', [s5.id]);
    assert.match((await voidSlip(s5.id)).json().message, /بدأ تسعير/);
    assert.deepEqual((await rollsOf(s5.op)).map((r) => r.status), ['AVAILABLE']);
    // 7) C-048: الوزن الفعلي لتوب المتر يُصحَّح بلا مساس بطوله؛ وتوب الكيلو وزنه كميته
    const w = await intake([{ m: 40 }, { kg: 8 }]);
    type WLine = Line & { entry_basis: string; actual_weight_kg: string | null };
    const metre = (w.lines as WLine[]).find((l) => l.entry_basis === 'LENGTH')!, kilo = (w.lines as WLine[]).find((l) => l.entry_basis === 'WEIGHT')!;
    assert.equal(metre.actual_weight_kg, null);
    const editW = (rolls: unknown[]) => call('PATCH', `/api/intake-dispatch-slips/${w.id}/edit`, { rolls, removeLineIds: [], addRolls: [], reason: 'وزن الميزان' });
    await q("UPDATE intake_dispatch_slip_lines SET price_basis='KG', unit_price=2 WHERE id=$1", [metre.id]);
    const saved = await editW([{ lineId: metre.id, actualWeightKg: 9.25 }]);
    assert.equal(saved.statusCode, 200, saved.body);
    const wr = (await q('SELECT length_m::float m, actual_weight_kg::float kg FROM fabric_rolls WHERE id=$1', [metre.fabric_roll_id]))[0];
    assert.deepEqual(wr, { m: 40, kg: 9.25 });
    assert.equal(Number((await q('SELECT line_total t FROM intake_dispatch_slip_lines WHERE id=$1', [metre.id]))[0].t), 18.5, 'سطر مسعّر بالكيلو يُعاد حسابه');
    assert.equal(Number((await linesOf(w.id) as WLine[]).find((l) => l.id === metre.id)!.actual_weight_kg), 9.25);
    assert.equal((await q("SELECT count(*)::int n FROM inventory_movements WHERE roll_id=$1 AND movement_type='ADJUSTMENT' AND notes LIKE '%الوزن الفعلي%وزن الميزان'", [metre.fabric_roll_id]))[0].n, 1);
    assert.equal((await editW([{ lineId: kilo.id, actualWeightKg: 7 }])).statusCode, 400, 'توب الكيلو: الوزن هو الكمية');
    assert.equal(Number((await q('SELECT actual_weight_kg k FROM fabric_rolls WHERE id=$1', [kilo.fabric_roll_id]))[0].k), 8);
    await q("WITH i AS (INSERT INTO purchase_invoices(company_id,supplier_id,invoice_no,invoice_date) VALUES ($2,$3,'P-C048',current_date) RETURNING id) UPDATE intake_dispatch_slips SET purchase_invoice_id=(SELECT id FROM i) WHERE id=$1", [w.id, co, su]);
    assert.equal((await editW([{ lineId: metre.id, actualWeightKg: 5 }])).statusCode, 400, 'لا تعديل كميات بعد الترحيل');
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

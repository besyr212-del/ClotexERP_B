import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** N-0213 استكمال: مراجعة عملية إدخال غير منتهية — عرض/تعديل/إزالة محمية/فحص العدد قبل الإنهاء، دون تكرار أتواب أو حركات. */
test('intake operation review: list rolls, guarded edit/remove, count check, no duplicates', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'ir_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), it = randomUUID(), cu = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة أ','A1',true)", [it, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cu, co]);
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
    const store = await mk('storekeeper', ['p:inventory.rolls.view', 'p:inventory.rolls.create', 'p:inventory.rolls.edit', 'p:inventory.rolls.delete']);
    const viewer = await mk('viewer', ['p:inventory.rolls.view', 'p:inventory.rolls.create']);
    const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, token: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    const op = await call('POST', '/api/intake-operations', store, { warehouseId: wh, actionType: 'RETURN', customerId: cu, externalInvoiceNo: 'EXT-9' });
    assert.equal(op.statusCode, 201, op.body);
    const opId = op.json().data.id as string;
    const rollIds: string[] = [];
    for (const [i, len] of [[1, 40], [2, 55], [3, 30]] as const) {
      const r = (await q(
        `INSERT INTO fabric_rolls(company_id,item_id,warehouse_id,barcode,length_m,width_cm,gsm,status,intake_operation_id,entry_basis,lot_no)
         VALUES ($1,$2,$3,$4,$5,150,200,'AVAILABLE',$6,'LENGTH','L1') RETURNING id`, [co, it, wh, `00099${i}0`, len, opId]))[0];
      await q(`INSERT INTO inventory_movements(company_id,roll_id,movement_type,new_status,reference_type,reference_id) VALUES ($1,$2,'MANUAL_CREATE','AVAILABLE','INTAKE_OPERATION',$3)`, [co, r.id, opId]);
      rollIds.push(r.id);
    }
    const rollsBefore = Number((await q('SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n);
    const barcodesBefore = (await q('SELECT barcode FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode', [co])).map((r) => r.barcode);

    // عرض: بيانات العملية + كل الأتواب بلا بيانات مالية
    const rev = await call('GET', `/api/intake-operations/${opId}/rolls`, store);
    assert.equal(rev.statusCode, 200, rev.body);
    const data = rev.json().data;
    assert.equal(data.operation.order_no.length > 0, true);
    assert.equal(data.operation.status, 'DRAFT');
    assert.equal(data.rolls.length, 3);
    assert.ok(data.rolls.every((r: { editable: boolean }) => r.editable));
    assert.ok(!JSON.stringify(data).match(/price|unit_price|cost/i), 'لا بيانات مالية');

    // الصلاحيات
    assert.equal((await call('PATCH', `/api/intake-operations/${opId}/rolls/${rollIds[0]}`, viewer, { reason: 'تصحيح الطول', lengthM: 41 })).statusCode, 403);
    assert.equal((await call('DELETE', `/api/intake-operations/${opId}/rolls/${rollIds[0]}`, viewer, { reason: 'خطأ إدخال' })).statusCode, 403);

    // تعديل: السبب إلزامي
    assert.equal((await call('PATCH', `/api/intake-operations/${opId}/rolls/${rollIds[0]}`, store, { lengthM: 41 })).statusCode, 400);
    const ed = await call('PATCH', `/api/intake-operations/${opId}/rolls/${rollIds[0]}`, store, { reason: 'تصحيح الطول', lengthM: 41, notes: 'فحص' });
    assert.equal(ed.statusCode, 200, ed.body);
    const rl = (await q('SELECT length_m::float8 AS l, calculated_weight_kg::float8 AS w, notes, barcode FROM fabric_rolls WHERE id=$1', [rollIds[0]]))[0];
    assert.equal(rl.l, 41);
    assert.equal(rl.w, Number((41 * 1.5 * 0.2).toFixed(3)));
    assert.equal(rl.barcode, '0009910', 'الباركود لا يتغير');
    assert.equal(Number((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE action='INTAKE_OPERATION_ROLL_EDITED' AND entity_id=$1`, [opId]))[0].n), 1);
    // تعديل ثانٍ مسموح (حركة التعديل نفسها لا تُعدّ «لاحقة»)
    assert.equal((await call('PATCH', `/api/intake-operations/${opId}/rolls/${rollIds[0]}`, store, { reason: 'تصحيح ثانٍ', lengthM: 42 })).statusCode, 200);

    // حركة لاحقة تمنع التعديل والإزالة مع السبب
    await q(`INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status) VALUES ($1,$2,'TRANSFER_OUT','AVAILABLE','AVAILABLE')`, [co, rollIds[1]]);
    const blocked = await call('PATCH', `/api/intake-operations/${opId}/rolls/${rollIds[1]}`, store, { reason: 'محاولة', lengthM: 60 });
    assert.equal(blocked.statusCode, 400);
    assert.match(blocked.json().error ?? blocked.body, /حركات لاحقة/);
    assert.equal((await call('DELETE', `/api/intake-operations/${opId}/rolls/${rollIds[1]}`, store, { reason: 'محاولة' })).statusCode, 400);
    const rev2 = (await call('GET', `/api/intake-operations/${opId}/rolls`, store)).json().data;
    assert.equal(rev2.rolls.find((r: { id: string }) => r.id === rollIds[1]).editable, false);
    // أزل الحركة الاختبارية لنكمل بتوب سليم
    await q(`DELETE FROM inventory_movements WHERE roll_id=$1 AND movement_type='TRANSFER_OUT'`, [rollIds[1]]);

    // إزالة محمية: السبب إلزامي، ثم التوب INACTIVE ومنفصل عن العملية، بلا إنشاء/تكرار
    assert.equal((await call('DELETE', `/api/intake-operations/${opId}/rolls/${rollIds[2]}`, store, {})).statusCode, 400);
    const rm = await call('DELETE', `/api/intake-operations/${opId}/rolls/${rollIds[2]}`, store, { reason: 'أُدخل بالخطأ' });
    assert.equal(rm.statusCode, 200, rm.body);
    const gone = (await q('SELECT status, intake_operation_id, barcode FROM fabric_rolls WHERE id=$1', [rollIds[2]]))[0];
    assert.equal(gone.status, 'INACTIVE');
    assert.equal(gone.intake_operation_id, null);
    assert.equal(gone.barcode, '0009930');
    assert.equal(Number((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE action='INTAKE_OPERATION_ROLL_REMOVED' AND entity_id=$1`, [opId]))[0].n), 1);
    assert.equal((await call('GET', `/api/intake-operations/${opId}`, store)).json().data.rolls_count, 2);
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n), rollsBefore, 'لا أتواب جديدة');
    assert.deepEqual((await q('SELECT barcode FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode', [co])).map((r) => r.barcode), barcodesBefore, 'الباركودات كما هي');

    // الإنهاء: يُمنع إن اختلف العدد، ويمر بالعدد الصحيح، مرة واحدة فقط
    const wrong = await call('POST', `/api/intake-operations/${opId}/finalize`, store, { expectedRollsCount: 3 });
    assert.equal(wrong.statusCode, 400, wrong.body);
    assert.equal((await call('GET', `/api/intake-operations/${opId}`, store)).json().data.status, 'DRAFT');
    const movBefore = Number((await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n);
    const fin = await call('POST', `/api/intake-operations/${opId}/finalize`, store, { expectedRollsCount: 2 });
    assert.equal(fin.statusCode, 200, fin.body);
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM return_invoices WHERE company_id=$1', [co]))[0].n), 1);
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n), movBefore, 'لا حركات مخزون مكررة عند الإنهاء');
    // بعد الإنهاء: لا تعديل ولا إزالة
    assert.equal((await call('PATCH', `/api/intake-operations/${opId}/rolls/${rollIds[0]}`, store, { reason: 'بعد الإنهاء', lengthM: 50 })).statusCode, 400);
    assert.equal((await call('POST', `/api/intake-operations/${opId}/finalize`, store, { expectedRollsCount: 2 })).statusCode === 200, false);
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

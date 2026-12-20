import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * مسارات الإدخال التي تُنشئ أتواباً خارج شاشة الأتواب: استلام المصنعية الخارجية (الاستلام المرحَّل/التفصيلي
 * يمرّان بنفس createReturnedRoll) والتوب ضمن عملية استلام مرتجع. تُنفَّذ عبر مساراتها الفعلية وتُفحص:
 * 409 CLASSIFICATION_CONFLICT، عدم بقاء أي أثر (مهمة/دفعة/توب/لون)، ثم النجاح بالكود الصحيح بلا تكرار.
 */
test('external receipt + intake-return roll: classification conflict → 409, no residue, corrected retry creates exactly one roll', {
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
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), cu = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تجريبي',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_active) VALUES ($1,$2,'S2','مصبغة',true)", [sup, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cu, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    // شجرة: TOKYO / 303 / بيج / V4 ، وخامة مرتبطة بالدسان 303
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'TOKYO'), d = await cat(m, '303', '');
    const l3 = await cat(d, '', 'بيج'); await cat(l3, 'V4', 'V4');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303','303','TOKYO','FINISHED') RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;

    const rollCount = async () => Number((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n);
    const colorCount = async () => Number((await q('SELECT count(*)::int n FROM fabric_colors WHERE company_id=$1', [co]))[0].n);

    // ───── 1) استلام المصنعية الخارجية (الاستلام المرحَّل) ─────
    const SE = '/api/supplier-external';
    const svc = (await call('POST', '/api/external-jobs/preparation-types', { name: 'صباغة', code: 'DYE' })).json().data as { id: string };
    assert.equal((await call('PUT', `${SE}/suppliers/${sup}/services`, { items: [{ serviceId: svc.id, isActive: true }] })).statusCode, 200);
    assert.equal((await call('PUT', `${SE}/settings`, { legacyReceiptEnabled: true })).statusCode, 200);
    const receipt = (requestId: string, colorCode: string) => call('POST', `${SE}/legacy-receipt`, {
      requestId, supplierId: sup, serviceIds: [svc.id], supplierReceiptNo: 'R-1', destinationWarehouseId: wh, billingStatus: 'UNBILLED',
      lines: [{ itemId: item, lengthM: 40, colorName: 'بيج', colorCode }],
    });
    const r0 = await rollCount(), c0 = await colorCount();
    const jobs0 = Number((await q("SELECT count(*)::int n FROM external_jobs WHERE company_id=$1", [co]))[0].n);
    const reqId = randomUUID();
    const bad = await receipt(reqId, 'V1');
    assert.equal(bad.statusCode, 409, bad.body);
    assert.equal(bad.json().code, 'CLASSIFICATION_CONFLICT');
    assert.equal(bad.json().conflict?.kind, 'TREE');
    assert.equal(await rollCount(), r0, 'لا توب بعد الرفض');
    assert.equal(await colorCount(), c0, 'لا لون جديد بعد التراجع');
    assert.equal(Number((await q("SELECT count(*)::int n FROM external_jobs WHERE company_id=$1", [co]))[0].n), jobs0, 'لا مهمة/دفعة يتيمة');
    // الإعادة بالكود الصحيح (نفس requestId) تنجح مرة واحدة
    const good = await receipt(reqId, 'V4');
    assert.ok(good.statusCode === 200 || good.statusCode === 201, good.body);
    assert.equal(await rollCount(), r0 + 1);
    // إعادة نفس الطلب لا تُنتج توباً ثانياً (منع التكرار)
    const again = await receipt(reqId, 'V4');
    assert.ok(again.statusCode < 500, again.body);
    assert.equal(await rollCount(), r0 + 1, 'لا تكرار للتوب عند إعادة الطلب');
    assert.equal(Number((await q("SELECT count(*)::int n FROM inventory_movements WHERE movement_type='EXTERNAL_JOB_RETURNED' AND company_id=$1", [co]))[0].n), 1, 'حركة واحدة فقط');

    // ───── 2) توب ضمن عملية استلام مرتجع (مسار إنشاء التوب العادي مع intakeOperationId) ─────
    const wh2 = wh;
    const op = await call('POST', '/api/intake-operations', { warehouseId: wh2, actionType: 'RETURN', customerId: cu, externalInvoiceNo: 'EXT-1' });
    assert.equal(op.statusCode, 201, op.body);
    const opId = op.json().data.id as string;
    const fc = async (c: string) => (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','',$2,true) RETURNING id", [co, c]))[0].id as string;
    const goodC = await fc('V4'), badC = await fc('V1');
    const rr = await rollCount();
    const b = await call('POST', '/api/inventory/rolls', { barcode: '7770001', itemId: item, warehouseId: wh2, colorId: badC, lengthM: 20, intakeOperationId: opId });
    assert.equal(b.statusCode, 409, b.body); assert.equal(b.json().code, 'CLASSIFICATION_CONFLICT');
    assert.equal(await rollCount(), rr);
    const g = await call('POST', '/api/inventory/rolls', { barcode: '7770001', itemId: item, warehouseId: wh2, colorId: goodC, lengthM: 20, intakeOperationId: opId });
    assert.equal(g.statusCode, 201, g.body);
    assert.equal(await rollCount(), rr + 1);
    // نفس الباركود ثانية: يُرفض كمكرر، وليس كتعارض تصنيف
    const dup = await call('POST', '/api/inventory/rolls', { barcode: '7770001', itemId: item, warehouseId: wh2, colorId: goodC, lengthM: 20, intakeOperationId: opId });
    assert.ok(dup.statusCode >= 400); assert.notEqual(dup.json().code, 'CLASSIFICATION_CONFLICT');
    assert.equal(await rollCount(), rr + 1);
    // إضافة توب لاحقاً على إيصال استلام (addRolls) تمرّ بنفس حارس قاعدة البيانات: إدراج مباشر بلون مخالف يُرفض
    await db.query('SAVEPOINT direct_ins');
    await assert.rejects(() => q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'7770009',$2,$3,$4,10,'AVAILABLE')", [co, item, badC, wh2]), /تعارض تصنيف/);
    await db.query('ROLLBACK TO SAVEPOINT direct_ins');

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});

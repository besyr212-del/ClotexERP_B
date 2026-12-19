import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('entry paths: classification conflicts return 409 CLASSIFICATION_CONFLICT with detail; other 409s are untouched', {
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
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    const adm = as('admin');
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'TOKYO'), d = await cat(m, '303', '');
    const l3 = await cat(d, '', 'بيج'); await cat(l3, 'V4', 'V4');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303','303','TOKYO','FINISHED') RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    const fc = async (c: string) => (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','',$2,true) RETURNING id", [co, c]))[0].id as string;
    const good = await fc('V4'), bad = await fc('V1');
    const save = (barcode: string, colorId: string) => adm('POST', '/api/inventory/rolls', { barcode, itemId: item, warehouseId: wh, colorId, lengthM: 30 });

    // مسار «إنشاء توب»: تعارض تصنيف ← 409 CLASSIFICATION_CONFLICT + تفاصيل منظَّمة
    const r1 = await save('6660001', bad);
    assert.equal(r1.statusCode, 409); assert.equal(r1.json().code, 'CLASSIFICATION_CONFLICT'); assert.equal(r1.json().conflict.kind, 'TREE'); assert.equal(r1.json().conflict.treeCodes, 'v4');
    const ok = await save('6660002', good); assert.equal(ok.statusCode, 201);
    const rollId = ok.json().data.id as string;
    // مسار «تعديل توب»: تغيير اللون لكود يخالف الشجرة
    const r2 = await adm('PUT', `/api/inventory/rolls/${rollId}`, { colorId: bad });
    assert.equal(r2.statusCode, 409); assert.equal(r2.json().code, 'CLASSIFICATION_CONFLICT');
    // أخطاء 409 الأخرى (باركود مكرر) لا تحمل رمز التعارض فلا تُظهر نافذة التصنيف
    const dup = await save('6660002', good);
    assert.equal(dup.statusCode >= 400, true); assert.notEqual(dup.json().code, 'CLASSIFICATION_CONFLICT');
    // مسار فواتير الشراء يرمي Error برمز CLASSIFICATION_CONFLICT: المعالج العام يحوّله لنفس الرمز
    const { globalErrorHandler } = await import('../middleware/errorHandler.js');
    let sent: any = null;
    const reply: any = { status(c: number) { sent = { c }; return this; }, send(b: any) { sent.b = b; return this; } };
    globalErrorHandler(Object.assign(new Error('تعارض تصنيف: x'), { code: 'CLASSIFICATION_CONFLICT', statusCode: 409 }) as never, {} as never, reply);
    assert.equal(sent.c, 409); assert.equal(sent.b.code, 'CLASSIFICATION_CONFLICT');
    globalErrorHandler(Object.assign(new Error('نسخة قديمة'), { code: 'STALE_DOCUMENT', statusCode: 409 }) as never, {} as never, reply);
    assert.equal(sent.b.code, 'STALE_DOCUMENT');

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('roll barcode save: reservation by another user never blocks; real duplicates give a specific 409', {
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
    const wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,fabric_stage) VALUES ($1,$2,'D1','OXFORD','FINISHED')", [item, co]);
    const next = async () => (await adm('GET', '/api/inventory/rolls/next-barcode')).json().data.barcode as string;
    const save = (barcode: string, len = 50) => adm('POST', '/api/inventory/rolls', { barcode, itemId: item, warehouseId: wh, lengthM: len });
    // 1) normal flow: suggest then save
    const b1 = await next(); assert.equal((await save(b1)).statusCode, 201);
    // 2) الحجز دائم (2026-12-16): باركود محجوز لمستخدم آخر لا يُستعمل بإدخال يدوي (409 BARCODE_RESERVED)، وصاحب الحجز نفسه يحفظه.
    const other = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'o','x','admin',true)", [other, co]);
    await q("INSERT INTO roll_barcode_reservations(company_id,barcode,reserved_by) VALUES ($1,'0000777',$2)", [co, other]);
    const blockedByOther = await save('0000777');
    assert.equal(blockedByOther.statusCode, 409); assert.equal(blockedByOther.json().code, 'BARCODE_RESERVED');
    await q("INSERT INTO roll_barcode_reservations(company_id,barcode,reserved_by) VALUES ($1,'0000778',$2)", [co, user]);
    assert.equal((await save('0000778')).statusCode, 201, 'صاحب الحجز يحفظ رقمه');
    // 3) a really existing roll: 409 with the true reason
    const dup = await save(b1);
    assert.equal(dup.statusCode, 409); assert.equal(dup.json().code, 'DUPLICATE');
    assert.match(JSON.stringify(dup.json()), /\u0645\u0633\u062a\u0639\u0645\u0644 \u0641\u0639\u0644\u0627\u064b|مستعمل فعلاً/);
    // 4) next suggestion never repeats
    const b2 = await next(); assert.notEqual(b2, b1); assert.notEqual(b2, '0000777');
    assert.equal((await save(b2)).statusCode, 201);
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});

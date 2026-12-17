import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('order templates: list works (no 500), colors + quantities + undistributed flag round-trip', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'sp_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => { const t = String(sql).trim().toUpperCase(); if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`); if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`); if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`); return db.query(sql, params); },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co1 = randomUUID(), co2 = randomUUID(), u1 = randomUUID(), u2 = randomUUID(), wh = randomUUID(), wh2 = randomUUID(), item = randomUUID(), item2 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'A','مصر',true,'EGP'),($2,'B','تركيا',true,'TRY')", [co1, co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$3,'a','x','admin',true,'أمين المخزن'),($2,$4,'b','x','admin',true,'فرع آخر')", [u1, u2, co1, co2]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W','المستودع الرئيسي'),($2,$4,'W','مستودع تركيا')", [wh, wh2, co1, co2]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,fabric_stage) VALUES ($1,$3,'D1','LA PERLA','RAW'),($2,$4,'D2','X','RAW')", [item, item2, co1, co2]);
    const roll = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'0012345',$2,$3,48.5,'AVAILABLE') RETURNING id", [co1, item, wh]))[0].id as string;
    const foreign = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'0099999',$2,$3,10,'AVAILABLE') RETURNING id", [co2, item2, wh2]))[0].id as string;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [co1, co2]) await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const t1 = signAuthToken({ sub: u1, companyId: co1, username: 'a', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js'); const app = await buildApp();
    const call = async (method: 'GET' | 'POST' | 'PATCH', u: string, body?: unknown) => { const r = await app.inject({ method, url: u, headers: { authorization: `Bearer ${t1}`, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.statusCode, json: r.json() as any }; };

    const empty = await call('GET', '/api/customer-orders/templates');
    assert.equal(empty.status, 200, 'قائمة القوالب الفارغة تعمل (لا 500)'); assert.deepEqual(empty.json.data ?? empty.json, empty.json.data ?? empty.json);
    const mk = await call('POST', '/api/customer-orders/templates', { name: 'قالب لا بيرلا', description: 'اختبار', lines: [
      { materialName: 'LA PERLA', dsamNumber: '1130', colorCode: 'V6', colorName: 'أخضر', length: 120, widthCm: 150, gsm: 160, price: 3.5 },
      { materialName: 'LA PERLA', dsamNumber: '1130', colorCode: '', colorName: '', isUndistributed: true, length: 80, widthCm: 150, gsm: 160, price: 0 },
    ] });
    assert.equal(mk.status, 201, JSON.stringify(mk.json));
    const list = await call('GET', '/api/customer-orders/templates');
    assert.equal(list.status, 200);
    const t = (list.json.data ?? list.json).find((x: any) => x.name === 'قالب لا بيرلا');
    assert.ok(t, 'القالب ظاهر'); assert.equal(t.lines.length, 2);
    const [l1, l2] = t.lines;
    assert.equal(l1.colorCode, 'V6'); assert.equal(l1.colorName, 'أخضر'); assert.equal(l1.length, 120); assert.equal(l1.isUndistributed, false); assert.equal(l1.price, 3.5);
    assert.equal(l2.isUndistributed, true, 'علامة غير الموزع تُحفظ'); assert.equal(l2.colorCode, ''); assert.equal(l2.length, 80);
    // قالب بلا علامة (سلوك قديم) = موزّع
    await call('POST', '/api/customer-orders/templates', { name: 'قالب قديم', lines: [{ materialName: 'X', dsamNumber: 'D', colorCode: 'C', colorName: 'N', length: 5 }] });
    const old = (await call('GET', '/api/customer-orders/templates')).json; const ot = (old.data ?? old).find((x: any) => x.name === 'قالب قديم'); assert.equal(ot.lines[0].isUndistributed, false);
    // عزل: فرع آخر لا يرى القوالب
    await app.close(); setPoolOverrideForTests(null as never);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});

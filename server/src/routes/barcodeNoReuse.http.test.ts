import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cancelled/archived barcodes are never reusable: manual save, receipt conflicts and generator', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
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

    // توب ملغى مؤرشف: رقمه الأصلي 0000777 (الباركود الحالي مُلحَق بـ~VOID~) + توب ملغى بباركوده الأصلي
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'0000777~VOID~x1',$2,$3,0,'INACTIVE'),($1,'0000778',$2,$3,0,'INACTIVE')", [co1, item, wh]);
    const save = (barcode: string) => call('POST', '/api/inventory/rolls', { itemId: item, warehouseId: wh, lengthM: 10, barcode });
    for (const bc of ['0000777', '0000778']) { const r = await save(bc); assert.equal(r.status, 409, bc + ' لا يُعاد: ' + JSON.stringify(r.json)); }
    const { collectBarcodeConflicts, generateBarcode } = await import('../utils/rollHelpers.js');
    const cf = await collectBarcodeConflicts(fakeClient as never, co1, u1, ['0000777', '0000778', '0000999']);
    assert.deepEqual(cf.map((c) => c.barcode), ['0000777', '0000778'], 'الاستلام يرفض الأرقام المؤرشفة/الملغاة');
    // المولّد لا يعود لأي رقم سابق
    const g = await generateBarcode(fakeClient as never, co1); assert.ok(Number(g) > 778, 'الرقم التالي بعد كل ما سبق: ' + g);
    await app.close(); setPoolOverrideForTests(null as never);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});

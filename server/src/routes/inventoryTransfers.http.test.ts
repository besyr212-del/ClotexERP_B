import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** توب محجوز للفحص لا يُعرض للنقل ولا يُنقل، ويُسمّى باركوده في سبب الرفض. */
test('transfers: rolls held for inspection are hidden, refused by name on save and confirm', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'tr_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), wh2 = randomUUID(), it = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W1','الرئيسي'),($2,$3,'W2','الثاني')", [wh, wh2, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة','A1',true)", [it, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const mk = async (w: string, barcode: string) => { const r = await call('POST', '/api/inventory/rolls', { itemId: it, warehouseId: w, lengthM: 50, widthCm: 150, gsm: 150, unitCost: 2, barcode }); assert.equal(r.statusCode, 201, r.body); };
    await mk(wh, '0003001'); await mk(wh, '0003002'); await mk(wh, '0003003'); await mk(wh2, '0003004');

    const [held, defective, ok1, ok2] = await Promise.all(['0003001', '0003002', '0003003', '0003005'].map(async (b) => {
      if (b === '0003005') await mk(wh, b);
      return (await q('SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode=$2', [co, b]))[0].id as string;
    }));
    await q("UPDATE fabric_rolls SET inspection_hold_ref='INSP-1' WHERE id=$1", [held]);
    await db.query('SET LOCAL session_replication_role = replica');
    await q('INSERT INTO external_job_return_lines(id,company_id,job_id,batch_id,source_line_id,source_roll_id,result_roll_id,length_m,defective) VALUES ($1,$2,$1,$1,$1,$3,$3,50,true)', [randomUUID(), co, defective]);
    await db.query('SET LOCAL session_replication_role = origin');

    // القائمة لا تعرض المحجوز للفحص، والبحث بالباركود يعلنه
    const listed = (await call('GET', `/api/inventory/transfers/eligible-rolls?warehouseId=${wh}`)).json();
    assert.deepEqual(listed.data.map((r: { barcode: string }) => r.barcode).sort(), ['0003003', '0003005']);
    assert.equal(listed.total, 2);
    const looked = (await call('POST', '/api/inventory/rolls/bulk-lookup', { barcodes: ['0003001', '0003002', '0003003'] })).json().data as Array<{ barcode: string; quality_hold: boolean }>;
    assert.deepEqual(Object.fromEntries(looked.map((r) => [r.barcode, r.quality_hold])), { '0003001': true, '0003002': true, '0003003': false });

    const body = (ids: string[]) => ({ clientRequestId: randomUUID(), fromWarehouseId: wh, toWarehouseId: wh2, lines: ids.map((fabricRollId) => ({ fabricRollId, quantity: 1 })) });
    const refused = await call('POST', '/api/inventory/transfers', body([ok1, held, defective]));
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.body, /QUALITY_HOLD/);
    assert.match(refused.body, /0003001، 0003002/);
    assert.equal((await q('SELECT count(*)::int AS n FROM inventory_transfers WHERE company_id=$1', [co]))[0].n, 0);

    // حُجز بعد حفظ المسودة: التأكيد يُرفض باسم الباركود ولا يتحرك شيء، ثم ينجح بعد رفع الحجز
    const saved = await call('POST', '/api/inventory/transfers', body([ok1, ok2]));
    assert.equal(saved.statusCode, 201, saved.body);
    const id = saved.json().data.id as string;
    await q("UPDATE fabric_rolls SET inspection_hold_ref='INSP-2' WHERE id=$1", [ok2]);
    const detail = (await call('GET', `/api/inventory/transfers/${id}`)).json().data.lines as Array<{ roll_barcode: string; roll: { quality_hold: boolean } }>;
    assert.deepEqual(Object.fromEntries(detail.map((l) => [l.roll_barcode, l.roll.quality_hold])), { '0003003': false, '0003005': true });
    const blocked = await call('PATCH', `/api/inventory/transfers/${id}/confirm`, {});
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.match(blocked.body, /0003005/);
    assert.equal((await q('SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1 AND warehouse_id=$2', [co, wh2]))[0].n, 1);
    await q('UPDATE fabric_rolls SET inspection_hold_ref=NULL WHERE id=$1', [ok2]);
    assert.equal((await call('PATCH', `/api/inventory/transfers/${id}/confirm`, {})).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1 AND warehouse_id=$2', [co, wh2]))[0].n, 3);
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
